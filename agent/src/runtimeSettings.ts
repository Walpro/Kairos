import * as crypto from 'crypto';
import type { KairosDb } from './db';
import { parseIcsUrls } from './providers/calendar/ics';

export const MIN_MASTER_KEY_LENGTH = 32;
export const MAX_SETTING_VALUE_CHARS = 8192;

const HKDF_SALT = Buffer.from('kairos-runtime-settings-salt-v1', 'utf8');
const ENC_PREFIX = 'enc:v1:';
const BASE64URL_NONEMPTY_RE = /^[A-Za-z0-9_-]+$/;
const BASE64URL_ANY_RE = /^[A-Za-z0-9_-]*$/;

export const NON_SECRET_RUNTIME_SETTING_KEYS = new Set<string>([
  'LLM_CHAIN',
  'LLM_TOOL_PROFILE',
  'GEMINI_MODEL',
  'GEMINI_FALLBACK_MODELS',
  'OPENAI_BASE_URL',
  'OLLAMA_BASE_URL',
  'CALENDAR_BACKEND',
  'CALDAV_URL',
  'CALDAV_USERNAME',
  'CALDAV_CALENDAR_NAME',
  'IMAP_HOST',
  'IMAP_PORT',
  'IMAP_TLS',
  'IMAP_USER',
  'IMAP_MAILBOX',
  'IMAP_POLL_INTERVAL_SECONDS',
  'IMAP_ALLOWED_SENDERS',
  'GOOGLE_CLIENT_ID',
  'EVENING_CHECKIN_TIME',
]);

export const SECRET_RUNTIME_SETTING_KEYS = new Set<string>([
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'OLLAMA_API_KEY',
  'ICS_URLS',
  'CALDAV_PASSWORD',
  'IMAP_PASSWORD',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REFRESH_TOKEN',
  'BRAVE_SEARCH_API_KEY',
]);

export const ALLOWED_RUNTIME_SETTING_KEYS = new Set<string>([
  ...NON_SECRET_RUNTIME_SETTING_KEYS,
  ...SECRET_RUNTIME_SETTING_KEYS,
]);

export type MasterKeySource = 'KAIROS_MASTER_KEY' | 'MCP_AUTH_TOKEN' | 'none';

export interface ResolvedMasterKey {
  writable: boolean;
  source: MasterKeySource;
  keyMaterial?: string;
  reason?: string;
}

export interface ValidatedSettingsPatch {
  updates: Map<string, string>;
  resets: string[];
}

export interface PublicSettingEntry {
  key: string;
  isSecret: boolean;
  configured: boolean;
  source: 'ui' | 'env' | 'none';
  value?: string;
  hint?: string | null;
}

export interface PublicSettingsSnapshot {
  writable: boolean;
  keySource: MasterKeySource;
  reason?: string;
  corruptedKeys: string[];
  settings: Record<string, PublicSettingEntry>;
}

export class RuntimeSettingsReadOnlyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeSettingsReadOnlyError';
  }
}

export function resolveRuntimeMasterKey(env: NodeJS.ProcessEnv = process.env): ResolvedMasterKey {
  const explicitMasterRaw = env.KAIROS_MASTER_KEY;
  if (typeof explicitMasterRaw === 'string' && explicitMasterRaw.length > 0) {
    const trimmed = explicitMasterRaw.trim();
    if (
      trimmed.length < MIN_MASTER_KEY_LENGTH ||
      Buffer.byteLength(trimmed, 'utf8') < MIN_MASTER_KEY_LENGTH
    ) {
      return {
        writable: false,
        source: 'none',
        reason: 'KAIROS_MASTER_KEY must be at least 32 characters',
      };
    }
    return {
      writable: true,
      source: 'KAIROS_MASTER_KEY',
      keyMaterial: trimmed,
    };
  }

  const mcpTokenRaw = env.MCP_AUTH_TOKEN;
  if (typeof mcpTokenRaw === 'string') {
    const trimmed = mcpTokenRaw.trim();
    if (
      trimmed.length >= MIN_MASTER_KEY_LENGTH &&
      Buffer.byteLength(trimmed, 'utf8') >= MIN_MASTER_KEY_LENGTH
    ) {
      return {
        writable: true,
        source: 'MCP_AUTH_TOKEN',
        keyMaterial: trimmed,
      };
    }
  }

  return {
    writable: false,
    source: 'none',
    reason:
      'Configure KAIROS_MASTER_KEY (>= 32 chars) or MCP_AUTH_TOKEN (>= 32 chars) to enable writable runtime settings',
  };
}

