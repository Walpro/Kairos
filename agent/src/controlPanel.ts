import * as crypto from 'crypto';
import * as http from 'http';
import { formatBackupStatusLine, readBackupStatus } from './briefing';
import { loadConfig, type AppConfig } from './config';
import { CONTROL_PANEL_CSS, CONTROL_PANEL_HTML, CONTROL_PANEL_JS } from './controlPanelUi';
import type { KairosDb } from './db';
import type { DeliveryRouter } from './delivery';
import { runModelReadinessEval } from './evalModel';
import { verifyGoogleCalendarAuth, type CalendarAuthCheckResult } from './google';
import {
  createImapFlowClient,
  parseImapConfig,
  scrubImapSecrets,
  type ImapConfig,
  type ImapMailboxClient,
} from './imap';
import {
  createMultiModelLlmClient,
  filterRunnableLlmChain,
  parseLlmChain,
  scrubLlmSecrets,
  type LlmChainEntry,
  type LlmClient,
} from './llm';
import { isAllowedMcpHostOrOrigin, isMcpTokenConfigured, verifyMcpBearerAuth } from './mcp';
import {
  CaldavCalendarProvider,
  isAllowedPlaintextCaldavHost,
  normalizeIcsUrlScheme,
  parseIcsCalendar,
  parseIcsUrls,
  redactUrlSecretsInText,
  safeFetchIcsFeed,
} from './providers/calendar';
import {
  PWA_ICON_SVG,
  PWA_MANIFEST_JSON,
  PWA_SERVICE_WORKER_JS,
  getPwaIconPng,
} from './pwaAssets';
import { createPwaCompanionHandler } from './pwaCompanion';
import { PWA_APP_JS } from './pwaUi';
import { RuntimeSettingsReadOnlyError, type RuntimeSettingsStore } from './runtimeSettings';
import { validateLlmBaseUrlForRuntime, type RuntimeSupervisor } from './runtimeSupervisor';
import { resolveAndValidateExternalUrl, type DnsLookupFn } from './security';

export const CONTROL_PANEL_CSP =
  "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
export const SESSION_COOKIE_NAME = 'kairos_session';
export const SESSION_TTL_MS = 12 * 3_600_000;
export const MAX_SESSIONS = 32;
export const AUTH_RATE_WINDOW_MS = 60_000;
export const AUTH_RATE_MAX_FAILURES = 5;
export const MAX_RATE_BUCKETS = 256;
export const MAX_CONTROL_JSON_BYTES = 64 * 1024;
const MAX_OLLAMA_DISCOVERY_BYTES = 256 * 1024;
const MAX_ICS_PROBE_FEEDS = 5;
const PROBE_TIMEOUT_MS = 10_000;
const EVAL_TIMEOUT_MS = 90_000;
const OLLAMA_DISCOVERY_TIMEOUT_MS = 4_000;
const ALLOWED_CALENDAR_BACKENDS = new Set(['none', 'ics', 'caldav', 'google']);

export const PROVIDER_PRESETS = {
  calendar: [
    {
      id: 'icloud',
      label: 'Apple iCloud',
      backend: 'caldav',
      caldavUrl: 'https://caldav.icloud.com/',
      note: 'Use your Apple ID email and an app-specific password from account.apple.com.',
    },
    {
      id: 'fastmail',
      label: 'Fastmail',
      backend: 'caldav',
      caldavUrl: 'https://caldav.fastmail.com/dav/calendars/user/',
      note: 'Append your Fastmail email if needed and use a Fastmail app password.',
    },
    {
      id: 'nextcloud',
      label: 'Nextcloud / Self-Hosted',
      backend: 'caldav',
      caldavUrl: 'https://cloud.example.com/remote.php/dav/',
      note: 'Supports HTTPS public instances or HTTP over localhost/LAN/Tailscale.',
    },
    {
      id: 'proton-ics',
      label: 'Proton / .ics Feed',
      backend: 'ics',
      caldavUrl: '',
      note: 'Paste your private read-only HTTPS or webcal:// share link below (stored encrypted).',
    },
    {
      id: 'google',
      label: 'Google Calendar',
      backend: 'google',
      caldavUrl: '',
      note: 'Requires Google OAuth2 client ID, client secret, and refresh token.',
    },
    {
      id: 'disabled',
      label: 'Disabled',
      backend: 'none',
      caldavUrl: '',
      note: 'Disable external calendars; reminders and briefing agenda still work locally.',
    },
  ],
  imap: [
    {
      id: 'fastmail',
      label: 'Fastmail',
      host: 'imap.fastmail.com',
      port: '993',
      tls: true,
      mailbox: 'INBOX',
      note: 'Create a dedicated folder or alias (e.g. kairos@...) and use an app password.',
    },
    {
      id: 'icloud',
      label: 'Apple iCloud Mail',
      host: 'imap.mail.me.com',
      port: '993',
      tls: true,
      mailbox: 'INBOX',
      note: 'Use an Apple app-specific password. Read-only IMAP lock — zero SMTP send.',
    },
    {
      id: 'proton-bridge',
      label: 'Proton Mail Bridge',
      host: 'host.docker.internal',
      port: '1143',
      tls: false,
      mailbox: 'INBOX',
      note: 'Plaintext allowed strictly on localhost/LAN/Tailscale/host.docker.internal.',
    },
    {
      id: 'gmail',
      label: 'Gmail App Password',
      host: 'imap.gmail.com',
      port: '993',
      tls: true,
      mailbox: 'INBOX',
      note: 'Use a 16-char Google App Password with IMAP enabled in Gmail settings.',
    },
    {
      id: 'custom',
      label: 'Custom IMAP',
      host: '',
      port: '993',
      tls: true,
      mailbox: 'INBOX',
      note: 'Any standard IMAP server (Posteo, Mailbox.org, Dovecot, etc.).',
    },
    {
      id: 'disable',
      label: 'Disable',
      host: '',
      port: '',
      tls: true,
      mailbox: 'INBOX',
      note: 'Clears IMAP host to disable email dropbox polling.',
    },
  ],
  models: [
    {
      id: 'gemini-flash-lite',
      label: 'Gemini 3.5 Flash-Lite',
      model: 'gemini-3.5-flash-lite',
      profile: 'full',
    },
    {
      id: 'openai-gpt-4o-mini',
      label: 'OpenAI GPT-4o Mini',
      model: 'openai:gpt-4o-mini',
      profile: 'full',
      openaiBaseUrl: 'https://api.openai.com/v1',
    },
    {
      id: 'openrouter',
      label: 'OpenRouter',
      model: 'openai:openai/gpt-4o-mini',
      profile: 'full',
      openaiBaseUrl: 'https://openrouter.ai/api/v1',
    },
    {
      id: 'ollama-qwen',
      label: 'Local Ollama @core',
      model: 'ollama:qwen2.5:3b-instruct-q4_K_M',
      profile: 'core',
    },
  ],
} as const;

