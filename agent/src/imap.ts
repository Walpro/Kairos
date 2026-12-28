import * as cheerio from 'cheerio';
import { ImapFlow } from 'imapflow';
import type { KairosDb, PendingActionRow } from './db';
import {
  MAX_DROPZONE_FILE_BYTES,
  buildFallbackDropzoneProposal,
  extractDropzoneProposal,
  resolveDropzoneMimeType,
} from './dropzone';
import type { LlmClient } from './llm';

export const IMAP_WATERMARK_KV_KEY = 'imap_watermark_v1';
export const MAX_RAW_EMAIL_BYTES = 20 * 1024 * 1024; // 20 MiB
export const MAX_MESSAGES_PER_POLL = 10;
export const MAX_MIME_DEPTH = 8;
export const MAX_MIME_PARTS = 40;
export const MAX_EMAIL_TEXT_CHARS = 40_000;
export const DEFAULT_IMAP_POLL_SECONDS = 60;

export interface ImapConfig {
  enabled: boolean;
  misconfiguredReason?: string;
  host: string;
  port: number;
  tls: boolean;
  user: string;
  password: string;
  mailbox: string;
  pollIntervalSeconds: number;
  allowedSenders: string[];
}

export interface ImapWatermark {
  host: string;
  mailbox: string;
  uidValidity: string;
  lastUid: number;
  updatedAtMs: number;
}

export interface ImapMessageMeta {
  uid: number;
  size: number;
  fromAddress?: string;
  fromAddresses?: string[];
  fromDisplay?: string;
  subject?: string;
  date?: string;
}

export interface ParsedEmailForDropzone {
  fromAddress: string;
  fromAddresses: string[];
  fromDisplay: string;
  subject: string;
  date?: string;
  text: string;
  primaryAttachment?: ParsedEmailAttachment;
  ignoredAttachments: string[];
}

export interface ParsedEmailAttachment {
  fileName: string;
  mimeType: string;
  data: Buffer;
}

const MAX_FROM_HEADER_CHARS = 4096;
const MAX_HTML_INPUT_CHARS = 500_000;

export interface ImapPollerStatus {
  state: 'disabled' | 'misconfigured' | 'starting' | 'connected' | 'degraded';
  mailbox: string;
  lastUid: number;
  uidValidity: string | null;
  lastPollAtMs: number | null;
  lastError: string | null;
}

export class ImapOversizedMessageError extends Error {
  readonly limitBytes: number;
  constructor(limitBytes: number) {
    super(`Email exceeds maximum raw size (${limitBytes} bytes)`);
    this.name = 'ImapOversizedMessageError';
    this.limitBytes = limitBytes;
  }
}

export interface ImapMailboxClient {
  openReadOnly(mailbox: string): Promise<{ uidValidity: string; uidNext?: number }>;
  searchUnseenSince(minUid: number): Promise<number[]>;
  fetchMessageMetas(uids: number[]): Promise<ImapMessageMeta[]>;
  downloadRawMessage(uid: number, maxBytes: number): Promise<Buffer>;
  close(): Promise<void>;
}

