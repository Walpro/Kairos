import { GoogleGenAI, type Content, type FunctionDeclaration } from '@google/genai';

export const MAX_OPENAI_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_OPENAI_TIMEOUT_MS = 45_000;
const MAX_ERROR_SNIPPET_BYTES = 1024;

export type ToolProfile = 'full' | 'core';
export type LlmProviderKind = 'gemini' | 'openai' | 'ollama';

export const CORE_TOOL_NAMES = new Set<string>([
  'addInboxItem',
  'listInboxItems',
  'completeInboxItem',
  'searchVault',
  'readFile',
  'createNote',
  'scheduleReminder',
  'listReminders',
  'addBriefingAgendaItem',
  'listBriefingAgenda',
  'listCalendarEvents',
]);

export function isCoreToolName(name: string): boolean {
  return CORE_TOOL_NAMES.has(name);
}

export function parseToolProfile(raw: string | undefined): ToolProfile | undefined {
  if (!raw) return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === 'core' || norm === 'full') return norm;
  return undefined;
}

export function filterFunctionDeclarationsForProfile(
  declarations: FunctionDeclaration[] | undefined,
  profile: ToolProfile
): FunctionDeclaration[] {
  if (!declarations || declarations.length === 0) return [];
  if (profile === 'full') return declarations;
  return declarations.filter((d) => Boolean(d.name && CORE_TOOL_NAMES.has(d.name)));
}

export interface LlmChainEntry {
  provider: LlmProviderKind;
  model: string;
  toolProfile: ToolProfile;
  id: string;
}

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
  toolProfileUsed?: ToolProfile;
}

export interface LlmClient {
  generate(params: LlmGenerateParams): Promise<LlmGenerateResult>;
}

export function scrubLlmSecrets(raw: string, secrets: Array<string | undefined> = []): string {
  let out = String(raw || '');
  for (const secret of secrets) {
    if (typeof secret !== 'string') continue;
    const trimmed = secret.trim();
    if (trimmed.length < 6) continue;
    out = out.split(secret).join('[REDACTED]');
    if (trimmed !== secret) {
      out = out.split(trimmed).join('[REDACTED]');
    }
    const encoded = encodeURIComponent(trimmed);
    if (encoded && encoded !== trimmed) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{10,}/g, 'AIza[REDACTED]');
  return out;
}

export function extractGeminiResponseText(
  response: { candidates?: Array<{ content?: { parts?: Array<any> } }>; text?: string },
  hasFunctionCalls: boolean = false
): string {
  const parts = response?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    return parts
      .filter((p) => p && typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('');
  }
  if (!hasFunctionCalls && typeof response?.text === 'string') {
    return response.text;
  }
  return '';
}

export function formatChainEntryId(provider: LlmProviderKind, model: string): string {
  return provider === 'gemini' ? model : `${provider}:${model}`;
}

