import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { CONTROL_PANEL_CSP } from './controlPanel';
import { createMultiModelLlmClient, parseLlmChain, scrubLlmSecrets } from './llm';
import { validateLlmBaseUrlForRuntime } from './runtimeSupervisor';
import {
  renderStarterGoalsMarkdown,
  runKairosSetup,
  type StarterGoalInput,
} from './setup';

export const SETUP_SESSION_COOKIE = 'kairos_setup_session';
export const MAX_SETUP_JSON_BYTES = 32 * 1024;
const SESSION_TTL_MS = 60 * 60_000;
const MAX_SESSIONS = 16;
const AUTH_RATE_WINDOW_MS = 60_000;
const AUTH_RATE_MAX_FAILURES = 5;
const MAX_OLLAMA_DISCOVERY_BYTES = 256 * 1024;
const BOT_TOKEN_FORMAT_RE = /^\d{5,15}:[A-Za-z0-9_-]{20,100}$/;

export type SetupAiProvider = 'gemini' | 'openai' | 'openrouter' | 'ollama';

export interface SetupAiInput {
  provider: SetupAiProvider;
  apiKey?: string;
  model?: string;
  openaiBaseUrl?: string;
  ollamaBaseUrl?: string;
}

export interface TelegramProbeResult {
  ok: boolean;
  botUsername?: string;
  botName?: string;
  message: string;
}

export interface AiProbeResult {
  ok: boolean;
  modelUsed?: string;
  message: string;
}

export interface SetupWizardCompleteResult {
  envPath: string;
  vaultHostPath: string;
  telegramEnabled: boolean;
  mcpAuthToken: string;
  botUsername?: string;
}

export interface SetupWizardServerOptions {
  projectDir: string;
  port?: number;
  bindHost?: string;
  nonce?: string;
  force?: boolean;
  inDocker?: boolean;
  onCompleted?: (result: SetupWizardCompleteResult) => void;
  probeTelegramFn?: (botToken: string) => Promise<TelegramProbeResult>;
  probeAiFn?: (input: SetupAiInput) => Promise<AiProbeResult>;
  discoverOllamaFn?: (ollamaBaseUrl: string) => Promise<string[]>;
  nowFn?: () => number;
}

interface WizardSession {
  id: string;
  csrfToken: string;
  expiresAt: number;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /[\s\\/@]/.test(trimmed)) return false;
  let hostname = trimmed;
  if (trimmed.startsWith('[')) {
    return false;
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0) {
    const portPart = trimmed.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portPart)) return false;
    const portNum = Number(portPart);
    if (portNum < 1 || portNum > 65535) return false;
    hostname = trimmed.slice(0, colonIdx);
  }
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

function isMatchingOrigin(originHeader: string | undefined, hostHeader: string | undefined): boolean {
  if (!originHeader) return true;
  if (!hostHeader) return false;
  try {
    const parsed = new URL(originHeader);
    return parsed.protocol === 'http:' && parsed.host.toLowerCase() === hostHeader.trim().toLowerCase();
  } catch {
    return false;
  }
}

function scrubText(text: string, secrets: Array<string | undefined>): string {
  return scrubLlmSecrets(String(text ?? ''), secrets);
}

function mapAiInputToChainConfig(input: SetupAiInput): {
  llmChain: string;
  geminiApiKey: string;
  openaiBaseUrl: string;
  openaiApiKey: string;
  ollamaBaseUrl: string;
} {
  const provider = String(input.provider || 'gemini').trim().toLowerCase() as SetupAiProvider;
  const apiKey = String(input.apiKey || '').trim();
  const model = String(input.model || '').trim();
  const openaiBaseUrl =
    String(input.openaiBaseUrl || 'https://api.openai.com/v1').trim() || 'https://api.openai.com/v1';
  const ollamaBaseUrl =
    String(input.ollamaBaseUrl || 'http://host.docker.internal:11434/v1').trim() ||
    'http://host.docker.internal:11434/v1';

  if (provider === 'gemini') {
    const chosen = model || 'gemini-3.5-flash-lite';
    return {
      llmChain: chosen,
      geminiApiKey: apiKey,
      openaiBaseUrl,
      openaiApiKey: '',
      ollamaBaseUrl,
    };
  }
  if (provider === 'openrouter') {
    const chosen = model || 'openai/gpt-4o-mini';
    return {
      llmChain: `openai:${chosen}`,
      geminiApiKey: '',
      openaiBaseUrl: 'https://openrouter.ai/api/v1',
      openaiApiKey: apiKey,
      ollamaBaseUrl,
    };
  }
  if (provider === 'openai') {
    const chosen = model || 'gpt-4o-mini';
    return {
      llmChain: `openai:${chosen}`,
      geminiApiKey: '',
      openaiBaseUrl,
      openaiApiKey: apiKey,
      ollamaBaseUrl,
    };
  }
  if (provider === 'ollama') {
    const chosen = model || 'qwen2.5:3b-instruct-q4_K_M';
    return {
      llmChain: `ollama:${chosen}@core`,
      geminiApiKey: '',
      openaiBaseUrl,
      openaiApiKey: '',
      ollamaBaseUrl,
    };
  }
  throw new Error('Please choose one of: Gemini, OpenAI, OpenRouter, or Local Ollama.');
}