function parseIpv4Octets(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    // Reject leading-zero octal forms like 010.0.0.1 / 100.064.0.1
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

export function isAllowedPlaintextImapHost(rawHost: string): boolean {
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

function isValidImapHostSyntax(host: string): boolean {
  if (!host || host.length > 253) return false;
  if (/[\s/\\@?#\x00-\x1F\x7F]/.test(host)) return false;
  return true;
}

export function scrubImapSecrets(raw: string, secrets: Array<string | undefined> = []): string {
  let out = String(raw || '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.trim().length > 0) {
      out = out.split(secret).join('[REDACTED]');
      if (secret.trim() !== secret) {
        out = out.split(secret.trim()).join('[REDACTED]');
      }
    }
  }
  out = out
    .replace(
      /\bLOGIN\s+(?:"(?:\\.|[^"\\])*"|\S+)\s+(?:"(?:\\.|[^"\\])*"|\S+)/gi,
      'LOGIN [REDACTED] [REDACTED]'
    )
    .replace(/\bAUTHENTICATE\s+PLAIN\s+\S+/gi, 'AUTHENTICATE PLAIN [REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{10,}/g, 'AIza[REDACTED]');
  return out;
}

function parseBoolDefaultTrue(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === '') return true;
  const norm = raw.trim().toLowerCase();
  if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
  return true;
}

export function parseImapConfig(env: NodeJS.ProcessEnv = process.env): ImapConfig {
  const host = (env.IMAP_HOST || '').trim();
  const user = (env.IMAP_USER || '').trim();
  const password = env.IMAP_PASSWORD ?? '';
  const tls = parseBoolDefaultTrue(env.IMAP_TLS);
  const mailboxRaw = (env.IMAP_MAILBOX || 'INBOX').trim();
  const mailbox = mailboxRaw || 'INBOX';

  const defaultPort = tls ? 993 : 143;
  const portRaw = (env.IMAP_PORT || '').trim();
  const parsedPort = portRaw ? Number(portRaw) : defaultPort;
  const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : -1;

  const pollRaw = (env.IMAP_POLL_INTERVAL_SECONDS || '').trim();
  const pollParsed = pollRaw ? Number(pollRaw) : DEFAULT_IMAP_POLL_SECONDS;
  const pollIntervalSeconds = Number.isFinite(pollParsed)
    ? Math.max(15, Math.min(3600, Math.round(pollParsed)))
    : DEFAULT_IMAP_POLL_SECONDS;

  const allowedSenders = Array.from(
    new Set(
      (env.IMAP_ALLOWED_SENDERS || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0)
    )
  );

  const hasPassword = password.trim().length > 0;
  if (!host && !user && !hasPassword) {
    return {
      enabled: false,
      host: '',
      port: defaultPort,
      tls,
      user: '',
      password: '',
      mailbox,
      pollIntervalSeconds,
      allowedSenders,
    };
  }

  if (!host || !user || !hasPassword) {
    return {
      enabled: false,
      misconfiguredReason: 'incomplete IMAP_HOST/IMAP_USER/IMAP_PASSWORD',
      host,
      port: port > 0 ? port : defaultPort,
      tls,
      user,
      password,
      mailbox,
      pollIntervalSeconds,
      allowedSenders,
    };
  }

  if (!isValidImapHostSyntax(host)) {
    return {
      enabled: false,
      misconfiguredReason: 'invalid IMAP_HOST syntax',
      host,
      port: port > 0 ? port : defaultPort,
      tls,
      user,
      password,
      mailbox,
      pollIntervalSeconds,
      allowedSenders,
    };
  }

  if (port < 1) {
    return {
      enabled: false,
      misconfiguredReason: 'invalid IMAP_PORT (must be 1-65535)',
      host,
      port: defaultPort,
      tls,
      user,
      password,
      mailbox,
      pollIntervalSeconds,
      allowedSenders,
    };
  }

  if (/[\x00-\x1F\x7F]/.test(mailbox)) {
    return {
      enabled: false,
      misconfiguredReason: 'invalid IMAP_MAILBOX name',
      host,
      port,
      tls,
      user,
      password,
      mailbox: 'INBOX',
      pollIntervalSeconds,
      allowedSenders,
    };
  }

  if (!tls && !isAllowedPlaintextImapHost(host)) {
    return {
      enabled: false,
      misconfiguredReason:
        'IMAP_TLS=false is only permitted for loopback, LAN, Tailscale, or host.docker.internal',
      host,
      port,
      tls,
      user,
      password,
      mailbox,
      pollIntervalSeconds,
      allowedSenders,
    };
  }

  return {
    enabled: true,
    host,
    port,
    tls,
    user,
    password,
    mailbox,
    pollIntervalSeconds,
    allowedSenders,
  };
}

export function isSenderAllowed(fromAddress: string | undefined, allowedSenders: string[]): boolean {
  if (allowedSenders.length === 0) return true;
  const normalized = (fromAddress || '').trim().toLowerCase();
  if (!normalized || !/^[^@\s<>]+@[^@\s<>]+$/.test(normalized)) return false;
  for (const rule of allowedSenders) {
    if (rule.startsWith('@')) {
      if (normalized.endsWith(rule)) return true;
    } else if (normalized === rule) {
      return true;
    }
  }
  return false;
}

function decodeBufferWithCharset(buf: Buffer, charset?: string): string {
  const cleanCharset = (charset || 'utf-8').trim().toLowerCase();
  if (cleanCharset === 'utf8' || cleanCharset === 'utf-8' || cleanCharset === 'us-ascii' || cleanCharset === 'ascii') {
    return buf.toString('utf8');
  }
  try {
    return new TextDecoder(cleanCharset).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

export function decodeQuotedPrintable(input: Buffer | string): Buffer {
  const src = typeof input === 'string' ? Buffer.from(input, 'latin1') : input;
  const out = Buffer.allocUnsafe(src.length);
  let writeIdx = 0;
  let i = 0;
  while (i < src.length) {
    const byte = src[i];
    if (byte === 0x3d /* '=' */) {
      if (i + 1 < src.length && src[i + 1] === 0x0a /* '\n' */) {
        i += 2;
        continue;
      }
      if (i + 2 < src.length && src[i + 1] === 0x0d /* '\r' */ && src[i + 2] === 0x0a /* '\n' */) {
        i += 3;
        continue;
      }
      if (i + 2 < src.length) {
        const h1 = src[i + 1];
        const h2 = src[i + 2];
        const d1 =
          h1 >= 0x30 && h1 <= 0x39
            ? h1 - 0x30
            : h1 >= 0x41 && h1 <= 0x46
              ? h1 - 0x37
              : h1 >= 0x61 && h1 <= 0x66
                ? h1 - 0x57
                : -1;
        const d2 =
          h2 >= 0x30 && h2 <= 0x39
            ? h2 - 0x30
            : h2 >= 0x41 && h2 <= 0x46
              ? h2 - 0x37
              : h2 >= 0x61 && h2 <= 0x66
                ? h2 - 0x57
                : -1;
        if (d1 !== -1 && d2 !== -1) {
          out[writeIdx++] = (d1 << 4) | d2;
          i += 3;
          continue;
        }
      }
    }
    out[writeIdx++] = byte;
    i++;
  }
  return out.subarray(0, writeIdx);
}

export function decodeRfc2047(raw: string): string {
  if (!raw || !raw.includes('=?')) return raw;
  // Fold linear whitespace between adjacent encoded words per RFC 2047 §6.2
  const folded = raw.replace(/(\?=)[ \t]+(=\?)/g, '$1$2');
  return folded.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_match, charset, encoding, text) => {
    const enc = String(encoding).toUpperCase();
    try {
      if (enc === 'B') {
        const buf = Buffer.from(String(text).replace(/\s+/g, ''), 'base64');
        return decodeBufferWithCharset(buf, String(charset));
      }
      // Q encoding: '_' represents space (0x20)
      const qStr = String(text).replace(/_/g, ' ');
      const buf = decodeQuotedPrintable(qStr);
      return decodeBufferWithCharset(buf, String(charset));
    } catch {
      return _match;
    }
  });
}

function splitHeaderAndBody(raw: Buffer): { headerText: string; body: Buffer } {
  const crlfIdx = raw.indexOf('\r\n\r\n');
  const lfIdx = raw.indexOf('\n\n');
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return {
      headerText: raw.subarray(0, crlfIdx).toString('latin1'),
      body: raw.subarray(crlfIdx + 4),
    };
  }
  if (lfIdx !== -1) {
    return {
      headerText: raw.subarray(0, lfIdx).toString('latin1'),
      body: raw.subarray(lfIdx + 2),
    };
  }
  return {
    headerText: raw.toString('latin1'),
    body: Buffer.alloc(0),
  };
}

export function parseMimeHeaders(headerBlock: string): Map<string, string[]> {
  const headers = new Map<string, string[]>();
  const lines = headerBlock.split(/\r?\n/);
  const unfolded: string[] = [];

  for (const line of lines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += ' ' + line.trim();
    } else if (line.length > 0) {
      unfolded.push(line);
    }
  }

  for (const line of unfolded) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    const existing = headers.get(key);
    if (existing) existing.push(val);
    else headers.set(key, [val]);
  }
  return headers;
}

