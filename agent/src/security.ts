import * as dns from 'dns';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as cheerio from 'cheerio';
import TurndownService from 'turndown';

const BLOCKED_EXACT_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
]);

const BLOCKED_SUFFIXES = ['.local', '.internal', '.lan', '.localhost', '.home.arpa'];
const INTERNAL_VAULT_FILES = new Set(['reminders.json']);
const MAX_REDIRECTS = 3;
const MAX_FETCH_BYTES = 512 * 1024;
const MAX_MARKDOWN_CHARS = 12_000;

export function isAuthorizedTelegramUser(
  userId: number | undefined,
  allowedIds: Set<number>
): boolean {
  if (!userId || !Number.isSafeInteger(userId) || allowedIds.size === 0) {
    return false;
  }
  return allowedIds.has(userId);
}

export interface SafeVaultPathOptions {
  allowRoot?: boolean;
  allowInternalDotfiles?: boolean;
}

export function safeVaultPath(
  vaultDir: string,
  relativeInput: string,
  opts: SafeVaultPathOptions = {}
): string {
  if (typeof relativeInput !== 'string') {
    throw new Error('Invalid vault path');
  }
  if (relativeInput.includes('\0')) {
    throw new Error('Path contains invalid null byte');
  }

  const root = path.resolve(vaultDir);
  const input = relativeInput.trim() === '' ? '.' : relativeInput;

  if (path.isAbsolute(input)) {
    throw new Error('Absolute vault paths are not allowed');
  }

  const resolved = path.resolve(root, input);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error('Path traversal blocked');
  }

  if (resolved === root) {
    if (!opts.allowRoot) {
      throw new Error('Expected a file path inside vault, got vault root');
    }
    return resolved;
  }

  const rel = path.relative(root, resolved);
  const segments = rel.split(path.sep);
  if (!opts.allowInternalDotfiles) {
    for (const seg of segments) {
      if (seg.startsWith('.')) {
        throw new Error('Access to hidden/internal vault files is blocked');
      }
    }
    if (segments.length === 1 && INTERNAL_VAULT_FILES.has(segments[0])) {
      throw new Error('Access to internal state file is blocked');
    }
  }

  // Symlink escape guard: check deepest existing ancestor
  if (fs.existsSync(root)) {
    const realRoot = fs.realpathSync(root);
    let probe = resolved;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (fs.existsSync(probe)) {
      const realProbe = fs.realpathSync(probe);
      if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) {
        throw new Error('Symlink traversal blocked');
      }
    }
  }

  return resolved;
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  const ipVersion = net.isIP(normalized);
  if (ipVersion === 0) return true; // Fail closed on invalid IP strings

  if (ipVersion === 4) {
    const octets = parseIpv4(normalized);
    if (!octets) return true;
    const [a, b] = octets;

    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT & Tailscale)
    if (a === 127) return true; // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (Docker bridge / private)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }

  // IPv6 handling
  const stripped = normalized.split('%')[0];
  if (stripped === '::' || stripped === '::1') return true;

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (stripped.startsWith('::ffff:')) {
    const tail = stripped.slice('::ffff:'.length);
    if (net.isIP(tail) === 4) {
      return isPrivateOrReservedIp(tail);
    }
    const hexParts = tail.split(':');
    if (hexParts.length === 2 && /^[0-9a-f]{1,4}$/.test(hexParts[0]) && /^[0-9a-f]{1,4}$/.test(hexParts[1])) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrReservedIp(ipv4);
    }
  }

  // Expand first hextet to catch fc00::/7 (ULA) and fe80::/10 (link-local) and ff00::/8 (multicast)
  const firstSegment = stripped.split(':')[0];
  const firstVal = firstSegment ? parseInt(firstSegment, 16) : 0;
  if (Number.isNaN(firstVal)) return true;
  if ((firstVal & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((firstVal & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((firstVal & 0xff00) === 0xff00) return true; // ff00::/8

  return false;
}

export type DnsLookupFn = (hostname: string) => Promise<string[]>;

async function defaultDnsLookup(hostname: string): Promise<string[]> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => entry.address);
}

export async function validateExternalUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked URL scheme: ${parsed.protocol}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) {
    throw new Error('URL hostname is missing');
  }

  if (BLOCKED_EXACT_HOSTNAMES.has(hostname)) {
    throw new Error(`Blocked internal hostname: ${hostname}`);
  }

  for (const suffix of BLOCKED_SUFFIXES) {
    if (hostname.endsWith(suffix)) {
      throw new Error(`Blocked internal domain: ${hostname}`);
    }
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error(`Blocked private or reserved IP address: ${hostname}`);
    }
    return parsed;
  }

  // Reject single-label internal service names like "couchdb", "chromadb", "n8n"
  if (!hostname.includes('.')) {
    throw new Error(`Blocked single-label internal hostname: ${hostname}`);
  }

  const addresses = await lookupFn(hostname);
  if (!addresses || addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${hostname}`);
  }

  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr)) {
      throw new Error(`Blocked URL resolving to private/reserved IP (${addr})`);
    }
  }

  return parsed;
}

async function readResponseWithLimit(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get('content-length') || '0');
  if (contentLength > maxBytes) {
    throw new Error(`Response too large (${contentLength} bytes, limit ${maxBytes})`);
  }

  if (!response.body) {
    return await response.text();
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
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  }

  const combined = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return combined.toString('utf8');
}

export async function safeFetchWebpage(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup
): Promise<string> {
  let currentUrl = await validateExternalUrl(rawUrl, lookupFn);

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await fetch(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: {
        'User-Agent': 'KairosPersonalAssistant/2.0 (+https://localhost)',
        Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
      },
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Redirect response (${response.status}) missing Location header`);
      }
      if (redirects === MAX_REDIRECTS) {
        throw new Error('Too many redirects');
      }
      const nextRaw = new URL(location, currentUrl).toString();
      currentUrl = await validateExternalUrl(nextRaw, lookupFn);
      continue;
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const body = await readResponseWithLimit(response, MAX_FETCH_BYTES);

    let markdown: string;
    if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
      const $ = cheerio.load(body);
      $('script, style, noscript, iframe, svg, nav, footer, header').remove();
      const turndown = new TurndownService();
      markdown = turndown.turndown($.html()).replace(/\n{3,}/g, '\n\n').trim();
    } else {
      markdown = body.trim();
    }

    if (markdown.length > MAX_MARKDOWN_CHARS) {
      markdown = markdown.slice(0, MAX_MARKDOWN_CHARS) + '\n\n[...truncated...]';
    }

    return `<untrusted_web_content url="${currentUrl.toString()}">\n${markdown}\n</untrusted_web_content>`;
  }

  throw new Error('Failed to fetch webpage');
}