function deriveSettingKey(keyMaterial: string, settingKey: string): Buffer {
  const info = Buffer.from(`kairos:runtime_settings:v1:${settingKey}`, 'utf8');
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(keyMaterial, 'utf8'), HKDF_SALT, info, 32)
  );
}

export function encryptRuntimeSecret(
  keyMaterial: string,
  settingKey: string,
  plaintext: string
): string {
  const derivedKey = deriveSettingKey(keyMaterial, settingKey);
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(settingKey, 'utf8'));
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENC_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`;
  } finally {
    derivedKey.fill(0);
  }
}

export function decryptRuntimeSecret(
  keyMaterial: string,
  settingKey: string,
  encoded: string
): string {
  if (typeof encoded !== 'string' || !encoded.startsWith(ENC_PREFIX)) {
    throw new Error(`Runtime setting "${settingKey}" is missing enc:v1 prefix`);
  }
  const body = encoded.slice(ENC_PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 3) {
    throw new Error(`Malformed encrypted runtime setting "${settingKey}"`);
  }
  const [ivB64, tagB64, ctB64] = parts;
  if (
    !BASE64URL_NONEMPTY_RE.test(ivB64) ||
    !BASE64URL_NONEMPTY_RE.test(tagB64) ||
    !BASE64URL_ANY_RE.test(ctB64)
  ) {
    throw new Error(`Invalid base64url encoding in runtime setting "${settingKey}"`);
  }
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const ct = Buffer.from(ctB64, 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error(`Invalid nonce/tag length in runtime setting "${settingKey}"`);
  }

  const derivedKey = deriveSettingKey(keyMaterial, settingKey);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(settingKey, 'utf8'));
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
    return pt.toString('utf8');
  } finally {
    derivedKey.fill(0);
  }
}

export function maskSecretHint(key: string, value: string | undefined): string | null {
  const val = typeof value === 'string' ? value : '';
  if (!val) return null;
  if (key === 'ICS_URLS') {
    const count = parseIcsUrls(val).length;
    return `${count} feed(s) configured`;
  }
  if (val.length < 16) {
    return '••••••••';
  }
  return `••••••••${val.slice(-2)}`;
}

export interface RuntimeSettingsStoreDeps {
  db: KairosDb;
  baseEnv?: NodeJS.ProcessEnv;
  warnFn?: (msg: string) => void;
}

export class RuntimeSettingsStore {
  private readonly db: KairosDb;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly warnFn: (msg: string) => void;
  private readonly masterKey: ResolvedMasterKey;

  constructor(deps: RuntimeSettingsStoreDeps) {
    this.db = deps.db;
    this.baseEnv = { ...(deps.baseEnv ?? process.env) };
    this.warnFn = deps.warnFn ?? ((msg) => console.warn(msg));
    this.masterKey = resolveRuntimeMasterKey(this.baseEnv);
  }

  isWritable(): boolean {
    return this.masterKey.writable;
  }

  getWritabilityStatus(): { writable: boolean; source: MasterKeySource; reason?: string } {
    return {
      writable: this.masterKey.writable,
      source: this.masterKey.source,
      ...(this.masterKey.reason ? { reason: this.masterKey.reason } : {}),
    };
  }

  validatePatchInput(patch: Record<string, string | null>): ValidatedSettingsPatch {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('Settings patch must be a plain JSON object.');
    }
    const updates = new Map<string, string>();
    const resets: string[] = [];

    for (const key of Object.keys(patch)) {
      if (!ALLOWED_RUNTIME_SETTING_KEYS.has(key)) {
        throw new Error(`Disallowed or unknown runtime setting key: "${key}".`);
      }
      const rawVal = patch[key];
      if (rawVal === null) {
        resets.push(key);
        continue;
      }
      if (typeof rawVal !== 'string') {
        throw new Error(`Runtime setting "${key}" must be a string or null.`);
      }
      if (/[\0\r\n]/.test(rawVal)) {
        throw new Error(`Runtime setting "${key}" contains disallowed control characters.`);
      }
      if (rawVal.length > MAX_SETTING_VALUE_CHARS) {
        throw new Error(
          `Runtime setting "${key}" exceeds maximum length (${MAX_SETTING_VALUE_CHARS} chars).`
        );
      }
      updates.set(key, rawVal.trim());
    }

    return { updates, resets };
  }

  loadOverrides(): { overrides: Record<string, string>; corruptedKeys: string[] } {
    const rows = this.db.listRuntimeSettings();
    const overrides: Record<string, string> = {};
    const corruptedKeys: string[] = [];

    for (const row of rows) {
      if (!ALLOWED_RUNTIME_SETTING_KEYS.has(row.key)) {
        this.warnFn(`[Settings] Ignoring unknown runtime setting key "${row.key}"`);
        continue;
      }

      if (SECRET_RUNTIME_SETTING_KEYS.has(row.key)) {
        if (!row.value.startsWith(ENC_PREFIX) || !this.masterKey.writable || !this.masterKey.keyMaterial) {
          corruptedKeys.push(row.key);
          this.warnFn(`[Settings] Skipping undecryptable runtime setting "${row.key}"`);
          continue;
        }
        try {
          const decrypted = decryptRuntimeSecret(this.masterKey.keyMaterial, row.key, row.value);
          if (/[\0\r\n]/.test(decrypted)) {
            corruptedKeys.push(row.key);
            this.warnFn(`[Settings] Skipping undecryptable runtime setting "${row.key}"`);
            continue;
          }
          overrides[row.key] = decrypted;
        } catch {
          corruptedKeys.push(row.key);
          this.warnFn(`[Settings] Skipping undecryptable runtime setting "${row.key}"`);
        }
      } else {
        if (/[\0\r\n]/.test(row.value) || row.value.startsWith(ENC_PREFIX)) {
          corruptedKeys.push(row.key);
          this.warnFn(`[Settings] Skipping invalid runtime setting "${row.key}"`);
          continue;
        }
        overrides[row.key] = row.value;
      }
    }

    return { overrides, corruptedKeys };
  }

  buildEffectiveEnv(extraCandidatePatch?: ValidatedSettingsPatch): NodeJS.ProcessEnv {
    const effective: NodeJS.ProcessEnv = { ...this.baseEnv };
    const { overrides } = this.loadOverrides();

    for (const [k, v] of Object.entries(overrides)) {
      effective[k] = v;
    }

    if (extraCandidatePatch) {
      for (const k of extraCandidatePatch.resets) {
        if (Object.prototype.hasOwnProperty.call(this.baseEnv, k)) {
          effective[k] = this.baseEnv[k];
        } else {
          delete effective[k];
        }
      }
      for (const [k, v] of extraCandidatePatch.updates.entries()) {
        effective[k] = v;
      }
    }

    return effective;
  }

  commitValidatedPatch(validated: ValidatedSettingsPatch, nowMs: number = Date.now()): void {
    if (!this.masterKey.writable || !this.masterKey.keyMaterial) {
      throw new RuntimeSettingsReadOnlyError(
        this.masterKey.reason || 'Runtime settings store is read-only.'
      );
    }

    const upserts: Array<{ key: string; value: string; isSecret: boolean }> = [];
    for (const [key, value] of validated.updates.entries()) {
      const isSecret = SECRET_RUNTIME_SETTING_KEYS.has(key);
      if (isSecret) {
        upserts.push({
          key,
          value: encryptRuntimeSecret(this.masterKey.keyMaterial, key, value),
          isSecret: true,
        });
      } else {
        upserts.push({
          key,
          value,
          isSecret: false,
        });
      }
    }

    this.db.applyRuntimeSettingsBatch(upserts, validated.resets, nowMs);
  }

  getPublicSettingsSnapshot(): PublicSettingsSnapshot {
    const { overrides, corruptedKeys } = this.loadOverrides();
    const settings: Record<string, PublicSettingEntry> = {};

    for (const key of ALLOWED_RUNTIME_SETTING_KEYS) {
      const isSecret = SECRET_RUNTIME_SETTING_KEYS.has(key);
      const hasUiOverride = Object.prototype.hasOwnProperty.call(overrides, key);
      const baseVal = typeof this.baseEnv[key] === 'string' ? this.baseEnv[key]!.trim() : '';
      const effectiveVal = hasUiOverride ? overrides[key] : baseVal;
      const source: 'ui' | 'env' | 'none' = hasUiOverride ? 'ui' : baseVal ? 'env' : 'none';

      if (isSecret) {
        settings[key] = {
          key,
          isSecret: true,
          configured: effectiveVal.length > 0,
          hint: maskSecretHint(key, effectiveVal),
          source,
        };
      } else {
        settings[key] = {
          key,
          isSecret: false,
          configured: effectiveVal.length > 0,
          value: effectiveVal,
          source,
        };
      }
    }

    return {
      writable: this.masterKey.writable,
      keySource: this.masterKey.source,
      ...(this.masterKey.reason ? { reason: this.masterKey.reason } : {}),
      corruptedKeys,
      settings,
    };
  }
}