function parseHeaderParams(headerVal: string): { mainValue: string; params: Record<string, string> } {
  const parts = headerVal.split(';');
  const mainValue = (parts[0] || '').trim().toLowerCase();
  const params: Record<string, string> = {};
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq <= 0) continue;
    const key = parts[i].slice(0, eq).trim().toLowerCase();
    let val = parts[i].slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\(["\\])/g, '$1');
    }
    params[key] = val;
  }
  return { mainValue, params };
}

function decodeContentTransferEncoding(rawBody: Buffer, encodingHeader: string): Buffer {
  const enc = (encodingHeader || '7bit').trim().toLowerCase();
  if (enc === 'base64') {
    const cleaned = rawBody.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, '');
    return Buffer.from(cleaned, 'base64');
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintable(rawBody);
  }
  return rawBody;
}

function findNextBoundaryMarker(
  rawStr: string,
  delimiter: string,
  fromIndex: number
): { start: number; after: number; isClosing: boolean } | null {
  let idx = rawStr.indexOf(delimiter, fromIndex);
  while (idx !== -1) {
    // Must begin at start-of-buffer or immediately after '\n'
    const atLineStart = idx === 0 || rawStr[idx - 1] === '\n';
    if (atLineStart) {
      const afterDelim = idx + delimiter.length;
      if (rawStr.startsWith('--', afterDelim)) {
        const afterClose = afterDelim + 2;
        // Closing delimiter followed by EOF, linear whitespace, or EOL
        if (
          afterClose >= rawStr.length ||
          rawStr[afterClose] === '\r' ||
          rawStr[afterClose] === '\n' ||
          rawStr[afterClose] === ' ' ||
          rawStr[afterClose] === '\t'
        ) {
          return { start: idx, after: afterClose, isClosing: true };
        }
      } else {
        // Non-closing delimiter must be followed by optional LWSP then EOL (or EOF)
        let p = afterDelim;
        while (p < rawStr.length && (rawStr[p] === ' ' || rawStr[p] === '\t')) {
          p++;
        }
        if (rawStr.startsWith('\r\n', p)) {
          return { start: idx, after: p + 2, isClosing: false };
        }
        if (rawStr[p] === '\n') {
          return { start: idx, after: p + 1, isClosing: false };
        }
      }
    }
    idx = rawStr.indexOf(delimiter, idx + 1);
  }
  return null;
}

function splitMultipartBody(body: Buffer, boundary: string): Buffer[] {
  if (!boundary) return [];
  const rawStr = body.toString('latin1');
  const delimiter = `--${boundary}`;
  const segments: Buffer[] = [];

  let marker = findNextBoundaryMarker(rawStr, delimiter, 0);
  while (marker && !marker.isClosing && segments.length < MAX_MIME_PARTS) {
    const partStart = marker.after;
    const nextMarker = findNextBoundaryMarker(rawStr, delimiter, partStart);
    if (!nextMarker) {
      break;
    }
    let partEnd = nextMarker.start;
    if (partEnd > partStart && rawStr[partEnd - 1] === '\n') partEnd--;
    if (partEnd > partStart && rawStr[partEnd - 1] === '\r') partEnd--;
    if (partEnd > partStart) {
      segments.push(body.subarray(partStart, partEnd));
    }
    marker = nextMarker;
  }

  return segments;
}

function stripQuotedAndEncodedDisplayNames(rawHeader: string): string {
  // Strip RFC 2047 encoded words and quoted strings BEFORE scanning for unquoted angle-addr tokens
  let out = '';
  let inQuotes = false;
  let i = 0;
  while (i < rawHeader.length) {
    const ch = rawHeader[i];
    if (ch === '\\' && inQuotes && i + 1 < rawHeader.length) {
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      out += ' ';
      i++;
      continue;
    }
    out += inQuotes ? ' ' : ch;
    i++;
  }
  // Remove RFC 2047 encoded words so encoded "<trusted@example.com>" can never spoof angle-addr
  return out.replace(/=\?[^?]+\?[bBqQ]\?[^?]*\?=/g, ' ');
}

