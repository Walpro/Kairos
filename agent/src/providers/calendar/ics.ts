import { isValidYmd, type ListCalendarOptions } from '../../google';
import {
  pinnedHttpGet,
  resolveAndValidateExternalUrl,
  type DnsLookupFn,
} from '../../security';
import type { CalendarProvider, CalendarProviderStatus } from './index';

export const MAX_ICS_FETCH_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DEFAULT_ICS_CACHE_TTL_MS = 5 * 60_000;
export const DEFAULT_ICS_FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const MAX_VEVENTS_PER_FEED = 25_000;
const MAX_EXDATES_PER_EVENT = 500;
const MAX_RDATES_PER_EVENT = 500;
const MAX_EVENT_DURATION_DAYS = 3660;
const MAX_EVENT_DURATION_MS = MAX_EVENT_DURATION_DAYS * 86_400_000;
const MAX_RRULE_INTERVAL = 10_000;
const MAX_CANDIDATES_PER_EVENT = 2_000;
const MAX_TOTAL_EXPANSION_STEPS = 10_000;
const MAX_TZ_CACHE_ENTRIES = 512;
const MAX_ICU_TZ_PROBES_PER_PARSE = 32;
const DEFAULT_LOOKAHEAD_DAYS = 90;
const MAX_WINDOW_DAYS = 400;
const DAY_MS = 86_400_000;
const MAX_SAFE_DATE_MS = 8_600_000_000_000_000;

const WINDOWS_TIMEZONE_MAP: Record<string, string> = {
  utc: 'UTC',
  'coordinated universal time': 'UTC',
  gmt: 'UTC',
  'gmt standard time': 'Europe/London',
  'greenwich standard time': 'UTC',
  'w. europe standard time': 'Europe/Berlin',
  'central europe standard time': 'Europe/Berlin',
  'central european standard time': 'Europe/Berlin',
  'romance standard time': 'Europe/Paris',
  'eastern standard time': 'America/New_York',
  'central standard time': 'America/Chicago',
  'mountain standard time': 'America/Denver',
  'pacific standard time': 'America/Los_Angeles',
  'tokyo standard time': 'Asia/Tokyo',
  'aus eastern standard time': 'Australia/Sydney',
};

const WEEKDAY_TO_NUM: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

const SUPPORTED_IANA_ZONES: Set<string> = (() => {
  const zones = new Set<string>(['UTC', 'GMT', 'Etc/UTC']);
  try {
    for (const tz of Intl.supportedValuesOf('timeZone')) {
      zones.add(tz);
    }
  } catch {
    // Fallback gracefully if ICU list is unavailable
  }
  return zones;
})();

const dtfCache = new Map<string, Intl.DateTimeFormat>();
const ymdDtfCache = new Map<string, Intl.DateTimeFormat>();
const hmDtfCache = new Map<string, Intl.DateTimeFormat>();
const tzValidCache = new Map<string, boolean>();
const tzInvalidCache = new Map<string, true>();
let activeIcuProbesRemaining = MAX_ICU_TZ_PROBES_PER_PARSE;

function isValidIanaTimezone(tz: string): boolean {
  if (!tz || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) {
    return false;
  }
  if (SUPPORTED_IANA_ZONES.has(tz)) {
    return true;
  }
  // Reject non-slash garbage strings without invoking slow ICU exceptions
  if (!tz.includes('/')) {
    return false;
  }
  const cached = tzValidCache.get(tz);
  if (cached !== undefined) return cached;
  if (tzInvalidCache.has(tz)) return false;
  if (activeIcuProbesRemaining <= 0) return false;
  activeIcuProbesRemaining--;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    if (tzValidCache.size < MAX_TZ_CACHE_ENTRIES) {
      tzValidCache.set(tz, true);
    }
    return true;
  } catch {
    // Bounded negative cache prevents repeated ICU RangeError storms on slash-TZIDs
    if (tzInvalidCache.size >= MAX_TZ_CACHE_ENTRIES) {
      const oldestKey = tzInvalidCache.keys().next().value;
      if (oldestKey !== undefined) tzInvalidCache.delete(oldestKey);
    }
    tzInvalidCache.set(tz, true);
    return false;
  }
}

export function normalizeIcsTimezone(tzid: string | undefined, fallbackTz: string): string {
  const safeFallback = fallbackTz && isValidIanaTimezone(fallbackTz) ? fallbackTz : 'UTC';
  if (!tzid) return safeFallback;

  const cleaned = tzid.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return safeFallback;

  const mapped = WINDOWS_TIMEZONE_MAP[cleaned.toLowerCase()];
  if (mapped && isValidIanaTimezone(mapped)) {
    return mapped;
  }

  if (isValidIanaTimezone(cleaned)) {
    return cleaned;
  }

  // Handle prefixed TZIDs like "/mozilla.org/20050126_1/Europe/Berlin"
  if (!cleaned.includes('/')) {
    return safeFallback;
  }
  const withoutLeadingSlash = cleaned.replace(/^\/+/, '');
  if (withoutLeadingSlash !== cleaned && isValidIanaTimezone(withoutLeadingSlash)) {
    return withoutLeadingSlash;
  }
  const slashParts = withoutLeadingSlash.split('/').filter(Boolean);
  for (let i = 1; i < slashParts.length; i++) {
    const candidate = slashParts.slice(i).join('/');
    if (isValidIanaTimezone(candidate)) {
      return candidate;
    }
  }

  return safeFallback;
}

function getPartsFormatter(timezone: string): Intl.DateTimeFormat {
  let dtf = dtfCache.get(timezone);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    if (dtfCache.size < MAX_TZ_CACHE_ENTRIES) {
      dtfCache.set(timezone, dtf);
    }
  }
  return dtf;
}

function getLocalPartsAsUtcMs(utcMs: number, timezone: string): number {
  const parts = getPartsFormatter(timezone).formatToParts(new Date(utcMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
    }
  }
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

export function zonedLocalToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timezone: string
): number {
  const safeTz = timezone && isValidIanaTimezone(timezone) ? timezone : 'UTC';
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(utcGuess) || Math.abs(utcGuess) > MAX_SAFE_DATE_MS) {
    return NaN;
  }
  if (safeTz === 'UTC') {
    return utcGuess;
  }
  const offset1 = getLocalPartsAsUtcMs(utcGuess, safeTz) - utcGuess;
  const pass1 = utcGuess - offset1;
  const offset2 = getLocalPartsAsUtcMs(pass1, safeTz) - pass1;
  return utcGuess - offset2;
}

function formatYmdInTz(date: Date, timezone: string): string {
  const safeTz = isValidIanaTimezone(timezone) ? timezone : 'UTC';
  let dtf = ymdDtfCache.get(safeTz);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    if (ymdDtfCache.size < MAX_TZ_CACHE_ENTRIES) {
      ymdDtfCache.set(safeTz, dtf);
    }
  }
  return dtf.format(date);
}

function formatHmInTz(date: Date, timezone: string): string {
  const safeTz = isValidIanaTimezone(timezone) ? timezone : 'UTC';
  let dtf = hmDtfCache.get(safeTz);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-GB', {
      timeZone: safeTz,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    if (hmDtfCache.size < MAX_TZ_CACHE_ENTRIES) {
      hmDtfCache.set(safeTz, dtf);
    }
  }
  return dtf.format(date);
}

function ymdToEpochDay(y: number, m: number, d: number): number {
  return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
}

function epochDayToYmdParts(dayNum: number): { y: number; m: number; d: number } {
  const dt = new Date(dayNum * DAY_MS);
  return {
    y: dt.getUTCFullYear(),
    m: dt.getUTCMonth() + 1,
    d: dt.getUTCDate(),
  };
}

function formatYmdParts(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function addDaysYmd(y: number, m: number, d: number, delta: number): { y: number; m: number; d: number } {
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function weekdayOfYmd(y: number, m: number, d: number): number {
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=SU..6=SA
}

function diffDaysYmd(startYmd: string, endYmd: string): number {
  const [sy, sm, sd] = startYmd.split('-').map(Number);
  const [ey, em, ed] = endYmd.split('-').map(Number);
  return ymdToEpochDay(ey, em, ed) - ymdToEpochDay(sy, sm, sd);
}

function sanitizeSingleLine(value: string, maxLen: number): string {
  const cleaned = value
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFE0E\uFE0F\uFEFF]/g, '')
    .replace(/[\x00-\x1F\x7F\u0085\u2028\u2029]+/g, ' ')
    .replace(/<\/?untrusted_(?:calendar|web)_content[^>]*>/gi, '[tag-removed]')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 1).trimEnd() + '…';
}

