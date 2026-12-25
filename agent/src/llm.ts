import { GoogleGenAI, type Content, type FunctionDeclaration } from '@google/genai';

export interface ToolCallRequest {
  id?: string;
  name: string;
  args: Record<string, any>;
}

export interface LlmGenerateParams {
  systemInstruction: string;
  contents: Content[];
  functionDeclarations?: FunctionDeclaration[];
  responseMimeType?: string;
}

export interface LlmGenerateResult {
  text: string;
  functionCalls: ToolCallRequest[];
  rawModelContent: Content;
  modelUsed: string;
}

export interface LlmClient {
  generate(params: LlmGenerateParams): Promise<LlmGenerateResult>;
}

export function isRetryableLlmError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as { status?: number; code?: number | string; message?: string };
  const status = typeof anyErr.status === 'number' ? anyErr.status : undefined;
  if (status && [429, 500, 502, 503, 504].includes(status)) {
    return true;
  }
  const msg = String(anyErr.message || '');
  if (/\b(429|500|502|503|504)\b/.test(msg)) return true;
  if (/overloaded|unavailable|timeout|timed out|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg)) {
    return true;
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type SingleModelCaller = (
  model: string,
  params: LlmGenerateParams
) => Promise<Omit<LlmGenerateResult, 'modelUsed'>>;

export class ResilientLlmClient implements LlmClient {
  private readonly models: string[];
  private readonly retryDelayMs: number;
  private readonly maxAttemptsPerModel: number;
  private readonly caller: SingleModelCaller;

  constructor(options: {
    primaryModel: string;
    fallbackModels?: string[];
    retryDelayMs?: number;
    maxAttemptsPerModel?: number;
    caller: SingleModelCaller;
  }) {
    this.models = Array.from(
      new Set([options.primaryModel, ...(options.fallbackModels || [])].filter(Boolean))
    );
    this.retryDelayMs = options.retryDelayMs ?? 750;
    this.maxAttemptsPerModel = options.maxAttemptsPerModel ?? 2;
    this.caller = options.caller;
  }

  async generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
    let lastError: unknown;

    for (const model of this.models) {
      for (let attempt = 1; attempt <= this.maxAttemptsPerModel; attempt++) {
        try {
          const result = await this.caller(model, params);
          return { ...result, modelUsed: model };
        } catch (err) {
          lastError = err;
          if (!isRetryableLlmError(err)) {
            throw err;
          }
          if (attempt < this.maxAttemptsPerModel && this.retryDelayMs > 0) {
            await sleep(this.retryDelayMs);
          }
        }
      }
      console.warn(`[LLM] Failing over from model ${model} after retryable errors.`);
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`All configured Gemini models failed: ${String(lastError)}`);
  }
}

export function createGeminiLlmClient(options: {
  apiKey: string;
  primaryModel: string;
  fallbackModels?: string[];
}): LlmClient {
  const ai = new GoogleGenAI({ apiKey: options.apiKey });

  return new ResilientLlmClient({
    primaryModel: options.primaryModel,
    fallbackModels: options.fallbackModels,
    caller: async (model, params) => {
      const config: Record<string, unknown> = {
        systemInstruction: params.systemInstruction,
      };
      if (params.responseMimeType) {
        config.responseMimeType = params.responseMimeType;
      }
      if (params.functionDeclarations && params.functionDeclarations.length > 0) {
        config.tools = [{ functionDeclarations: params.functionDeclarations }];
      }

      const response = await ai.models.generateContent({
        model,
        contents: params.contents,
        config,
      });

      const functionCalls: ToolCallRequest[] = (response.functionCalls || []).map((fc) => ({
        id: fc.id,
        name: fc.name || '',
        args: (fc.args as Record<string, any>) || {},
      })).filter((fc) => fc.name.length > 0);

      const text = typeof response.text === 'string' ? response.text : '';

      // Preserve candidate.content verbatim so any Gemini 3.x thoughtSignature fields remain intact
      const rawModelContent: Content = response.candidates?.[0]?.content ?? {
        role: 'model',
        parts: text ? [{ text }] : [],
      };

      return { text, functionCalls, rawModelContent };
    },
  });
}

export class ScriptedFakeLlmClient implements LlmClient {
  private callIndex = 0;
  private readonly handler: (
    params: LlmGenerateParams,
    callIndex: number
  ) => Promise<LlmGenerateResult> | LlmGenerateResult;

  constructor(
    handlerOrQueue:
      | LlmGenerateResult[]
      | ((
          params: LlmGenerateParams,
          callIndex: number
        ) => Promise<LlmGenerateResult> | LlmGenerateResult)
  ) {
    if (Array.isArray(handlerOrQueue)) {
      this.handler = (_params, idx) => {
        const next = handlerOrQueue[idx];
        if (!next) {
          throw new Error(`ScriptedFakeLlmClient ran out of responses at call ${idx}`);
        }
        return next;
      };
    } else {
      this.handler = handlerOrQueue;
    }
  }

  async generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
    const idx = this.callIndex++;
    return await this.handler(params, idx);
  }
}