export function extractEmailAddresses(rawHeaders: string[]): {
  display: string;
  addresses: string[];
} {
  const firstBounded = (rawHeaders[0] || '').slice(0, MAX_FROM_HEADER_CHARS);
  const display = decodeRfc2047(firstBounded).trim();
  const addresses: string[] = [];
  const seen = new Set<string>();
  const addAddr = (raw: string) => {
    const addr = raw.trim().toLowerCase();
    if (addr && !seen.has(addr)) {
      seen.add(addr);
      addresses.push(addr);
    }
  };

  for (const rawHeader of rawHeaders) {
    const bounded = (rawHeader || '').slice(0, MAX_FROM_HEADER_CHARS);
    const cleaned = stripQuotedAndEncodedDisplayNames(bounded);
    const angleRe = /<([^<>]+)>/g;
    const withoutMatchedAngles = cleaned.replace(angleRe, (_full, innerRaw: string) => {
      const inner = innerRaw.trim();
      if (!inner.includes('@')) return ' ';
      if (/^[^@\s]+@[^@\s]+$/.test(inner)) {
        addAddr(inner);
      } else {
        // Fail-closed: always preserve malformed/multi-@/whitespace angle-addrs so sender allowlist blocks them
        const subMatches = inner.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
        for (const s of subMatches) addAddr(s);
        addAddr(inner);
      }
      return ' ';
    });
    for (const token of withoutMatchedAngles.split(/[\s,;()]+/)) {
      if (token.includes('@')) {
        addAddr(token);
      }
    }
  }

  return { display, addresses };
}