export function normalizeIcsUrlScheme(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (/^webcals?:\/\//i.test(trimmed)) {
    return trimmed.replace(/^webcals?:\/\//i, 'https://');
  }
  return trimmed;
}

export function parseIcsUrls(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const dedupeKey = normalizeIcsUrlScheme(trimmed);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    urls.push(trimmed);
  }
  return urls;
}

export function redactIcsUrl(rawUrl: string, index: number = 0): string {
  const prefix = `feed #${index + 1}`;
  try {
    const parsed = new URL(normalizeIcsUrlScheme(rawUrl));
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host ? `${prefix} (${host})` : prefix;
  } catch {
    return prefix;
  }
}

export function redactUrlSecretsInText(text: string, rawUrls: string[] = []): string {
  if (!text) return '';
  let out = text;

  for (let i = 0; i < rawUrls.length; i++) {
    const raw = rawUrls[i];
    if (!raw) continue;
    const replacement = redactIcsUrl(raw, i);
    out = out.split(raw).join(replacement);
    const normalized = normalizeIcsUrlScheme(raw);
    if (normalized !== raw) {
      out = out.split(normalized).join(replacement);
    }
  }

  out = out.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s)'">]+/gi, (match) => {
    try {
      const parsed = new URL(normalizeIcsUrlScheme(match));
      return `${parsed.protocol}//${parsed.hostname.toLowerCase()}/[redacted]`;
    } catch {
      return '[redacted-url]';
    }
  });

  return out;
}

export interface SafeFetchIcsOptions {
  lookupFn?: DnsLookupFn;
  fetchFn?: typeof fetch;
  maxBytes?: number;
  timeoutMs?: number;
}