export function parseLlmChain(
  env: NodeJS.ProcessEnv = process.env,
  warnFn: (msg: string) => void = (msg) => console.warn(msg)
): LlmChainEntry[] {
  const globalProfile = parseToolProfile(env.LLM_TOOL_PROFILE);
  const rawChain = (env.LLM_CHAIN || '').trim();
  const entries: LlmChainEntry[] = [];
  const seenIds = new Set<string>();

  const pushEntry = (
    provider: LlmProviderKind,
    model: string,
    explicitProfile?: ToolProfile
  ) => {
    const cleanModel = model.trim();
    if (!cleanModel) return;
    const toolProfile: ToolProfile =
      explicitProfile ?? globalProfile ?? (provider === 'ollama' ? 'core' : 'full');
    const id = formatChainEntryId(provider, cleanModel);
    const dedupeKey = `${id}@${toolProfile}`;
    if (seenIds.has(dedupeKey)) return;
    seenIds.add(dedupeKey);
    entries.push({ provider, model: cleanModel, toolProfile, id });
  };

  if (rawChain) {
    for (const rawToken of rawChain.split(',')) {
      let token = rawToken.trim();
      if (!token) continue;

      let explicitProfile: ToolProfile | undefined;
      const atIdx = token.lastIndexOf('@');
      if (atIdx !== -1) {
        const suffix = token.slice(atIdx + 1).trim();
        const parsedSuffix = parseToolProfile(suffix);
        if (!parsedSuffix) {
          warnFn(`[LLM] Skipping LLM_CHAIN entry with invalid profile suffix "@${scrubLlmSecrets(suffix)}".`);
          continue;
        }
        explicitProfile = parsedSuffix;
        token = token.slice(0, atIdx).trim();
      }
      if (!token) continue;

      const colonIdx = token.indexOf(':');
      if (colonIdx === -1) {
        pushEntry('gemini', token, explicitProfile);
        continue;
      }

      const prefix = token.slice(0, colonIdx).trim().toLowerCase();
      const model = token.slice(colonIdx + 1).trim();
      if (prefix !== 'gemini' && prefix !== 'openai' && prefix !== 'ollama') {
        warnFn(`[LLM] Skipping unsupported LLM_CHAIN provider prefix "${scrubLlmSecrets(prefix)}".`);
        continue;
      }
      if (!model) {
        warnFn(`[LLM] Skipping LLM_CHAIN entry with empty model name for provider "${prefix}".`);
        continue;
      }
      pushEntry(prefix, model, explicitProfile);
    }
    return entries;
  }

  // Backward-compatible default chain when LLM_CHAIN is blank/unset
  const primaryModel = (env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
  const fallbackRaw = env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.5-flash,gemini-3.1-flash-lite';
  if (primaryModel) {
    pushEntry('gemini', primaryModel);
  }
  for (const part of fallbackRaw.split(',')) {
    const trimmed = part.trim();
    if (trimmed) {
      pushEntry('gemini', trimmed);
    }
  }
  return entries;
}

export function filterRunnableLlmChain(
  entries: LlmChainEntry[],
  creds: { geminiApiKey?: string; openaiApiKey?: string }
): { runnable: LlmChainEntry[]; skipped: Array<{ entry: LlmChainEntry; reason: string }> } {
  const hasGemini = Boolean(creds.geminiApiKey && creds.geminiApiKey.trim().length > 0);
  const hasOpenai = Boolean(creds.openaiApiKey && creds.openaiApiKey.trim().length > 0);
  const runnable: LlmChainEntry[] = [];
  const skipped: Array<{ entry: LlmChainEntry; reason: string }> = [];

  for (const entry of entries) {
    if (entry.provider === 'gemini' && !hasGemini) {
      skipped.push({ entry, reason: 'GEMINI_API_KEY not configured' });
      continue;
    }
    if (entry.provider === 'openai' && !hasOpenai) {
      skipped.push({ entry, reason: 'OPENAI_API_KEY not configured' });
      continue;
    }
    runnable.push(entry);
  }

  return { runnable, skipped };
}

export function formatLlmChainLabel(entries: LlmChainEntry[]): string {
  if (entries.length === 0) return '(none)';
  return entries
    .map((e) => (e.toolProfile === 'core' ? `${e.id} (core)` : e.id))
    .join(' → ');
}

export function isRetryableLlmError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as { status?: number; code?: number | string; message?: string; retryable?: boolean };
  if (anyErr.retryable === true) return true;
  const status = typeof anyErr.status === 'number' ? anyErr.status : undefined;
  if (status && [429, 500, 502, 503, 504].includes(status)) {
    return true;
  }
  const msg = String(anyErr.message || '');
  const code = String(anyErr.code || '');
  if (/\b(429|500|502|503|504)\b/.test(msg)) return true;
  if (
    /overloaded|unavailable|timeout|timed out|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|socket hang up|fetch failed/i.test(
      `${msg} ${code}`
    )
  ) {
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

export interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type OpenAiContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'input_audio'; input_audio: { data: string; format: string } }
  | { type: 'file'; file: { filename: string; file_data: string } };

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | OpenAiContentPart[] | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
  name?: string;
}

function mimeToAudioFormat(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes('wav')) return 'wav';
  if (m.includes('ogg') || m.includes('opus')) return 'ogg';
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'mp4';
  if (m.includes('webm')) return 'webm';
  return 'mp3';
}

function serializeFunctionResponsePayload(response: unknown): string {
  if (response === undefined || response === null) return '';
  if (typeof response === 'string') return response;
  if (typeof response === 'object' && !Array.isArray(response)) {
    const rec = response as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 1 && keys[0] === 'result' && typeof rec.result === 'string') {
      return rec.result;
    }
  }
  try {
    return JSON.stringify(response);
  } catch {
    return String(response);
  }
}

