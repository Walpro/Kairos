import * as crypto from 'crypto';
import * as https from 'https';
import { DAVClient, ensureTrailingSlash, type DAVCalendar, type DAVCalendarObject } from 'tsdav';
import {
  isValidYmd,
  nextDayYmd,
  type CalendarEventInput,
  type ListCalendarOptions,
  type UpdateCalendarEventInput,
} from '../../google';
import {
  createPinnedLookup,
  resolveAndValidateExternalUrl,
  type DnsLookupFn,
} from '../../security';
import {
  expandIcsCalendarEvents,
  parseIcsCalendar,
  redactUrlSecretsInText,
  type ExpandedIcsEvent,
  type ParsedIcsCalendar,
} from './ics';
import type { CalendarProvider, CalendarProviderStatus } from './index';

export const MAX_CALDAV_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_CALDAV_TIMEOUT_MS = 15_000;
export const DEFAULT_CALDAV_CACHE_TTL_MS = 60_000;
const MAX_CALDAV_REDIRECTS = 5;
const MAX_CALDAV_OBJECTS = 5_000;
const DEFAULT_LOOKAHEAD_DAYS = 90;
const MAX_WINDOW_DAYS = 400;
const DAY_MS = 86_400_000;

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const SAFE_RRULE_RE = /^[A-Z0-9=;,+-]+$/;
const ALLOWED_RRULE_FREQ_RE = /(?:^|;)FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(?:;|$)/;
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface CaldavConfig {
  enabled: boolean;
  misconfiguredReason?: string;
  url: string;
  username: string;
  password: string;
  calendarName?: string;
}

export interface CaldavCalendarProviderOptions {
  env?: NodeJS.ProcessEnv;
  config?: CaldavConfig;
  timezone?: string;
  cacheTtlMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
  lookupFn?: DnsLookupFn;
  fetchFn?: typeof fetch;
  nowFn?: () => Date;
}

export interface DiscoveredCaldavCalendar {
  displayName: string;
  slug: string;
  selected: boolean;
}

export interface CaldavDiscoveryResult {
  ok: boolean;
  detail: string;
  calendars: DiscoveredCaldavCalendar[];
}

function parseIpv4Octets(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    // Reject leading-zero octal forms such as 010.0.0.1 / 100.064.0.1
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isIpLiteral(rawHost: string): boolean {
  const host = rawHost.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (host.includes(':')) return true;
  return parseIpv4Octets(host) !== null;
}

export function isAllowedPlaintextCaldavHost(rawHost: string): boolean {
  const trimmed = (rawHost || '').trim().toLowerCase();
  if (!trimmed) return false;
  const host = trimmed.replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
  if (!host) return false;

  if (
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'metadata.goog' ||
    host.endsWith('.metadata.goog') ||
    host === '169.254.169.254'
  ) {
    return false;
  }
  if (host === 'localhost' || host === 'host.docker.internal' || host === '::1') {
    return true;
  }
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.ts.net')) {
    return true;
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 127) return true; // Loopback 127.0.0.0/8
    if (a === 10) return true; // RFC1918 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
    if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
    return false;
  }

  return false;
}

export function isSameCaldavSite(targetHost: string, initialHost: string): boolean {
  const t = targetHost.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
  const i = initialHost.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
  if (!t || !i) return false;
  if (t === i) return true;
  if (isIpLiteral(t) || isIpLiteral(i)) return false;

  const tParts = t.split('.').filter(Boolean);
  const iParts = i.split('.').filter(Boolean);
  if (tParts.length < 2 || iParts.length < 2) return false;

  // Require >= 3 shared labels for multi-part ccTLD-like suffixes (e.g. .co.uk, .com.au)
  const iSecond = iParts[iParts.length - 2];
  const tSecond = tParts[tParts.length - 2];
  const minLabels = iSecond.length <= 3 || tSecond.length <= 3 ? 3 : 2;
  if (tParts.length < minLabels || iParts.length < minLabels) return false;

  const tBase = tParts.slice(-minLabels).join('.');
  const iBase = iParts.slice(-minLabels).join('.');
  return tBase === iBase;
}

export function scrubCaldavSecrets(
  raw: string,
  secrets: { password?: string; username?: string; url?: string } = {}
): string {
  let out = String(raw || '');
  if (secrets.password && secrets.password.length > 0) {
    out = out.split(secrets.password).join('[REDACTED]');
    const trimmed = secrets.password.trim();
    if (trimmed && trimmed !== secrets.password) {
      out = out.split(trimmed).join('[REDACTED]');
    }
    const encoded = encodeURIComponent(secrets.password);
    if (encoded && encoded !== secrets.password) {
      out = out.split(encoded).join('[REDACTED]');
    }
    if (secrets.username) {
      const b64 = Buffer.from(`${secrets.username}:${secrets.password}`, 'utf8').toString('base64');
      if (b64.length >= 4) {
        out = out.split(b64).join('[REDACTED]');
      }
    }
  }
  out = out
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{4,}/gi, 'Basic [REDACTED]')
    .replace(/\bDigest\s+[^\r\n]+/gi, 'Digest [REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [REDACTED]');
  out = redactUrlSecretsInText(out, secrets.url ? [secrets.url] : []);
  return out;
}