export interface ControlPanelProbeHooks {
  icsLookupFn?: DnsLookupFn;
  icsFetchFn?: typeof fetch;
  caldavLookupFn?: DnsLookupFn;
  caldavFetchFn?: typeof fetch;
  llmLookupFn?: DnsLookupFn;
  googleVerifyFn?: (env?: NodeJS.ProcessEnv) => Promise<CalendarAuthCheckResult>;
  imapClientFactory?: (config: ImapConfig) => ImapMailboxClient;
  evalLlmFactory?: (entry: LlmChainEntry, config: AppConfig) => LlmClient;
  ollamaFetchFn?: typeof fetch;
}

export interface ControlPanelDeps extends ControlPanelProbeHooks {
  authToken?: string;
  db: KairosDb;
  settingsStore: RuntimeSettingsStore;
  supervisor: RuntimeSupervisor;
  deliveryRouter: DeliveryRouter;
  nowFn?: () => Date;
}

interface SessionEntry {
  sessionId: string;
  csrfToken: string;
  expiresAtMs: number;
}

function sha256(val: string): Buffer {
  return crypto.createHash('sha256').update(val, 'utf8').digest();
}

function timingSafeEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function applySecurityHeaders(res: http.ServerResponse): void {
  res.setHeader('Content-Security-Policy', CONTROL_PANEL_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  applySecurityHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendText(
  res: http.ServerResponse,
  statusCode: number,
  contentType: string,
  body: string,
  extraHeaders: Record<string, string> = {}
): void {
  applySecurityHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': contentType, ...extraHeaders });
  res.end(body);
}

function sendBinary(
  res: http.ServerResponse,
  statusCode: number,
  contentType: string,
  body: Buffer,
  extraHeaders: Record<string, string> = {}
): void {
  applySecurityHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': String(body.byteLength),
    ...extraHeaders,
  });
  res.end(body);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function readJsonBodyWithLimit(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const clHeader = req.headers['content-length'];
    if (clHeader) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > maxBytes) {
        req.resume();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readResponseTextWithCap(res: Response, maxBytes: number): Promise<string> {
  const cl = Number(res.headers.get('content-length') || '0');
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Response exceeds maximum size (${maxBytes} bytes)`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Response exceeds maximum size (${maxBytes} bytes)`);
    }
    return buf.toString('utf8');
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`Response exceeds maximum size (${maxBytes} bytes)`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

function collectProbeSecrets(
  supervisor: RuntimeSupervisor,
  authToken: string | undefined,
  env?: NodeJS.ProcessEnv
): Array<string | undefined> {
  const base = supervisor.getScrubSecrets();
  const icsTokens = (env?.ICS_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return [
    ...base,
    authToken,
    env?.GEMINI_API_KEY,
    env?.OPENAI_API_KEY,
    env?.OLLAMA_API_KEY,
    env?.CALDAV_PASSWORD,
    env?.IMAP_PASSWORD,
    env?.GOOGLE_CLIENT_SECRET,
    env?.GOOGLE_REFRESH_TOKEN,
    env?.BRAVE_SEARCH_API_KEY,
    env?.ICS_URLS,
    ...icsTokens,
    env?.KAIROS_MASTER_KEY,
  ];
}

function getSafeOriginOrEmpty(rawUrl: string | undefined): string {
  if (!rawUrl || !rawUrl.trim()) return '';
  try {
    return new URL(rawUrl.trim()).origin.toLowerCase();
  } catch {
    return '';
  }
}

function hasExplicitDraftValue(rawDraft: unknown, key: string): boolean {
  if (!rawDraft || typeof rawDraft !== 'object' || Array.isArray(rawDraft)) return false;
  const obj = rawDraft as Record<string, unknown>;
  return typeof obj[key] === 'string' && (obj[key] as string).trim().length > 0;
}

function scrubControlError(err: unknown, secrets: Array<string | undefined>): string {
  const raw = (err as any)?.message || String(err);
  return redactUrlSecretsInText(scrubImapSecrets(scrubLlmSecrets(raw, secrets), secrets)).slice(
    0,
    240
  );
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isSameHostOrigin(originHeader: string | undefined, hostHeader: string | undefined): boolean {
  if (!originHeader) return true;
  if (!hostHeader) return false;
  try {
    const originUrl = new URL(originHeader);
    return originUrl.host.toLowerCase() === hostHeader.trim().toLowerCase();
  } catch {
    return false;
  }
}

export function createControlPanelHandler(
  deps: ControlPanelDeps
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  const nowFn = deps.nowFn ?? (() => new Date());
  const sessions = new Map<string, SessionEntry>();
  const rateBuckets = new Map<string, number[]>();
  let evalInFlight = false;

  const pruneSessions = (nowMs: number) => {
    for (const [id, entry] of sessions.entries()) {
      if (entry.expiresAtMs <= nowMs) sessions.delete(id);
    }
    while (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey === undefined) break;
      sessions.delete(oldestKey);
    }
  };

  const getRateKey = (req: http.IncomingMessage): string =>
    String(req.socket?.remoteAddress || 'local');

  const isRateLimited = (req: http.IncomingMessage, nowMs: number): boolean => {
    const key = getRateKey(req);
    const list = rateBuckets.get(key);
    if (!list) return false;
    const recent = list.filter((ts) => nowMs - ts < AUTH_RATE_WINDOW_MS);
    if (recent.length === 0) {
      rateBuckets.delete(key);
      return false;
    }
    rateBuckets.set(key, recent);
    return recent.length >= AUTH_RATE_MAX_FAILURES;
  };

  const recordAuthFailure = (req: http.IncomingMessage, nowMs: number): void => {
    const key = getRateKey(req);
    if (!rateBuckets.has(key) && rateBuckets.size >= MAX_RATE_BUCKETS) {
      for (const [bk, list] of rateBuckets.entries()) {
        const alive = list.filter((ts) => nowMs - ts < AUTH_RATE_WINDOW_MS);
        if (alive.length === 0) rateBuckets.delete(bk);
        else rateBuckets.set(bk, alive);
      }
      if (rateBuckets.size >= MAX_RATE_BUCKETS) {
        const oldestKey = rateBuckets.keys().next().value;
        if (oldestKey !== undefined) rateBuckets.delete(oldestKey);
      }
    }
    const recent = (rateBuckets.get(key) ?? []).filter((ts) => nowMs - ts < AUTH_RATE_WINDOW_MS);
    recent.push(nowMs);
    rateBuckets.set(key, recent);
  };

  const getSessionStateFromCookie = (
    req: http.IncomingMessage,
    nowMs: number
  ): { session: SessionEntry | null; hasCookie: boolean; expired: boolean } => {
    const cookies = parseCookies(req.headers.cookie);
    const sessionId = cookies[SESSION_COOKIE_NAME];
    if (!sessionId) return { session: null, hasCookie: false, expired: false };
    const entry = sessions.get(sessionId);
    if (!entry) return { session: null, hasCookie: true, expired: false };
    if (entry.expiresAtMs <= nowMs) {
      sessions.delete(sessionId);
      return { session: null, hasCookie: true, expired: true };
    }
    return { session: entry, hasCookie: true, expired: false };
  };

  const getSessionFromCookie = (req: http.IncomingMessage, nowMs: number): SessionEntry | null =>
    getSessionStateFromCookie(req, nowMs).session;

  const parseJsonBody = async (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<Record<string, any> | null> => {
    const mediaType = String(req.headers['content-type'] || '')
      .toLowerCase()
      .split(';')[0]
      .trim();
    if (mediaType !== 'application/json') {
      req.resume();
      sendJson(res, 415, { error: 'Content-Type must be application/json' });
      return null;
    }
    let raw: string;
    try {
      raw = await readJsonBodyWithLimit(req, MAX_CONTROL_JSON_BYTES);
    } catch (err: any) {
      if (err?.message === 'PAYLOAD_TOO_LARGE') {
        sendJson(
          res,
          413,
          { error: `Payload exceeds ${MAX_CONTROL_JSON_BYTES} bytes` },
          { Connection: 'close' }
        );
      } else {
        sendJson(res, 400, { error: 'Failed reading request body' });
      }
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendJson(res, 400, { error: 'Request body must be a JSON object' });
        return null;
      }
      return parsed as Record<string, any>;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return null;
    }
  };

  const authenticateApiRequest = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    nowMs: number
  ): { ok: true; session?: SessionEntry } | { ok: false } => {
    if (!isMcpTokenConfigured(deps.authToken)) {
      req.resume();
      sendJson(res, 503, {
        error: 'Control Panel disabled: configure MCP_AUTH_TOKEN (>= 16 chars).',
      });
      return { ok: false };
    }

    if (req.headers.authorization) {
      if (isRateLimited(req, nowMs)) {
        req.resume();
        sendJson(
          res,
          429,
          { error: 'Too many failed authentication attempts. Try again in 60 seconds.' },
          { 'Retry-After': '60' }
        );
        return { ok: false };
      }
      if (!verifyMcpBearerAuth(req.headers.authorization, deps.authToken)) {
        recordAuthFailure(req, nowMs);
        req.resume();
        sendJson(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
        return { ok: false };
      }
      return { ok: true };
    }

    const cookieState = getSessionStateFromCookie(req, nowMs);
    if (cookieState.hasCookie && isRateLimited(req, nowMs)) {
      req.resume();
      sendJson(
        res,
        429,
        { error: 'Too many failed authentication attempts. Try again in 60 seconds.' },
        { 'Retry-After': '60' }
      );
      return { ok: false };
    }
    if (!cookieState.session) {
      if (cookieState.hasCookie && !cookieState.expired) {
        recordAuthFailure(req, nowMs);
      }
      req.resume();
      sendJson(res, 401, { error: 'Unauthorized' });
      return { ok: false };
    }

    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      const csrfHeader = String(req.headers['x-kairos-csrf'] || '');
      if (!timingSafeEquals(csrfHeader, cookieState.session.csrfToken)) {
        req.resume();
        sendJson(res, 403, { error: 'Invalid or missing CSRF token' });
        return { ok: false };
      }
    }

    return { ok: true, session: cookieState.session };
  };

  const pwaCompanionHandler = createPwaCompanionHandler({
    db: deps.db,
    supervisor: deps.supervisor,
    deliveryRouter: deps.deliveryRouter,
    authToken: deps.authToken,
    nowFn,
    sendJson,
    scrubError: (err, extraSecrets = []) =>
      scrubControlError(err, [...collectProbeSecrets(deps.supervisor, deps.authToken), ...extraSecrets]),
  });

  const buildProbeEnv = (
    rawDraft: unknown
  ): { ok: true; probeEnv: NodeJS.ProcessEnv } | { ok: false; error: string } => {
    try {
      const draftObj =
        rawDraft && typeof rawDraft === 'object' && !Array.isArray(rawDraft)
          ? (rawDraft as Record<string, string | null>)
          : undefined;
      const validated = draftObj ? deps.settingsStore.validatePatchInput(draftObj) : undefined;
      const probeEnv = deps.settingsStore.buildEffectiveEnv(validated);
      return { ok: true, probeEnv };
    } catch (err) {
      return {
        ok: false,
        error: scrubControlError(err, collectProbeSecrets(deps.supervisor, deps.authToken)),
      };
    }
  };

  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const reqPath = (req.url || '/').split('?')[0];
    const method = (req.method || 'GET').toUpperCase();
    const nowMs = nowFn().getTime();

    if (!isAllowedMcpHostOrOrigin(req.headers.host, req.headers.origin)) {
      sendJson(res, 403, { error: 'Forbidden host or origin' });
      return;
    }

    // Static strict-CSP UI & PWA assets
    if (method === 'GET' && (reqPath === '/' || reqPath === '/app')) {
      sendText(res, 200, 'text/html; charset=utf-8', CONTROL_PANEL_HTML);
      return;
    }
    if (method === 'GET' && reqPath === '/ui/styles.css') {
      sendText(res, 200, 'text/css; charset=utf-8', CONTROL_PANEL_CSS);
      return;
    }
    if (method === 'GET' && reqPath === '/ui/app.js') {
      sendText(res, 200, 'application/javascript; charset=utf-8', CONTROL_PANEL_JS);
      return;
    }
    if (method === 'GET' && reqPath === '/ui/pwa.js') {
      sendText(res, 200, 'application/javascript; charset=utf-8', PWA_APP_JS);
      return;
    }
    if (method === 'GET' && reqPath === '/manifest.webmanifest') {
      sendText(res, 200, 'application/manifest+json; charset=utf-8', PWA_MANIFEST_JSON);
      return;
    }
    if (method === 'GET' && reqPath === '/sw.js') {
      sendText(res, 200, 'application/javascript; charset=utf-8', PWA_SERVICE_WORKER_JS, {
        'Service-Worker-Allowed': '/',
      });
      return;
    }
    if (method === 'GET' && reqPath === '/ui/icon.svg') {
      sendText(res, 200, 'image/svg+xml; charset=utf-8', PWA_ICON_SVG);
      return;
    }
    if (method === 'GET' && reqPath === '/ui/icon-192.png') {
      sendBinary(res, 200, 'image/png', getPwaIconPng(192));
      return;
    }
    if (method === 'GET' && reqPath === '/ui/icon-512.png') {
      sendBinary(res, 200, 'image/png', getPwaIconPng(512));
      return;
    }
    if (method === 'GET' && reqPath === '/favicon.ico') {
      applySecurityHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    if (!reqPath.startsWith('/api/')) {
      req.resume();
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
      req.resume();
      sendJson(res, 403, { error: 'Cross-site request blocked' });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD' && !isSameHostOrigin(req.headers.origin, req.headers.host)) {
      req.resume();
      sendJson(res, 403, { error: 'Cross-origin request blocked' });
      return;
    }

    if (!reqPath.startsWith('/api/control/')) {
      const auth = authenticateApiRequest(req, res, nowMs);
      if (!auth.ok) return;
      await pwaCompanionHandler(req, res, nowMs);
      return;
    }

    if (method === 'GET' && reqPath === '/api/control/session') {
      const panelEnabled = isMcpTokenConfigured(deps.authToken);
      const session = panelEnabled ? getSessionFromCookie(req, nowMs) : null;
      sendJson(res, 200, {
        panelEnabled,
        authenticated: Boolean(session),
        ...(session ? { csrfToken: session.csrfToken } : {}),
      });
      return;
    }

    if (method === 'POST' && reqPath === '/api/control/login') {
      if (!isMcpTokenConfigured(deps.authToken)) {
        sendJson(res, 503, {
          error: 'Control Panel disabled: configure MCP_AUTH_TOKEN (>= 16 chars).',
        });
        return;
      }
      if (isRateLimited(req, nowMs)) {
        sendJson(
          res,
          429,
          { error: 'Too many failed authentication attempts. Try again in 60 seconds.' },
          { 'Retry-After': '60' }
        );
        return;
      }
      const body = await parseJsonBody(req, res);
      if (!body) return;
      const provided = typeof body.token === 'string' ? body.token.trim() : '';
      if (!timingSafeEquals(provided, deps.authToken!.trim())) {
        recordAuthFailure(req, nowMs);
        sendJson(res, 401, { error: 'Invalid access token.' });
        return;
      }

      pruneSessions(nowMs);
      const sessionId = crypto.randomBytes(32).toString('base64url');
      const csrfToken = crypto.randomBytes(24).toString('base64url');
      sessions.set(sessionId, {
        sessionId,
        csrfToken,
        expiresAtMs: nowMs + SESSION_TTL_MS,
      });
      const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
      sendJson(
        res,
        200,
        { ok: true, csrfToken },
        {
          'Set-Cookie': `${SESSION_COOKIE_NAME}=${sessionId}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}`,
        }
      );
      return;
    }

    if (method === 'POST' && reqPath === '/api/control/logout') {
      const auth = authenticateApiRequest(req, res, nowMs);
      if (!auth.ok) return;
      if (auth.session) {
        sessions.delete(auth.session.sessionId);
      }
      sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` }
      );
      return;
    }

    if (method === 'GET' && reqPath === '/api/control/state') {
      const auth = authenticateApiRequest(req, res, nowMs);
      if (!auth.ok) return;
      const cfg = deps.supervisor.getConfig();
      const now = nowFn();
      const calStatus = await deps.supervisor.calendarProxy.getStatus();
      const backup = readBackupStatus(cfg.vaultDir, now);
      const actions7d = deps.db.countVerifiedActionsSince(now.getTime() - 7 * 86_400_000);
      const activeDays14d = deps.db.countActiveUsefulDays(14, now, cfg.timezone);

      sendJson(res, 200, {
        settingsSnapshot: deps.supervisor.getPublicSettingsSnapshot(),
        runtime: {
          modelChainLabel: cfg.modelChainLabel,
          configuredLlmChainIds: cfg.configuredLlmChain.map((e) => e.id),
          calendarBackend: calStatus.backend,
          calendarStatusLine: deps.supervisor.calendarProxy.formatStatusLine(calStatus),
          imapStatusLine: deps.supervisor.getImapStatusLine(),
          channels: deps.deliveryRouter.getChannelStatuses(),
          backup,
          backupLine: formatBackupStatusLine(backup),
          telemetry: {
            verifiedActions7d: actions7d,
            activeUsefulDays14d: activeDays14d,
          },
          mcpSecurityNote:
            'Security invariant: Kairos never echoes MCP_AUTH_TOKEN over HTTP. Substitute it locally before copying into Claude Desktop, Cursor, or Antigravity.',
        },
        presets: PROVIDER_PRESETS,
      });
      return;
    }

    if (method === 'POST' && reqPath === '/api/control/settings') {
      const auth = authenticateApiRequest(req, res, nowMs);
      if (!auth.ok) return;
      const body = await parseJsonBody(req, res);
      if (!body) return;
      if (!body.patch || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
        sendJson(res, 400, { error: 'Expected JSON object field "patch".' });
        return;
      }
      try {
        const settingsSnapshot = await deps.supervisor.applySettingsPatch(body.patch);
        sendJson(res, 200, { ok: true, settingsSnapshot });
      } catch (err) {
        const draftSecrets =
          body.patch && typeof body.patch === 'object'
            ? Object.values(body.patch).filter((v): v is string => typeof v === 'string' && v.length >= 6)
            : [];
        const safeErr = scrubControlError(
          err,
          [...collectProbeSecrets(deps.supervisor, deps.authToken), ...draftSecrets]
        );
        const status = err instanceof RuntimeSettingsReadOnlyError ? 403 : 400;
        sendJson(res, status, { ok: false, error: safeErr });
      }
      return;
    }

    if (method === 'POST' && reqPath === '/api/control/test/calendar') {
      const auth = authenticateApiRequest(req, res, nowMs);
      if (!auth.ok) return;
      const body = await parseJsonBody(req, res);
      if (!body) return;
      const probe = buildProbeEnv(body.draft);
      if (!probe.ok) {
        sendJson(res, 400, { ok: false, error: probe.error });
        return;
      }
      const probeEnv = probe.probeEnv;
      const secrets = collectProbeSecrets(deps.supervisor, deps.authToken, probeEnv);
      const rawBackend = (probeEnv.CALENDAR_BACKEND || '').trim().toLowerCase();
      if (rawBackend && !ALLOWED_CALENDAR_BACKENDS.has(rawBackend)) {
        sendJson(res, 400, {
          ok: false,
          error: `Invalid CALENDAR_BACKEND "${scrubControlError(rawBackend, secrets)}".`,
        });
        return;
      }
      const cfg = loadConfig(probeEnv);
      const backend = cfg.calendarBackend;

      if (backend === 'none') {
        sendJson(res, 200, {
          ok: true,
          backend: 'none',
          detail: 'Calendar disabled cleanly.',
          calendars: [],
        });
        return;
      }

      if (backend === 'ics') {
        const rawTokens = (probeEnv.ICS_URLS || '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        if (rawTokens.length === 0) {
          sendJson(res, 200, {
            ok: false,
            backend: 'ics',
            detail: 'Provide at least one HTTPS or webcal:// URL in ICS_URLS.',
            calendars: [],
          });
          return;
        }
        if (rawTokens.length > MAX_ICS_PROBE_FEEDS) {
          sendJson(res, 400, {
            ok: false,
            backend: 'ics',
            detail: `Too many ICS feeds to test at once (max ${MAX_ICS_PROBE_FEEDS}).`,
            calendars: [],
          });
          return;
        }
        const calendars: Array<{ displayName: string; slug: string; selected: boolean }> = [];
        try {
          for (let i = 0; i < rawTokens.length; i++) {
            const parsedList = parseIcsUrls(rawTokens[i]);
            if (parsedList.length !== 1) {
              throw new Error('ICS_URLS contains an invalid URL.');
            }
            const normalized = normalizeIcsUrlScheme(parsedList[0]);
            if (new URL(normalized).protocol !== 'https:') {
              throw new Error('ICS_URLS entries must use https:// or webcal:// / webcals://.');
            }
            const rawIcs = await safeFetchIcsFeed(normalized, {
              lookupFn: deps.icsLookupFn,
              fetchFn: deps.icsFetchFn,
              timeoutMs: PROBE_TIMEOUT_MS,
            });
            const parsedCal = parseIcsCalendar(rawIcs, cfg.timezone);
            calendars.push({
              displayName: scrubControlError(parsedCal.calendarName || `ICS Feed ${i + 1}`, secrets),
              slug: `ics-${i + 1}`,
              selected: true,
            });
          }
          sendJson(res, 200, {
            ok: true,
            backend: 'ics',
            detail: `Connected — validated ${calendars.length} read-only .ics feed(s).`,
            calendars,
          });
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            backend: 'ics',
            detail: scrubControlError(err, secrets),
            calendars: [],
          });
        }
        return;
      }

      if (backend === 'caldav') {
        const currentEnv = deps.settingsStore.buildEffectiveEnv();
        const prevOrigin = getSafeOriginOrEmpty(currentEnv.CALDAV_URL);
        const nextOrigin = getSafeOriginOrEmpty(probeEnv.CALDAV_URL);
        if (
          prevOrigin &&
          nextOrigin &&
          prevOrigin !== nextOrigin &&
          !hasExplicitDraftValue(body.draft, 'CALDAV_PASSWORD')
        ) {
          sendJson(res, 400, {
            ok: false,
            backend: 'caldav',
            detail: 'Re-enter CALDAV_PASSWORD when testing a different CalDAV server origin.',
            calendars: [],
          });
          return;
        }
        try {
          const provider = new CaldavCalendarProvider({
            env: probeEnv,
            timezone: cfg.timezone,
            lookupFn: deps.caldavLookupFn,
            fetchFn: deps.caldavFetchFn,
            timeoutMs: PROBE_TIMEOUT_MS,
          });
          const result = await provider.discoverCalendars();
          sendJson(res, 200, { backend: 'caldav', ...result });
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            backend: 'caldav',
            detail: scrubControlError(err, secrets),
            calendars: [],
          });
        }
        return;
      }

      // google
      try {
        const verifyFn = deps.googleVerifyFn ?? verifyGoogleCalendarAuth;
        const result = await withTimeout(verifyFn(probeEnv), PROBE_TIMEOUT_MS, 'Google Calendar check');
        sendJson(res, 200, {
          ok: result.status === 'ok',
          backend: 'google',
          detail: scrubControlError(result.detail, secrets),
          calendars: [],
        });
      } catch (err) {
        sendJson(res, 200, {
          ok: false,
          backend: 'google',
          detail: scrubControlError(err, secrets),
          calendars: [],
        });
      }
      return;
    }

    if (method === 'POST' && reqPath === '/api/control/test/imap') {
      const auth = authenticateApiRequest(req, res, nowMs);
      if (!auth.ok) return;
      const body = await parseJsonBody(req, res);
      if (!body) return;
      const probe = buildProbeEnv(body.draft);
      if (!probe.ok) {
        sendJson(res, 400, { ok: false, error: probe.error });
        return;
      }
      const probeEnv = probe.probeEnv;
      const currentEnv = deps.settingsStore.buildEffectiveEnv();
      const prevHost = (currentEnv.IMAP_HOST || '').trim().toLowerCase();
      const nextHost = (probeEnv.IMAP_HOST || '').trim().toLowerCase();
      const prevPort = (currentEnv.IMAP_PORT || '').trim();
      const nextPort = (probeEnv.IMAP_PORT || '').trim();
      if (
        prevHost &&
        nextHost &&
        (prevHost !== nextHost || prevPort !== nextPort) &&
        !hasExplicitDraftValue(body.draft, 'IMAP_PASSWORD')
      ) {
        sendJson(res, 400, {
          ok: false,
          detail: 'Re-enter IMAP_PASSWORD when testing a different IMAP host or port.',
        });
        return;
      }
      const secrets = collectProbeSecrets(deps.supervisor, deps.authToken, probeEnv);
      const imapCfg = parseImapConfig(probeEnv);
      if (imapCfg.misconfiguredReason) {
        sendJson(res, 200, {
          ok: false,
          detail: scrubControlError(imapCfg.misconfiguredReason, secrets),
        });
        return;
      }
      if (!imapCfg.enabled) {
        sendJson(res, 200, {
          ok: false,
          detail: 'IMAP_HOST, IMAP_USER, and IMAP_PASSWORD are required to test read-only login.',
        });
        return;
      }
      const client = (deps.imapClientFactory ?? createImapFlowClient)(imapCfg);
      try {
        const mb = await withTimeout(
          client.openReadOnly(imapCfg.mailbox),
          PROBE_TIMEOUT_MS,
          'IMAP login probe'
        );
        sendJson(res, 200, {
          ok: true,
          detail: `Connected read-only to mailbox "${imapCfg.mailbox}" (UIDVALIDITY ${mb.uidValidity}).`,
        });
      } catch (err) {
        sendJson(res, 200, {
          ok: false,
          detail: scrubControlError(err, secrets),
        });
      } finally {
        await client.close().catch(() => {});
      }
      return;
    }

    if (method === 'POST' && reqPath === '/api/control/eval/model') {
      const auth = authenticateApiRequest(req, res, nowMs);
      if (!auth.ok) return;
      if (evalInFlight) {
        sendJson(res, 409, {
          ok: false,
          error: 'Another model readiness benchmark is currently running. Please wait.',
        });
        return;
      }
      const body = await parseJsonBody(req, res);
      if (!body) return;
      const probe = buildProbeEnv(body.draft);
      if (!probe.ok) {
        sendJson(res, 400, { ok: false, error: probe.error });
        return;
      }
      const probeEnv = probe.probeEnv;
      const currentEnv = deps.settingsStore.buildEffectiveEnv();
      if (
        getSafeOriginOrEmpty(currentEnv.OPENAI_BASE_URL) !==
          getSafeOriginOrEmpty(probeEnv.OPENAI_BASE_URL) &&
        !hasExplicitDraftValue(body.draft, 'OPENAI_API_KEY')
      ) {
        delete probeEnv.OPENAI_API_KEY;
      }
      if (
        getSafeOriginOrEmpty(currentEnv.OLLAMA_BASE_URL) !==
          getSafeOriginOrEmpty(probeEnv.OLLAMA_BASE_URL) &&
        !hasExplicitDraftValue(body.draft, 'OLLAMA_API_KEY')
      ) {
        delete probeEnv.OLLAMA_API_KEY;
      }
      const secrets = collectProbeSecrets(deps.supervisor, deps.authToken, probeEnv);
      const probeConfig = loadConfig(probeEnv);

      try {
        const openaiNorm = validateLlmBaseUrlForRuntime(probeConfig.openaiBaseUrl, 'OPENAI_BASE_URL');
        const ollamaNorm = validateLlmBaseUrlForRuntime(probeConfig.ollamaBaseUrl, 'OLLAMA_BASE_URL');
        // DNS-validate non-operator HTTPS OpenAI-compatible endpoints against SSRF/metadata IPs
        if (!isAllowedPlaintextCaldavHost(new URL(openaiNorm).hostname) && !deps.evalLlmFactory) {
          await resolveAndValidateExternalUrl(openaiNorm, deps.llmLookupFn);
        }
        if (!isAllowedPlaintextCaldavHost(new URL(ollamaNorm).hostname) && !deps.evalLlmFactory) {
          await resolveAndValidateExternalUrl(ollamaNorm, deps.llmLookupFn);
        }
      } catch (err) {
        sendJson(res, 400, { ok: false, error: scrubControlError(err, secrets) });
        return;
      }

      const rawTarget = typeof body.target === 'string' ? body.target.trim() : '';
      let targetEntry: LlmChainEntry | undefined;
      if (rawTarget) {
        const parsedTargets = parseLlmChain({ ...probeEnv, LLM_CHAIN: rawTarget });
        if (parsedTargets.length !== 1) {
          sendJson(res, 400, { ok: false, error: 'Invalid target model identifier.' });
          return;
        }
        const { runnable, skipped } = filterRunnableLlmChain(parsedTargets, {
          geminiApiKey: probeConfig.geminiApiKey,
          openaiApiKey: probeConfig.openaiApiKey,
        });
        if (runnable.length === 0) {
          sendJson(res, 400, {
            ok: false,
            error: scrubControlError(
              skipped[0]?.reason || 'Target model is missing required credentials.',
              secrets
            ),
          });
          return;
        }
        targetEntry = runnable[0];
      } else {
        targetEntry = probeConfig.llmChain[0];
      }

      if (!targetEntry) {
        sendJson(res, 400, { ok: false, error: 'No runnable LLM model configured to benchmark.' });
        return;
      }

      evalInFlight = true;
      try {
        const evalLlm = deps.evalLlmFactory
          ? deps.evalLlmFactory(targetEntry, probeConfig)
          : createMultiModelLlmClient({
              chain: [targetEntry],
              geminiApiKey: probeConfig.geminiApiKey,
              openaiBaseUrl: probeConfig.openaiBaseUrl,
              openaiApiKey: probeConfig.openaiApiKey,
              ollamaBaseUrl: probeConfig.ollamaBaseUrl,
              ollamaApiKey: probeConfig.ollamaApiKey,
            });
        const summary = await withTimeout(
          runModelReadinessEval({
            llm: evalLlm,
            targetLabel: targetEntry.id,
            timezone: probeConfig.timezone,
            now: nowFn(),
            secretsToScrub: secrets,
          }),
          EVAL_TIMEOUT_MS,
          'Model readiness benchmark'
        );
        sendJson(res, 200, { ok: true, summary });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: scrubControlError(err, secrets) });
      } finally {
        evalInFlight = false;
      }
      return;
    }

    if (method === 'POST' && reqPath === '/api/control/discover/ollama') {
      const auth = authenticateApiRequest(req, res, nowMs);
      if (!auth.ok) return;
      const body = await parseJsonBody(req, res);
      if (!body) return;
      const probe = buildProbeEnv(body.draft);
      if (!probe.ok) {
        sendJson(res, 400, { ok: false, error: probe.error });
        return;
      }
      const probeEnv = probe.probeEnv;
      const currentEnv = deps.settingsStore.buildEffectiveEnv();
      if (
        getSafeOriginOrEmpty(currentEnv.OLLAMA_BASE_URL) !==
          getSafeOriginOrEmpty(probeEnv.OLLAMA_BASE_URL) &&
        !hasExplicitDraftValue(body.draft, 'OLLAMA_API_KEY')
      ) {
        delete probeEnv.OLLAMA_API_KEY;
      }
      const secrets = collectProbeSecrets(deps.supervisor, deps.authToken, probeEnv);
      const probeConfig = loadConfig(probeEnv);
      let normalizedBase: string;
      try {
        normalizedBase = validateLlmBaseUrlForRuntime(probeConfig.ollamaBaseUrl, 'OLLAMA_BASE_URL');
        const parsed = new URL(normalizedBase);
        if (!isAllowedPlaintextCaldavHost(parsed.hostname)) {
          throw new Error(
            'Ollama model discovery is restricted to local, LAN, Tailscale, or host.docker.internal endpoints.'
          );
        }
        const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
        const cfgNow = deps.supervisor.getConfig();
        if (
          (cfgNow.healthPort > 0 && effectivePort === cfgNow.healthPort) ||
          (cfgNow.mcpPort > 0 && effectivePort === cfgNow.mcpPort)
        ) {
          throw new Error('Ollama discovery cannot target Kairos internal server ports.');
        }
      } catch (err) {
        sendJson(res, 400, { ok: false, error: scrubControlError(err, secrets) });
        return;
      }

      try {
        const headers: Record<string, string> = {};
        if (probeConfig.ollamaApiKey) {
          headers.Authorization = `Bearer ${probeConfig.ollamaApiKey}`;
        }
        const fetchFn = deps.ollamaFetchFn ?? fetch;
        const upstream = await fetchFn(`${normalizedBase}/models`, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(OLLAMA_DISCOVERY_TIMEOUT_MS),
        });
        if (!upstream.ok) {
          await upstream.body?.cancel().catch(() => {});
          sendJson(res, 200, {
            ok: false,
            models: [],
            detail: `Ollama endpoint returned HTTP ${upstream.status}.`,
          });
          return;
        }
        const rawText = await readResponseTextWithCap(upstream, MAX_OLLAMA_DISCOVERY_BYTES);
        const json = JSON.parse(rawText) as { data?: Array<{ id?: unknown }> };
        const models = Array.isArray(json?.data)
          ? json.data
              .map((item) => (typeof item?.id === 'string' ? item.id.trim() : ''))
              .filter((id) => id.length > 0 && id.length <= 128)
              .slice(0, 50)
          : [];
        sendJson(res, 200, { ok: true, models });
      } catch (err) {
        sendJson(res, 200, {
          ok: false,
          models: [],
          detail: scrubControlError(err, secrets),
        });
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  };
}