export function translateContentsToOpenAiMessages(
  systemInstruction: string,
  contents: Content[]
): OpenAiChatMessage[] {
  const messages: OpenAiChatMessage[] = [];
  if (systemInstruction && systemInstruction.trim()) {
    messages.push({ role: 'system', content: systemInstruction });
  }

  let pendingCalls: Array<{ id: string; name: string }> = [];
  const usedCallIds = new Set<string>();

  const flushOrphanPendingCalls = () => {
    if (pendingCalls.length === 0) return;
    for (const pending of pendingCalls) {
      messages.push({
        role: 'tool',
        tool_call_id: pending.id,
        name: pending.name,
        content: '[tool execution skipped]',
      });
    }
    pendingCalls = [];
  };

  for (let turnIdx = 0; turnIdx < contents.length; turnIdx++) {
    const content = contents[turnIdx];
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    const role = content?.role === 'model' ? 'model' : 'user';

    if (role === 'model') {
      flushOrphanPendingCalls();
      const textChunks: string[] = [];
      const toolCalls: OpenAiToolCall[] = [];
      let callIdx = 0;

      for (const rawPart of parts) {
        if (!rawPart || typeof rawPart !== 'object') continue;
        const part = rawPart as Record<string, any>;
        // Strip internal Gemini reasoning/thought parts and never carry thoughtSignature
        if (part.thought === true) continue;

        if (typeof part.text === 'string' && part.text.length > 0) {
          textChunks.push(part.text);
        }
        if (part.functionCall && typeof part.functionCall === 'object') {
          const name = typeof part.functionCall.name === 'string' ? part.functionCall.name.trim() : '';
          if (!name) continue;
          const rawId = typeof part.functionCall.id === 'string' ? part.functionCall.id.trim() : '';
          let callId = rawId && !usedCallIds.has(rawId) ? rawId : `call_t${turnIdx}_c${callIdx}`;
          while (usedCallIds.has(callId)) {
            callIdx++;
            callId = `call_t${turnIdx}_c${callIdx}`;
          }
          usedCallIds.add(callId);
          callIdx++;

          let argsJson = '{}';
          try {
            argsJson = JSON.stringify(part.functionCall.args ?? {});
          } catch {
            argsJson = '{}';
          }
          toolCalls.push({
            id: callId,
            type: 'function',
            function: { name, arguments: argsJson },
          });
          pendingCalls.push({ id: callId, name });
        }
      }

      const combinedText = textChunks.join('');
      if (combinedText || toolCalls.length > 0) {
        const assistantMsg: OpenAiChatMessage = {
          role: 'assistant',
          content: combinedText || null,
        };
        if (toolCalls.length > 0) {
          assistantMsg.tool_calls = toolCalls;
        }
        messages.push(assistantMsg);
      }
      continue;
    }

    // User turn: handle functionResponse parts first, then any user text / inlineData parts
    const userContentParts: OpenAiContentPart[] = [];
    let hasInlineMedia = false;

    for (const rawPart of parts) {
      if (!rawPart || typeof rawPart !== 'object') continue;
      const part = rawPart as Record<string, any>;
      if (part.thought === true) continue;

      if (part.functionResponse && typeof part.functionResponse === 'object') {
        const frName =
          typeof part.functionResponse.name === 'string' ? part.functionResponse.name.trim() : '';
        const frId =
          typeof part.functionResponse.id === 'string' ? part.functionResponse.id.trim() : '';

        let matchIdx = -1;
        if (frId) {
          matchIdx = pendingCalls.findIndex((p) => p.id === frId);
        }
        if (matchIdx === -1 && frName) {
          matchIdx = pendingCalls.findIndex((p) => p.name === frName);
        }
        if (matchIdx !== -1) {
          const [matched] = pendingCalls.splice(matchIdx, 1);
          messages.push({
            role: 'tool',
            tool_call_id: matched.id,
            name: matched.name,
            content: serializeFunctionResponsePayload(part.functionResponse.response),
          });
        }
        continue;
      }

      if (typeof part.text === 'string' && part.text.length > 0) {
        userContentParts.push({ type: 'text', text: part.text });
      } else if (part.inlineData && typeof part.inlineData === 'object') {
        const mimeType = String(part.inlineData.mimeType || 'application/octet-stream').trim();
        const data = String(part.inlineData.data || '');
        if (!data) continue;
        hasInlineMedia = true;
        if (mimeType.toLowerCase().startsWith('image/')) {
          userContentParts.push({
            type: 'image_url',
            image_url: { url: `data:${mimeType};base64,${data}` },
          });
        } else if (mimeType.toLowerCase().startsWith('audio/')) {
          userContentParts.push({
            type: 'input_audio',
            input_audio: { data, format: mimeToAudioFormat(mimeType) },
          });
        } else {
          userContentParts.push({
            type: 'file',
            file: {
              filename: mimeType.toLowerCase() === 'application/pdf' ? 'document.pdf' : 'attachment',
              file_data: `data:${mimeType};base64,${data}`,
            },
          });
        }
      }
    }

    if (userContentParts.length > 0) {
      flushOrphanPendingCalls();
      if (!hasInlineMedia) {
        const text = userContentParts
          .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
          .map((p) => p.text)
          .join('\n');
        messages.push({ role: 'user', content: text });
      } else {
        messages.push({ role: 'user', content: userContentParts });
      }
    }
  }

  flushOrphanPendingCalls();
  return messages;
}