export function htmlEmailToPlainText(html: string): string {
  if (!html || !html.trim()) return '';
  const boundedHtml = html.length > MAX_HTML_INPUT_CHARS ? html.slice(0, MAX_HTML_INPUT_CHARS) : html;
  const $ = cheerio.load(boundedHtml);
  $('script, style, noscript, template, svg, head, meta, link').remove();
  $('br').replaceWith('\n');
  $('td, th').each((_idx, el) => {
    $(el).append(' ');
  });
  $('p, div, li, tr, h1, h2, h3, h4, h5, h6, blockquote, section, article').each((_idx, el) => {
    $(el).append('\n');
  });
  const text = $.root().text();
  return text
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function attachmentPriority(kind: 'pdf' | 'text' | 'image' | 'audio'): number {
  if (kind === 'pdf') return 3;
  if (kind === 'image') return 2;
  if (kind === 'audio') return 1;
  return 0;
}

export function parseRawEmailForDropzone(raw: Buffer): ParsedEmailForDropzone {
  const { headerText, body } = splitHeaderAndBody(raw);
  const topHeaders = parseMimeHeaders(headerText);
  const fromParsed = extractEmailAddresses(topHeaders.get('from') || []);
  const subject = decodeRfc2047(topHeaders.get('subject')?.[0] || '').trim() || '(no subject)';
  const date = topHeaders.get('date')?.[0]?.trim() || undefined;

  const forwardMetaChunks: string[] = [];
  const plainChunks: string[] = [];
  const htmlChunks: string[] = [];
  const textAttachmentChunks: string[] = [];
  const ignoredAttachments: string[] = [];
  let primaryAttachment: { priority: number; attachment: ParsedEmailAttachment } | undefined;
  let seenParts = 0;

  const walkPart = (partHeaders: Map<string, string[]>, partBody: Buffer, depth: number) => {
    if (depth > MAX_MIME_DEPTH || seenParts >= MAX_MIME_PARTS) return;
    seenParts++;

    const ctHeader = partHeaders.get('content-type')?.[0] || 'text/plain; charset=utf-8';
    const { mainValue: mimeType, params: ctParams } = parseHeaderParams(ctHeader);
    const cdHeader = partHeaders.get('content-disposition')?.[0] || '';
    const { mainValue: dispType, params: cdParams } = parseHeaderParams(cdHeader);
    const cteHeader = partHeaders.get('content-transfer-encoding')?.[0] || '7bit';

    const rawFileName = cdParams.filename || ctParams.name || '';
    const fileName = rawFileName ? decodeRfc2047(rawFileName).trim() : '';

    if (mimeType.startsWith('multipart/')) {
      const boundary = ctParams.boundary || '';
      const children = splitMultipartBody(partBody, boundary);
      for (const child of children) {
        if (seenParts >= MAX_MIME_PARTS) break;
        const { headerText: cHead, body: cBody } = splitHeaderAndBody(child);
        walkPart(parseMimeHeaders(cHead), cBody, depth + 1);
      }
      return;
    }

    if (mimeType === 'message/rfc822') {
      const decoded = decodeContentTransferEncoding(partBody, cteHeader);
      const { headerText: nHead, body: nBody } = splitHeaderAndBody(decoded);
      const nHeaders = parseMimeHeaders(nHead);
      const nFrom = decodeRfc2047(nHeaders.get('from')?.[0] || '').trim();
      const nSubj = decodeRfc2047(nHeaders.get('subject')?.[0] || '').trim();
      const forwardMeta: string[] = [];
      if (nFrom) forwardMeta.push(`Forwarded From: ${nFrom}`);
      if (nSubj) forwardMeta.push(`Forwarded Subject: ${nSubj}`);
      if (forwardMeta.length > 0) {
        forwardMetaChunks.push(forwardMeta.join('\n'));
      }
      walkPart(nHeaders, nBody, depth + 1);
      return;
    }

    const decoded = decodeContentTransferEncoding(partBody, cteHeader);
    const isAttachment = dispType === 'attachment' || Boolean(fileName && mimeType !== 'text/plain' && mimeType !== 'text/html');

    if (!isAttachment && mimeType === 'text/plain') {
      const txt = decodeBufferWithCharset(decoded, ctParams.charset).trim();
      if (txt) plainChunks.push(txt);
      return;
    }

    if (!isAttachment && mimeType === 'text/html') {
      const html = decodeBufferWithCharset(decoded, ctParams.charset);
      const txt = htmlEmailToPlainText(html);
      if (txt) htmlChunks.push(txt);
      return;
    }

    // Attachment (or non-text inline part)
    const resolved = resolveDropzoneMimeType(mimeType, fileName || undefined);
    const label = fileName || `attachment (${mimeType})`;
    if (!resolved) {
      ignoredAttachments.push(label);
      return;
    }

    if (decoded.byteLength > MAX_DROPZONE_FILE_BYTES) {
      ignoredAttachments.push(`${label} (exceeds 15 MB)`);
      return;
    }

    if (resolved.kind === 'text') {
      const content = decodeBufferWithCharset(decoded, ctParams.charset).trim().slice(0, 12_000);
      if (content) {
        textAttachmentChunks.push(`[Attachment: ${label}]\n${content}`);
      }
      return;
    }

    const prio = attachmentPriority(resolved.kind);
    if (!primaryAttachment || prio > primaryAttachment.priority) {
      primaryAttachment = {
        priority: prio,
        attachment: {
          fileName: fileName || `attachment.${resolved.kind === 'pdf' ? 'pdf' : resolved.kind === 'image' ? 'jpg' : 'ogg'}`,
          mimeType: resolved.mimeType,
          data: decoded,
        },
      };
    }
  };

  walkPart(topHeaders, body, 0);

  const plainBody = plainChunks.join('\n\n').trim();
  const htmlBody = htmlChunks.join('\n\n').trim();
  const chosenBody = plainBody.length >= 20 || !htmlBody ? plainBody || htmlBody : htmlBody;

  const metaLines: string[] = [];
  if (fromParsed.display) metaLines.push(`From: ${fromParsed.display}`);
  metaLines.push(`Subject: ${subject}`);
  if (date) metaLines.push(`Date: ${date}`);
  if (ignoredAttachments.length > 0) {
    metaLines.push(`Ignored unsupported/oversized attachments: ${ignoredAttachments.join(', ')}`);
  }

  const sections = [metaLines.join('\n')];
  if (forwardMetaChunks.length > 0) sections.push(forwardMetaChunks.join('\n\n'));
  if (chosenBody) sections.push(chosenBody);
  if (textAttachmentChunks.length > 0) sections.push(textAttachmentChunks.join('\n\n'));

  const text = sections.join('\n\n').slice(0, MAX_EMAIL_TEXT_CHARS);

  return {
    fromAddress: fromParsed.addresses[0] || '',
    fromAddresses: fromParsed.addresses,
    fromDisplay: fromParsed.display,
    subject,
    date,
    text,
    primaryAttachment: primaryAttachment?.attachment,
    ignoredAttachments,
  };
}

export function createImapFlowClient(config: ImapConfig): ImapMailboxClient {
  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: config.tls,
    tls: config.tls ? { rejectUnauthorized: true } : undefined,
    auth: {
      user: config.user,
      pass: config.password,
    },
    logger: false,
    disableAutoIdle: true,
  });

  // Prevent unhandled EventEmitter 'error' crashes on async socket resets
  client.on('error', () => {});

  let lock: { release: () => void } | null = null;
  let connected = false;

  return {
    async openReadOnly(mailbox: string) {
      await client.connect();
      connected = true;
      lock = await client.getMailboxLock(mailbox, { readOnly: true });
      const mb = client.mailbox;
      if (!mb) {
        throw new Error(`Failed to open mailbox "${mailbox}" in read-only mode`);
      }
      return {
        uidValidity: String(mb.uidValidity ?? '0'),
        uidNext: typeof mb.uidNext === 'number' ? mb.uidNext : undefined,
      };
    },

    async searchUnseenSince(minUid: number) {
      const safeMin = Math.max(1, Math.floor(minUid));
      const res = await client.search({ uid: `${safeMin}:*`, seen: false }, { uid: true });
      if (!Array.isArray(res)) return [];
      return res.filter((u): u is number => typeof u === 'number' && Number.isInteger(u) && u > 0);
    },

    async fetchMessageMetas(uids: number[]) {
      if (uids.length === 0) return [];
      const rows = await client.fetchAll(
        uids.join(','),
        { uid: true, size: true, flags: true, envelope: true },
        { uid: true }
      );
      return rows
        .filter((r) => typeof r.uid === 'number' && r.uid > 0)
        .map((r) => {
          const fromEntries = Array.isArray(r.envelope?.from) ? r.envelope.from : [];
          const fromAddresses = fromEntries
            .map((e) => (e?.address ? String(e.address).trim().toLowerCase() : ''))
            .filter((a) => a.length > 0);
          const fromEntry = fromEntries[0];
          const fromAddr = fromAddresses[0];
          const fromDisplay = fromEntry?.name
            ? `${fromEntry.name} <${fromAddr || ''}>`.trim()
            : fromAddr;
          let dateIso: string | undefined;
          if (r.envelope?.date) {
            const parsedDate = new Date(r.envelope.date);
            if (Number.isFinite(parsedDate.getTime())) {
              dateIso = parsedDate.toISOString();
            }
          }
          return {
            uid: r.uid,
            size: typeof r.size === 'number' && Number.isFinite(r.size) ? r.size : 0,
            fromAddress: fromAddr,
            fromAddresses,
            fromDisplay,
            subject: r.envelope?.subject ? String(r.envelope.subject) : undefined,
            date: dateIso,
          };
        });
    },

    async downloadRawMessage(uid: number, maxBytes: number) {
      // Request maxBytes + 1 because imapflow LimitedPassthrough silently truncates at maxBytes
      const dl = await client.download(String(uid), undefined, { uid: true, maxBytes: maxBytes + 1 });
      if (!dl || !('content' in dl) || !dl.content) {
        throw new Error(`Could not download message UID ${uid}`);
      }
      if (
        typeof dl.meta?.expectedSize === 'number' &&
        Number.isFinite(dl.meta.expectedSize) &&
        dl.meta.expectedSize > maxBytes
      ) {
        dl.content.destroy?.();
        throw new ImapOversizedMessageError(maxBytes);
      }
      const stream = dl.content;
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for await (const chunk of stream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > maxBytes) {
            if (typeof stream.destroy === 'function') {
              stream.destroy();
            }
            throw new ImapOversizedMessageError(maxBytes);
          }
          chunks.push(buf);
        }
      } catch (err) {
        if (err instanceof ImapOversizedMessageError) throw err;
        throw err;
      }
      return Buffer.concat(chunks, total);
    },

    async close() {
      try {
        if (lock) {
          lock.release();
          lock = null;
        }
      } catch {
        // Ignore lock release failure during teardown
      }
      if (connected) {
        connected = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            client.logout(),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error('IMAP logout timeout')), 2000);
              timer.unref?.();
            }),
          ]);
        } catch {
          try {
            client.close();
          } catch {
            // Ignore close error
          }
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else {
        // Force-close underlying socket even if connect() never resolved (e.g., tarpit timeout)
        try {
          client.close();
        } catch {
          // Ignore close error
        }
      }
    },
  };
}

