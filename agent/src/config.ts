import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { parseEveningCheckinTime } from './checkin';
import { parseImapConfig, type ImapConfig } from './imap';
import {
  filterRunnableLlmChain,
  formatLlmChainLabel,
  parseLlmChain,
  parseToolProfile,
  type LlmChainEntry,
  type ToolProfile,
} from './llm';
import {
  parseCaldavConfig,
  parseCalendarBackend,
  parseIcsUrls,
  type CaldavConfig,
  type CalendarBackendKind,
} from './providers/calendar';

const envPath = path.resolve(__dirname, '../../.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
} else {
  dotenv.config();
}

export interface AppConfig {
  telegramBotToken: string;
  allowedTelegramUserIds: Set<number>;
  geminiApiKey: string;
  primaryModel: string;
  fallbackModels: string[];
  configuredLlmChain: LlmChainEntry[];
  llmChain: LlmChainEntry[];
  skippedLlmChain: Array<{ entry: LlmChainEntry; reason: string }>;
  modelChainLabel: string;
  llmToolProfile?: ToolProfile;
  openaiBaseUrl: string;
  openaiApiKey?: string;
  ollamaBaseUrl: string;
  ollamaApiKey?: string;
  timezone: string;
  eveningCheckinTime: string | null;
  eveningCheckinInvalidReason?: string;
  vaultDir: string;
  stateDbPath: string;
  healthPort: number;
  mcpPort: number;
  mcpBindHost: string;
  mcpAuthToken?: string;
  calendarBackend: CalendarBackendKind;
  icsUrls: string[];
  caldav: CaldavConfig;
  imap: ImapConfig;
  braveSearchApiKey?: string;
}

export function parseAllowedUserIds(raw: string | undefined): Set<number> {
  const ids = new Set<number>();
  if (!raw || !raw.trim()) return ids;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      ids.add(parsed);
    }
  }
  return ids;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const primaryModel = (env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
  const fallbackRaw = env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.5-flash,gemini-3.1-flash-lite';
  const fallbackModels = Array.from(
    new Set(
      fallbackRaw
        .split(',')
        .map((m) => m.trim())
        .filter((m) => m.length > 0 && m !== primaryModel)
    )
  );
  const geminiApiKey = (env.GEMINI_API_KEY || '').trim();
  const openaiApiKey = env.OPENAI_API_KEY?.trim() || undefined;
  const ollamaApiKey = env.OLLAMA_API_KEY?.trim() || undefined;
  const openaiBaseUrl = (env.OPENAI_BASE_URL || 'https://api.openai.com/v1').trim();
  const ollamaBaseUrl = (env.OLLAMA_BASE_URL || 'http://host.docker.internal:11434/v1').trim();
  const llmToolProfile = parseToolProfile(env.LLM_TOOL_PROFILE);
  const configuredLlmChain = parseLlmChain(env);
  const { runnable: llmChain, skipped: skippedLlmChain } = filterRunnableLlmChain(
    configuredLlmChain,
    { geminiApiKey, openaiApiKey }
  );
  const modelChainLabel = formatLlmChainLabel(llmChain);

  const healthPortRaw = env.HEALTH_PORT !== undefined && env.HEALTH_PORT.trim() !== ''
    ? Number(env.HEALTH_PORT)
    : 8080;
  const healthPort =
    Number.isInteger(healthPortRaw) && healthPortRaw >= 0 && healthPortRaw <= 65535
      ? healthPortRaw
      : 8080;

  const mcpPortRaw = env.MCP_PORT !== undefined && env.MCP_PORT.trim() !== ''
    ? Number(env.MCP_PORT)
    : 8787;
  const mcpPort =
    Number.isInteger(mcpPortRaw) && mcpPortRaw >= 0 && mcpPortRaw <= 65535 ? mcpPortRaw : 8787;

  const rawBind = (env.MCP_BIND_HOST || '127.0.0.1').trim();
  const isTailscaleBind =
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])\.(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/.test(
      rawBind
    );
  const mcpBindHost =
    rawBind === '127.0.0.1' || rawBind === '::1' || rawBind === '0.0.0.0' || isTailscaleBind
      ? rawBind
      : '127.0.0.1';

  const eveningCheckin = parseEveningCheckinTime(env.EVENING_CHECKIN_TIME);

  return {
    telegramBotToken: (env.TELEGRAM_BOT_TOKEN || '').trim(),
    allowedTelegramUserIds: parseAllowedUserIds(env.ALLOWED_TELEGRAM_USER_IDS),
    geminiApiKey,
    primaryModel,
    fallbackModels,
    configuredLlmChain,
    llmChain,
    skippedLlmChain,
    modelChainLabel,
    llmToolProfile,
    openaiBaseUrl,
    openaiApiKey,
    ollamaBaseUrl,
    ollamaApiKey,
    timezone: (env.TIMEZONE || 'Europe/Berlin').trim(),
    eveningCheckinTime: eveningCheckin.timeHm,
    ...(eveningCheckin.invalidReason ? { eveningCheckinInvalidReason: eveningCheckin.invalidReason } : {}),
    vaultDir: (env.VAULT_DIR || '/vault').trim(),
    stateDbPath: (env.STATE_DB_PATH || '/data/kairos.sqlite').trim(),
    healthPort,
    mcpPort,
    mcpBindHost,
    mcpAuthToken: env.MCP_AUTH_TOKEN?.trim() || undefined,
    calendarBackend: parseCalendarBackend(env.CALENDAR_BACKEND, env),
    icsUrls: parseIcsUrls(env.ICS_URLS),
    caldav: parseCaldavConfig(env),
    imap: parseImapConfig(env),
    braveSearchApiKey: env.BRAVE_SEARCH_API_KEY?.trim() || undefined,
  };
}