async function readBodyWithHardLimit(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`ICS feed exceeds maximum size (${maxBytes} bytes)`);
    }
  }

  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new Error(`ICS feed exceeds maximum size (${maxBytes} bytes)`);
    }
    return buffer.toString('utf8').replace(/^\uFEFF/, '');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`ICS feed exceeds maximum size (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  }

  const combined = Buffer.concat(chunks);
  return combined.toString('utf8').replace(/^\uFEFF/, '');
}

export async function safeFetchIcsFeed(
  rawUrl: string,
  opts: SafeFetchIcsOptions = {}
): Promise<string> {
  const maxBytes = opts.maxBytes ?? MAX_ICS_FETCH_BYTES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_ICS_FETCH_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  const headers: Record<string, string> = {
    'User-Agent': 'KairosPersonalAssistant/2.0',
    Accept: 'text/calendar,text/plain;q=0.9,*/*;q=0.1',
  };

  try {
    let target = await resolveAndValidateExternalUrl(
      normalizeIcsUrlScheme(rawUrl),
      opts.lookupFn
    );
    if (target.url.protocol !== 'https:') {
      throw new Error('ICS feeds require HTTPS or webcal://');
    }

    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      let status: number;
      let location: string | undefined;
      let body: string | undefined;

      if (opts.fetchFn) {
        const response = await opts.fetchFn(target.url.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers,
        });
        status = response.status;
        if (status >= 300 && status < 400) {
          await response.body?.cancel().catch(() => {});
          location = response.headers.get('location') ?? undefined;
        } else if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`HTTP ${status}`);
        } else {
          body = await readBodyWithHardLimit(response, maxBytes);
        }
      } else {
        const response = await pinnedHttpGet(target, {
          maxBytes,
          signal,
          headers,
          truncateOnLimit: false,
        });
        status = response.status;
        if (status >= 300 && status < 400) {
          location = response.headers['location'];
        } else if (status < 200 || status >= 300) {
          throw new Error(`HTTP ${status}`);
        } else {
          body = response.body;
        }
      }

      if (status >= 300 && status < 400) {
        if (!location) {
          throw new Error(`Redirect response (${status}) missing Location header`);
        }
        if (redirects === MAX_REDIRECTS) {
          throw new Error('Too many redirects');
        }
        const resolvedNext = new URL(location, target.url).toString();
        target = await resolveAndValidateExternalUrl(
          normalizeIcsUrlScheme(resolvedNext),
          opts.lookupFn
        );
        if (target.url.protocol !== 'https:') {
          throw new Error('ICS feeds require HTTPS or webcal://');
        }
        continue;
      }

      return body ?? '';
    }

    throw new Error('Failed to fetch ICS feed');
  } catch (err: any) {
    const safeMsg = redactUrlSecretsInText(err?.message || String(err), [rawUrl]);
    const wrapped = new Error(safeMsg);
    if (err?.name) wrapped.name = err.name;
    throw wrapped;
  }
}

interface ParsedIcsDateValue {
  kind: 'date' | 'datetime';
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  ss: number;
  ymd: string;
  isUtc: boolean;
  tzid?: string;
  utcMs?: number;
}

interface ByDayToken {
  ordinal?: number;
  weekday: number; // 0=SU..6=SA
}

interface ParsedRRule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  interval: number;
  count?: number;
  until?: ParsedIcsDateValue;
  wkst: number; // 0=SU..6=SA
  byDay?: ByDayToken[];
  byMonth?: number[];
  byMonthDay?: number[];
  bySetPos?: number[];
}

export interface ParsedIcsEvent {
  uid: string;
  summary: string;
  location?: string;
  status?: string;
  transparent: boolean;
  start: ParsedIcsDateValue;
  durationMs: number;
  durationDays: number;
  recurrenceTimezone: string;
  rrule?: ParsedRRule;
  exdates: ParsedIcsDateValue[];
  rdates: ParsedIcsDateValue[];
  recurrenceId?: ParsedIcsDateValue;
}

export interface ParsedIcsCalendar {
  calendarName?: string;
  calendarTimezone?: string;
  events: ParsedIcsEvent[];
}

export interface ExpandedIcsEvent {
  uid: string;
  summary: string;
  location?: string;
  startMs: number;
  endMs: number;
  allDay: boolean;
  startYmd: string;
  endYmdExclusive?: string;
  transparent: boolean;
  recurring: boolean;
  calendarName?: string;
  feedLabel?: string;
}

interface ContentLine {
  name: string;
  params: Record<string, string>;
  value: string;
}

function splitOutsideQuotes(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === delimiter && !inQuotes) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function parseContentLine(line: string): ContentLine | null {
  let colonIdx = -1;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ':' && !inQuotes) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx === -1) return null;

  const left = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const tokens = splitOutsideQuotes(left, ';');
  const name = tokens[0].trim().toUpperCase();
  if (!name) return null;

  const params: Record<string, string> = {};
  for (let i = 1; i < tokens.length; i++) {
    const rawParam = tokens[i];
    const eqIdx = rawParam.indexOf('=');
    if (eqIdx === -1) continue;
    const pName = rawParam.slice(0, eqIdx).trim().toUpperCase();
    let pVal = rawParam.slice(eqIdx + 1).trim();
    if (pVal.startsWith('"') && pVal.endsWith('"') && pVal.length >= 2) {
      pVal = pVal.slice(1, -1);
    }
    params[pName] = pVal;
  }

  return { name, params, value };
}

function unescapeIcsText(raw: string): string {
  return raw.replace(/\\([nN,;\\])/g, (_, ch: string) => {
    if (ch === 'n' || ch === 'N') return '\n';
    return ch;
  });
}

function parseIcsDateValue(
  rawValue: string,
  params: Record<string, string>,
  fallbackTz: string
): ParsedIcsDateValue | null {
  const trimmed = rawValue.trim();
  const valueType = (params.VALUE || '').toUpperCase();

  if (valueType === 'DATE' || /^\d{8}$/.test(trimmed)) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const ymd = formatYmdParts(y, mo, d);
    if (!isValidYmd(ymd)) return null;
    return {
      kind: 'date',
      y,
      m: mo,
      d,
      hh: 0,
      mm: 0,
      ss: 0,
      ymd,
      isUtc: false,
    };
  }

  const dtMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i.exec(trimmed);
  if (!dtMatch) return null;

  const y = Number(dtMatch[1]);
  const mo = Number(dtMatch[2]);
  const d = Number(dtMatch[3]);
  const hh = Number(dtMatch[4]);
  const mm = Number(dtMatch[5]);
  const ss = dtMatch[6] ? Number(dtMatch[6]) : 0;
  const isUtc = Boolean(dtMatch[7]);
  const ymd = formatYmdParts(y, mo, d);
  if (!isValidYmd(ymd) || hh > 23 || mm > 59 || ss > 59) return null;

  const tzid = isUtc ? 'UTC' : normalizeIcsTimezone(params.TZID, fallbackTz);
  const utcMs = isUtc
    ? Date.UTC(y, mo - 1, d, hh, mm, ss)
    : zonedLocalToUtcMs(y, mo, d, hh, mm, ss, tzid);
  if (!Number.isFinite(utcMs)) return null;

  return {
    kind: 'datetime',
    y,
    m: mo,
    d,
    hh,
    mm,
    ss,
    ymd,
    isUtc,
    tzid,
    utcMs,
  };
}

function parseIcsDurationMs(raw: string): { ms: number; days: number } | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(
    raw.trim()
  );
  if (!m) return null;
  if (m[1] === '-') return { ms: 0, days: 0 };
  const weeks = m[2] ? Math.min(MAX_EVENT_DURATION_DAYS, Number(m[2])) : 0;
  const days = m[3] ? Math.min(MAX_EVENT_DURATION_DAYS, Number(m[3])) : 0;
  const hours = m[4] ? Math.min(MAX_EVENT_DURATION_DAYS * 24, Number(m[4])) : 0;
  const mins = m[5] ? Math.min(MAX_EVENT_DURATION_DAYS * 1440, Number(m[5])) : 0;
  const secs = m[6] ? Math.min(MAX_EVENT_DURATION_DAYS * 86_400, Number(m[6])) : 0;
  const rawTotalDays = weeks * 7 + days;
  const clampedDays = Math.max(0, Math.min(MAX_EVENT_DURATION_DAYS, rawTotalDays));
  const rawTotalMs = (((rawTotalDays * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
  const clampedMs = Number.isFinite(rawTotalMs)
    ? Math.max(0, Math.min(MAX_EVENT_DURATION_MS, rawTotalMs))
    : MAX_EVENT_DURATION_MS;
  return { ms: clampedMs, days: clampedDays };
}

function parseRRule(raw: string, fallbackTz: string): ParsedRRule | null {
  const map: Record<string, string> = {};
  for (const part of raw.trim().replace(/^RRULE:/i, '').split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim().toUpperCase();
    const v = part.slice(eqIdx + 1).trim();
    if (k && v) map[k] = v;
  }

  const freq = (map.FREQ || '').toUpperCase();
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') {
    return null;
  }

  const intervalRaw = map.INTERVAL ? Number(map.INTERVAL) : 1;
  const interval =
    Number.isInteger(intervalRaw) && intervalRaw >= 1
      ? Math.min(MAX_RRULE_INTERVAL, intervalRaw)
      : 1;

  let count: number | undefined;
  if (map.COUNT !== undefined) {
    const c = Number(map.COUNT);
    if (Number.isInteger(c) && c >= 0) {
      count = c;
    }
  }

  let until: ParsedIcsDateValue | undefined;
  if (map.UNTIL) {
    until = parseIcsDateValue(map.UNTIL, {}, fallbackTz) ?? undefined;
  }

  const wkstRaw = (map.WKST || 'MO').toUpperCase();
  const wkst = WEEKDAY_TO_NUM[wkstRaw] ?? 1;

  let byDay: ByDayToken[] | undefined;
  if (map.BYDAY) {
    const tokens: ByDayToken[] = [];
    for (const item of map.BYDAY.split(',')) {
      const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(item.trim());
      if (!m) continue;
      const weekday = WEEKDAY_TO_NUM[m[2].toUpperCase()];
      const ordinal = m[1] !== undefined ? Number(m[1]) : undefined;
      if (ordinal !== undefined && (ordinal === 0 || Math.abs(ordinal) > 53)) continue;
      tokens.push({ ordinal, weekday });
    }
    if (tokens.length > 0) byDay = tokens;
  }

  let byMonth: number[] | undefined;
  if (map.BYMONTH) {
    const nums = map.BYMONTH.split(',')
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 12);
    if (nums.length > 0) byMonth = Array.from(new Set(nums)).sort((a, b) => a - b);
  }

  let byMonthDay: number[] | undefined;
  if (map.BYMONTHDAY) {
    const nums = map.BYMONTHDAY.split(',')
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isInteger(n) && n !== 0 && Math.abs(n) <= 31);
    if (nums.length > 0) byMonthDay = Array.from(new Set(nums));
  }

  let bySetPos: number[] | undefined;
  if (map.BYSETPOS) {
    const nums = map.BYSETPOS.split(',')
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isInteger(n) && n !== 0 && Math.abs(n) <= 366);
    if (nums.length > 0) bySetPos = Array.from(new Set(nums));
  }

  return { freq, interval, count, until, wkst, byDay, byMonth, byMonthDay, bySetPos };
}

interface RawVEventBuilder {
  uid: string;
  summary: string;
  location?: string;
  status?: string;
  transparent: boolean;
  start?: ParsedIcsDateValue;
  end?: ParsedIcsDateValue;
  durationRaw?: string;
  rruleRaw?: string;
  exdates: ParsedIcsDateValue[];
  rdates: ParsedIcsDateValue[];
  recurrenceId?: ParsedIcsDateValue;
}

export function parseIcsCalendar(
  icsText: string,
  defaultTimezone: string = 'UTC',
  secretUrls: string[] = []
): ParsedIcsCalendar {
  activeIcuProbesRemaining = MAX_ICU_TZ_PROBES_PER_PARSE;
  try {
  const safeDefaultTz = isValidIanaTimezone(defaultTimezone) ? defaultTimezone : 'UTC';
  const unfolded = icsText.replace(/^\uFEFF/, '').replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);

  // Pre-scan VCALENDAR-level X-WR-TIMEZONE so VEVENTs appearing before it still inherit it
  let calendarName: string | undefined;
  let calendarTimezone: string | undefined;
  {
    const preStack: string[] = [];
    for (const rawLine of lines) {
      if (!rawLine) continue;
      if (rawLine.startsWith('BEGIN:') || rawLine.startsWith('begin:')) {
        preStack.push(rawLine.slice(6).trim().toUpperCase());
        continue;
      }
      if (rawLine.startsWith('END:') || rawLine.startsWith('end:')) {
        const comp = rawLine.slice(4).trim().toUpperCase();
        if (preStack.at(-1) === comp) preStack.pop();
        else {
          const idx = preStack.lastIndexOf(comp);
          if (idx !== -1) preStack.splice(idx);
        }
        continue;
      }
      if (preStack.at(-1) === 'VCALENDAR') {
        const parsed = parseContentLine(rawLine);
        if (!parsed) continue;
        if (parsed.name === 'X-WR-TIMEZONE') {
          calendarTimezone = normalizeIcsTimezone(parsed.value, safeDefaultTz);
        } else if (parsed.name === 'X-WR-CALNAME') {
          const safeName = sanitizeSingleLine(
            redactUrlSecretsInText(unescapeIcsText(parsed.value), secretUrls),
            40
          );
          if (safeName) calendarName = safeName;
        }
      }
    }
  }

  const stack: string[] = [];
  let currentEvent: RawVEventBuilder | null = null;
  const rawEvents: RawVEventBuilder[] = [];
  const eventFallbackTz = calendarTimezone || safeDefaultTz;

  for (const rawLine of lines) {
    if (!rawLine) continue;
    const parsed = parseContentLine(rawLine);
    if (!parsed) continue;

    if (parsed.name === 'BEGIN') {
      const comp = parsed.value.trim().toUpperCase();
      stack.push(comp);
      if (
        comp === 'VEVENT' &&
        stack.length === 2 &&
        stack[0] === 'VCALENDAR' &&
        rawEvents.length < MAX_VEVENTS_PER_FEED
      ) {
        currentEvent = {
          uid: '',
          summary: '(Untitled)',
          transparent: false,
          exdates: [],
          rdates: [],
        };
      }
      continue;
    }

    if (parsed.name === 'END') {
      const comp = parsed.value.trim().toUpperCase();
      if (comp === 'VEVENT' && currentEvent && stack.at(-1) === 'VEVENT') {
        rawEvents.push(currentEvent);
        currentEvent = null;
      }
      if (stack.at(-1) === comp) {
        stack.pop();
      } else {
        const idx = stack.lastIndexOf(comp);
        if (idx !== -1) stack.splice(idx);
      }
      continue;
    }

    if (stack.at(-1) === 'VEVENT' && currentEvent) {
      switch (parsed.name) {
        case 'UID':
          currentEvent.uid = parsed.value.trim();
          break;
        case 'SUMMARY': {
          const clean = sanitizeSingleLine(
            redactUrlSecretsInText(unescapeIcsText(parsed.value), secretUrls),
            200
          );
          currentEvent.summary = clean || '(Untitled)';
          break;
        }
        case 'LOCATION': {
          const clean = sanitizeSingleLine(
            redactUrlSecretsInText(unescapeIcsText(parsed.value), secretUrls),
            120
          );
          if (clean) currentEvent.location = clean;
          break;
        }
        case 'STATUS':
          currentEvent.status = parsed.value.trim().toUpperCase();
          break;
        case 'TRANSP':
          currentEvent.transparent = parsed.value.trim().toUpperCase() === 'TRANSPARENT';
          break;
        case 'DTSTART': {
          const dt = parseIcsDateValue(parsed.value, parsed.params, eventFallbackTz);
          if (dt) currentEvent.start = dt;
          break;
        }
        case 'DTEND': {
          const dt = parseIcsDateValue(parsed.value, parsed.params, eventFallbackTz);
          if (dt) currentEvent.end = dt;
          break;
        }
        case 'DURATION':
          currentEvent.durationRaw = parsed.value.trim();
          break;
        case 'RRULE':
          currentEvent.rruleRaw = parsed.value.trim();
          break;
        case 'RECURRENCE-ID': {
          const dt = parseIcsDateValue(parsed.value, parsed.params, eventFallbackTz);
          if (dt) currentEvent.recurrenceId = dt;
          break;
        }
        case 'EXDATE': {
          if (currentEvent.exdates.length >= MAX_EXDATES_PER_EVENT) break;
          const hoistedTz = parsed.params.TZID
            ? normalizeIcsTimezone(parsed.params.TZID, eventFallbackTz)
            : eventFallbackTz;
          const dateParams: Record<string, string> = parsed.params.VALUE
            ? { VALUE: parsed.params.VALUE, TZID: hoistedTz }
            : { TZID: hoistedTz };
          for (const piece of parsed.value.split(',')) {
            if (currentEvent.exdates.length >= MAX_EXDATES_PER_EVENT) break;
            const dt = parseIcsDateValue(piece, dateParams, hoistedTz);
            if (dt) currentEvent.exdates.push(dt);
          }
          break;
        }
        case 'RDATE': {
          if (currentEvent.rdates.length >= MAX_RDATES_PER_EVENT) break;
          const hoistedTz = parsed.params.TZID
            ? normalizeIcsTimezone(parsed.params.TZID, eventFallbackTz)
            : eventFallbackTz;
          const dateParams: Record<string, string> = parsed.params.VALUE
            ? { VALUE: parsed.params.VALUE, TZID: hoistedTz }
            : { TZID: hoistedTz };
          for (const piece of parsed.value.split(',')) {
            if (currentEvent.rdates.length >= MAX_RDATES_PER_EVENT) break;
            const dt = parseIcsDateValue(piece, dateParams, hoistedTz);
            if (dt) currentEvent.rdates.push(dt);
          }
          break;
        }
      }
    }
  }

  const events: ParsedIcsEvent[] = [];

  for (const raw of rawEvents) {
    // Allow CANCELLED RECURRENCE-ID override VEVENTs that omit DTSTART so they still suppress the master occurrence
    const effectiveStart =
      raw.start ?? (raw.status === 'CANCELLED' && raw.recurrenceId ? raw.recurrenceId : undefined);
    if (!effectiveStart) continue;
    const recurrenceTimezone =
      effectiveStart.kind === 'datetime'
        ? effectiveStart.isUtc
          ? 'UTC'
          : effectiveStart.tzid || eventFallbackTz
        : eventFallbackTz;

    let durationMs = 0;
    let durationDays = 1;

    if (effectiveStart.kind === 'date') {
      if (raw.end && raw.end.kind === 'date') {
        durationDays = Math.max(
          1,
          Math.min(MAX_EVENT_DURATION_DAYS, diffDaysYmd(effectiveStart.ymd, raw.end.ymd))
        );
      } else if (raw.durationRaw) {
        const dur = parseIcsDurationMs(raw.durationRaw);
        if (dur) {
          durationDays = Math.max(
            1,
            Math.min(MAX_EVENT_DURATION_DAYS, dur.days || Math.ceil(dur.ms / DAY_MS) || 1)
          );
        }
      }
      durationMs = durationDays * DAY_MS;
    } else {
      if (
        raw.end &&
        raw.end.kind === 'datetime' &&
        effectiveStart.utcMs !== undefined &&
        raw.end.utcMs !== undefined
      ) {
        durationMs = Math.max(
          0,
          Math.min(MAX_EVENT_DURATION_MS, raw.end.utcMs - effectiveStart.utcMs)
        );
      } else if (raw.durationRaw) {
        const dur = parseIcsDurationMs(raw.durationRaw);
        if (dur) {
          durationMs = Math.max(0, Math.min(MAX_EVENT_DURATION_MS, dur.ms));
        }
      }
    }

    const rrule = raw.rruleRaw ? parseRRule(raw.rruleRaw, recurrenceTimezone) ?? undefined : undefined;

    events.push({
      uid: raw.uid,
      summary: raw.summary,
      location: raw.location,
      status: raw.status,
      transparent: raw.transparent,
      start: effectiveStart,
      durationMs,
      durationDays,
      recurrenceTimezone,
      rrule,
      exdates: raw.exdates,
      rdates: raw.rdates,
      recurrenceId: raw.recurrenceId,
    });
  }

  return { calendarName, calendarTimezone, events };
  } finally {
    activeIcuProbesRemaining = MAX_ICU_TZ_PROBES_PER_PARSE;
  }
}

interface DayTuple {
  y: number;
  m: number;
  d: number;
}

interface WorkBudget {
  remainingTotal: number;
  remainingEvent: number;
}

function consumeBudget(budget: WorkBudget, cost: number = 1): boolean {
  if (budget.remainingTotal <= 0 || budget.remainingEvent <= 0) return false;
  budget.remainingTotal -= cost;
  budget.remainingEvent -= cost;
  return budget.remainingTotal >= 0 && budget.remainingEvent >= 0;
}

function resolveByMonthDayMatches(year: number, month: number, byMonthDay: number[]): Set<number> {
  const dim = daysInMonth(year, month);
  const result = new Set<number>();
  for (const val of byMonthDay) {
    const day = val > 0 ? val : dim + 1 + val;
    if (day >= 1 && day <= dim) result.add(day);
  }
  return result;
}

function resolveByDayInMonth(year: number, month: number, byDay: ByDayToken[]): Set<number> {
  const dim = daysInMonth(year, month);
  const byWeekday = new Map<number, number[]>();
  for (let d = 1; d <= dim; d++) {
    const wd = weekdayOfYmd(year, month, d);
    let arr = byWeekday.get(wd);
    if (!arr) {
      arr = [];
      byWeekday.set(wd, arr);
    }
    arr.push(d);
  }
  const result = new Set<number>();
  for (const token of byDay) {
    const matching = byWeekday.get(token.weekday) || [];
    if (token.ordinal === undefined) {
      for (const day of matching) result.add(day);
    } else if (token.ordinal > 0) {
      const idx = token.ordinal - 1;
      if (idx >= 0 && idx < matching.length) result.add(matching[idx]);
    } else {
      const idx = matching.length + token.ordinal;
      if (idx >= 0 && idx < matching.length) result.add(matching[idx]);
    }
  }
  return result;
}

function resolveByDayInYear(
  year: number,
  byDay: ByDayToken[],
  budget: WorkBudget
): DayTuple[] {
  const isLeap = isValidYmd(formatYmdParts(year, 2, 29));
  const totalDays = isLeap ? 366 : 365;
  const byWeekday = new Map<number, DayTuple[]>();
  const startDay = ymdToEpochDay(year, 1, 1);

  for (let offset = 0; offset < totalDays; offset++) {
    if (!consumeBudget(budget)) break;
    const tuple = epochDayToYmdParts(startDay + offset);
    const wd = weekdayOfYmd(tuple.y, tuple.m, tuple.d);
    let arr = byWeekday.get(wd);
    if (!arr) {
      arr = [];
      byWeekday.set(wd, arr);
    }
    arr.push(tuple);
  }

  const seen = new Set<string>();
  const result: DayTuple[] = [];
  for (const token of byDay) {
    const matching = byWeekday.get(token.weekday) || [];
    const picked =
      token.ordinal === undefined
        ? matching
        : token.ordinal > 0
          ? matching[token.ordinal - 1]
            ? [matching[token.ordinal - 1]]
            : []
          : matching[matching.length + token.ordinal]
            ? [matching[matching.length + token.ordinal]]
            : [];
    for (const tuple of picked) {
      const key = formatYmdParts(tuple.y, tuple.m, tuple.d);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(tuple);
      }
    }
  }
  return result;
}

function applyBySetPos(candidates: DayTuple[], bySetPos: number[] | undefined): DayTuple[] {
  if (!bySetPos || bySetPos.length === 0 || candidates.length === 0) {
    return candidates;
  }
  const picked = new Set<number>();
  for (const pos of bySetPos) {
    const idx = pos > 0 ? pos - 1 : candidates.length + pos;
    if (idx >= 0 && idx < candidates.length) {
      picked.add(idx);
    }
  }
  return candidates.filter((_, idx) => picked.has(idx));
}

function sortAndDedupeDays(days: DayTuple[]): DayTuple[] {
  const map = new Map<string, DayTuple>();
  for (const d of days) {
    const key = formatYmdParts(d.y, d.m, d.d);
    if (isValidYmd(key)) {
      map.set(key, d);
    }
  }
  return Array.from(map.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map((entry) => entry[1]);
}

function generateMonthlyDays(
  year: number,
  month: number,
  startDay: number,
  rrule: ParsedRRule,
  budget: WorkBudget
): DayTuple[] {
  if (!consumeBudget(budget)) return [];
  let daySet: Set<number>;
  if (rrule.byDay && rrule.byMonthDay) {
    const fromDay = resolveByDayInMonth(year, month, rrule.byDay);
    const fromMonthDay = resolveByMonthDayMatches(year, month, rrule.byMonthDay);
    daySet = new Set<number>();
    for (const d of fromDay) {
      if (fromMonthDay.has(d)) daySet.add(d);
    }
  } else if (rrule.byDay) {
    daySet = resolveByDayInMonth(year, month, rrule.byDay);
  } else if (rrule.byMonthDay) {
    daySet = resolveByMonthDayMatches(year, month, rrule.byMonthDay);
  } else {
    daySet = new Set<number>();
    if (startDay >= 1 && startDay <= daysInMonth(year, month)) {
      daySet.add(startDay);
    }
  }
  const sorted = Array.from(daySet)
    .sort((a, b) => a - b)
    .map((d) => ({ y: year, m: month, d }));
  return applyBySetPos(sorted, rrule.bySetPos);
}

function generateYearlyDays(
  year: number,
  start: ParsedIcsDateValue,
  rrule: ParsedRRule,
  budget: WorkBudget
): DayTuple[] {
  if (!consumeBudget(budget)) return [];
  let candidates: DayTuple[] = [];
  const months = rrule.byMonth && rrule.byMonth.length > 0 ? rrule.byMonth : undefined;

  if (rrule.byDay) {
    if (months) {
      for (const month of months) {
        if (!consumeBudget(budget)) break;
        const fromDay = resolveByDayInMonth(year, month, rrule.byDay);
        if (rrule.byMonthDay) {
          const fromMonthDay = resolveByMonthDayMatches(year, month, rrule.byMonthDay);
          for (const d of fromDay) {
            if (fromMonthDay.has(d)) candidates.push({ y: year, m: month, d });
          }
        } else {
          for (const d of fromDay) candidates.push({ y: year, m: month, d });
        }
      }
    } else {
      const fromYear = resolveByDayInYear(year, rrule.byDay, budget);
      if (rrule.byMonthDay) {
        candidates = fromYear.filter((t) => {
          const allowed = resolveByMonthDayMatches(t.y, t.m, rrule.byMonthDay!);
          return allowed.has(t.d);
        });
      } else {
        candidates = fromYear;
      }
    }
  } else if (rrule.byMonthDay) {
    const targetMonths = months ?? [start.m];
    for (const month of targetMonths) {
      if (!consumeBudget(budget)) break;
      const fromMonthDay = resolveByMonthDayMatches(year, month, rrule.byMonthDay);
      for (const d of fromMonthDay) candidates.push({ y: year, m: month, d });
    }
  } else if (months) {
    for (const month of months) {
      if (start.d >= 1 && start.d <= daysInMonth(year, month)) {
        candidates.push({ y: year, m: month, d: start.d });
      }
    }
  } else {
    if (isValidYmd(formatYmdParts(year, start.m, start.d))) {
      candidates.push({ y: year, m: start.m, d: start.d });
    }
  }

  return applyBySetPos(sortAndDedupeDays(candidates), rrule.bySetPos);
}

function getOccurrenceEndAndStart(
  tuple: DayTuple,
  event: ParsedIcsEvent,
  viewerTimezone: string
): { startMs: number; endMs: number; startYmd: string; endYmdExclusive?: string; recYmd: string } | null {
  const recYmd = formatYmdParts(tuple.y, tuple.m, tuple.d);
  if (event.start.kind === 'date') {
    const endTuple = addDaysYmd(tuple.y, tuple.m, tuple.d, event.durationDays);
    const startMs = zonedLocalToUtcMs(tuple.y, tuple.m, tuple.d, 0, 0, 0, viewerTimezone);
    const endMs = zonedLocalToUtcMs(endTuple.y, endTuple.m, endTuple.d, 0, 0, 0, viewerTimezone);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
    return {
      startMs,
      endMs,
      startYmd: recYmd,
      endYmdExclusive: formatYmdParts(endTuple.y, endTuple.m, endTuple.d),
      recYmd,
    };
  }

  const startMs = zonedLocalToUtcMs(
    tuple.y,
    tuple.m,
    tuple.d,
    event.start.hh,
    event.start.mm,
    event.start.ss,
    event.recurrenceTimezone
  );
  if (!Number.isFinite(startMs)) return null;
  const endMs = Math.min(MAX_SAFE_DATE_MS, startMs + event.durationMs);
  return {
    startMs,
    endMs,
    startYmd: formatYmdInTz(new Date(startMs), viewerTimezone),
    recYmd,
  };
}

function overlapsWindow(
  startMs: number,
  endMs: number,
  windowStartMs: number,
  windowEndMs: number
): boolean {
  if (endMs > startMs) {
    return endMs > windowStartMs && startMs < windowEndMs;
  }
  return startMs >= windowStartMs && startMs < windowEndMs;
}

function buildExclusionSet(dates: ParsedIcsDateValue[]): { utcMs: Set<number>; ymds: Set<string> } {
  const utcMs = new Set<number>();
  const ymds = new Set<string>();
  for (const dt of dates) {
    if (dt.kind === 'date') {
      ymds.add(dt.ymd);
    } else if (dt.utcMs !== undefined) {
      utcMs.add(dt.utcMs);
    }
  }
  return { utcMs, ymds };
}

function getUntilBound(
  until: ParsedIcsDateValue | undefined,
  event: ParsedIcsEvent
): { untilYmd?: string; untilUtcMs?: number } {
  if (!until) return {};
  if (until.kind === 'date') {
    if (event.start.kind === 'date') {
      return { untilYmd: until.ymd };
    }
    const endOfDay = zonedLocalToUtcMs(
      until.y,
      until.m,
      until.d,
      23,
      59,
      59,
      event.recurrenceTimezone
    );
    return Number.isFinite(endOfDay) ? { untilUtcMs: endOfDay + 999 } : {};
  }
  return { untilUtcMs: until.utcMs };
}

export interface ExpandIcsOptions {
  windowStartMs: number;
  windowEndMs: number;
  timezone: string;
  feedLabel?: string;
}

export function expandIcsCalendarEvents(
  calendar: ParsedIcsCalendar,
  opts: ExpandIcsOptions
): ExpandedIcsEvent[] {
  const viewerTz = isValidIanaTimezone(opts.timezone) ? opts.timezone : 'UTC';
  const { windowStartMs, windowEndMs } = opts;
  if (
    !Number.isFinite(windowStartMs) ||
    !Number.isFinite(windowEndMs) ||
    Math.abs(windowStartMs) > MAX_SAFE_DATE_MS ||
    Math.abs(windowEndMs) > MAX_SAFE_DATE_MS
  ) {
    return [];
  }

  // Group RECURRENCE-ID overrides by UID
  const overriddenByUid = new Map<string, { utcMs: Set<number>; ymds: Set<string> }>();
  for (const ev of calendar.events) {
    if (!ev.uid || !ev.recurrenceId) continue;
    let bucket = overriddenByUid.get(ev.uid);
    if (!bucket) {
      bucket = { utcMs: new Set<number>(), ymds: new Set<string>() };
      overriddenByUid.set(ev.uid, bucket);
    }
    if (ev.recurrenceId.kind === 'date') {
      bucket.ymds.add(ev.recurrenceId.ymd);
    } else if (ev.recurrenceId.utcMs !== undefined) {
      bucket.utcMs.add(ev.recurrenceId.utcMs);
    }
  }

  const expanded: ExpandedIcsEvent[] = [];
  let remainingTotal = MAX_TOTAL_EXPANSION_STEPS;

  for (const ev of calendar.events) {
    if (remainingTotal <= 0) break;
    const isOverride = Boolean(ev.recurrenceId);
    if (ev.status === 'CANCELLED') {
      continue;
    }

    const pushOccurrence = (
      startMs: number,
      endMs: number,
      startYmd: string,
      endYmdExclusive: string | undefined,
      recurring: boolean
    ) => {
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return;
      if (!overlapsWindow(startMs, endMs, windowStartMs, windowEndMs)) return;
      expanded.push({
        uid: ev.uid,
        summary: ev.summary,
        location: ev.location,
        startMs,
        endMs,
        allDay: ev.start.kind === 'date',
        startYmd,
        endYmdExclusive,
        transparent: ev.transparent,
        recurring,
        calendarName: calendar.calendarName,
        feedLabel: opts.feedLabel,
      });
    };

    if (!ev.rrule && ev.rdates.length === 0) {
      const occ = getOccurrenceEndAndStart(
        { y: ev.start.y, m: ev.start.m, d: ev.start.d },
        ev,
        viewerTz
      );
      if (occ) {
        pushOccurrence(occ.startMs, occ.endMs, occ.startYmd, occ.endYmdExclusive, isOverride);
      }
      continue;
    }

    const budget: WorkBudget = {
      remainingTotal,
      remainingEvent: MAX_CANDIDATES_PER_EVENT,
    };

    // Build exclusion set (EXDATE + RECURRENCE-ID overrides for same UID)
    const exSet = buildExclusionSet(ev.exdates);
    const overrides = ev.uid ? overriddenByUid.get(ev.uid) : undefined;
    const isExcluded = (occStartMs: number, recYmd: string): boolean => {
      if (ev.start.kind === 'date') {
        return exSet.ymds.has(recYmd) || Boolean(overrides?.ymds.has(recYmd));
      }
      return (
        exSet.utcMs.has(occStartMs) ||
        Boolean(overrides?.utcMs.has(occStartMs)) ||
        exSet.ymds.has(recYmd) ||
        Boolean(overrides?.ymds.has(recYmd))
      );
    };

    const emittedKeys = new Set<string>();
    const dtStartDayNum = ymdToEpochDay(ev.start.y, ev.start.m, ev.start.d);
    const dtStartOcc = getOccurrenceEndAndStart(
      { y: ev.start.y, m: ev.start.m, d: ev.start.d },
      ev,
      viewerTz
    );
    if (!dtStartOcc) {
      continue;
    }

    const untilBound = getUntilBound(ev.rrule?.until, ev);

    if (ev.rrule) {
      const rrule = ev.rrule;
      const clampedDuration = Math.min(MAX_EVENT_DURATION_MS, Math.max(0, ev.durationMs));
      const searchStartMs = Math.max(
        -MAX_SAFE_DATE_MS,
        windowStartMs - clampedDuration - DAY_MS
      );
      const searchStartYmd = formatYmdInTz(new Date(searchStartMs), ev.recurrenceTimezone);
      const [ssY, ssM, ssD] = searchStartYmd.split('-').map(Number);
      const searchStartDayNum = ymdToEpochDay(ssY, ssM, ssD);

      const safeWindowEndRefMs = Math.min(MAX_SAFE_DATE_MS, windowEndMs + DAY_MS);
      const windowEndRefYmd = formatYmdInTz(new Date(safeWindowEndRefMs), ev.recurrenceTimezone);
      const [weY, weM, weD] = windowEndRefYmd.split('-').map(Number);
      const windowEndDayNum = ymdToEpochDay(weY, weM, weD);

      let emittedForCount = 0;
      let done = rrule.count === 0;

      const considerCandidate = (tuple: DayTuple): boolean => {
        if (!consumeBudget(budget)) return false;
        if (rrule.count !== undefined && emittedForCount >= rrule.count) return false;
        const dayKey = formatYmdParts(tuple.y, tuple.m, tuple.d);
        if (!isValidYmd(dayKey)) return true;

        const occ = getOccurrenceEndAndStart(tuple, ev, viewerTz);
        if (!occ) return true;
        if (ev.start.kind === 'date') {
          if (dayKey < ev.start.ymd) return true;
        } else if (occ.startMs < dtStartOcc.startMs) {
          return true;
        }

        if (untilBound.untilYmd && dayKey > untilBound.untilYmd) return false;
        if (untilBound.untilUtcMs !== undefined && occ.startMs > untilBound.untilUtcMs) return false;

        emittedForCount++;
        const dedupeKey = ev.start.kind === 'date' ? dayKey : String(occ.startMs);
        if (!emittedKeys.has(dedupeKey)) {
          emittedKeys.add(dedupeKey);
          if (!isExcluded(occ.startMs, occ.recYmd)) {
            pushOccurrence(occ.startMs, occ.endMs, occ.startYmd, occ.endYmdExclusive, true);
          }
        }
        if (rrule.count !== undefined && emittedForCount >= rrule.count) return false;
        return true;
      };

      if (!done && rrule.freq === 'DAILY') {
        let currentDayNum = dtStartDayNum;
        if (rrule.count === undefined && searchStartDayNum > currentDayNum) {
          const skip = Math.floor((searchStartDayNum - currentDayNum) / rrule.interval);
          if (skip > 0) currentDayNum += skip * rrule.interval;
        }
        while (!done && consumeBudget(budget)) {
          if (currentDayNum > windowEndDayNum) break;
          const tuple = epochDayToYmdParts(currentDayNum);
          const dayKey = formatYmdParts(tuple.y, tuple.m, tuple.d);
          if (untilBound.untilYmd && dayKey > untilBound.untilYmd) break;

          const monthOk = !rrule.byMonth || rrule.byMonth.includes(tuple.m);
          const monthDayOk =
            !rrule.byMonthDay ||
            resolveByMonthDayMatches(tuple.y, tuple.m, rrule.byMonthDay).has(tuple.d);
          const dayOk =
            !rrule.byDay ||
            rrule.byDay.some(
              (bd) => bd.ordinal === undefined && bd.weekday === weekdayOfYmd(tuple.y, tuple.m, tuple.d)
            );
          if (monthOk && monthDayOk && dayOk) {
            if (!considerCandidate(tuple)) {
              done = true;
              break;
            }
          }
          currentDayNum += rrule.interval;
        }
      } else if (!done && rrule.freq === 'WEEKLY') {
        const startWd = weekdayOfYmd(ev.start.y, ev.start.m, ev.start.d);
        const startWeekOffset = (startWd - rrule.wkst + 7) % 7;
        let weekStartDayNum = dtStartDayNum - startWeekOffset;

        const targetWeekdays =
          rrule.byDay && rrule.byDay.length > 0
            ? Array.from(new Set(rrule.byDay.map((b) => b.weekday)))
            : [startWd];
        const offsets = targetWeekdays
          .map((wd) => (wd - rrule.wkst + 7) % 7)
          .sort((a, b) => a - b);

        if (rrule.count === undefined && searchStartDayNum > weekStartDayNum) {
          const skipWeeks = Math.floor(
            (searchStartDayNum - weekStartDayNum) / (7 * rrule.interval)
          );
          if (skipWeeks > 0) weekStartDayNum += skipWeeks * 7 * rrule.interval;
        }

        while (!done && consumeBudget(budget)) {
          if (weekStartDayNum > windowEndDayNum) break;
          let candidates: DayTuple[] = [];
          for (const off of offsets) {
            const tuple = epochDayToYmdParts(weekStartDayNum + off);
            if (rrule.byMonth && !rrule.byMonth.includes(tuple.m)) continue;
            if (
              rrule.byMonthDay &&
              !resolveByMonthDayMatches(tuple.y, tuple.m, rrule.byMonthDay).has(tuple.d)
            ) {
              continue;
            }
            candidates.push(tuple);
          }
          candidates = applyBySetPos(candidates, rrule.bySetPos);
          for (const tuple of candidates) {
            if (!considerCandidate(tuple)) {
              done = true;
              break;
            }
          }
          weekStartDayNum += 7 * rrule.interval;
        }
      } else if (!done && rrule.freq === 'MONTHLY') {
        let curYear = ev.start.y;
        let curMonth = ev.start.m;
        if (rrule.count === undefined) {
          const diffMonths = (ssY - curYear) * 12 + (ssM - curMonth);
          const skip = Math.floor(diffMonths / rrule.interval) - 1;
          if (skip > 0) {
            const totalM = curYear * 12 + (curMonth - 1) + skip * rrule.interval;
            curYear = Math.floor(totalM / 12);
            curMonth = (totalM % 12) + 1;
          }
        }
        while (!done && consumeBudget(budget)) {
          if (!Number.isFinite(curYear) || !Number.isFinite(curMonth)) break;
          const monthDayNum = ymdToEpochDay(curYear, curMonth, 1);
          if (!Number.isFinite(monthDayNum) || monthDayNum > windowEndDayNum) break;
          if (!rrule.byMonth || rrule.byMonth.includes(curMonth)) {
            const days = generateMonthlyDays(curYear, curMonth, ev.start.d, rrule, budget);
            for (const tuple of days) {
              if (!considerCandidate(tuple)) {
                done = true;
                break;
              }
            }
          }
          const nextTotal = curYear * 12 + (curMonth - 1) + rrule.interval;
          curYear = Math.floor(nextTotal / 12);
          curMonth = (nextTotal % 12) + 1;
        }
      } else if (!done && rrule.freq === 'YEARLY') {
        let curYear = ev.start.y;
        if (rrule.count === undefined && ssY > curYear) {
          const skip = Math.floor((ssY - curYear) / rrule.interval) - 1;
          if (skip > 0) curYear += skip * rrule.interval;
        }
        while (!done && consumeBudget(budget)) {
          if (!Number.isFinite(curYear)) break;
          const yearDayNum = ymdToEpochDay(curYear, 1, 1);
          if (!Number.isFinite(yearDayNum) || yearDayNum > windowEndDayNum) break;
          const days = generateYearlyDays(curYear, ev.start, rrule, budget);
          for (const tuple of days) {
            if (!considerCandidate(tuple)) {
              done = true;
              break;
            }
          }
          curYear += rrule.interval;
        }
      }
    } else {
      const startKey = ev.start.kind === 'date' ? ev.start.ymd : String(dtStartOcc.startMs);
      emittedKeys.add(startKey);
      if (!isExcluded(dtStartOcc.startMs, dtStartOcc.recYmd)) {
        pushOccurrence(
          dtStartOcc.startMs,
          dtStartOcc.endMs,
          dtStartOcc.startYmd,
          dtStartOcc.endYmdExclusive,
          true
        );
      }
    }

    for (const rdate of ev.rdates) {
      if (!consumeBudget(budget)) break;
      const tuple = { y: rdate.y, m: rdate.m, d: rdate.d };
      const occ =
        rdate.kind === 'date'
          ? getOccurrenceEndAndStart(tuple, ev, viewerTz)
          : rdate.utcMs !== undefined && Number.isFinite(rdate.utcMs)
            ? {
                startMs: rdate.utcMs,
                endMs: Math.min(MAX_SAFE_DATE_MS, rdate.utcMs + ev.durationMs),
                startYmd: formatYmdInTz(new Date(rdate.utcMs), viewerTz),
                endYmdExclusive: undefined,
                recYmd: rdate.ymd,
              }
            : null;
      if (!occ) continue;
      const key = rdate.kind === 'date' ? rdate.ymd : String(occ.startMs);
      if (!emittedKeys.has(key)) {
        emittedKeys.add(key);
        if (!isExcluded(occ.startMs, occ.recYmd)) {
          pushOccurrence(occ.startMs, occ.endMs, occ.startYmd, occ.endYmdExclusive, true);
        }
      }
    }

    remainingTotal = budget.remainingTotal;
  }

  return expanded;
}

function formatCacheAge(ageMs: number): string {
  const safeMs = Math.max(0, ageMs);
  const mins = Math.floor(safeMs / 60_000);
  if (mins < 1) return '<1m';
  if (mins < 60) return `${mins}m`;
  const hours = safeMs / 3_600_000;
  return `${hours.toFixed(1)}h`;
}

function formatEventLine(ev: ExpandedIcsEvent, timezone: string, showFeedTag: boolean): string {
  let timeStr: string;
  if (ev.allDay) {
    if (ev.endYmdExclusive && diffDaysYmd(ev.startYmd, ev.endYmdExclusive) > 1) {
      const [ey, em, ed] = ev.endYmdExclusive.split('-').map(Number);
      const incl = addDaysYmd(ey, em, ed, -1);
      timeStr = `${ev.startYmd}–${formatYmdParts(incl.y, incl.m, incl.d)} (all-day)`;
    } else {
      timeStr = `${ev.startYmd} (all-day)`;
    }
  } else {
    const startDt = new Date(ev.startMs);
    const startYmd = formatYmdInTz(startDt, timezone);
    const startHm = formatHmInTz(startDt, timezone);
    if (ev.endMs > ev.startMs) {
      const endDt = new Date(ev.endMs);
      const endYmd = formatYmdInTz(endDt, timezone);
      const endHm = formatHmInTz(endDt, timezone);
      timeStr =
        endYmd === startYmd
          ? `${startYmd} ${startHm}–${endHm}`
          : `${startYmd} ${startHm}–${endYmd} ${endHm}`;
    } else {
      timeStr = `${startYmd} ${startHm}`;
    }
  }

  const parts = [`Time: ${timeStr}`, `Summary: ${ev.summary}`];
  if (ev.location) parts.push(`Location: ${ev.location}`);
  const tags: string[] = [];
  if (ev.transparent) tags.push('[Free]');
  if (ev.recurring) tags.push('[Recurring]');
  if (showFeedTag && (ev.calendarName || ev.feedLabel)) {
    tags.push(`[${ev.calendarName || ev.feedLabel}]`);
  }
  const tagSuffix = tags.length > 0 ? ` ${tags.join(' ')}` : '';
  return `${parts.join(' | ')}${tagSuffix}`;
}

export interface IcsCalendarProviderOptions {
  env?: NodeJS.ProcessEnv;
  urls?: string[];
  timezone?: string;
  cacheTtlMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
  lookupFn?: DnsLookupFn;
  fetchFn?: typeof fetch;
  nowFn?: () => Date;
}

interface CachedIcsFeed {
  calendar: ParsedIcsCalendar;
  fetchedAtMs: number;
}

interface ResolvedFeedResult {
  calendar: ParsedIcsCalendar | null;
  feedLabel: string;
  staleNote: string | null;
  errorNote: string | null;
}

export class IcsCalendarProvider implements CalendarProvider {
  readonly backend = 'ics' as const;
  readonly readOnly = true;
  readonly enabled: boolean;

  private readonly urls: string[];
  private readonly timezone: string;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly lookupFn?: DnsLookupFn;
  private readonly fetchFn?: typeof fetch;
  private readonly nowFn: () => Date;
  private readonly cache = new Map<string, CachedIcsFeed>();

  constructor(opts: IcsCalendarProviderOptions = {}) {
    const env = opts.env ?? process.env;
    if (opts.urls) {
      const seen = new Set<string>();
      const deduped: string[] = [];
      for (const raw of opts.urls) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const key = normalizeIcsUrlScheme(trimmed);
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(trimmed);
      }
      this.urls = deduped;
    } else {
      this.urls = parseIcsUrls(env.ICS_URLS);
    }
    this.enabled = this.urls.length > 0;
    const rawTz = (opts.timezone || env.TIMEZONE || 'Europe/Berlin').trim();
    this.timezone = isValidIanaTimezone(rawTz) ? rawTz : 'UTC';
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_ICS_CACHE_TTL_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_ICS_FETCH_TIMEOUT_MS;
    this.maxBytes = opts.maxBytes ?? MAX_ICS_FETCH_BYTES;
    this.lookupFn = opts.lookupFn;
    this.fetchFn = opts.fetchFn;
    this.nowFn = opts.nowFn ?? (() => new Date());
  }

  private async resolveFeed(url: string, index: number, nowMs: number): Promise<ResolvedFeedResult> {
    const feedLabel = redactIcsUrl(url, index);
    const cached = this.cache.get(url);

    if (cached && nowMs >= cached.fetchedAtMs && nowMs - cached.fetchedAtMs < this.cacheTtlMs) {
      return {
        calendar: cached.calendar,
        feedLabel,
        staleNote: null,
        errorNote: null,
      };
    }

    try {
      const body = await safeFetchIcsFeed(url, {
        lookupFn: this.lookupFn,
        fetchFn: this.fetchFn,
        maxBytes: this.maxBytes,
        timeoutMs: this.timeoutMs,
      });
      const calendar = parseIcsCalendar(body, this.timezone, this.urls);
      this.cache.set(url, { calendar, fetchedAtMs: nowMs });
      return {
        calendar,
        feedLabel,
        staleNote: null,
        errorNote: null,
      };
    } catch (err: any) {
      const safeErr = sanitizeSingleLine(
        redactUrlSecretsInText(err?.message || String(err), this.urls),
        160
      );
      if (cached) {
        const ageLabel = formatCacheAge(nowMs - cached.fetchedAtMs);
        return {
          calendar: cached.calendar,
          feedLabel,
          staleNote: `cached events from ${ageLabel} ago — refresh failed for ${feedLabel} (${safeErr})`,
          errorNote: null,
        };
      }
      return {
        calendar: null,
        feedLabel,
        staleNote: null,
        errorNote: `${feedLabel} unavailable (${safeErr})`,
      };
    }
  }

  async getStatus(): Promise<CalendarProviderStatus> {
    if (this.urls.length === 0) {
      return {
        backend: 'ics',
        status: 'missing',
        detail: 'ICS_URLS not configured in .env',
        readOnly: true,
      };
    }

    const nowMs = this.nowFn().getTime();
    const results = await Promise.all(
      this.urls.map((url, idx) => this.resolveFeed(url, idx, nowMs))
    );

    const usable = results.filter((r) => r.calendar !== null);
    const staleNotes = results.map((r) => r.staleNote).filter((x): x is string => Boolean(x));
    const errorNotes = results.map((r) => r.errorNote).filter((x): x is string => Boolean(x));

    if (usable.length === 0) {
      return {
        backend: 'ics',
        status: 'error',
        detail: errorNotes.join('; ') || 'all feeds unavailable',
        readOnly: true,
      };
    }

    if (staleNotes.length > 0 || errorNotes.length > 0) {
      const notes = [...staleNotes, ...errorNotes];
      return {
        backend: 'ics',
        status: 'error',
        detail:
          staleNotes.length > 0
            ? `stale cache (${notes.join('; ')})`
            : `partial outage (${notes.join('; ')})`,
        readOnly: true,
      };
    }

    const count = this.urls.length;
    return {
      backend: 'ics',
      status: 'ok',
      detail: `${count} feed${count === 1 ? '' : 's'}, read-only`,
      readOnly: true,
    };
  }

  formatStatusLine(status: CalendarProviderStatus): string {
    if (status.status === 'ok') {
      return `✅ connected (${status.detail})`;
    }
    if (status.status === 'missing') {
      return `⚠️ missing (${status.detail})`;
    }
    if (status.detail.startsWith('stale cache') || status.detail.startsWith('partial outage')) {
      return `⚠️ degraded — ${status.detail}`;
    }
    return `❌ error (${status.detail})`;
  }

  async listEvents(opts: ListCalendarOptions | number = {}): Promise<string> {
    if (!this.enabled) {
      return 'Calendar (ics) not configured: set ICS_URLS in .env.';
    }

    const normalized: ListCalendarOptions =
      typeof opts === 'number' ? { maxResults: opts } : opts;
    const timezone =
      normalized.timezone && isValidIanaTimezone(normalized.timezone)
        ? normalized.timezone
        : this.timezone;
    const now = normalized.now ?? this.nowFn();
    const nowMs = now.getTime();
    const maxResults = Math.max(1, Math.min(100, Math.floor(normalized.maxResults ?? 15)));

    const windowStartMs = normalized.timeMinIso ? Date.parse(normalized.timeMinIso) : nowMs;
    if (!Number.isFinite(windowStartMs)) {
      return 'Error: Invalid ISO timestamp for timeMinIso.';
    }

    const rawWindowEndMs = normalized.timeMaxIso
      ? Date.parse(normalized.timeMaxIso)
      : windowStartMs + DEFAULT_LOOKAHEAD_DAYS * DAY_MS;
    if (!Number.isFinite(rawWindowEndMs) || rawWindowEndMs < windowStartMs) {
      return 'Error: Invalid ISO timestamp for timeMaxIso.';
    }
    const windowEndMs = Math.min(rawWindowEndMs, windowStartMs + MAX_WINDOW_DAYS * DAY_MS);

    const results = await Promise.all(
      this.urls.map((url, idx) => this.resolveFeed(url, idx, nowMs))
    );

    const usable = results.filter(
      (r): r is ResolvedFeedResult & { calendar: ParsedIcsCalendar } => r.calendar !== null
    );
    const staleNotes = results.map((r) => r.staleNote).filter((x): x is string => Boolean(x));
    const errorNotes = results.map((r) => r.errorNote).filter((x): x is string => Boolean(x));

    if (usable.length === 0) {
      return `Calendar unavailable: ${errorNotes.join('; ')}`;
    }

    const allEvents: ExpandedIcsEvent[] = [];
    for (const feed of usable) {
      const expanded = expandIcsCalendarEvents(feed.calendar, {
        windowStartMs,
        windowEndMs,
        timezone,
        feedLabel: feed.feedLabel,
      });
      allEvents.push(...expanded);
    }

    allEvents.sort((a, b) => {
      if (a.startMs !== b.startMs) return a.startMs - b.startMs;
      if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
      if (a.endMs !== b.endMs) return a.endMs - b.endMs;
      return a.summary.localeCompare(b.summary);
    });

    const warnings: string[] = [];
    if (staleNotes.length > 0) {
      warnings.push(`⚠️ Stale calendar cache: ${staleNotes.join('; ')}`);
    }
    if (errorNotes.length > 0) {
      warnings.push(`⚠️ Calendar feed warning: ${errorNotes.join('; ')}`);
    }

    const selected = allEvents.slice(0, maxResults);
    if (selected.length === 0) {
      return warnings.length > 0
        ? `${warnings.join('\n')}\nNo upcoming events found.`
        : 'No upcoming events found.';
    }

    const showFeedTag = this.urls.length > 1 || usable.some((u) => Boolean(u.calendar.calendarName));
    const lines = selected.map((ev) => formatEventLine(ev, timezone, showFeedTag));
    return warnings.length > 0 ? `${warnings.join('\n')}\n${lines.join('\n')}` : lines.join('\n');
  }
}