async function defaultProbeTelegram(rawToken: string): Promise<TelegramProbeResult> {
  const token = String(rawToken || '').trim();
  if (!BOT_TOKEN_FORMAT_RE.test(token)) {
    return {
      ok: false,
      message:
        'That does not look like a Telegram Bot Token yet. Copy the full token from @BotFather (digits, colon, and letters).',
    };
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/getMe`, {
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => null)) as
      | { ok?: boolean; result?: { username?: string; first_name?: string } }
      | null;
    if (!res.ok || !data?.ok || !data.result) {
      return {
        ok: false,
        message: "Telegram didn't accept that Bot Token — please copy the whole token from @BotFather.",
      };
    }
    const username = String(data.result.username || '').trim();
    const botName = String(data.result.first_name || '').trim();
    const label = username ? `@${username}${botName ? ` (${botName})` : ''}` : botName || 'your bot';
    return {
      ok: true,
      botUsername: username || undefined,
      botName: botName || undefined,
      message: `Connected to ${label}!`,
    };
  } catch (err: any) {
    const detail = scrubText(err?.message || 'network error', [token]);
    return {
      ok: false,
      message: `Could not reach Telegram right now (${detail}). Check your internet connection and try again.`,
    };
  }
}

async function defaultProbeAi(input: SetupAiInput): Promise<AiProbeResult> {
  let mapped: ReturnType<typeof mapAiInputToChainConfig>;
  try {
    mapped = mapAiInputToChainConfig(input);
  } catch (err: any) {
    return { ok: false, message: err?.message || 'Invalid AI configuration.' };
  }
  if (input.provider !== 'ollama' && !String(input.apiKey || '').trim()) {
    return { ok: false, message: 'Please paste your API key first.' };
  }

  const secrets = [mapped.geminiApiKey, mapped.openaiApiKey, input.apiKey];
  try {
    validateLlmBaseUrlForRuntime(mapped.openaiBaseUrl, 'OPENAI_BASE_URL');
    validateLlmBaseUrlForRuntime(mapped.ollamaBaseUrl, 'OLLAMA_BASE_URL');
    const chain = parseLlmChain({ LLM_CHAIN: mapped.llmChain }, () => {});
    if (chain.length === 0) {
      return { ok: false, message: 'Could not parse the selected AI model.' };
    }
    const client = createMultiModelLlmClient({
      chain,
      geminiApiKey: mapped.geminiApiKey,
      openaiBaseUrl: mapped.openaiBaseUrl,
      openaiApiKey: mapped.openaiApiKey,
      ollamaBaseUrl: mapped.ollamaBaseUrl,
      ollamaApiKey: '',
      maxAttemptsPerModel: 1,
      retryDelayMs: 0,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        client.generate({
          systemInstruction: 'Reply with OK.',
          contents: [{ role: 'user', parts: [{ text: 'Say OK' }] }],
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('AI request timed out after 12 seconds')), 12_000);
          timer.unref?.();
        }),
      ]);
      return {
        ok: true,
        modelUsed: result.modelUsed,
        message: `AI responded (${result.modelUsed})! Ready to go.`,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (err: any) {
    const safe = scrubText(err?.message || String(err), secrets);
    return { ok: false, message: `AI test failed: ${safe}` };
  }
}

async function defaultDiscoverOllama(rawBaseUrl: string): Promise<string[]> {
  const normalized = validateLlmBaseUrlForRuntime(
    rawBaseUrl || 'http://host.docker.internal:11434/v1',
    'OLLAMA_BASE_URL'
  );
  const parsed = new URL(normalized);
  const tagsUrl = `${parsed.origin}/api/tags`;
  const res = await fetch(tagsUrl, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) {
    throw new Error(`Ollama returned HTTP ${res.status}`);
  }
  const reader = res.body?.getReader();
  if (!reader) return [];
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_OLLAMA_DISCOVERY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error('Ollama response exceeded size cap');
    }
    chunks.push(Buffer.from(value));
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
    models?: Array<{ name?: string; model?: string }>;
  };
  return (body.models || [])
    .map((m) => String(m.name || m.model || '').trim())
    .filter((n) => n.length > 0)
    .slice(0, 50);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.byteLength;
      if (bytes > MAX_SETUP_JSON_BYTES) {
        settled = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('Expected a JSON object'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function setSecurityHeaders(res: http.ServerResponse): void {
  res.setHeader('Content-Security-Policy', CONTROL_PANEL_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  setSecurityHeaders(res);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function sendText(res: http.ServerResponse, status: number, contentType: string, body: string): void {
  setSecurityHeaders(res);
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  res.end(body);
}

export const SETUP_WIZARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Set Up Kairos</title>
  <link rel="stylesheet" href="/setup.css">
  <script src="/setup.js" defer></script>
</head>
<body>
  <main class="wrap">
    <header class="hero">
      <div class="mark">K</div>
      <div>
        <h1>Welcome to Kairos</h1>
        <p class="sub">Guided 3-step setup — connect your AI, Telegram, and 2027 goals in about 5 minutes.</p>
      </div>
    </header>

    <div id="stepper" class="stepper hidden" aria-label="Setup steps">
      <div class="step-pill active" data-step-indicator="1">1. AI</div>
      <div class="step-pill" data-step-indicator="2">2. Telegram</div>
      <div class="step-pill" data-step-indicator="3">3. Vault &amp; Goals</div>
    </div>

    <section id="unlock-card" class="card hidden">
      <h2>Open Setup Wizard</h2>
      <p class="muted">Use the link printed in the launcher window, or paste your one-time setup code below.</p>
      <form id="unlock-form" class="stack">
        <label for="unlock-token">Setup Code</label>
        <input id="unlock-token" type="password" placeholder="Paste setup code" autocomplete="off" required>
        <button type="submit" class="btn btn-primary">Continue</button>
      </form>
      <div id="unlock-msg" class="notice hidden"></div>
    </section>

    <section id="exists-warning" class="notice notice-warn hidden">
      A configuration file (<code>.env</code>) already exists in this folder. Finishing without force mode will not overwrite your existing settings.
    </section>

    <section id="step-1" class="card hidden">
      <h2>Step 1 of 3 — Connect Your AI</h2>
      <p class="muted">Pick which AI should power Kairos. You can switch anytime later.</p>
      <div class="provider-grid" id="provider-grid">
        <button type="button" class="provider-card selected" data-provider="gemini">
          <strong>Google Gemini</strong>
          <span>Recommended — free starter API key</span>
        </button>
        <button type="button" class="provider-card" data-provider="openai">
          <strong>OpenAI</strong>
          <span>Uses your OpenAI API key</span>
        </button>
        <button type="button" class="provider-card" data-provider="openrouter">
          <strong>OpenRouter</strong>
          <span>One key for Claude, GPT &amp; more</span>
        </button>
        <button type="button" class="provider-card" data-provider="ollama">
          <strong>Local Ollama</strong>
          <span>100% offline on your computer</span>
        </button>
      </div>

      <div id="ai-guide-box" class="guide-box">
        <p id="ai-guide-text" class="small"></p>
        <a id="ai-guide-link" class="guide-link" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">Open Google AI Studio</a>
      </div>

      <div class="stack">
        <div id="ai-key-group" class="field">
          <label for="ai-api-key">API Key</label>
          <input id="ai-api-key" type="password" placeholder="Paste API key" autocomplete="off">
        </div>
        <div id="ai-ollama-group" class="field hidden">
          <label for="ollama-url">Ollama Address</label>
          <input id="ollama-url" type="text" value="http://host.docker.internal:11434/v1" autocomplete="off">
          <div class="row-actions">
            <button id="ollama-discover-btn" type="button" class="btn btn-secondary">Find Installed Models</button>
          </div>
          <select id="ollama-model-select" class="hidden"></select>
        </div>
        <div id="ai-model-group" class="field hidden">
          <label for="ai-model">Model Name</label>
          <input id="ai-model" type="text" placeholder="Model name" autocomplete="off">
        </div>
      </div>

      <div id="ai-msg" class="notice hidden"></div>
      <div class="nav-row">
        <button id="test-ai-btn" type="button" class="btn btn-secondary">Test AI Connection</button>
        <button id="to-step-2-btn" type="button" class="btn btn-primary">Next: Connect Telegram</button>
      </div>
    </section>

    <section id="step-2" class="card hidden">
      <h2>Step 2 of 3 — Connect Telegram</h2>
      <p class="muted">Chat with Kairos from your phone and get your evening 2027 goal check-in card.</p>

      <label class="check-row">
        <input id="skip-telegram" type="checkbox">
        <span>Skip Telegram for now (use Kairos in my browser only)</span>
      </label>

      <div id="telegram-fields" class="stack">
        <div class="guide-box">
          <strong>Part A — Create your private bot (1 min)</strong>
          <ol class="steps-list">
            <li>Open <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer">@BotFather</a> on Telegram and send <code>/newbot</code>.</li>
            <li>Give it any name (for example <em>My Kairos</em>) and copy the Bot Token it replies with.</li>
          </ol>
          <div class="field">
            <label for="tg-bot-token">Bot Token</label>
            <input id="tg-bot-token" type="password" placeholder="Paste token from @BotFather" autocomplete="off">
          </div>
          <div class="row-actions">
            <button id="test-tg-btn" type="button" class="btn btn-secondary">Verify Bot</button>
          </div>
          <div id="tg-msg" class="notice hidden"></div>
        </div>

        <div class="guide-box">
          <strong>Part B — Lock it to your account (30 sec)</strong>
          <ol class="steps-list">
            <li>Open <a href="https://t.me/userinfobot" target="_blank" rel="noopener noreferrer">@userinfobot</a> on Telegram and tap <strong>Start</strong>.</li>
            <li>Copy your numeric <strong>Id</strong> so nobody else can ever message your bot.</li>
          </ol>
          <div class="field">
            <label for="tg-user-id">Your Numeric Telegram ID</label>
            <input id="tg-user-id" type="text" inputmode="numeric" placeholder="For example: 123456789" autocomplete="off">
          </div>
        </div>
      </div>

      <div class="two-col">
        <div class="field">
          <label for="tz-input">Your Timezone</label>
          <input id="tz-input" type="text" value="Europe/Berlin" autocomplete="off">
        </div>
        <div class="field">
          <label for="checkin-time">Evening Check-In Time</label>
          <input id="checkin-time" type="text" value="21:00" placeholder="21:00 or off" autocomplete="off">
        </div>
      </div>

      <div id="step2-msg" class="notice hidden"></div>
      <div class="nav-row">
        <button id="back-to-1-btn" type="button" class="btn btn-secondary">Back</button>
        <button id="to-step-3-btn" type="button" class="btn btn-primary">Next: Vault &amp; Goals</button>
      </div>
    </section>

    <section id="step-3" class="card hidden">
      <h2>Step 3 of 3 — Your Vault &amp; 2027 Goals</h2>
      <p class="muted">Kairos saves everything in plain Markdown files that work directly with Obsidian.</p>

      <div class="guide-box stack">
        <strong>Where should your notes live?</strong>
        <label class="check-row">
          <input id="vault-mode-default" type="radio" name="vault-mode" value="default" checked>
          <span>Create a fresh vault folder (<code>./vault</code>) — Recommended</span>
        </label>
        <label class="check-row">
          <input id="vault-mode-existing" type="radio" name="vault-mode" value="existing">
          <span>Connect my existing Obsidian vault folder</span>
        </label>
        <div id="vault-existing-group" class="field hidden">
          <label for="vault-path-input">Folder Path on Your Computer</label>
          <input id="vault-path-input" type="text" placeholder="/Users/you/Documents/Obsidian" autocomplete="off">
          <div class="row-actions">
            <button id="check-vault-btn" type="button" class="btn btn-secondary">Check Folder</button>
          </div>
        </div>
        <div id="vault-msg" class="notice hidden"></div>
      </div>

      <div class="guide-box stack">
        <strong>Your 2027 New Year Goals</strong>
        <p class="small muted">Add up to 12 habits or goals. You can change them anytime later in Obsidian, Telegram, or the Web App.</p>
        <div class="field">
          <label for="vision-input">My 2027 Focus (optional 1-line theme)</label>
          <input id="vision-input" type="text" placeholder="Build steady focus, energy, and craft." autocomplete="off">
        </div>
        <div id="goals-list" class="goals-list"></div>
        <div class="row-actions">
          <button id="add-goal-btn" type="button" class="btn btn-secondary">+ Add Goal</button>
        </div>
      </div>

      <div id="step3-msg" class="notice hidden"></div>
      <div class="nav-row">
        <button id="back-to-2-btn" type="button" class="btn btn-secondary">Back</button>
        <button id="finish-btn" type="button" class="btn btn-primary">Finish &amp; Start Kairos</button>
      </div>
    </section>

    <section id="step-done" class="card hidden">
      <h2 id="done-heading">Starting Kairos...</h2>
      <p id="done-status" class="muted">Saving your settings and starting the container. This usually takes a few seconds.</p>

      <div id="done-actions" class="stack hidden">
        <div id="done-tg-box" class="guide-box">
          <strong>1. Open Telegram</strong>
          <ul class="steps-list">
            <li>Tap <strong>Start</strong> in your new bot chat.</li>
            <li>Send <code>/checkin</code> to try your 2027 daily checklist.</li>
          </ul>
          <a id="done-tg-link" class="btn btn-primary" href="https://telegram.org" target="_blank" rel="noopener noreferrer">Open Telegram Bot</a>
        </div>

        <div class="guide-box">
          <strong>2. Open the Kairos Web App</strong>
          <p class="small muted">Manage goals, chat, drop files, and switch AI models from your browser.</p>
          <button id="open-app-btn" type="button" class="btn btn-primary">Open Kairos Web App</button>
        </div>

        <div class="guide-box">
          <strong>3. Save Your Local Web Password</strong>
          <p class="small muted">You will only need this if you sign out or open Kairos in another browser.</p>
          <div class="copy-row">
            <input id="done-password" type="text" readonly>
            <button id="copy-password-btn" type="button" class="btn btn-secondary">Copy Password</button>
          </div>
          <div id="copy-msg" class="small muted hidden">Copied!</div>
        </div>
      </div>
    </section>
  </main>
</body>
</html>
`;

export const SETUP_WIZARD_CSS = `
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: #f3f6fb;
  color: #162033;
  line-height: 1.5;
}
.wrap {
  max-width: 720px;
  margin: 0 auto;
  padding: 28px 18px 48px;
}
.hero {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 18px;
}
.mark {
  width: 44px;
  height: 44px;
  border-radius: 12px;
  background: #0f5fdc;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 800;
  font-size: 22px;
  flex-shrink: 0;
}
h1 { margin: 0; font-size: 24px; }
h2 { margin: 0 0 6px; font-size: 19px; }
.sub { margin: 2px 0 0; color: #52617a; font-size: 14px; }
.muted { color: #52617a; font-size: 14px; margin: 0 0 12px; }
.small { font-size: 13px; margin: 0; }
.hidden { display: none !important; }
.stepper {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
  margin-bottom: 14px;
}
.step-pill {
  background: #e5ecf7;
  color: #465875;
  text-align: center;
  padding: 8px 10px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
}
.step-pill.active { background: #0f5fdc; color: #fff; }
.step-pill.done { background: #d6f3e4; color: #125c39; }
.card {
  background: #fff;
  border: 1px solid #d9e2f0;
  border-radius: 14px;
  padding: 20px;
  box-shadow: 0 4px 16px rgba(15, 42, 84, 0.05);
}
.stack { display: flex; flex-direction: column; gap: 12px; }
.field { display: flex; flex-direction: column; gap: 5px; }
label { font-size: 13px; font-weight: 600; color: #24334d; }
input[type="text"], input[type="password"], select {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid #c5d1e3;
  border-radius: 9px;
  font-size: 14px;
  background: #fff;
  color: #162033;
}
input:focus, select:focus {
  outline: 2px solid #9ec2ff;
  border-color: #0f5fdc;
}
.provider-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 10px;
  margin-bottom: 12px;
}
.provider-card {
  text-align: left;
  padding: 12px;
  border-radius: 10px;
  border: 2px solid #d9e2f0;
  background: #f9fbff;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.provider-card strong { font-size: 14px; color: #162033; }
.provider-card span { font-size: 12px; color: #52617a; }
.provider-card.selected { border-color: #0f5fdc; background: #eef4ff; }
.guide-box {
  background: #f6f9fe;
  border: 1px solid #e0e8f5;
  border-radius: 10px;
  padding: 12px 14px;
  margin-bottom: 12px;
}
.guide-link {
  display: inline-block;
  margin-top: 6px;
  color: #0f5fdc;
  font-weight: 600;
  font-size: 13px;
  text-decoration: none;
}
.guide-link:hover { text-decoration: underline; }
.steps-list { margin: 6px 0 8px 18px; padding: 0; font-size: 13px; color: #2b3c57; }
.steps-list li { margin-bottom: 4px; }
.check-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 500;
  margin-bottom: 10px;
  cursor: pointer;
}
.two-col {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin-top: 4px;
}
.goals-list { display: flex; flex-direction: column; gap: 10px; }
.goal-row {
  display: grid;
  grid-template-columns: 1.5fr 1fr 1.2fr auto;
  gap: 8px;
  align-items: center;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 10px 15px;
  border-radius: 9px;
  border: 1px solid transparent;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
}
.btn:disabled { opacity: 0.6; cursor: not-allowed; }
.btn-primary { background: #0f5fdc; color: #fff; }
.btn-primary:hover { background: #0b4db8; }
.btn-secondary { background: #eef3fa; color: #1f3352; border-color: #cbd7e8; }
.btn-secondary:hover { background: #e1eaf6; }
.btn-xs { padding: 7px 10px; font-size: 12px; }
.nav-row {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  margin-top: 16px;
}
.row-actions { display: flex; gap: 8px; margin-top: 6px; }
.copy-row { display: flex; gap: 8px; margin-top: 6px; }
.notice {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 9px;
  font-size: 13px;
  background: #eef4ff;
  color: #163a70;
  border: 1px solid #c5dafc;
}
.notice-ok { background: #e8f8ef; color: #125c39; border-color: #b4e6cb; }
.notice-err { background: #fdeeee; color: #8c1d1d; border-color: #f3c1c1; }
.notice-warn { background: #fff7e6; color: #7a4b00; border-color: #f4d69c; margin-bottom: 12px; }
code {
  background: #e9eff8;
  padding: 1px 5px;
  border-radius: 5px;
  font-size: 12.5px;
}
@media (max-width: 640px) {
  .provider-grid, .two-col, .goal-row { grid-template-columns: 1fr; }
}
`;

export const SETUP_WIZARD_JS = `(function () {
  var state = {
    csrfToken: '',
    provider: 'gemini',
    botUsername: '',
    mcpAuthToken: '',
    skipTelegram: false,
    goals: [
      { title: 'Exercise or brisk walk', cadence: '3/week', mvd: '15m walk' },
      { title: 'Focused deep work block', cadence: '4/week', mvd: '25m focus sprint' },
      { title: 'Read or learn something new', cadence: 'daily', mvd: '10 pages' }
    ]
  };

  var PROVIDERS = {
    gemini: {
      text: '1. Sign in to Google AI Studio, click "Create API key", and paste it below.',
      link: 'https://aistudio.google.com/apikey',
      linkLabel: 'Open Google AI Studio',
      defaultModel: 'gemini-3.5-flash-lite',
      showKey: true,
      showOllama: false,
      showModel: false
    },
    openai: {
      text: '1. Create an API key in your OpenAI dashboard and paste it below.',
      link: 'https://platform.openai.com/api-keys',
      linkLabel: 'Open OpenAI API Keys',
      defaultModel: 'gpt-4o-mini',
      showKey: true,
      showOllama: false,
      showModel: true
    },
    openrouter: {
      text: '1. Create an OpenRouter key to access Claude, GPT, Gemini, and more with one key.',
      link: 'https://openrouter.ai/keys',
      linkLabel: 'Open OpenRouter Keys',
      defaultModel: 'openai/gpt-4o-mini',
      showKey: true,
      showOllama: false,
      showModel: true
    },
    ollama: {
      text: '1. Make sure Ollama is running on your computer, then pick an installed model below.',
      link: 'https://ollama.com/download',
      linkLabel: 'Download Ollama',
      defaultModel: 'qwen2.5:3b-instruct-q4_K_M',
      showKey: false,
      showOllama: true,
      showModel: true
    }
  };

  function byId(id) { return document.getElementById(id); }

  function show(id, visible) {
    var el = byId(id);
    if (!el) return;
    if (visible) el.classList.remove('hidden');
    else el.classList.add('hidden');
  }

  function setNotice(id, text, kind) {
    var el = byId(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'notice';
    if (kind === 'ok') el.classList.add('notice-ok');
    else if (kind === 'err') el.classList.add('notice-err');
    else if (kind === 'warn') el.classList.add('notice-warn');
    if (!text) el.classList.add('hidden');
  }

  function apiPost(url, payload) {
    return fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kairos-Csrf': state.csrfToken
      },
      body: JSON.stringify(payload || {})
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data };
      });
    });
  }

  function setStep(step) {
    show('step-1', step === 1);
    show('step-2', step === 2);
    show('step-3', step === 3);
    show('step-done', step === 4);
    show('stepper', step >= 1 && step <= 3);
    var pills = document.querySelectorAll('[data-step-indicator]');
    for (var i = 0; i < pills.length; i++) {
      var n = Number(pills[i].getAttribute('data-step-indicator'));
      pills[i].classList.remove('active');
      pills[i].classList.remove('done');
      if (n === step) pills[i].classList.add('active');
      else if (n < step) pills[i].classList.add('done');
    }
  }

  function updateProviderUi() {
    var info = PROVIDERS[state.provider] || PROVIDERS.gemini;
    var cards = document.querySelectorAll('.provider-card');
    for (var i = 0; i < cards.length; i++) {
      var p = cards[i].getAttribute('data-provider');
      if (p === state.provider) cards[i].classList.add('selected');
      else cards[i].classList.remove('selected');
    }
    byId('ai-guide-text').textContent = info.text;
    var link = byId('ai-guide-link');
    link.setAttribute('href', info.link);
    link.textContent = info.linkLabel;
    show('ai-key-group', info.showKey);
    show('ai-ollama-group', info.showOllama);
    show('ai-model-group', info.showModel);
    byId('ai-model').value = info.defaultModel;
    setNotice('ai-msg', '', '');
  }

  function renderGoals() {
    var container = byId('goals-list');
    while (container.firstChild) container.removeChild(container.firstChild);
    var cadences = [
      ['daily', 'Every day'],
      ['weekdays', 'Weekdays'],
      ['4/week', '4x / week'],
      ['3/week', '3x / week'],
      ['2/week', '2x / week'],
      ['weekly', 'Weekly']
    ];
    state.goals.forEach(function (goal, idx) {
      var row = document.createElement('div');
      row.className = 'goal-row';

      var titleInput = document.createElement('input');
      titleInput.type = 'text';
      titleInput.placeholder = 'Goal title';
      titleInput.value = goal.title || '';
      titleInput.addEventListener('input', function () {
        state.goals[idx].title = titleInput.value;
      });

      var sel = document.createElement('select');
      cadences.forEach(function (pair) {
        var opt = document.createElement('option');
        opt.value = pair[0];
        opt.textContent = pair[1];
        if (pair[0] === goal.cadence) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener('change', function () {
        state.goals[idx].cadence = sel.value;
      });

      var mvdInput = document.createElement('input');
      mvdInput.type = 'text';
      mvdInput.placeholder = '5-min busy-day version';
      mvdInput.value = goal.mvd || '';
      mvdInput.addEventListener('input', function () {
        state.goals[idx].mvd = mvdInput.value;
      });

      var rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'btn btn-secondary btn-xs';
      rm.textContent = 'Remove';
      rm.addEventListener('click', function () {
        state.goals.splice(idx, 1);
        renderGoals();
      });

      row.appendChild(titleInput);
      row.appendChild(sel);
      row.appendChild(mvdInput);
      row.appendChild(rm);
      container.appendChild(row);
    });
  }

  function pollForLiveApp() {
    var attempts = 0;
    var maxAttempts = 30;
    var doneReady = false;

    function finishReady(loggedIn) {
      if (doneReady) return;
      doneReady = true;
      byId('done-heading').textContent = 'Kairos is ready!';
      byId('done-status').textContent = loggedIn
        ? 'Your AI, vault, and 2027 goals are live and your browser is already signed in.'
        : 'Your settings are saved. If the container is still starting, wait a few seconds and click Open Kairos Web App.';
      show('done-actions', true);
      show('done-tg-box', !state.skipTelegram);
      if (state.botUsername) {
        byId('done-tg-link').setAttribute('href', 'https://t.me/' + state.botUsername);
      }
      byId('done-password').value = state.mcpAuthToken;
    }

    function tick() {
      attempts++;
      fetch('/api/control/session', { method: 'GET' })
        .then(function (res) {
          if (!res.ok) throw new Error('not ready');
          return res.json();
        })
        .then(function (data) {
          if (data && data.authenticated) {
            finishReady(true);
            return;
          }
          if (data && state.mcpAuthToken) {
            return fetch('/api/control/login', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token: state.mcpAuthToken })
            }).then(function (loginRes) {
              finishReady(loginRes.ok);
            });
          }
          finishReady(false);
        })
        .catch(function () {
          if (attempts >= maxAttempts) {
            finishReady(false);
            return;
          }
          setTimeout(tick, 1500);
        });
    }

    setTimeout(tick, 1500);
  }

  function init() {
    try {
      var detectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (detectedTz) byId('tz-input').value = detectedTz;
    } catch (e) {}

    var cards = document.querySelectorAll('.provider-card');
    for (var i = 0; i < cards.length; i++) {
      cards[i].addEventListener('click', function () {
        state.provider = this.getAttribute('data-provider') || 'gemini';
        updateProviderUi();
      });
    }

    byId('unlock-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var tok = byId('unlock-token').value.trim();
      apiPost('/api/setup/unlock', { token: tok }).then(function (r) {
        if (r.ok && r.data && r.data.authenticated) {
          state.csrfToken = r.data.csrfToken || '';
          show('unlock-card', false);
          setStep(1);
        } else {
          setNotice('unlock-msg', (r.data && r.data.error) || 'Invalid setup code.', 'err');
        }
      });
    });

    byId('ollama-discover-btn').addEventListener('click', function () {
      var btn = byId('ollama-discover-btn');
      btn.disabled = true;
      apiPost('/api/setup/discover-ollama', {
        ollamaBaseUrl: byId('ollama-url').value.trim()
      }).then(function (r) {
        btn.disabled = false;
        if (!r.ok || !r.data.models || r.data.models.length === 0) {
          setNotice('ai-msg', (r.data && r.data.error) || 'No Ollama models found yet.', 'warn');
          return;
        }
        var sel = byId('ollama-model-select');
        while (sel.firstChild) sel.removeChild(sel.firstChild);
        r.data.models.forEach(function (name) {
          var opt = document.createElement('option');
          opt.value = name;
          opt.textContent = name;
          sel.appendChild(opt);
        });
        show('ollama-model-select', true);
        byId('ai-model').value = r.data.models[0];
        setNotice('ai-msg', 'Found ' + r.data.models.length + ' local model(s).', 'ok');
      }).catch(function () {
        btn.disabled = false;
        setNotice('ai-msg', 'Could not reach Ollama.', 'err');
      });
    });

    byId('ollama-model-select').addEventListener('change', function () {
      byId('ai-model').value = this.value;
    });

    byId('test-ai-btn').addEventListener('click', function () {
      var btn = byId('test-ai-btn');
      btn.disabled = true;
      setNotice('ai-msg', 'Testing AI connection...', '');
      apiPost('/api/setup/test-ai', {
        provider: state.provider,
        apiKey: byId('ai-api-key').value.trim(),
        model: byId('ai-model').value.trim(),
        ollamaBaseUrl: byId('ollama-url').value.trim()
      }).then(function (r) {
        btn.disabled = false;
        if (r.data && r.data.ok) {
          setNotice('ai-msg', r.data.message || 'AI works!', 'ok');
        } else {
          setNotice('ai-msg', (r.data && r.data.message) || (r.data && r.data.error) || 'AI test failed.', 'err');
        }
      }).catch(function () {
        btn.disabled = false;
        setNotice('ai-msg', 'Network error while testing AI.', 'err');
      });
    });

    byId('to-step-2-btn').addEventListener('click', function () {
      if (state.provider !== 'ollama' && !byId('ai-api-key').value.trim()) {
        setNotice('ai-msg', 'Please paste your API key before continuing.', 'warn');
        return;
      }
      setNotice('ai-msg', '', '');
      setStep(2);
    });

    byId('skip-telegram').addEventListener('change', function () {
      state.skipTelegram = this.checked;
      show('telegram-fields', !state.skipTelegram);
      setNotice('step2-msg', '', '');
    });

    byId('test-tg-btn').addEventListener('click', function () {
      var btn = byId('test-tg-btn');
      btn.disabled = true;
      setNotice('tg-msg', 'Checking token with Telegram...', '');
      apiPost('/api/setup/test-telegram', {
        botToken: byId('tg-bot-token').value.trim()
      }).then(function (r) {
        btn.disabled = false;
        if (r.data && r.data.ok) {
          state.botUsername = r.data.botUsername || '';
          setNotice('tg-msg', r.data.message || 'Bot verified!', 'ok');
        } else {
          setNotice('tg-msg', (r.data && r.data.message) || 'Could not verify bot token.', 'err');
        }
      }).catch(function () {
        btn.disabled = false;
        setNotice('tg-msg', 'Could not reach Telegram right now.', 'err');
      });
    });

    byId('back-to-1-btn').addEventListener('click', function () { setStep(1); });

    byId('to-step-3-btn').addEventListener('click', function () {
      if (!state.skipTelegram) {
        if (!byId('tg-bot-token').value.trim()) {
          setNotice('step2-msg', 'Paste your Bot Token from @BotFather, or check "Skip Telegram for now".', 'warn');
          return;
        }
        var uid = byId('tg-user-id').value.trim();
        if (!/^\\d+(,\\s*\\d+)*$/.test(uid)) {
          setNotice('step2-msg', 'Paste your numeric Telegram ID from @userinfobot so only you can message your bot, or check "Skip Telegram for now".', 'warn');
          return;
        }
      }
      setNotice('step2-msg', '', '');
      setStep(3);
    });

    function syncVaultMode() {
      var isExisting = byId('vault-mode-existing').checked;
      show('vault-existing-group', isExisting);
      setNotice('vault-msg', '', '');
    }
    byId('vault-mode-default').addEventListener('change', syncVaultMode);
    byId('vault-mode-existing').addEventListener('change', syncVaultMode);

    byId('check-vault-btn').addEventListener('click', function () {
      apiPost('/api/setup/check-vault', {
        vaultMode: byId('vault-mode-existing').checked ? 'existing' : 'default',
        vaultPath: byId('vault-path-input').value.trim()
      }).then(function (r) {
        if (r.data && r.data.ok) {
          setNotice('vault-msg', r.data.summary || 'Folder looks good!', 'ok');
        } else {
          setNotice('vault-msg', (r.data && r.data.error) || 'Please check that folder path.', 'warn');
        }
      });
    });

    byId('add-goal-btn').addEventListener('click', function () {
      if (state.goals.length >= 12) {
        setNotice('step3-msg', 'You can add up to 12 starter goals here (more anytime in Obsidian).', 'warn');
        return;
      }
      state.goals.push({ title: '', cadence: '3/week', mvd: '' });
      renderGoals();
    });

    byId('back-to-2-btn').addEventListener('click', function () { setStep(2); });

    byId('finish-btn').addEventListener('click', function () {
      var btn = byId('finish-btn');
      btn.disabled = true;
      setNotice('step3-msg', 'Saving your Kairos setup...', '');
      var vaultMode = byId('vault-mode-existing').checked ? 'existing' : 'default';
      apiPost('/api/setup/complete', {
        provider: state.provider,
        apiKey: byId('ai-api-key').value.trim(),
        model: byId('ai-model').value.trim(),
        ollamaBaseUrl: byId('ollama-url').value.trim(),
        skipTelegram: state.skipTelegram,
        telegramBotToken: byId('tg-bot-token').value.trim(),
        allowedTelegramUserIds: byId('tg-user-id').value.trim(),
        timezone: byId('tz-input').value.trim(),
        eveningCheckinTime: byId('checkin-time').value.trim() || '21:00',
        vaultMode: vaultMode,
        vaultPath: vaultMode === 'existing' ? byId('vault-path-input').value.trim() : './vault',
        vision: byId('vision-input').value.trim(),
        goals: state.goals
      }).then(function (r) {
        btn.disabled = false;
        if (!r.ok || !r.data || !r.data.ok) {
          setNotice('step3-msg', (r.data && r.data.error) || 'Could not finish setup.', 'err');
          return;
        }
        state.mcpAuthToken = r.data.mcpAuthToken || '';
        setStep(4);
        pollForLiveApp();
      }).catch(function () {
        btn.disabled = false;
        setNotice('step3-msg', 'Could not save settings. Please try again.', 'err');
      });
    });

    byId('open-app-btn').addEventListener('click', function () {
      window.location.href = '/';
    });

    byId('copy-password-btn').addEventListener('click', function () {
      var pw = byId('done-password').value;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(pw).then(function () {
          show('copy-msg', true);
        }).catch(function () {});
      }
    });

    updateProviderUi();
    renderGoals();

    fetch('/api/setup/session', { method: 'GET' })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data && data.envExists) show('exists-warning', true);
        if (data && data.authenticated) {
          state.csrfToken = data.csrfToken || '';
          setStep(1);
        } else {
          show('unlock-card', true);
        }
      })
      .catch(function () {
        show('unlock-card', true);
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
`;

export function createSetupWizardServer(opts: SetupWizardServerOptions): {
  server: http.Server;
  nonce: string;
  getPort: () => number;
  close: () => Promise<void>;
} {
  const bindHost = opts.bindHost ?? '127.0.0.1';
  if (bindHost !== '127.0.0.1') {
    throw new Error('Setup wizard must bind exclusively to 127.0.0.1');
  }
  const port = opts.port ?? 8787;
  const rawNonce = (opts.nonce ?? process.env.KAIROS_SETUP_NONCE ?? '').trim();
  const nonce = rawNonce || crypto.randomBytes(24).toString('hex');
  if (nonce.length < 24) {
    throw new Error('Setup wizard nonce must be at least 24 characters');
  }
  const inDocker = Boolean(opts.inDocker);
  const nowFn = opts.nowFn ?? (() => Date.now());
  const probeTelegramFn = opts.probeTelegramFn ?? defaultProbeTelegram;
  const probeAiFn = opts.probeAiFn ?? defaultProbeAi;
  const discoverOllamaFn = opts.discoverOllamaFn ?? defaultDiscoverOllama;

  const sessions = new Map<string, WizardSession>();
  const authFailures = new Map<string, number[]>();

  const pruneSessions = () => {
    const now = nowFn();
    for (const [id, sess] of sessions) {
      if (sess.expiresAt <= now) sessions.delete(id);
    }
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
  };

  const createSession = (): WizardSession => {
    pruneSessions();
    const sess: WizardSession = {
      id: crypto.randomBytes(24).toString('hex'),
      csrfToken: crypto.randomBytes(24).toString('hex'),
      expiresAt: nowFn() + SESSION_TTL_MS,
    };
    sessions.set(sess.id, sess);
    return sess;
  };

  const getSession = (req: http.IncomingMessage): WizardSession | null => {
    pruneSessions();
    const cookies = parseCookies(req.headers.cookie);
    const id = cookies[SETUP_SESSION_COOKIE];
    if (!id) return null;
    const sess = sessions.get(id);
    if (!sess || sess.expiresAt <= nowFn()) {
      sessions.delete(id);
      return null;
    }
    return sess;
  };

  const recordFailure = (clientKey: string): boolean => {
    const now = nowFn();
    const list = (authFailures.get(clientKey) || []).filter((t) => now - t < AUTH_RATE_WINDOW_MS);
    list.push(now);
    authFailures.set(clientKey, list);
    return list.length >= AUTH_RATE_MAX_FAILURES;
  };

  const isRateLimited = (clientKey: string): boolean => {
    const now = nowFn();
    const list = (authFailures.get(clientKey) || []).filter((t) => now - t < AUTH_RATE_WINDOW_MS);
    authFailures.set(clientKey, list);
    return list.length >= AUTH_RATE_MAX_FAILURES;
  };

  const server = http.createServer(async (req, res) => {
    setSecurityHeaders(res);
    if (!isAllowedLoopbackHost(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden Host header (loopback only)' });
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/favicon.ico') {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (method === 'GET' && pathname === '/setup.css') {
      sendText(res, 200, 'text/css; charset=utf-8', SETUP_WIZARD_CSS);
      return;
    }
    if (method === 'GET' && pathname === '/setup.js') {
      sendText(res, 200, 'application/javascript; charset=utf-8', SETUP_WIZARD_JS);
      return;
    }
    if (method === 'GET' && pathname === '/') {
      const candidate = url.searchParams.get('token');
      if (candidate) {
        if (timingSafeStringEqual(candidate.trim(), nonce)) {
          const sess = createSession();
          res.statusCode = 302;
          res.setHeader(
            'Set-Cookie',
            `${SETUP_SESSION_COOKIE}=${sess.id}; HttpOnly; SameSite=Strict; Path=/`
          );
          res.setHeader('Location', '/');
          res.end();
          return;
        }
      }
      sendText(res, 200, 'text/html; charset=utf-8', SETUP_WIZARD_HTML);
      return;
    }

    if (pathname.startsWith('/api/setup/')) {
      if (method === 'POST') {
        if (req.headers['sec-fetch-site'] === 'cross-site') {
          sendJson(res, 403, { error: 'Cross-site requests are blocked' });
          return;
        }
        if (!isMatchingOrigin(req.headers.origin, req.headers.host)) {
          sendJson(res, 403, { error: 'Origin mismatch' });
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/setup/session') {
        const sess = getSession(req);
        const envExists = fs.existsSync(path.join(opts.projectDir, '.env'));
        sendJson(res, 200, {
          authenticated: Boolean(sess),
          csrfToken: sess?.csrfToken,
          envExists,
          inDocker,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/setup/unlock') {
        const clientKey = req.socket.remoteAddress || 'local';
        if (isRateLimited(clientKey)) {
          sendJson(res, 429, { error: 'Too many failed attempts. Please wait a minute and try again.' });
          return;
        }
        let body: Record<string, any>;
        try {
          body = await readJsonBody(req);
        } catch (err: any) {
          sendJson(res, err?.statusCode || 400, { error: err?.message || 'Bad request' });
          return;
        }
        const candidate = String(body.token || '').trim();
        if (!candidate || !timingSafeStringEqual(candidate, nonce)) {
          const limited = recordFailure(clientKey);
          sendJson(res, limited ? 429 : 401, {
            error: limited
              ? 'Too many failed attempts. Please wait a minute and try again.'
              : 'Invalid setup code.',
          });
          return;
        }
        authFailures.delete(clientKey);
        const sess = createSession();
        res.setHeader(
          'Set-Cookie',
          `${SETUP_SESSION_COOKIE}=${sess.id}; HttpOnly; SameSite=Strict; Path=/`
        );
        sendJson(res, 200, { authenticated: true, csrfToken: sess.csrfToken });
        return;
      }

      // Every remaining /api/setup/* POST requires valid cookie session + CSRF header
      const sess = getSession(req);
      if (!sess) {
        sendJson(res, 401, { error: 'Setup session locked — open the launcher link again.' });
        return;
      }
      if (method === 'POST') {
        const csrfHeader = String(req.headers['x-kairos-csrf'] || '');
        if (!csrfHeader || !timingSafeStringEqual(csrfHeader, sess.csrfToken)) {
          sendJson(res, 403, { error: 'Missing or invalid CSRF token.' });
          return;
        }
      }

      let body: Record<string, any>;
      try {
        body = await readJsonBody(req);
      } catch (err: any) {
        sendJson(res, err?.statusCode || 400, { error: err?.message || 'Bad request' });
        return;
      }

      if (method === 'POST' && pathname === '/api/setup/test-telegram') {
        const result = await probeTelegramFn(String(body.botToken || ''));
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/setup/test-ai') {
        const result = await probeAiFn({
          provider: String(body.provider || 'gemini') as SetupAiProvider,
          apiKey: body.apiKey !== undefined ? String(body.apiKey) : undefined,
          model: body.model !== undefined ? String(body.model) : undefined,
          openaiBaseUrl: body.openaiBaseUrl !== undefined ? String(body.openaiBaseUrl) : undefined,
          ollamaBaseUrl: body.ollamaBaseUrl !== undefined ? String(body.ollamaBaseUrl) : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/setup/discover-ollama') {
        try {
          const models = await discoverOllamaFn(
            String(body.ollamaBaseUrl || 'http://host.docker.internal:11434/v1')
          );
          sendJson(res, 200, { ok: true, models });
        } catch (err: any) {
          sendJson(res, 200, {
            ok: false,
            models: [],
            error: scrubText(err?.message || 'Could not reach Ollama', []),
          });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/setup/check-vault') {
        const mode = String(body.vaultMode || 'default');
        if (mode !== 'existing') {
          sendJson(res, 200, {
            ok: true,
            summary: 'Kairos will create a fresh vault in ./vault (Obsidian-ready).',
          });
          return;
        }
        const rawPath = String(body.vaultPath || '').trim();
        if (!rawPath || /[\x00-\x1f\x7f']/.test(rawPath)) {
          sendJson(res, 200, { ok: false, error: 'Please paste a valid folder path.' });
          return;
        }
        if (inDocker) {
          sendJson(res, 200, {
            ok: true,
            summary: 'Path saved — Kairos will connect this folder on your computer when starting.',
          });
          return;
        }
        const resolved = path.isAbsolute(rawPath)
          ? rawPath
          : path.resolve(opts.projectDir, rawPath);
        try {
          const st = fs.lstatSync(resolved);
          if (st.isSymbolicLink()) {
            sendJson(res, 200, { ok: false, error: 'Please use the real folder path instead of a symlink.' });
            return;
          }
          if (!st.isDirectory()) {
            sendJson(res, 200, { ok: false, error: 'That path is a file, not a folder.' });
            return;
          }
          const mdCount = fs
            .readdirSync(resolved)
            .filter((name) => name.toLowerCase().endsWith('.md')).length;
          sendJson(res, 200, {
            ok: true,
            exists: true,
            summary: `Folder found (${mdCount} top-level Markdown note(s))! Existing notes will never be overwritten.`,
          });
        } catch (err: any) {
          if (err?.code === 'ENOENT') {
            sendJson(res, 200, {
              ok: true,
              exists: false,
              summary: 'Folder does not exist yet — Kairos will create it when starting.',
            });
            return;
          }
          sendJson(res, 200, { ok: false, error: 'Could not inspect that folder path.' });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/setup/complete') {
        const envPath = path.join(opts.projectDir, '.env');
        if (fs.existsSync(envPath) && !opts.force) {
          sendJson(res, 409, {
            error:
              'A .env file already exists. Re-run setup with --force if you want to replace it.',
          });
          return;
        }

        const provider = String(body.provider || 'gemini').trim().toLowerCase() as SetupAiProvider;
        const apiKey = String(body.apiKey || '').trim();
        if (provider !== 'ollama' && !apiKey) {
          sendJson(res, 400, { error: 'Please paste your AI API key in Step 1.' });
          return;
        }

        const skipTelegram = Boolean(body.skipTelegram);
        const telegramBotToken = skipTelegram ? '' : String(body.telegramBotToken || '').trim();
        const allowedTelegramUserIds = skipTelegram
          ? ''
          : String(body.allowedTelegramUserIds || '').trim();
        if (!skipTelegram && (!telegramBotToken || !allowedTelegramUserIds)) {
          sendJson(res, 400, {
            error:
              'Paste both your Bot Token and your numeric Telegram ID from @userinfobot so only you can message your bot, or check "Skip Telegram for now".',
          });
          return;
        }

        let mapped: ReturnType<typeof mapAiInputToChainConfig>;
        try {
          mapped = mapAiInputToChainConfig({
            provider,
            apiKey,
            model: body.model !== undefined ? String(body.model) : undefined,
            openaiBaseUrl:
              body.openaiBaseUrl !== undefined ? String(body.openaiBaseUrl) : undefined,
            ollamaBaseUrl:
              body.ollamaBaseUrl !== undefined ? String(body.ollamaBaseUrl) : undefined,
          });
        } catch (err: any) {
          sendJson(res, 400, { error: err?.message || 'Invalid AI configuration.' });
          return;
        }

        const vaultMode = String(body.vaultMode || 'default');
        const vaultHostPath =
          vaultMode === 'existing' ? String(body.vaultPath || '').trim() || './vault' : './vault';
        const goals: StarterGoalInput[] = Array.isArray(body.goals) ? body.goals : [];
        const customGoalsMarkdown = renderStarterGoalsMarkdown({
          vision: body.vision !== undefined ? String(body.vision) : '',
          goals,
        });
        const mcpAuthToken = crypto.randomBytes(24).toString('hex');

        try {
          const setupResult = await runKairosSetup({
            projectDir: opts.projectDir,
            nonInteractive: true,
            force: Boolean(opts.force),
            customGoalsMarkdown,
            inDocker,
            logFn: () => {},
            answers: {
              telegramBotToken,
              allowedTelegramUserIds,
              timezone: String(body.timezone || 'Europe/Berlin').trim() || 'Europe/Berlin',
              eveningCheckinTime: String(body.eveningCheckinTime || '21:00').trim() || '21:00',
              vaultHostPath,
              llmChain: mapped.llmChain,
              geminiApiKey: mapped.geminiApiKey,
              openaiBaseUrl: mapped.openaiBaseUrl,
              openaiApiKey: mapped.openaiApiKey,
              ollamaBaseUrl: mapped.ollamaBaseUrl,
              calendarBackend: 'none',
              enableMcp: true,
              mcpAuthToken,
            },
          });

          const completeResult: SetupWizardCompleteResult = {
            envPath: setupResult.envPath,
            vaultHostPath,
            telegramEnabled: !skipTelegram,
            mcpAuthToken,
          };
          sendJson(res, 200, {
            ok: true,
            mcpAuthToken,
            vaultHostPath,
            telegramEnabled: !skipTelegram,
          });
          if (opts.onCompleted) {
            opts.onCompleted(completeResult);
          }
        } catch (err: any) {
          const safe = scrubText(err?.message || String(err), [
            apiKey,
            telegramBotToken,
            mcpAuthToken,
          ]);
          sendJson(res, 400, { error: safe });
        }
        return;
      }

      sendJson(res, 404, { error: 'Unknown setup endpoint' });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });

  const close = () =>
    new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });

  return {
    server,
    nonce,
    getPort: () => {
      const addr = server.address();
      return addr && typeof addr === 'object' ? addr.port : port;
    },
    close,
  };
}

export async function runSetupWizardServer(opts: SetupWizardServerOptions): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const wizard = createSetupWizardServer({
      ...opts,
      onCompleted: (res) => {
        opts.onCompleted?.(res);
        setTimeout(() => {
          wizard.close().then(resolve);
        }, 250);
      },
    });
    wizard.server.once('error', reject);
    wizard.server.listen(opts.port ?? 8787, '127.0.0.1', () => {
      wizard.server.removeListener('error', reject);
      const url = `http://127.0.0.1:${wizard.getPort()}/?token=${wizard.nonce}`;
      console.log(`Kairos Guided Setup running at: ${url}`);
    });
  });
}