export function formatImapStatusLine(status: ImapPollerStatus): string {
  switch (status.state) {
    case 'disabled':
      return '⏸ disabled (set IMAP_HOST/IMAP_USER/IMAP_PASSWORD in .env)';
    case 'misconfigured':
      return `⚠️ misconfigured (${status.lastError || 'invalid IMAP config'})`;
    case 'starting':
      return `⏳ starting (mailbox ${status.mailbox}, read-only)`;
    case 'connected':
      return `✅ connected (mailbox ${status.mailbox}, read-only, last UID ${status.lastUid})`;
    case 'degraded':
      return `⚠️ degraded (mailbox ${status.mailbox}, ${status.lastError || 'poll error'})`;
  }
}

export interface ImapDropzonePollerDeps {
  config: ImapConfig;
  db: KairosDb;
  llm: LlmClient;
  vaultDir: string;
  timezone: string;
  nowFn?: () => Date;
  onCardReady?: (row: PendingActionRow, fallbackNotice?: string) => Promise<void>;
  clientFactory?: (config: ImapConfig) => ImapMailboxClient;
  warnFn?: (msg: string) => void;
  resolveTargetChatId?: () => string | null;
}

export class ImapDropzonePoller {
  private readonly config: ImapConfig;
  private readonly db: KairosDb;
  private readonly llm: LlmClient;
  private readonly vaultDir: string;
  private readonly timezone: string;
  private readonly nowFn: () => Date;
  private readonly onCardReady?: (row: PendingActionRow, fallbackNotice?: string) => Promise<void>;
  private readonly clientFactory: (config: ImapConfig) => ImapMailboxClient;
  private readonly warnFn: (msg: string) => void;
  private readonly resolveTargetChatId: () => string | null;
  private readonly secrets: Array<string | undefined>;

  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private inFlight: Promise<{ processed: number; skipped: number; retriedDeliveries: number }> | null =
    null;
  private status: ImapPollerStatus;

  constructor(deps: ImapDropzonePollerDeps) {
    this.config = deps.config;
    this.db = deps.db;
    this.llm = deps.llm;
    this.vaultDir = deps.vaultDir;
    this.timezone = deps.timezone;
    this.nowFn = deps.nowFn ?? (() => new Date());
    this.onCardReady = deps.onCardReady;
    this.clientFactory = deps.clientFactory ?? createImapFlowClient;
    this.warnFn = deps.warnFn ?? ((msg) => console.warn(msg));
    this.resolveTargetChatId = deps.resolveTargetChatId ?? (() => this.db.getPrimaryChatId());
    this.secrets = [deps.config.password];

    const saved = this.loadWatermark();
    if (deps.config.misconfiguredReason) {
      this.status = {
        state: 'misconfigured',
        mailbox: deps.config.mailbox,
        lastUid: saved?.lastUid ?? 0,
        uidValidity: saved?.uidValidity ?? null,
        lastPollAtMs: null,
        lastError: scrubImapSecrets(deps.config.misconfiguredReason, this.secrets),
      };
    } else if (!deps.config.enabled) {
      this.status = {
        state: 'disabled',
        mailbox: deps.config.mailbox,
        lastUid: 0,
        uidValidity: null,
        lastPollAtMs: null,
        lastError: null,
      };
    } else {
      this.status = {
        state: 'starting',
        mailbox: deps.config.mailbox,
        lastUid: saved?.lastUid ?? 0,
        uidValidity: saved?.uidValidity ?? null,
        lastPollAtMs: null,
        lastError: null,
      };
    }
  }

  getStatus(): ImapPollerStatus {
    return { ...this.status };
  }

  getStatusLine(): string {
    return formatImapStatusLine(this.status);
  }

