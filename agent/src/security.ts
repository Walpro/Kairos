import * as dns from 'dns';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as path from 'path';
import * as zlib from 'zlib';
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

  // Symlink escape guard: check deepest existing ancestor AND reject dangling symlinks
  if (fs.existsSync(root)) {
    const realRoot = fs.realpathSync(root);
    let probe = resolved;
    while (true) {
      let lstat: fs.Stats | null = null;
      try {
        lstat = fs.lstatSync(probe);
      } catch {
        lstat = null;
      }
      if (lstat) {
        let realTarget: string;
        if (lstat.isSymbolicLink()) {
          try {
            realTarget = fs.realpathSync(probe);
          } catch {
            throw new Error('Dangling symlink traversal blocked');
          }
        } else {
          realTarget = fs.realpathSync(probe);
        }
        if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
          throw new Error('Symlink traversal blocked');
        }
        if (!opts.allowInternalDotfiles) {
          if (lstat.isSymbolicLink() && realTarget === realRoot) {
            throw new Error('Symlink to vault root is blocked');
          }
          if (realTarget !== realRoot) {
            const realRel = path.relative(realRoot, realTarget);
            const realSegments = realRel.split(path.sep);
            for (const seg of realSegments) {
              if (seg.startsWith('.')) {
                throw new Error('Symlink access to hidden/internal vault files is blocked');
              }
            }
            if (realSegments.length === 1 && INTERNAL_VAULT_FILES.has(realSegments[0])) {
              throw new Error('Symlink access to internal state file is blocked');
            }
          }
        }
        break;
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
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

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT & Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (Docker bridge / private)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (deprecated 6to4 relay)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isEmbeddedIpv4Private(hi: number, lo: number): boolean {
  const a = (hi >> 8) & 0xff;
  const b = hi & 0xff;
  const c = (lo >> 8) & 0xff;
  return isPrivateOrReservedIpv4Octets(a, b, c);
}

function parseIpv6Hextets(stripped: string): number[] | null {
  if (net.isIP(stripped) !== 6) return null;

  const halves = stripped.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return [];
    const parts = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.includes('.')) {
        if (!allowIpv4Tail || i !== parts.length - 1) return null;
        const octets = parseIpv4(part);
        if (!octets) return null;
        out.push((octets[0] << 8) | octets[1]);
        out.push((octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        out.push(parseInt(part, 16));
      }
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0], true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(halves[0], false);
  const right = parseSide(halves[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  const ipVersion = net.isIP(normalized);
  if (ipVersion === 0) return true; // Fail closed on invalid IP strings

  if (ipVersion === 4) {
    const octets = parseIpv4(normalized);
    if (!octets) return true;
    return isPrivateOrReservedIpv4Octets(octets[0], octets[1], octets[2]);
  }

  const stripped = normalized.split('%')[0];
  const h = parseIpv6Hextets(stripped);
  if (!h || h.length !== 8) return true; // Fail closed

  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;

  // ::/96 — unspecified (::), loopback (::1), uncompressed forms, IPv4-compatible (::127.0.0.1 / ::7f00:1)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }

  // ::ffff:0:0/96 — IPv4-mapped IPv6
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return isEmbeddedIpv4Private(h6, h7);
  }

  // ::ffff:0:0:0/96 — IPv4-translated IPv6
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return isEmbeddedIpv4Private(h6, h7);
  }

  // 64:ff9b::/96 — NAT64 well-known prefix
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isEmbeddedIpv4Private(h6, h7);
  }

  // 64:ff9b:1::/48 — NAT64 local-use
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 1) {
    return true;
  }

  // 100::/64 — discard-only
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }

  // 2001::/32 (Teredo), 2001:2::/48 (benchmark), 2001:db8::/32 (docs), 2001:10::/28 & 2001:20::/28 (ORCHID)
  if (h0 === 0x2001) {
    if (h1 === 0x0000) return true;
    if (h1 === 0x0002 && h2 === 0) return true;
    if (h1 === 0x0db8) return true;
    if ((h1 & 0xfff0) === 0x0010 || (h1 & 0xfff0) === 0x0020) return true;
  }

  // 2002::/16 — 6to4 embedded IPv4
  if (h0 === 0x2002) {
    return isEmbeddedIpv4Private(h1, h2);
  }

  // 3fff::/20 — documentation (RFC 9637)
  if (h0 === 0x3fff && (h1 & 0xf000) === 0x0000) {
    return true;
  }

  if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((h0 & 0xffc0) === 0xfec0) return true; // fec0::/10 (deprecated site-local)
  if ((h0 & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)

  return false;
}

