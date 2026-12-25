import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import {
  parseCalendarBackend,
  parseIcsUrls,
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
  timezone: string;
  vaultDir: string;
  stateDbPath: string;
  healthPort: number;
  calendarBackend: CalendarBackendKind;
  icsUrls: string[];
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

  const healthPortRaw = Number(env.HEALTH_PORT || '8080');
  const healthPort = Number.isInteger(healthPortRaw) && healthPortRaw > 0 ? healthPortRaw : 8080;

  return {
    telegramBotToken: (env.TELEGRAM_BOT_TOKEN || '').trim(),
    allowedTelegramUserIds: parseAllowedUserIds(env.ALLOWED_TELEGRAM_USER_IDS),
    geminiApiKey: (env.GEMINI_API_KEY || '').trim(),
    primaryModel,
    fallbackModels,
    timezone: (env.TIMEZONE || 'Europe/Berlin').trim(),
    vaultDir: (env.VAULT_DIR || '/vault').trim(),
    stateDbPath: (env.STATE_DB_PATH || '/data/kairos.sqlite').trim(),
    healthPort,
    calendarBackend: parseCalendarBackend(env.CALENDAR_BACKEND, env),
    icsUrls: parseIcsUrls(env.ICS_URLS),
    braveSearchApiKey: env.BRAVE_SEARCH_API_KEY?.trim() || undefined,
  };
}