export function validateOpenAiBaseUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('OpenAI-compatible baseUrl must not be empty');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid OpenAI-compatible baseUrl');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported LLM baseUrl protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('LLM baseUrl must not contain embedded credentials');
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeSchemaTypes(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(normalizeSchemaTypes);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === 'type' && typeof v === 'string') {
      out[k] = v.toLowerCase();
    } else {
      out[k] = normalizeSchemaTypes(v);
    }
  }
  return out;
}

async function readResponseTextWithCap(res: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(res.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`LLM response exceeds maximum allowed size (${maxBytes} bytes)`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`LLM response exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    return buf.toString('utf8');
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`LLM response exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export interface OpenAiCompatibleClientOptions {
  provider: 'openai' | 'ollama';
  baseUrl: string;
  apiKey?: string;
  model: string;
  toolProfile?: ToolProfile;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetchFn?: typeof fetch;
}

export class OpenAiCompatibleLlmClient implements LlmClient {
  private readonly provider: 'openai' | 'ollama';
  private readonly endpointUrl: string;
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly toolProfile: ToolProfile;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: OpenAiCompatibleClientOptions) {
    this.provider = options.provider;
    const normalizedBase = validateOpenAiBaseUrl(options.baseUrl);
    this.endpointUrl = `${normalizedBase}/chat/completions`;
    this.apiKey = options.apiKey?.trim() || undefined;
    this.model = options.model.trim();
    if (!this.model) {
      throw new Error('OpenAI-compatible model name must not be empty');
    }
    this.toolProfile = options.toolProfile ?? (options.provider === 'ollama' ? 'core' : 'full');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_OPENAI_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_OPENAI_RESPONSE_BYTES;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
    const filteredDecls = filterFunctionDeclarationsForProfile(
      params.functionDeclarations,
      this.toolProfile
    );
    const messages = translateContentsToOpenAiMessages(params.systemInstruction, params.contents);
    const body: Record<string, unknown> = {
      model: this.model,
      messages,
    };

    if (filteredDecls.length > 0) {
      body.tools = filteredDecls.map((decl) => ({
        type: 'function',
        function: {
          name: decl.name,
          description: decl.description || '',
          parameters:
            decl.parametersJsonSchema ??
            normalizeSchemaTypes(decl.parameters) ?? {
              type: 'object',
              properties: {},
            },
        },
      }));
    } else if (params.responseMimeType === 'application/json') {
      body.response_format = { type: 'json_object' };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const secrets = [this.apiKey];
    let res: Response;
    try {
      res = await this.fetchFn(this.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err: any) {
      const safeMsg = scrubLlmSecrets(err?.message || String(err), secrets);
      const wrapped = new Error(`[${this.provider}] Request failed: ${safeMsg}`) as Error & {
        code?: string;
      };
      if (err?.code) wrapped.code = String(err.code);
      throw wrapped;
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const err = new Error(
        `[${this.provider}] Unexpected HTTP ${res.status} redirect rejected (preventing credential leak).`
      ) as Error & { status?: number; noFailover?: boolean };
      err.status = res.status;
      err.noFailover = true;
      throw err;
    }

    if (!res.ok) {
      let snippet = '';
      try {
        snippet = await readResponseTextWithCap(res, MAX_ERROR_SNIPPET_BYTES);
      } catch {
        // ignore truncated error body
      }
      const err = new Error(
        `[${this.provider}] HTTP ${res.status}: ${scrubLlmSecrets(snippet, secrets).slice(0, 300)}`
      ) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }

    const rawText = await readResponseTextWithCap(res, this.maxResponseBytes);
    let data: any;
    try {
      data = JSON.parse(rawText);
    } catch {
      const err = new Error(`[${this.provider}] Invalid JSON response payload`) as Error & {
        retryable?: boolean;
      };
      err.retryable = true;
      throw err;
    }

    const message = data?.choices?.[0]?.message;
    if (!message || typeof message !== 'object') {
      const err = new Error(`[${this.provider}] Response missing choices[0].message`) as Error & {
        retryable?: boolean;
      };
      err.retryable = true;
      throw err;
    }

    let text = '';
    if (typeof message.content === 'string') {
      text = message.content;
    } else if (Array.isArray(message.content)) {
      text = message.content
        .filter((p: any) => p && typeof p.text === 'string')
        .map((p: any) => p.text)
        .join('');
    }

    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const functionCalls: ToolCallRequest[] = [];
    const modelParts: Array<Record<string, any>> = [];
    if (text) {
      modelParts.push({ text });
    }

    for (let i = 0; i < rawCalls.length; i++) {
      const tc = rawCalls[i];
      const name = typeof tc?.function?.name === 'string' ? tc.function.name.trim() : '';
      if (!name) continue;
      const callId = typeof tc?.id === 'string' && tc.id.trim() ? tc.id.trim() : undefined;
      let parsedArgs: Record<string, any> = {};
      const rawArgs = tc?.function?.arguments;
      if (typeof rawArgs === 'string' && rawArgs.trim().length > 0) {
        try {
          const decoded = JSON.parse(rawArgs);
          if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
            throw new Error('arguments must be a JSON object');
          }
          parsedArgs = decoded;
        } catch (parseErr: any) {
          const err = new Error(
            `[${this.provider}] Malformed JSON arguments for tool "${name}": ${scrubLlmSecrets(
              parseErr?.message || String(parseErr),
              secrets
            )}`
          ) as Error & { retryable?: boolean };
          err.retryable = true;
          throw err;
        }
      } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        parsedArgs = rawArgs;
      }

      functionCalls.push({ id: callId, name, args: parsedArgs });
      const fcObj: Record<string, any> = { name, args: parsedArgs };
      if (callId) fcObj.id = callId;
      modelParts.push({ functionCall: fcObj });
    }

    const rawModelContent: Content = {
      role: 'model',
      parts: modelParts as any,
    };

    return {
      text,
      functionCalls,
      rawModelContent,
      modelUsed: formatChainEntryId(this.provider, this.model),
      toolProfileUsed: this.toolProfile,
    };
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

      const functionCalls: ToolCallRequest[] = (response.functionCalls || [])
        .map((fc) => ({
          id: fc.id,
          name: fc.name || '',
          args: (fc.args as Record<string, any>) || {},
        }))
        .filter((fc) => fc.name.length > 0);

      const text = extractGeminiResponseText(response, functionCalls.length > 0);

      // Preserve candidate.content verbatim so any Gemini 3.x thoughtSignature fields remain intact
      const rawModelContent: Content = response.candidates?.[0]?.content ?? {
        role: 'model',
        parts: text ? [{ text }] : [],
      };

      return { text, functionCalls, rawModelContent };
    },
  });
}