export type DnsLookupFn = (hostname: string) => Promise<string[]>;

export interface ValidatedExternalTarget {
  url: URL;
  addresses: string[];
}

async function defaultDnsLookup(hostname: string): Promise<string[]> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => entry.address);
}

export async function resolveAndValidateExternalUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup
): Promise<ValidatedExternalTarget> {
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

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!hostname || hostname.includes('..')) {
    throw new Error('URL hostname is missing or invalid');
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
    return { url: parsed, addresses: [hostname] };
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

  return { url: parsed, addresses: Array.from(new Set(addresses)) };
}

export async function validateExternalUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup
): Promise<URL> {
  const target = await resolveAndValidateExternalUrl(rawUrl, lookupFn);
  return target.url;
}

export interface PinnedHttpGetOptions {
  maxBytes: number;
  signal: AbortSignal;
  headers: Record<string, string>;
  truncateOnLimit?: boolean;
}

export interface PinnedHttpGetResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

export function createPinnedLookup(addresses: string[], opts: { roundRobin?: boolean } = {}) {
  const pinnedAddrs = addresses
    .map((address) => address.trim().split('%')[0])
    .filter((clean) => net.isIP(clean) === 4 || net.isIP(clean) === 6)
    .map((clean) => ({ address: clean, family: net.isIP(clean) === 6 ? 6 : 4 }));

  let addrIdx = 0;
  return (
    hostname: string,
    lookupOpts: any,
    callback: (...args: any[]) => void
  ) => {
    const cb = typeof lookupOpts === 'function' ? lookupOpts : callback;
    const rawFamily =
      typeof lookupOpts === 'number'
        ? lookupOpts
        : typeof lookupOpts === 'object' && lookupOpts !== null
          ? lookupOpts.family
          : 0;
    const requestedFamily =
      rawFamily === 4 || rawFamily === 'IPv4' ? 4 : rawFamily === 6 || rawFamily === 'IPv6' ? 6 : 0;
    const wantAll = typeof lookupOpts === 'object' && lookupOpts !== null && Boolean(lookupOpts.all);
    const filtered = requestedFamily
      ? pinnedAddrs.filter((a) => a.family === requestedFamily)
      : pinnedAddrs;
    if (filtered.length === 0) {
      const err = Object.assign(
        new Error(
          `No validated DNS addresses available for ${hostname} (family=${requestedFamily || 'any'})`
        ),
        { code: 'ENOTFOUND' }
      );
      cb(err);
      return;
    }
    if (wantAll) {
      cb(null, filtered.slice());
    } else {
      const chosen = opts.roundRobin ? filtered[addrIdx++ % filtered.length] : filtered[0];
      cb(null, chosen.address, chosen.family);
    }
  };
}

