import * as zlib from 'zlib';

export const PWA_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="Kairos">
  <rect width="512" height="512" rx="96" fill="#0f5fdc"/>
  <path d="M148 112h62v124l118-124h76L278 242l134 158h-79L210 256v144h-62V112z" fill="#ffffff"/>
</svg>
`;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function distToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq === 0) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * abx + (py - ay) * aby) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (ax + t * abx), py - (ay + t * aby));
}

function roundedRectCoverage(x: number, y: number, size: number, radius: number): number {
  const cx = Math.min(Math.max(x, radius), size - radius);
  const cy = Math.min(Math.max(y, radius), size - radius);
  const dist = Math.hypot(x - cx, y - cy);
  if (dist <= radius - 0.5) return 1;
  if (dist >= radius + 0.5) return 0;
  return radius + 0.5 - dist;
}

function renderKairosIconPng(size: 192 | 512): Buffer {
  const stride = 1 + size * 4;
  const raw = Buffer.alloc(stride * size);
  const radius = size * 0.1875;

  // Brand blue #0f5fdc
  const bgR = 0x0f;
  const bgG = 0x5f;
  const bgB = 0xdc;

  for (let y = 0; y < size; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter type None
    const ny = (y + 0.5) / size;

    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const bgAlpha = roundedRectCoverage(x + 0.5, y + 0.5, size, radius);
      if (bgAlpha <= 0) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      const nx = (x + 0.5) / size;
      // Vertical stem of "K"
      const inStem = nx >= 0.28 && nx <= 0.405 && ny >= 0.22 && ny <= 0.78;
      // Upper and lower diagonal arms of "K"
      const upperDist = distToSegment(nx, ny, 0.39, 0.52, 0.695, 0.255);
      const lowerDist = distToSegment(nx, ny, 0.43, 0.47, 0.71, 0.745);
      const strokeHalf = 0.058;
      const inUpper = ny >= 0.22 && ny <= 0.56 && nx >= 0.36 && upperDist <= strokeHalf;
      const inLower = ny >= 0.44 && ny <= 0.78 && nx >= 0.36 && lowerDist <= strokeHalf;
      const isGlyph = inStem || inUpper || inLower;

      if (isGlyph) {
        raw[px] = 255;
        raw[px + 1] = 255;
        raw[px + 2] = 255;
      } else {
        raw[px] = bgR;
        raw[px + 1] = bgG;
        raw[px + 2] = bgB;
      }
      raw[px + 3] = Math.round(bgAlpha * 255);
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression deflate
  ihdr[11] = 0; // filter adaptive
  ihdr[12] = 0; // interlace none

  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const iconCache = new Map<number, Buffer>();

export function getPwaIconPng(size: 192 | 512): Buffer {
  let cached = iconCache.get(size);
  if (!cached) {
    cached = renderKairosIconPng(size);
    iconCache.set(size, cached);
  }
  return cached;
}

export const PWA_MANIFEST_JSON = JSON.stringify(
  {
    name: 'Kairos Companion',
    short_name: 'Kairos',
    description: 'Personal AI continuity, 1-tap Dropzone, Morning Briefing, and Trust Timeline.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#0c1118',
    theme_color: '#0f5fdc',
    icons: [
      {
        src: '/ui/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/ui/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any maskable',
      },
      {
        src: '/ui/icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
      },
    ],
    share_target: {
      action: '/?tab=dropzone',
      method: 'GET',
      params: {
        title: 'share_title',
        text: 'share_text',
        url: 'share_url',
      },
    },
  },
  null,
  2
);

export const PWA_SERVICE_WORKER_JS = `'use strict';
const CACHE_NAME = 'kairos-shell-v1';
const STATIC_ASSETS = new Set([
  '/ui/styles.css',
  '/ui/icon.svg',
  '/ui/icon-192.png',
  '/ui/icon-512.png',
]);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(Array.from(STATIC_ASSETS))).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/mcp' ||
    url.pathname === '/' ||
    url.pathname === '/app' ||
    !STATIC_ASSETS.has(url.pathname)
  ) {
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      });
    })
  );
});
`;