export interface MultiModelLlmClientOptions {
  chain: LlmChainEntry[];
  geminiApiKey?: string;
  openaiBaseUrl?: string;
  openaiApiKey?: string;
  ollamaBaseUrl?: string;
  ollamaApiKey?: string;
  retryDelayMs?: number;
  maxAttemptsPerModel?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetchFn?: typeof fetch;
  geminiCallerOverride?: SingleModelCaller;
}

export function createMultiModelLlmClient(options: MultiModelLlmClientOptions): LlmClient {
  if (!options.chain || options.chain.length === 0) {
    throw new Error('LLM_CHAIN must contain at least one runnable model entry');
  }

  const retryDelayMs = options.retryDelayMs ?? 750;
  const maxAttemptsPerModel = options.maxAttemptsPerModel ?? 2;
  const secrets = [options.geminiApiKey, options.openaiApiKey, options.ollamaApiKey];
  const openaiBaseUrl = options.openaiBaseUrl || 'https://api.openai.com/v1';
  const ollamaBaseUrl = options.ollamaBaseUrl || 'http://host.docker.internal:11434/v1';

  let geminiCaller: SingleModelCaller | undefined = options.geminiCallerOverride;
  if (!geminiCaller && options.chain.some((e) => e.provider === 'gemini')) {
    if (!options.geminiApiKey?.trim()) {
      throw new Error('GEMINI_API_KEY is required when LLM_CHAIN includes a gemini model');
    }
    const ai = new GoogleGenAI({ apiKey: options.geminiApiKey.trim() });
    geminiCaller = async (model, params) => {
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

      const functionCalls: ToolCallRequest[] = (response.functionCalls || [])
        .map((fc) => ({
          id: fc.id,
          name: fc.name || '',
          args: (fc.args as Record<string, any>) || {},
        }))
        .filter((fc) => fc.name.length > 0);

      const text = extractGeminiResponseText(response, functionCalls.length > 0);
      const rawModelContent: Content = response.candidates?.[0]?.content ?? {
        role: 'model',
        parts: text ? [{ text }] : [],
      };
      return { text, functionCalls, rawModelContent };
    };
  }

  const openAiClients = new Map<string, OpenAiCompatibleLlmClient>();
  for (const entry of options.chain) {
    if (entry.provider === 'openai' || entry.provider === 'ollama') {
      const key = `${entry.id}@${entry.toolProfile}`;
      openAiClients.set(
        key,
        new OpenAiCompatibleLlmClient({
          provider: entry.provider,
          baseUrl: entry.provider === 'openai' ? openaiBaseUrl : ollamaBaseUrl,
          apiKey: entry.provider === 'openai' ? options.openaiApiKey : options.ollamaApiKey,
          model: entry.model,
          toolProfile: entry.toolProfile,
          timeoutMs: options.timeoutMs,
          maxResponseBytes: options.maxResponseBytes,
          fetchFn: options.fetchFn,
        })
      );
    }
  }

  return {
    async generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
      let lastError: unknown;

      for (const entry of options.chain) {
        const filteredDecls = filterFunctionDeclarationsForProfile(
          params.functionDeclarations,
          entry.toolProfile
        );
        const scopedParams: LlmGenerateParams = {
          ...params,
          functionDeclarations: filteredDecls,
        };

        for (let attempt = 1; attempt <= maxAttemptsPerModel; attempt++) {
          try {
            if (entry.provider === 'gemini') {
              const res = await geminiCaller!(entry.model, scopedParams);
              return {
                ...res,
                modelUsed: entry.id,
                toolProfileUsed: entry.toolProfile,
              };
            }
            const client = openAiClients.get(`${entry.id}@${entry.toolProfile}`)!;
            const res = await client.generate(scopedParams);
            return {
              ...res,
              modelUsed: entry.id,
              toolProfileUsed: entry.toolProfile,
            };
          } catch (err: any) {
            const safeMsg = scrubLlmSecrets(err?.message || String(err), secrets);
            const safeErr = new Error(safeMsg) as Error & {
              status?: number;
              code?: string;
              retryable?: boolean;
              noFailover?: boolean;
            };
            if (typeof err?.status === 'number') safeErr.status = err.status;
            if (err?.code) safeErr.code = String(err.code);
            if (err?.retryable === true) safeErr.retryable = true;
            if (err?.noFailover === true) safeErr.noFailover = true;
            lastError = safeErr;

            if (safeErr.noFailover) {
              throw safeErr;
            }
            if (!isRetryableLlmError(safeErr)) {
              break;
            }
            if (attempt < maxAttemptsPerModel && retryDelayMs > 0) {
              await sleep(retryDelayMs);
            }
          }
        }
        console.warn(`[LLM] Failing over from model ${entry.id} (${entry.toolProfile}).`);
      }

      throw lastError instanceof Error
        ? lastError
        : new Error(`All configured LLM_CHAIN models failed: ${scrubLlmSecrets(String(lastError), secrets)}`);
    },
  };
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