export function hasBackslashBeforePath(rawUrl: string): boolean {
  if (/[\x00-\x1F\x7F]/.test(rawUrl)) return true;
  const trimmed = rawUrl.trim();
  const schemeMatch = /^[A-Za-z][A-Za-z0-9+.-]*:(.*)$/.exec(trimmed);
  if (!schemeMatch) return false;
  const beforeQuery = schemeMatch[1].split(/[?#]/, 1)[0];
  const leadingDelims = /^[/\\]+/.exec(beforeQuery)?.[0] || '';
  if (leadingDelims.includes('\\')) return true;
  const stripped = beforeQuery.replace(/^\/+/, '');
  const authority = stripped.split('/', 1)[0];
  return authority.includes('\\');
}

export function extractRawHostBeforeUrlParse(rawUrl: string): string | null {
  const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/*([^/?#\\]+)/.exec(rawUrl.trim());
  if (!m) return null;
  let authority = m[1];
  const atIdx = authority.lastIndexOf('@');
  if (atIdx !== -1) {
    authority = authority.slice(atIdx + 1);
  }
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1) return null;
    return authority.slice(0, closeIdx + 1);
  }
  const colonIdx = authority.indexOf(':');
  return colonIdx === -1 ? authority : authority.slice(0, colonIdx);
}

export function isNonCanonicalNumericIpv4(rawHost: string): boolean {
  const h = rawHost.trim().toLowerCase().replace(/\.$/, '');
  if (!h || h.startsWith('[')) return false;
  // Single integer (decimal or hex), e.g. 2130706433 or 0x7f000001
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  // Dotted numeric-looking host (contains only digits, hex prefixes, and dots)
  if (/^(?:(?:0x[0-9a-f]+|\d+)\.)+(?:0x[0-9a-f]+|\d+)$/i.test(h)) {
    return parseIpv4Octets(h) === null;
  }
  return false;
}

export function hasCaldavConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.CALDAV_URL?.trim() && env.CALDAV_USERNAME?.trim() && env.CALDAV_PASSWORD?.trim()
  );
}

export function parseCaldavConfig(env: NodeJS.ProcessEnv = process.env): CaldavConfig {
  const rawUrlUntrimmed = env.CALDAV_URL || '';
  const rawUrl = rawUrlUntrimmed.trim();
  const username = (env.CALDAV_USERNAME || '').trim();
  const password = env.CALDAV_PASSWORD ?? '';
  const calendarName = env.CALDAV_CALENDAR_NAME?.trim() || undefined;
  const hasPassword = password.trim().length > 0;

  if (!rawUrl && !username && !hasPassword) {
    return { enabled: false, url: '', username: '', password: '', calendarName };
  }

  if (!rawUrl || !username || !hasPassword) {
    return {
      enabled: false,
      misconfiguredReason: 'incomplete CALDAV_URL/CALDAV_USERNAME/CALDAV_PASSWORD',
      url: '',
      username: '',
      password: '',
      calendarName,
    };
  }

  // Validate raw untrimmed URL BEFORE WHATWG new URL() normalizes control chars or octal/hex/integer IPv4 forms
  if (hasBackslashBeforePath(rawUrlUntrimmed)) {
    return {
      enabled: false,
      misconfiguredReason: 'control character or backslash in CALDAV_URL rejected',
      url: '',
      username: '',
      password: '',
      calendarName,
    };
  }
  const preParseHost = extractRawHostBeforeUrlParse(rawUrl);
  if (preParseHost && isNonCanonicalNumericIpv4(preParseHost)) {
    return {
      enabled: false,
      misconfiguredReason: 'non-canonical IPv4 host rejected in CALDAV_URL',
      url: '',
      username: '',
      password: '',
      calendarName,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      enabled: false,
      misconfiguredReason: 'invalid CALDAV_URL syntax',
      url: '',
      username: '',
      password: '',
      calendarName,
    };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      enabled: false,
      misconfiguredReason: `unsupported CALDAV_URL protocol (${parsed.protocol})`,
      url: '',
      username: '',
      password: '',
      calendarName,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      enabled: false,
      misconfiguredReason: 'CALDAV_URL must not contain embedded credentials',
      url: '',
      username: '',
      password: '',
      calendarName,
    };
  }

  if (parsed.protocol === 'http:' && !isAllowedPlaintextCaldavHost(parsed.hostname)) {
    return {
      enabled: false,
      misconfiguredReason:
        'HTTP (non-TLS) CalDAV is only permitted for loopback, LAN, Tailscale, or host.docker.internal',
      url: '',
      username: '',
      password: '',
      calendarName,
    };
  }

  parsed.hash = '';
  return {
    enabled: true,
    url: parsed.toString(),
    username,
    password,
    calendarName,
  };
}

async function readResponseWithCap(
  res: Response,
  maxBytes: number
): Promise<Buffer> {
  const cl = Number(res.headers.get('content-length') || '0');
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`CalDAV response exceeds maximum size (${maxBytes} bytes)`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`CalDAV response exceeds maximum size (${maxBytes} bytes)`);
    }
    return buf;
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
        throw new Error(`CalDAV response exceeds maximum size (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks, total);
}

function isNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

export interface SafeCaldavFetchOptions {
  baseUrl: string;
  timeoutMs?: number;
  maxBytes?: number;
  lookupFn?: DnsLookupFn;
  fetchFn?: typeof fetch;
}

function stripStaleEncodingHeaders(headers: Headers): Headers {
  const clean = new Headers(headers);
  clean.delete('content-encoding');
  clean.delete('content-length');
  return clean;
}

async function pinnedHttpsRequest(
  targetUrl: URL,
  pinnedAddrs: string[],
  opts: {
    method: string;
    headers: Headers;
    body?: BodyInit | null;
    maxBytes: number;
    signal: AbortSignal;
  }
): Promise<Response> {
  let bodyBuf: Buffer | undefined;
  if (opts.body !== undefined && opts.body !== null && opts.method !== 'GET' && opts.method !== 'HEAD') {
    if (typeof opts.body === 'string') bodyBuf = Buffer.from(opts.body, 'utf8');
    else if (Buffer.isBuffer(opts.body)) bodyBuf = opts.body;
    else if (opts.body instanceof Uint8Array) bodyBuf = Buffer.from(opts.body);
    else bodyBuf = Buffer.from(await new Response(opts.body).arrayBuffer());
  }

  const reqHeaders: Record<string, string> = {};
  opts.headers.forEach((v, k) => {
    reqHeaders[k] = v;
  });
  if (bodyBuf && !reqHeaders['content-length']) {
    reqHeaders['content-length'] = String(bodyBuf.byteLength);
  }

  const customLookup = createPinnedLookup(pinnedAddrs, { roundRobin: true });

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const req = https.request(
      targetUrl,
      {
        method: opts.method,
        headers: reqHeaders,
        signal: opts.signal,
        rejectUnauthorized: true,
        lookup: customLookup as any,
      },
      (res) => {
        const status = res.statusCode ?? 500;
        const statusText = res.statusMessage ?? '';
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item);
          } else {
            resHeaders.set(k, v);
          }
        }
        if (REDIRECT_STATUSES.has(status) || opts.method === 'HEAD' || isNullBodyStatus(status)) {
          res.resume();
          if (!settled) {
            settled = true;
            resolve(new Response(null, { status, statusText, headers: resHeaders }));
          }
          return;
        }
        const cl = Number(resHeaders.get('content-length') || '0');
        if (Number.isFinite(cl) && cl > opts.maxBytes) {
          res.destroy();
          fail(new Error(`CalDAV response exceeds maximum size (${opts.maxBytes} bytes)`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > opts.maxBytes) {
            res.destroy();
            fail(new Error(`CalDAV response exceeds maximum size (${opts.maxBytes} bytes)`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (!settled) {
            settled = true;
            resolve(
              new Response(new Uint8Array(Buffer.concat(chunks, total)), {
                status,
                statusText,
                headers: resHeaders,
              })
            );
          }
        });
        res.on('error', (err) => fail(err));
      }
    );
    req.on('error', (err) => fail(err));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export function createSafeCaldavFetch(options: SafeCaldavFetchOptions): typeof fetch {
  if (hasBackslashBeforePath(options.baseUrl)) {
    throw new Error('Blocked backslash in CalDAV baseUrl authority');
  }
  const basePreParseHost = extractRawHostBeforeUrlParse(options.baseUrl);
  if (basePreParseHost && isNonCanonicalNumericIpv4(basePreParseHost)) {
    throw new Error('Blocked non-canonical IPv4 CalDAV baseUrl');
  }
  const baseParsed = new URL(options.baseUrl);
  if (baseParsed.protocol !== 'https:' && baseParsed.protocol !== 'http:') {
    throw new Error(`Unsupported CalDAV protocol: ${baseParsed.protocol}`);
  }
  if (baseParsed.username || baseParsed.password) {
    throw new Error('CalDAV baseUrl must not contain embedded credentials');
  }
  const baseIsOperatorHost = isAllowedPlaintextCaldavHost(baseParsed.hostname);
  const timeoutMs = options.timeoutMs ?? DEFAULT_CALDAV_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_CALDAV_RESPONSE_BYTES;
  const customFetch = options.fetchFn;

  const assertTargetAllowed = async (
    rawTarget: string
  ): Promise<{ url: URL; pinnedAddrs: string[] | null }> => {
    if (hasBackslashBeforePath(rawTarget)) {
      throw new Error('Blocked backslash in CalDAV target URL authority');
    }
    const preParseHost = extractRawHostBeforeUrlParse(rawTarget);
    if (preParseHost && isNonCanonicalNumericIpv4(preParseHost)) {
      throw new Error('Blocked non-canonical IPv4 CalDAV target URL');
    }
    let target: URL;
    try {
      target = new URL(rawTarget);
    } catch {
      throw new Error('Invalid CalDAV target URL');
    }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      throw new Error(`Blocked CalDAV target protocol: ${target.protocol}`);
    }
    if (target.username || target.password) {
      throw new Error('Blocked CalDAV target URL with embedded credentials');
    }
    if (baseParsed.protocol === 'https:' && target.protocol !== 'https:') {
      throw new Error('Blocked CalDAV TLS downgrade redirect/URL');
    }
    // Strictly lock ALL CalDAV requests/redirects/<d:href> URLs to exact origin
    // so Basic Auth credentials and mutation bodies can never leave the configured origin.
    if (target.origin !== baseParsed.origin) {
      throw new Error(
        baseIsOperatorHost
          ? 'Blocked cross-origin CalDAV redirect/URL from operator host'
          : 'Blocked cross-domain CalDAV redirect/URL'
      );
    }
    if (baseIsOperatorHost) {
      return { url: target, pinnedAddrs: null };
    }
    // Public HTTPS CalDAV: resolve & validate against SSRF, and pin validated IPs (prevents DNS rebinding)
    const validated = await resolveAndValidateExternalUrl(target.toString(), options.lookupFn);
    return { url: validated.url, pinnedAddrs: validated.addresses };
  };

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const initialRaw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    let current = await assertTargetAllowed(initialRaw);
    let currentMethod = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let currentBody = init?.body;
    const baseHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );

    const deadlineSignal = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, deadlineSignal]) : deadlineSignal;

    for (let redirectCount = 0; redirectCount <= MAX_CALDAV_REDIRECTS; redirectCount++) {
      // Defense-in-depth: never forward auth/cookie headers if origin ever differed
      if (current.url.origin !== baseParsed.origin) {
        baseHeaders.delete('authorization');
        baseHeaders.delete('proxy-authorization');
        baseHeaders.delete('cookie');
      }

      const res =
        !customFetch && current.pinnedAddrs && current.url.protocol === 'https:'
          ? await pinnedHttpsRequest(current.url, current.pinnedAddrs, {
              method: currentMethod,
              headers: baseHeaders,
              body: currentBody,
              maxBytes,
              signal,
            })
          : await (customFetch ?? fetch)(current.url.toString(), {
              ...init,
              method: currentMethod,
              headers: baseHeaders,
              body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
              redirect: 'manual',
              signal,
            });

      if (REDIRECT_STATUSES.has(res.status)) {
        await res.body?.cancel().catch(() => {});
        const location = res.headers.get('location');
        if (!location) {
          throw new Error(`CalDAV HTTP ${res.status} redirect missing Location header`);
        }
        if (redirectCount >= MAX_CALDAV_REDIRECTS) {
          throw new Error('Too many CalDAV redirects');
        }
        const locTrimmed = location.trim();
        const locToCheck = /^[/\\]{2}/.test(locTrimmed) ? `https:${locTrimmed}` : locTrimmed;
        if (/[\x00-\x1F\x7F]/.test(location) || hasBackslashBeforePath(locToCheck)) {
          throw new Error('Blocked unsafe CalDAV redirect Location header');
        }
        const resolved = new URL(location, current.url).toString();
        current = await assertTargetAllowed(resolved);
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET';
          currentBody = undefined;
          baseHeaders.delete('content-type');
          baseHeaders.delete('content-length');
        }
        continue;
      }

      if (currentMethod === 'HEAD' || isNullBodyStatus(res.status)) {
        await res.body?.cancel().catch(() => {});
        return new Response(null, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
      }

      const buf = await readResponseWithCap(res, maxBytes);
      return new Response(new Uint8Array(buf), {
        status: res.status,
        statusText: res.statusText,
        headers: stripStaleEncodingHeaders(res.headers),
      });
    }

    throw new Error('Too many CalDAV redirects');
  }) as typeof fetch;
}

export function escapeIcsText(raw: string): string {
  return String(raw || '')
    .replace(/\r\n|\r|\n/g, '\n')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function unescapeIcsText(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === 'n' || next === 'N') {
        out += '\n';
        i++;
        continue;
      }
      if (next === '\\' || next === ';' || next === ',') {
        out += next;
        i++;
        continue;
      }
    }
    out += raw[i];
  }
  return out;
}

export function foldIcsLine(line: string): string {
  const maxBytes = 75;
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) return line;
  const parts: string[] = [];
  let current = '';
  let currentBytes = 0;
  let limit = maxBytes;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > limit && current.length > 0) {
      parts.push(current);
      current = ch;
      currentBytes = chBytes;
      limit = maxBytes - 1; // Leading space counts toward 75-byte limit on continuation lines
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) parts.push(current);
  return parts.join('\r\n ');
}

export function sanitizeCaldavUid(rawUid: string): string {
  const trimmed = (rawUid || '').trim();
  if (
    !trimmed ||
    trimmed.length > 255 ||
    /[\s/\\\x00-\x1F\x7F]/.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..')
  ) {
    throw new Error('Invalid calendar event ID');
  }
  return trimmed;
}

export function sanitizeRruleForIcs(rule: string): string {
  const trimmed = (rule || '').trim().toUpperCase();
  if (!trimmed) throw new Error('Empty recurrence rule');
  const body = trimmed.startsWith('RRULE:') ? trimmed.slice(6) : trimmed;
  if (!body || !SAFE_RRULE_RE.test(body) || !ALLOWED_RRULE_FREQ_RE.test(body)) {
    throw new Error('Invalid RRULE (only DAILY/WEEKLY/MONTHLY/YEARLY RFC 5545 rules allowed)');
  }
  return body;
}

function validateAttendeeEmail(raw: string): string {
  const clean = (raw || '').trim();
  if (!EMAIL_RE.test(clean)) {
    throw new Error(`Invalid attendee email: "${clean.replace(/[\r\n]/g, ' ').slice(0, 60)}"`);
  }
  return clean;
}

function formatIcsUtcTimestamp(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) {
    throw new Error('Invalid timestamp for calendar event');
  }
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function formatIcsDateCompact(ymd: string): string {
  if (!isValidYmd(ymd)) {
    throw new Error(`Invalid YYYY-MM-DD date: ${ymd}`);
  }
  return ymd.replace(/-/g, '');
}

export interface VeventBuildInput {
  uid: string;
  summary: string;
  description?: string;
  location?: string;
  allDayDate?: string;
  allDayEndExclusive?: string;
  startMs?: number;
  endMs?: number;
  recurrenceRule?: string;
  transparency?: 'opaque' | 'transparent';
  attendees?: string[];
  sequence?: number;
  nowMs?: number;
}

export function buildVeventIcsString(input: VeventBuildInput): string {
  const uid = sanitizeCaldavUid(input.uid);
  const summary = escapeIcsText(input.summary);
  if (!summary.trim()) {
    throw new Error('Calendar event summary cannot be empty');
  }
  const dtstamp = formatIcsUtcTimestamp(input.nowMs ?? Date.now());
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Kairos//CalDAV Provider//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${dtstamp}`,
  ];

  if (input.allDayDate) {
    const startCompact = formatIcsDateCompact(input.allDayDate);
    const endYmd = input.allDayEndExclusive || nextDayYmd(input.allDayDate);
    const endCompact = formatIcsDateCompact(endYmd);
    lines.push(`DTSTART;VALUE=DATE:${startCompact}`);
    lines.push(`DTEND;VALUE=DATE:${endCompact}`);
  } else {
    if (
      typeof input.startMs !== 'number' ||
      !Number.isFinite(input.startMs) ||
      typeof input.endMs !== 'number' ||
      !Number.isFinite(input.endMs)
    ) {
      throw new Error('Provide either allDayDate (YYYY-MM-DD) or both startTimeIso and endTimeIso');
    }
    if (input.endMs <= input.startMs) {
      throw new Error('endTimeIso must be after startTimeIso');
    }
    lines.push(`DTSTART:${formatIcsUtcTimestamp(input.startMs)}`);
    lines.push(`DTEND:${formatIcsUtcTimestamp(input.endMs)}`);
  }

  lines.push(`SUMMARY:${summary}`);
  if (input.description !== undefined && input.description !== '') {
    lines.push(`DESCRIPTION:${escapeIcsText(input.description)}`);
  }
  if (input.location !== undefined && input.location !== '') {
    lines.push(`LOCATION:${escapeIcsText(input.location)}`);
  }
  if (input.recurrenceRule) {
    lines.push(`RRULE:${sanitizeRruleForIcs(input.recurrenceRule)}`);
  }
  if (input.transparency) {
    lines.push(`TRANSP:${input.transparency === 'transparent' ? 'TRANSPARENT' : 'OPAQUE'}`);
  }
  if (typeof input.sequence === 'number' && Number.isInteger(input.sequence) && input.sequence >= 0) {
    lines.push(`SEQUENCE:${input.sequence}`);
  }
  if (Array.isArray(input.attendees)) {
    for (const rawEmail of input.attendees) {
      const email = validateAttendeeEmail(rawEmail);
      lines.push(`ATTENDEE:mailto:${email}`);
    }
  }
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}

interface RawVeventFields {
  uid: string;
  summary: string;
  description?: string;
  location?: string;
  allDayDate?: string;
  allDayEndExclusive?: string;
  startMs?: number;
  endMs?: number;
  rruleRaw?: string;
  transparency?: 'opaque' | 'transparent';
  attendees: string[];
  sequence: number;
}

function unfoldIcsRawLines(icsText: string): string[] {
  const rawLines = icsText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length > 0) {
      out[out.length - 1] += line.slice(1);
    } else if (line.length > 0) {
      out.push(line);
    }
  }
  return out;
}

function splitIcsContentLine(line: string): { propName: string; value: string } | null {
  let inQuotes = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ':' && !inQuotes) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx <= 0) return null;
  const left = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const propName = left.split(';')[0].trim().toUpperCase();
  return { propName, value };
}

function parseRawVeventFields(icsText: string, fallbackTz: string): RawVeventFields | null {
  const parsedCal = parseIcsCalendar(icsText, fallbackTz);
  const master = parsedCal.events.find((e) => !e.recurrenceId) || parsedCal.events[0];
  if (!master) return null;

  const lines = unfoldIcsRawLines(icsText);
  const veventBlocks: string[][] = [];
  let currentBlock: string[] | null = null;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      currentBlock = [];
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (currentBlock) {
        veventBlocks.push(currentBlock);
        currentBlock = null;
      }
      continue;
    }
    if (currentBlock) {
      currentBlock.push(line);
    }
  }

  // Pick the master VEVENT (no RECURRENCE-ID), falling back to the first VEVENT only if none
  const masterBlock =
    veventBlocks.find((blk) =>
      blk.every((line) => splitIcsContentLine(line)?.propName !== 'RECURRENCE-ID')
    ) ||
    veventBlocks[0] ||
    [];

  let rawSummary: string | undefined;
  let description: string | undefined;
  let location: string | undefined;
  let rruleRaw: string | undefined;
  let transparency: 'opaque' | 'transparent' | undefined;
  let sequence = 0;
  const attendees: string[] = [];

  for (const line of masterBlock) {
    const parsedLine = splitIcsContentLine(line);
    if (!parsedLine) continue;
    const { propName, value: val } = parsedLine;
    if (propName === 'SUMMARY') rawSummary = unescapeIcsText(val);
    else if (propName === 'DESCRIPTION') description = unescapeIcsText(val);
    else if (propName === 'LOCATION') location = unescapeIcsText(val);
    else if (propName === 'RRULE') rruleRaw = val.trim();
    else if (propName === 'TRANSP') {
      transparency = val.trim().toUpperCase() === 'TRANSPARENT' ? 'transparent' : 'opaque';
    } else if (propName === 'SEQUENCE') {
      const n = Number(val.trim());
      if (Number.isInteger(n) && n >= 0) sequence = n;
    } else if (propName === 'ATTENDEE') {
      const email = val.trim().replace(/^mailto:/i, '').trim();
      if (EMAIL_RE.test(email)) attendees.push(email);
    }
  }

  let allDayDate: string | undefined;
  let allDayEndExclusive: string | undefined;
  let startMs: number | undefined;
  let endMs: number | undefined;

  if (master.start.kind === 'date') {
    allDayDate = master.start.ymd;
    if (master.durationDays > 0 && master.start.ymd) {
      const [y, m, d] = master.start.ymd.split('-').map(Number);
      const endDt = new Date(Date.UTC(y, m - 1, d + master.durationDays));
      allDayEndExclusive = endDt.toISOString().slice(0, 10);
    }
  } else if (typeof master.start.utcMs === 'number' && Number.isFinite(master.start.utcMs)) {
    startMs = master.start.utcMs;
    // Preserve exact event duration (including <1h & DURATION:PT30M events); default to 1h only if <= 0
    endMs = master.start.utcMs + (master.durationMs > 0 ? master.durationMs : 3_600_000);
  }

  return {
    uid: master.uid,
    summary: rawSummary !== undefined ? rawSummary : master.summary,
    description,
    location,
    allDayDate,
    allDayEndExclusive,
    startMs,
    endMs,
    rruleRaw,
    transparency,
    attendees,
    sequence,
  };
}

function formatCaldavEventLine(
  ev: ExpandedIcsEvent,
  timezone: string,
  showCalendarTag: boolean
): string {
  const fmtYmd = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const fmtHm = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  let timeStr: string;
  if (ev.allDay) {
    if (ev.endYmdExclusive && isValidYmd(ev.startYmd) && isValidYmd(ev.endYmdExclusive)) {
      const [sy, sm, sd] = ev.startYmd.split('-').map(Number);
      const [ey, em, ed] = ev.endYmdExclusive.split('-').map(Number);
      const diffDays = Math.round(
        (Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / DAY_MS
      );
      if (diffDays > 1) {
        const incl = new Date(Date.UTC(ey, em - 1, ed) - DAY_MS);
        const inclYmd = `${incl.getUTCFullYear()}-${String(incl.getUTCMonth() + 1).padStart(2, '0')}-${String(incl.getUTCDate()).padStart(2, '0')}`;
        timeStr = `${ev.startYmd}–${inclYmd} (all-day)`;
      } else {
        timeStr = `${ev.startYmd} (all-day)`;
      }
    } else {
      timeStr = `${ev.startYmd} (all-day)`;
    }
  } else {
    const startDt = new Date(ev.startMs);
    const startYmd = fmtYmd.format(startDt);
    const startHm = fmtHm.format(startDt);
    if (ev.endMs > ev.startMs) {
      const endDt = new Date(ev.endMs);
      const endYmd = fmtYmd.format(endDt);
      const endHm = fmtHm.format(endDt);
      timeStr =
        endYmd === startYmd
          ? `${startYmd} ${startHm}–${endHm}`
          : `${startYmd} ${startHm}–${endYmd} ${endHm}`;
    } else {
      timeStr = `${startYmd} ${startHm}`;
    }
  }

  const parts = [`ID: ${ev.uid}`, `Time: ${timeStr}`, `Summary: ${ev.summary}`];
  if (ev.location) parts.push(`Location: ${ev.location}`);
  const tags: string[] = [];
  if (ev.transparent) tags.push('[Free]');
  if (ev.recurring) tags.push('[Recurring]');
  if (showCalendarTag && ev.calendarName) tags.push(`[${ev.calendarName}]`);
  return `${parts.join(' | ')}${tags.length > 0 ? ' ' + tags.join(' ') : ''}`;
}

interface CachedCaldavCalendar {
  calendar: DAVCalendar;
  objects: DAVCalendarObject[];
  parsed: ParsedIcsCalendar[];
  fetchedAtMs: number;
}

function isAuthError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '');
  const status = (err as any)?.status;
  return status === 401 || status === 403 || /\b(401|403|unauthorized|forbidden)\b/i.test(msg);
}

function sanitizeSingleLine(val: string, maxLen: number = 160): string {
  return String(val || '')
    .replace(/[\r\n\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export class CaldavCalendarProvider implements CalendarProvider {
  readonly backend = 'caldav' as const;
  readonly enabled: boolean;
  readonly readOnly: boolean;

  private readonly config: CaldavConfig;
  private readonly timezone: string;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly lookupFn?: DnsLookupFn;
  private readonly fetchFn?: typeof fetch;
  private readonly nowFn: () => Date;

  private cachedCalendars: CachedCaldavCalendar[] | null = null;
  private cachedAtMs = 0;

  constructor(opts: CaldavCalendarProviderOptions = {}) {
    this.config = opts.config ?? parseCaldavConfig(opts.env ?? process.env);
    this.enabled = this.config.enabled;
    this.readOnly = !this.config.enabled;
    this.timezone = opts.timezone || 'Europe/Berlin';
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CALDAV_CACHE_TTL_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CALDAV_TIMEOUT_MS;
    this.maxBytes = opts.maxBytes ?? MAX_CALDAV_RESPONSE_BYTES;
    this.lookupFn = opts.lookupFn;
    this.fetchFn = opts.fetchFn;
    this.nowFn = opts.nowFn ?? (() => new Date());
  }

  private scrub(raw: string): string {
    return scrubCaldavSecrets(raw, {
      password: this.config.password,
      username: this.config.username,
      url: this.config.url,
    });
  }

  private createClient(): DAVClient {
    const safeFetch = createSafeCaldavFetch({
      baseUrl: this.config.url,
      timeoutMs: this.timeoutMs,
      maxBytes: this.maxBytes,
      lookupFn: this.lookupFn,
      fetchFn: this.fetchFn,
    });
    return new DAVClient({
      serverUrl: this.config.url,
      credentials: {
        username: this.config.username,
        password: this.config.password,
      },
      authMethod: 'Basic',
      defaultAccountType: 'caldav',
      fetch: safeFetch,
    });
  }

  private async resolveTargetCalendars(client: DAVClient): Promise<DAVCalendar[]> {
    const wanted = this.config.calendarName?.toLowerCase();
    const matchesCalendarName = (cal: DAVCalendar): boolean => {
      if (!wanted) return true;
      const disp = typeof cal.displayName === 'string' ? cal.displayName.trim().toLowerCase() : '';
      if (disp === wanted) return true;
      try {
        const segs = decodeURIComponent(new URL(cal.url).pathname).split('/').filter(Boolean);
        return segs.at(-1)?.toLowerCase() === wanted;
      } catch {
        return false;
      }
    };

    try {
      await client.login();
      const calendars = await client.fetchCalendars();
      const veventCalendars = calendars.filter((cal) => {
        if (!Array.isArray(cal.components) || cal.components.length === 0) return true;
        return cal.components.some((c) => String(c).toUpperCase() === 'VEVENT');
      });
      const selected = wanted ? veventCalendars.filter(matchesCalendarName) : veventCalendars;
      if (selected.length > 0) {
        return selected;
      }
      if (wanted && veventCalendars.length > 0) {
        throw new Error(`Calendar "${this.config.calendarName}" not found on CalDAV server`);
      }
    } catch (err) {
      if (isAuthError(err)) {
        throw err;
      }
      if (wanted && String((err as any)?.message || '').includes('not found on CalDAV server')) {
        throw err;
      }
      // Fall back to treating CALDAV_URL itself as a direct calendar collection URL
    }

    return [
      {
        url: ensureTrailingSlash(this.config.url),
        displayName: this.config.calendarName || 'CalDAV',
        components: ['VEVENT'],
      },
    ];
  }

  private invalidateCache(): void {
    this.cachedCalendars = null;
    this.cachedAtMs = 0;
  }

  private async loadCalendarsWithObjects(
    forceRefresh: boolean = false
  ): Promise<{ entries: CachedCaldavCalendar[]; staleNote: string | null }> {
    const nowMs = this.nowFn().getTime();
    if (!forceRefresh && this.cachedCalendars && nowMs - this.cachedAtMs < this.cacheTtlMs) {
      return { entries: this.cachedCalendars, staleNote: null };
    }

    try {
      const client = this.createClient();
      const calendars = await this.resolveTargetCalendars(client);
      const entries: CachedCaldavCalendar[] = [];
      let totalObjects = 0;

      for (const cal of calendars) {
        const objects = await client.fetchCalendarObjects({
          calendar: cal,
          useMultiGet: false,
          urlFilter: (url) => Boolean(url && !url.endsWith('/')),
        });
        const bounded = objects.slice(0, Math.max(0, MAX_CALDAV_OBJECTS - totalObjects));
        totalObjects += bounded.length;
        const parsed: ParsedIcsCalendar[] = [];
        for (const obj of bounded) {
          if (typeof obj.data === 'string' && obj.data.trim()) {
            const p = parseIcsCalendar(obj.data, this.timezone);
            if (typeof cal.displayName === 'string' && cal.displayName && !p.calendarName) {
              p.calendarName = cal.displayName;
            }
            parsed.push(p);
          }
        }
        entries.push({ calendar: cal, objects: bounded, parsed, fetchedAtMs: nowMs });
        if (totalObjects >= MAX_CALDAV_OBJECTS) break;
      }

      this.cachedCalendars = entries;
      this.cachedAtMs = nowMs;
      return { entries, staleNote: null };
    } catch (err: any) {
      const safeErr = sanitizeSingleLine(this.scrub(err?.message || String(err)), 160);
      if (this.cachedCalendars) {
        const ageMins = Math.floor(Math.max(0, nowMs - this.cachedAtMs) / 60_000);
        return {
          entries: this.cachedCalendars,
          staleNote: `cached events from ${ageMins < 1 ? '<1m' : `${ageMins}m`} ago — refresh failed (${safeErr})`,
        };
      }
      throw new Error(safeErr);
    }
  }

  async discoverCalendars(): Promise<CaldavDiscoveryResult> {
    if (this.config.misconfiguredReason) {
      return {
        ok: false,
        detail: sanitizeSingleLine(this.scrub(this.config.misconfiguredReason), 160),
        calendars: [],
      };
    }
    if (!this.config.enabled) {
      return {
        ok: false,
        detail: 'CALDAV_URL, CALDAV_USERNAME, and CALDAV_PASSWORD are required.',
        calendars: [],
      };
    }

    const wanted = this.config.calendarName?.trim().toLowerCase() || '';
    const client = this.createClient();
    try {
      await client.login();
      const allCalendars = await client.fetchCalendars();
      const veventCalendars = allCalendars.filter((cal) => {
        if (!Array.isArray(cal.components) || cal.components.length === 0) return true;
        return cal.components.some((c) => String(c).toUpperCase() === 'VEVENT');
      });
      const calendars: DiscoveredCaldavCalendar[] = veventCalendars.map((cal) => {
        let slug = '';
        try {
          const segs = decodeURIComponent(new URL(cal.url).pathname).split('/').filter(Boolean);
          slug = sanitizeSingleLine(this.scrub(segs.at(-1) || ''), 80);
        } catch {
          slug = '';
        }
        const rawDisplay = typeof cal.displayName === 'string' ? cal.displayName.trim() : '';
        const displayName = sanitizeSingleLine(this.scrub(rawDisplay || slug || 'CalDAV'), 80);
        const selected = !wanted
          ? true
          : displayName.toLowerCase() === wanted || slug.toLowerCase() === wanted;
        return { displayName, slug, selected };
      });

      if (wanted && veventCalendars.length > 0 && !calendars.some((c) => c.selected)) {
        return {
          ok: false,
          detail: `Connected, but calendar "${sanitizeSingleLine(this.scrub(this.config.calendarName!), 60)}" was not found on server.`,
          calendars,
        };
      }
      if (calendars.length > 0) {
        const names = calendars.map((c) => c.displayName).join(', ').slice(0, 120);
        return {
          ok: true,
          detail: `Connected — discovered ${calendars.length} calendar(s) (${names}).`,
          calendars,
        };
      }
    } catch (err: any) {
      const msg = String(err?.message || err);
      const errName = String(err?.name || '');
      const errCode = String(err?.code || err?.cause?.code || '');
      if (
        isAuthError(err) ||
        errName === 'AbortError' ||
        errName === 'TimeoutError' ||
        /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ETIMEDOUT)$/.test(errCode) ||
        /Blocked |Unsupported |Invalid |exceeds maximum|aborted|timeout|ECONNREFUSED|ENOTFOUND/i.test(msg)
      ) {
        return {
          ok: false,
          detail: sanitizeSingleLine(this.scrub(msg), 160),
          calendars: [],
        };
      }
    }

    try {
      const fallbackCal: DAVCalendar = {
        url: ensureTrailingSlash(this.config.url),
        displayName: this.config.calendarName || 'CalDAV',
        components: ['VEVENT'],
      };
      const objs = await client.fetchCalendarObjects({
        calendar: fallbackCal,
        useMultiGet: false,
        urlFilter: (u) => Boolean(u && !u.endsWith('/')),
      });
      return {
        ok: true,
        detail: `Connected directly to calendar collection (${objs.length} event object(s)).`,
        calendars: [
          {
            displayName: sanitizeSingleLine(this.scrub(String(fallbackCal.displayName)), 80),
            slug: '',
            selected: true,
          },
        ],
      };
    } catch (err2: any) {
      return {
        ok: false,
        detail: sanitizeSingleLine(this.scrub(err2?.message || String(err2)), 160),
        calendars: [],
      };
    }
  }

  async getStatus(): Promise<CalendarProviderStatus> {
    if (this.config.misconfiguredReason) {
      return {
        backend: 'caldav',
        status: 'error',
        detail: sanitizeSingleLine(this.scrub(this.config.misconfiguredReason), 160),
        readOnly: true,
      };
    }
    if (!this.config.enabled) {
      return {
        backend: 'caldav',
        status: 'missing',
        detail: 'CALDAV_URL/CALDAV_USERNAME/CALDAV_PASSWORD not configured',
        readOnly: true,
      };
    }

    try {
      const { entries, staleNote } = await this.loadCalendarsWithObjects(false);
      if (staleNote) {
        return {
          backend: 'caldav',
          status: 'error',
          detail: `stale cache (${staleNote})`,
          readOnly: false,
        };
      }
      const names = entries
        .map((e) =>
          sanitizeSingleLine(
            this.scrub(typeof e.calendar.displayName === 'string' ? e.calendar.displayName : 'CalDAV'),
            60
          )
        )
        .join(', ');
      return {
        backend: 'caldav',
        status: 'ok',
        detail: `${entries.length} calendar${entries.length === 1 ? '' : 's'} (${names}), read-write`,
        readOnly: false,
      };
    } catch (err: any) {
      return {
        backend: 'caldav',
        status: 'error',
        detail: sanitizeSingleLine(this.scrub(err?.message || String(err)), 160),
        readOnly: false,
      };
    }
  }

  formatStatusLine(status: CalendarProviderStatus): string {
    if (status.status === 'ok') {
      return `✅ connected (${status.detail})`;
    }
    if (status.status === 'missing') {
      return `⚠️ missing (${status.detail})`;
    }
    if (status.detail.startsWith('stale cache')) {
      return `⚠️ degraded — ${status.detail}`;
    }
    return `❌ error (${status.detail})`;
  }

  async listEvents(opts: ListCalendarOptions | number = {}): Promise<string> {
    if (this.config.misconfiguredReason) {
      return `Calendar (caldav) misconfigured: ${sanitizeSingleLine(this.scrub(this.config.misconfiguredReason), 160)}`;
    }
    if (!this.enabled) {
      return 'Calendar (caldav) not configured: set CALDAV_URL, CALDAV_USERNAME, and CALDAV_PASSWORD in .env.';
    }

    const normalized: ListCalendarOptions =
      typeof opts === 'number' ? { maxResults: opts } : opts;
    let timezone = this.timezone;
    if (normalized.timezone) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: normalized.timezone });
        timezone = normalized.timezone;
      } catch {
        timezone = this.timezone;
      }
    }
    const now = normalized.now ?? this.nowFn();
    const maxResults = Math.max(1, Math.min(100, Math.floor(normalized.maxResults ?? 15)));

    const windowStartMs = normalized.timeMinIso ? Date.parse(normalized.timeMinIso) : now.getTime();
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

    let loaded: { entries: CachedCaldavCalendar[]; staleNote: string | null };
    try {
      loaded = await this.loadCalendarsWithObjects(false);
    } catch (err: any) {
      return `Calendar unavailable: ${sanitizeSingleLine(this.scrub(err?.message || String(err)), 160)}`;
    }

    const allEvents: ExpandedIcsEvent[] = [];
    for (const entry of loaded.entries) {
      for (const parsedCal of entry.parsed) {
        const expanded = expandIcsCalendarEvents(parsedCal, {
          windowStartMs,
          windowEndMs,
          timezone,
          feedLabel: typeof entry.calendar.displayName === 'string' ? entry.calendar.displayName : undefined,
        });
        allEvents.push(...expanded);
      }
    }

    allEvents.sort((a, b) => {
      if (a.startMs !== b.startMs) return a.startMs - b.startMs;
      if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
      if (a.endMs !== b.endMs) return a.endMs - b.endMs;
      return a.summary.localeCompare(b.summary);
    });

    const selected = allEvents.slice(0, maxResults);
    const warning = loaded.staleNote ? `⚠️ Stale calendar cache: ${loaded.staleNote}` : null;
    if (selected.length === 0) {
      return warning ? `${warning}\nNo upcoming events found.` : 'No upcoming events found.';
    }

    const showCalendarTag = loaded.entries.length > 1;
    const lines = selected.map((ev) => formatCaldavEventLine(ev, timezone, showCalendarTag));
    return warning ? `${warning}\n${lines.join('\n')}` : lines.join('\n');
  }

  private findObjectByUid(
    entries: CachedCaldavCalendar[],
    targetUid: string
  ): { entry: CachedCaldavCalendar; obj: DAVCalendarObject } | null {
    for (const entry of entries) {
      for (const obj of entry.objects) {
        if (typeof obj.data !== 'string') continue;
        const parsed = parseIcsCalendar(obj.data, this.timezone);
        if (parsed.events.some((ev) => ev.uid === targetUid)) {
          return { entry, obj };
        }
      }
    }
    return null;
  }

  async createEvent(input: CalendarEventInput): Promise<string> {
    if (!this.enabled) {
      return 'Error: CalDAV calendar is not configured.';
    }
    try {
      const uid = `kairos-${crypto.randomUUID()}@kairos.local`;
      const startMs = input.startTimeIso ? Date.parse(input.startTimeIso) : undefined;
      const endMs = input.endTimeIso ? Date.parse(input.endTimeIso) : undefined;
      if (!input.allDayDate) {
        if (startMs === undefined || !Number.isFinite(startMs) || endMs === undefined || !Number.isFinite(endMs)) {
          return 'Error: Provide valid allDayDate (YYYY-MM-DD) or both startTimeIso and endTimeIso.';
        }
      }
      const iCalString = buildVeventIcsString({
        uid,
        summary: input.summary,
        description: input.description,
        allDayDate: input.allDayDate,
        startMs,
        endMs,
        recurrenceRule: input.recurrenceRule,
        transparency: input.transparency,
        attendees: input.attendees,
        sequence: 0,
        nowMs: this.nowFn().getTime(),
      });

      const client = this.createClient();
      const calendars = await this.resolveTargetCalendars(client);
      const targetCalendar = calendars[0];
      const res = await client.createCalendarObject({
        calendar: targetCalendar,
        filename: `${encodeURIComponent(uid)}.ics`,
        iCalString,
      });
      if (!res.ok) {
        return `Error: CalDAV create failed (HTTP ${res.status}).`;
      }
      this.invalidateCache();
      return `Successfully created event: ${sanitizeSingleLine(input.summary, 120)} (ID: ${uid})`;
    } catch (err: any) {
      return `Error: ${sanitizeSingleLine(this.scrub(err?.message || String(err)), 180)}`;
    }
  }

  async updateEvent(input: UpdateCalendarEventInput): Promise<string> {
    if (!this.enabled) {
      return 'Error: CalDAV calendar is not configured.';
    }
    try {
      const targetUid = sanitizeCaldavUid(input.eventId);
      const loaded = await this.loadCalendarsWithObjects(true);
      if (loaded.staleNote) {
        return `Error: CalDAV refresh failed (${loaded.staleNote}); refusing to update against stale ETag.`;
      }
      const found = this.findObjectByUid(loaded.entries, targetUid);
      if (!found || typeof found.obj.data !== 'string') {
        return `Error: Calendar event "${targetUid}" not found.`;
      }

      const existing = parseRawVeventFields(found.obj.data, this.timezone);
      if (!existing) {
        return `Error: Could not parse existing calendar event "${targetUid}".`;
      }

      const mergedSummary = input.summary !== undefined ? input.summary : existing.summary;
      const mergedDescription = input.description !== undefined ? input.description : existing.description;
      const mergedRrule = input.recurrenceRule !== undefined ? input.recurrenceRule : existing.rruleRaw;
      const mergedTransparency =
        input.transparency !== undefined ? input.transparency : existing.transparency;
      const mergedAttendees =
        input.attendees !== undefined ? input.attendees : existing.attendees;

      let allDayDate: string | undefined;
      let allDayEndExclusive: string | undefined;
      let startMs: number | undefined;
      let endMs: number | undefined;

      if (input.allDayDate) {
        allDayDate = input.allDayDate;
        allDayEndExclusive = nextDayYmd(input.allDayDate);
      } else if (input.startTimeIso || input.endTimeIso) {
        const parsedStart = input.startTimeIso ? Date.parse(input.startTimeIso) : existing.startMs;
        const duration =
          existing.startMs !== undefined &&
          existing.endMs !== undefined &&
          existing.endMs > existing.startMs
            ? existing.endMs - existing.startMs
            : 3_600_000;
        const parsedEnd = input.endTimeIso
          ? Date.parse(input.endTimeIso)
          : parsedStart !== undefined
            ? parsedStart + duration
            : existing.endMs;
        if (
          parsedStart === undefined ||
          !Number.isFinite(parsedStart) ||
          parsedEnd === undefined ||
          !Number.isFinite(parsedEnd)
        ) {
          return 'Error: Invalid startTimeIso or endTimeIso timestamp.';
        }
        startMs = parsedStart;
        endMs = parsedEnd;
      } else if (existing.allDayDate) {
        allDayDate = existing.allDayDate;
        allDayEndExclusive = existing.allDayEndExclusive;
      } else {
        startMs = existing.startMs;
        endMs = existing.endMs;
      }

      const updatedIcs = buildVeventIcsString({
        uid: existing.uid,
        summary: mergedSummary,
        description: mergedDescription,
        location: existing.location,
        allDayDate,
        allDayEndExclusive,
        startMs,
        endMs,
        recurrenceRule: mergedRrule,
        transparency: mergedTransparency,
        attendees: mergedAttendees,
        sequence: existing.sequence + 1,
        nowMs: this.nowFn().getTime(),
      });

      const client = this.createClient();
      const res = await client.updateCalendarObject({
        calendarObject: {
          url: found.obj.url,
          etag: found.obj.etag,
          data: updatedIcs,
        },
      });
      if (!res.ok) {
        return `Error: CalDAV update failed (HTTP ${res.status}).`;
      }
      this.invalidateCache();
      return `Successfully updated event: ${sanitizeSingleLine(mergedSummary, 120)} (ID: ${existing.uid})`;
    } catch (err: any) {
      return `Error: ${sanitizeSingleLine(this.scrub(err?.message || String(err)), 180)}`;
    }
  }

  async deleteEvent(eventId: string): Promise<string> {
    if (!this.enabled) {
      return 'Error: CalDAV calendar is not configured.';
    }
    try {
      const targetUid = sanitizeCaldavUid(eventId);
      const loaded = await this.loadCalendarsWithObjects(true);
      if (loaded.staleNote) {
        return `Error: CalDAV refresh failed (${loaded.staleNote}); refusing to delete against stale ETag.`;
      }
      const found = this.findObjectByUid(loaded.entries, targetUid);
      if (!found) {
        return `Error: Calendar event "${targetUid}" not found.`;
      }

      const client = this.createClient();
      const res = await client.deleteCalendarObject({
        calendarObject: {
          url: found.obj.url,
          etag: found.obj.etag,
        },
      });
      if (!res.ok) {
        return `Error: CalDAV delete failed (HTTP ${res.status}).`;
      }
      this.invalidateCache();
      return `Successfully deleted event ID: ${targetUid}`;
    } catch (err: any) {
      return `Error: ${sanitizeSingleLine(this.scrub(err?.message || String(err)), 180)}`;
    }
  }
}