export async function pinnedHttpGet(
  target: ValidatedExternalTarget,
  opts: PinnedHttpGetOptions
): Promise<PinnedHttpGetResponse> {
  const isHttps = target.url.protocol === 'https:';
  const transport = isHttps ? https : http;
  const pinnedLookup = createPinnedLookup(target.addresses);

  const reqHeaders: Record<string, string> = { ...opts.headers };
  if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'accept-encoding')) {
    reqHeaders['Accept-Encoding'] = 'gzip, deflate';
  }

  return new Promise<PinnedHttpGetResponse>((resolve, reject) => {
    let settled = false;
    const finishResolve = (val: PinnedHttpGetResponse) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = transport.request(
      target.url,
      {
        method: 'GET',
        headers: reqHeaders,
        signal: opts.signal,
        lookup: pinnedLookup as any,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const statusText = res.statusMessage ?? '';
        const flatHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          flatHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }

        if (status < 200 || status >= 300) {
          res.destroy();
          finishResolve({ status, statusText, headers: flatHeaders, body: '' });
          return;
        }

        const clHeader = flatHeaders['content-length'];
        if (clHeader) {
          const contentLength = Number(clHeader);
          if (Number.isFinite(contentLength) && contentLength > opts.maxBytes) {
            res.destroy();
            finishReject(new Error(`Response exceeds maximum size (${opts.maxBytes} bytes)`));
            return;
          }
        }

        const encoding = (flatHeaders['content-encoding'] || '').trim().toLowerCase();
        let decodeStream: NodeJS.ReadableStream = res;
        let decompressor: zlib.Gunzip | zlib.Inflate | null = null;
        let wireBytes = 0;

        if (encoding === 'gzip' || encoding === 'x-gzip' || encoding === 'deflate') {
          res.on('data', (rawChunk: Buffer) => {
            wireBytes += rawChunk.byteLength;
            if (wireBytes > opts.maxBytes) {
              decompressor?.destroy();
              res.destroy();
              if (!opts.truncateOnLimit) {
                finishReject(new Error(`Response exceeds maximum size (${opts.maxBytes} bytes)`));
              } else {
                finishResolve({
                  status,
                  statusText,
                  headers: flatHeaders,
                  body: Buffer.concat(decodedChunks).toString('utf8').replace(/^\uFEFF/, ''),
                });
              }
            }
          });
          decompressor = encoding === 'deflate' ? zlib.createInflate() : zlib.createGunzip();
          res.on('error', (err) => {
            decompressor?.destroy();
            finishReject(err);
          });
          res.pipe(decompressor);
          decodeStream = decompressor;
        } else if (encoding && encoding !== 'identity') {
          res.destroy();
          finishReject(new Error('Unsupported content-encoding'));
          return;
        }

        const decodedChunks: Buffer[] = [];
        let decodedBytes = 0;

        decodeStream.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (decodedBytes + buf.byteLength > opts.maxBytes) {
            if (opts.truncateOnLimit) {
              const room = opts.maxBytes - decodedBytes;
              if (room > 0) {
                decodedChunks.push(buf.subarray(0, room));
              }
              decompressor?.destroy();
              res.destroy();
              finishResolve({
                status,
                statusText,
                headers: flatHeaders,
                body: Buffer.concat(decodedChunks).toString('utf8').replace(/^\uFEFF/, ''),
              });
              return;
            }
            decompressor?.destroy();
            res.destroy();
            finishReject(new Error(`Response exceeds maximum size (${opts.maxBytes} bytes)`));
            return;
          }
          decodedBytes += buf.byteLength;
          decodedChunks.push(buf);
        });

        decodeStream.on('error', (err: Error) => {
          res.destroy();
          finishReject(err);
        });

        decodeStream.on('end', () => {
          finishResolve({
            status,
            statusText,
            headers: flatHeaders,
            body: Buffer.concat(decodedChunks).toString('utf8').replace(/^\uFEFF/, ''),
          });
        });
      }
    );

    req.on('error', (err: Error) => {
      finishReject(err);
    });

    req.end();
  });
}

export async function safeFetchWebpage(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup,
  pinnedGetFn: typeof pinnedHttpGet = pinnedHttpGet
): Promise<string> {
  const signal = AbortSignal.timeout(10_000);
  let target = await resolveAndValidateExternalUrl(rawUrl, lookupFn);

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await pinnedGetFn(target, {
      maxBytes: MAX_FETCH_BYTES,
      signal,
      truncateOnLimit: true,
      headers: {
        'User-Agent': 'KairosPersonalAssistant/2.0 (+https://localhost)',
        Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
      },
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers['location'];
      if (!location) {
        throw new Error(`Redirect response (${response.status}) missing Location header`);
      }
      if (redirects === MAX_REDIRECTS) {
        throw new Error('Too many redirects');
      }
      const nextRaw = new URL(location, target.url).toString();
      target = await resolveAndValidateExternalUrl(nextRaw, lookupFn);
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }

    const contentType = (response.headers['content-type'] || '').toLowerCase();
    const body = response.body;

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

    let prevMarkdown: string;
    do {
      prevMarkdown = markdown;
      markdown = markdown.replace(/<\/?untrusted_web_content[^>]*>/gi, '');
    } while (markdown !== prevMarkdown);

    return `<untrusted_web_content url="${target.url.toString()}">\n${markdown}\n</untrusted_web_content>`;
  }

  throw new Error('Failed to fetch webpage');
}