  start(): void {
    if (!this.config.enabled || this.timer) return;
    this.stopped = false;
    const intervalMs = this.config.pollIntervalSeconds * 1000;
    this.timer = setInterval(() => {
      this.pollOnce().catch((err) => {
        this.warnFn(`[IMAP] Poll error: ${scrubImapSecrets(err?.message || String(err), this.secrets)}`);
      });
    }, intervalMs);
    this.timer.unref?.();

    this.pollOnce().catch((err) => {
      this.warnFn(
        `[IMAP] Initial poll error: ${scrubImapSecrets(err?.message || String(err), this.secrets)}`
      );
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async stopAndDrain(): Promise<void> {
    this.stop();
    if (this.inFlight) {
      await this.inFlight.catch(() => {});
    }
  }

  private loadWatermark(): ImapWatermark | null {
    const raw = this.db.getKv(IMAP_WATERMARK_KV_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<ImapWatermark>;
      if (
        typeof parsed.host === 'string' &&
        typeof parsed.mailbox === 'string' &&
        typeof parsed.uidValidity === 'string' &&
        typeof parsed.lastUid === 'number' &&
        Number.isInteger(parsed.lastUid) &&
        parsed.lastUid >= 0
      ) {
        return {
          host: parsed.host,
          mailbox: parsed.mailbox,
          uidValidity: parsed.uidValidity,
          lastUid: parsed.lastUid,
          updatedAtMs: typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : 0,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  async pollOnce(): Promise<{ processed: number; skipped: number; retriedDeliveries: number }> {
    if (!this.config.enabled || this.stopped) {
      return { processed: 0, skipped: 0, retriedDeliveries: 0 };
    }
    if (this.inFlight) {
      return this.inFlight;
    }
    this.inFlight = this.runPollOnce().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runPollOnce(): Promise<{
    processed: number;
    skipped: number;
    retriedDeliveries: number;
  }> {
    const now = this.nowFn();
    const primaryChatId = this.resolveTargetChatId();
    if (!primaryChatId) {
      // Do NOT advance watermark before an authorized primary chat exists to receive cards
      return { processed: 0, skipped: 0, retriedDeliveries: 0 };
    }

    let retriedDeliveries = 0;
    if (this.onCardReady) {
      const undelivered = this.db.listUndeliveredPendingActions(primaryChatId, 'dropzone', 'email');
      for (const row of undelivered) {
        try {
          let fallbackNotice: string | undefined;
          try {
            const parsedPayload = JSON.parse(row.payload_json);
            if (typeof parsedPayload?._fallbackNotice === 'string' && parsedPayload._fallbackNotice) {
              fallbackNotice = parsedPayload._fallbackNotice;
            }
          } catch {
            // Ignore malformed payload metadata
          }
          await this.onCardReady(row, fallbackNotice);
          retriedDeliveries++;
        } catch (err: any) {
          this.warnFn(
            `[IMAP] Retry delivery failed for pending #${row.id}: ${scrubImapSecrets(
              err?.message || String(err),
              this.secrets
            )}`
          );
        }
      }
    }

    let processed = 0;
    let skipped = 0;
    const client = this.clientFactory(this.config);

    try {
      const mbState = await client.openReadOnly(this.config.mailbox);
      const saved = this.loadWatermark();
      const matchesMailbox =
        saved &&
        saved.host === this.config.host &&
        saved.mailbox === this.config.mailbox &&
        saved.uidValidity === mbState.uidValidity;
      let lastUid = matchesMailbox ? saved.lastUid : 0;

      const buildWatermarkJson = (uid: number): string =>
        JSON.stringify({
          host: this.config.host,
          mailbox: this.config.mailbox,
          uidValidity: mbState.uidValidity,
          lastUid: uid,
          updatedAtMs: this.nowFn().getTime(),
        } satisfies ImapWatermark);

      // Fast-path: no new messages above watermark
      if (typeof mbState.uidNext === 'number' && mbState.uidNext <= lastUid + 1) {
        this.status = {
          state: 'connected',
          mailbox: this.config.mailbox,
          lastUid,
          uidValidity: mbState.uidValidity,
          lastPollAtMs: now.getTime(),
          lastError: null,
        };
        return { processed, skipped, retriedDeliveries };
      }

      const rawUids = await client.searchUnseenSince(lastUid + 1);
      // Explicit UID > lastUid filter defeats the RFC 3501 N:* max-UID trap
      const unseenAbove = rawUids
        .filter((u) => Number.isInteger(u) && u > lastUid)
        .sort((a, b) => a - b);

      const selectedUids =
        lastUid === 0 && unseenAbove.length > MAX_MESSAGES_PER_POLL
          ? unseenAbove.slice(-MAX_MESSAGES_PER_POLL)
          : unseenAbove.slice(0, MAX_MESSAGES_PER_POLL);

      if (selectedUids.length === 0) {
        this.status = {
          state: 'connected',
          mailbox: this.config.mailbox,
          lastUid,
          uidValidity: mbState.uidValidity,
          lastPollAtMs: now.getTime(),
          lastError: null,
        };
        return { processed, skipped, retriedDeliveries };
      }

      const metas = (await client.fetchMessageMetas(selectedUids))
        .filter((m) => m.uid > lastUid)
        .sort((a, b) => a.uid - b.uid);

      for (const meta of metas) {
        const persistOversizedFallback = async () => {
          const subject = meta.subject ? decodeRfc2047(meta.subject).trim() : '(no subject)';
          const from = meta.fromDisplay || meta.fromAddress || 'unknown sender';
          const fallbackNotice =
            'Email exceeded 20 MB limit — body/attachments were not downloaded.';
          const fallbackText = `Oversized email (>20 MB) skipped safely.\nFrom: ${from}\nSubject: ${subject}`;
          const proposal = buildFallbackDropzoneProposal('email', fallbackText, {
            vaultDir: this.vaultDir,
            now: this.nowFn(),
            fileName: subject,
          });
          const row = this.db.createPendingActionWithKvAtomically({
            chatId: primaryChatId,
            kind: 'dropzone',
            sourceKind: 'email',
            payloadJson: JSON.stringify({ ...proposal, _fallbackNotice: fallbackNotice }),
            modelUsed: 'oversized-skip',
            createdAtMs: this.nowFn().getTime(),
            kvKey: IMAP_WATERMARK_KV_KEY,
            kvValue: buildWatermarkJson(meta.uid),
          });
          lastUid = meta.uid;
          processed++;
          if (this.onCardReady) {
            try {
              await this.onCardReady(row, fallbackNotice);
            } catch (err: any) {
              this.warnFn(
                `[IMAP] Delivery failed for pending #${row.id}: ${scrubImapSecrets(
                  err?.message || String(err),
                  this.secrets
                )}`
              );
            }
          }
        };

        // Fail-closed sender allowlist check against ALL envelope From addresses BEFORE downloading
        if (this.config.allowedSenders.length > 0) {
          const envAddresses =
            meta.fromAddresses && meta.fromAddresses.length > 0
              ? meta.fromAddresses
              : meta.fromAddress
                ? [meta.fromAddress]
                : [];
          if (
            envAddresses.length === 0 ||
            !envAddresses.every((addr) => isSenderAllowed(addr, this.config.allowedSenders))
          ) {
            this.db.setKv(IMAP_WATERMARK_KV_KEY, buildWatermarkJson(meta.uid));
            lastUid = meta.uid;
            skipped++;
            continue;
          }
        }

        if (meta.size > MAX_RAW_EMAIL_BYTES) {
          await persistOversizedFallback();
          continue;
        }

        let rawEmail: Buffer;
        try {
          rawEmail = await client.downloadRawMessage(meta.uid, MAX_RAW_EMAIL_BYTES);
        } catch (err) {
          if (err instanceof ImapOversizedMessageError) {
            await persistOversizedFallback();
            continue;
          }
          throw err;
        }

        const parsed = parseRawEmailForDropzone(rawEmail);
        if (this.config.allowedSenders.length > 0) {
          if (
            parsed.fromAddresses.length === 0 ||
            !parsed.fromAddresses.every((addr) => isSenderAllowed(addr, this.config.allowedSenders))
          ) {
            this.db.setKv(IMAP_WATERMARK_KV_KEY, buildWatermarkJson(meta.uid));
            lastUid = meta.uid;
            skipped++;
            continue;
          }
        }

        let proposal;
        let modelUsed = 'fallback-template';
        let fallbackNotice: string | undefined;

        try {
          const extracted = await extractDropzoneProposal(
            {
              llm: this.llm,
              vaultDir: this.vaultDir,
              timezone: this.timezone,
              now: this.nowFn(),
            },
            {
              sourceKind: 'email',
              text: parsed.text,
              fileName: parsed.primaryAttachment?.fileName || parsed.subject,
              media: parsed.primaryAttachment
                ? {
                    mimeType: parsed.primaryAttachment.mimeType,
                    data: parsed.primaryAttachment.data,
                  }
                : undefined,
            }
          );
          proposal = extracted.proposal;
          modelUsed = extracted.modelUsed;
        } catch (err: any) {
          this.warnFn(
            `[IMAP] Extraction failed for UID ${meta.uid}: ${scrubImapSecrets(
              err?.message || String(err),
              this.secrets
            )}`
          );
          proposal = buildFallbackDropzoneProposal('email', parsed.text || parsed.subject, {
            vaultDir: this.vaultDir,
            now: this.nowFn(),
            fileName: parsed.subject,
          });
          fallbackNotice = 'AI extraction unavailable — saved email summary as a quick Inbox proposal.';
        }

        const storedPayload = fallbackNotice
          ? { ...proposal, _fallbackNotice: fallbackNotice }
          : proposal;
        const row = this.db.createPendingActionWithKvAtomically({
          chatId: primaryChatId,
          kind: 'dropzone',
          sourceKind: 'email',
          payloadJson: JSON.stringify(storedPayload),
          modelUsed,
          createdAtMs: this.nowFn().getTime(),
          kvKey: IMAP_WATERMARK_KV_KEY,
          kvValue: buildWatermarkJson(meta.uid),
        });
        lastUid = meta.uid;
        processed++;

        if (this.onCardReady) {
          try {
            await this.onCardReady(row, fallbackNotice);
          } catch (err: any) {
            this.warnFn(
              `[IMAP] Delivery failed for pending #${row.id}: ${scrubImapSecrets(
                err?.message || String(err),
                this.secrets
              )}`
            );
          }
        }
      }

      this.status = {
        state: 'connected',
        mailbox: this.config.mailbox,
        lastUid,
        uidValidity: mbState.uidValidity,
        lastPollAtMs: this.nowFn().getTime(),
        lastError: null,
      };
      return { processed, skipped, retriedDeliveries };
    } catch (err: any) {
      const safeError = scrubImapSecrets(err?.message || String(err), this.secrets).slice(0, 180);
      this.status = {
        ...this.status,
        state: 'degraded',
        lastPollAtMs: this.nowFn().getTime(),
        lastError: safeError,
      };
      throw new Error(safeError);
    } finally {
      await client.close();
    }
  }
}
