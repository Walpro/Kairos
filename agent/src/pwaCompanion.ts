import * as http from 'http';
import * as path from 'path';
import {
  LAST_HEADLESS_BRIEFING_KV_KEY,
  formatBackupStatusLine,
  readBackupStatus,
  runMorningBriefing,
} from './briefing';
import {
  EVENING_CHECKIN_LAST_DATE_KV_KEY,
  appendLoopFeedback,
  buildDailyCheckinState,
  formatLocalHm,
  getTodayCalendarSummarySafely,
  parseLoopPulse,
  readVaultGoalsMarkdown,
  saveDailyCheckin,
  saveVaultGoalsMarkdown,
  type CheckinItemUpdate,
  type LoopPulse,
  type MilestoneDeltaUpdate,
} from './checkin';
import type { ActionSurface, KairosDb, PendingActionRow } from './db';
import { LOCAL_FALLBACK_CHAT_ID, type DeliveryRouter } from './delivery';
import {
  MAX_DROPZONE_FILE_BYTES,
  buildFallbackDropzoneProposal,
  commitDropzoneDecision,
  extractDropzoneProposal,
  formatDropzoneProposalCard,
  normalizeDropzoneProposal,
  resolveDropzoneMimeType,
  type DropzoneDecision,
  type DropzoneExtractInput,
} from './dropzone';
import { isValidYmd } from './google';
import { runAgentTurn, stripSpoofedReceipts, type CalendarModeHint } from './runtime';
import type { RuntimeSupervisor } from './runtimeSupervisor';
import { formatLocalDateTime, formatLocalYmd } from './tools';
import { readOpenInboxItems } from './tools/vaultTools';
import {
  commitUserProfileDecision,
  formatUserProfileProposalCard,
  sanitizeUserFactProposal,
  type UserProfileDecision,
} from './userProfile';

export const MAX_DROPZONE_MULTIPART_BODY_BYTES = MAX_DROPZONE_FILE_BYTES + 256 * 1024;
export const MAX_DROPZONE_JSON_BODY_BYTES = Math.ceil((MAX_DROPZONE_FILE_BYTES * 4) / 3) + 64 * 1024;
export const MAX_DROPZONE_TEXT_CHARS = 40_000;
export const MAX_CHAT_MESSAGE_CHARS = 16_000;
const MAX_JSON_API_BYTES = 64 * 1024;
const MAX_MULTIPART_FIELDS = 16;
const MAX_CONCURRENT_DROPZONE_UPLOADS = 2;
const ALLOWED_LEDGER_SURFACES = new Set<string>(['telegram', 'pwa', 'confirm_card', 'mcp', 'cron']);
const UNSUPPORTED_UPLOAD_MSG =
  'Unsupported attachment type. Supported: PDF, images (JPG/PNG/WebP/HEIC), audio/voice, and TXT/MD.';

export type SendJsonFn = (
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>
) => void;

export interface PwaCompanionDeps {
  db: KairosDb;
  supervisor: RuntimeSupervisor;
  deliveryRouter: DeliveryRouter;
  authToken?: string;
  nowFn?: () => Date;
  sendJson: SendJsonFn;
  scrubError: (err: unknown, extraSecrets?: Array<string | undefined>) => string;
}

class HttpRequestError extends Error {
  readonly statusCode: number;
  readonly closeConnection: boolean;

  constructor(statusCode: number, message: string, closeConnection: boolean = false) {
    super(message);
    this.statusCode = statusCode;
    this.closeConnection = closeConnection;
  }
}

function readBufferBodyWithLimit(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const clHeader = req.headers['content-length'];
    if (clHeader !== undefined) {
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
      resolve(Buffer.concat(chunks, total));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sanitizeUploadFileName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const base = trimmed.split(/[\\/]/).pop() || '';
  const cleaned = base
    .replace(/[\x00-\x1F\x7F]+/g, '')
    .trim()
    .slice(0, 120);
  return cleaned || undefined;
}

function extractHeaderFileName(req: http.IncomingMessage): string | undefined {
  const xFileName = req.headers['x-file-name'];
  if (typeof xFileName === 'string' && xFileName.trim()) {
    let decoded = xFileName.trim();
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Keep raw sanitized header value if not valid percent-encoding
    }
    const clean = sanitizeUploadFileName(decoded);
    if (clean) return clean;
  }

  const cd = req.headers['content-disposition'];
  if (typeof cd === 'string' && cd.trim()) {
    const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(cd);
    if (starMatch) {
      let decoded = starMatch[1].trim().replace(/^"|"$/g, '');
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // Ignore malformed percent-encoding
      }
      const clean = sanitizeUploadFileName(decoded);
      if (clean) return clean;
    }
    const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(cd);
    const rawName = plainMatch ? plainMatch[1] || plainMatch[2] : undefined;
    if (rawName) return sanitizeUploadFileName(rawName);
  }

  return undefined;
}

function combineDropzoneTextFields(parts: {
  text?: string;
  caption?: string;
  note?: string;
  url?: string;
}): string {
  const chunks: string[] = [];
  for (const val of [parts.caption, parts.text, parts.note]) {
    if (typeof val === 'string' && val.trim()) {
      chunks.push(val.trim());
    }
  }
  if (typeof parts.url === 'string' && parts.url.trim()) {
    // Untrusted URL is strictly framed as passive text — NEVER fetched.
    chunks.push(parts.url.trim());
  }
  return chunks.join('\n\n').trim();
}

function getCalendarModeHint(supervisor: RuntimeSupervisor): CalendarModeHint {
  if (!supervisor.calendarProxy.enabled) return 'disabled';
  return supervisor.calendarProxy.readOnly ? 'readonly' : 'readwrite';
}

function serializePendingActionRow(
  row: PendingActionRow,
  vaultDir: string,
  timezone: string,
  now: Date
): Record<string, unknown> {
  let rawPayload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      rawPayload = parsed as Record<string, unknown>;
    }
  } catch {
    rawPayload = {};
  }

  const fallbackNotice =
    typeof rawPayload._fallbackNotice === 'string' && rawPayload._fallbackNotice.trim()
      ? rawPayload._fallbackNotice.trim()
      : null;

  if (row.kind === 'user_profile') {
    const proposal = sanitizeUserFactProposal(rawPayload.fact, rawPayload.section);
    const cardText = proposal
      ? formatUserProfileProposalCard(row.id, proposal)
      : `USER.md Proposal #${row.id}`;
    return {
      id: row.id,
      chatId: row.chat_id,
      kind: row.kind,
      sourceKind: row.source_kind,
      status: row.status,
      resolution: row.resolution,
      modelUsed: row.model_used,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
      fallbackNotice,
      proposal,
      cardText,
    };
  }

  const proposal = normalizeDropzoneProposal(rawPayload, {
    vaultDir,
    now,
    skipPastWindowFilter: true,
  });
  const cardText = formatDropzoneProposalCard(
    row.id,
    row.source_kind,
    proposal,
    timezone,
    fallbackNotice ?? undefined,
    now
  );

  return {
    id: row.id,
    chatId: row.chat_id,
    kind: row.kind,
    sourceKind: row.source_kind,
    status: row.status,
    resolution: row.resolution,
    modelUsed: row.model_used,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    fallbackNotice,
    proposal,
    cardText,
  };
}

function readLatestBriefingSnapshot(
  db: KairosDb,
  scrubError: (err: unknown) => string
): Record<string, unknown> | null {
  const lastRun = db.getLastBriefingRun();
  let kvData: Record<string, unknown> | null = null;
  const rawKv = db.getKv(LAST_HEADLESS_BRIEFING_KV_KEY);
  if (rawKv) {
    try {
      const parsed = JSON.parse(rawKv);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        kvData = parsed as Record<string, unknown>;
      }
    } catch {
      kvData = null;
    }
  }

  if (!lastRun && !kvData) return null;

  const kvMatchesLastRun =
    lastRun !== null &&
    kvData !== null &&
    (typeof kvData.runId === 'number' ? kvData.runId === lastRun.id : kvData.runDate === lastRun.run_date);

  const rawText =
    kvMatchesLastRun && typeof kvData?.text === 'string'
      ? kvData.text
      : !lastRun && typeof kvData?.text === 'string'
        ? kvData.text
        : '';

  return {
    runId: lastRun?.id ?? (typeof kvData?.runId === 'number' ? kvData.runId : null),
    runDate: lastRun?.run_date ?? (typeof kvData?.runDate === 'string' ? kvData.runDate : null),
    status: lastRun?.status ?? 'sent',
    modelUsed:
      lastRun?.model_used ?? (typeof kvData?.modelUsed === 'string' ? kvData.modelUsed : null),
    fallbackUsed: lastRun
      ? Boolean(lastRun.fallback_used)
      : Boolean(kvData?.fallbackUsed),
    error: lastRun?.error ? scrubError(lastRun.error) : null,
    feedback: lastRun?.feedback ?? null,
    createdAt:
      lastRun?.created_at ?? (typeof kvData?.createdAtMs === 'number' ? kvData.createdAtMs : null),
    text: rawText ? stripSpoofedReceipts(rawText) : '',
  };
}

function buildDropzoneInputFromParts(opts: {
  combinedText: string;
  fileBuf?: Buffer;
  fileName?: string;
  resolvedMime?: { mimeType: string; kind: 'pdf' | 'text' | 'image' | 'audio' };
}): DropzoneExtractInput {
  const { combinedText, fileBuf, fileName, resolvedMime } = opts;

  if (fileBuf && resolvedMime) {
    if (fileBuf.byteLength === 0) {
      throw new HttpRequestError(400, 'Uploaded attachment is empty.');
    }
    if (fileBuf.byteLength > MAX_DROPZONE_FILE_BYTES) {
      throw new HttpRequestError(
        413,
        `Attachment exceeds maximum size (${MAX_DROPZONE_FILE_BYTES} bytes).`,
        true
      );
    }
    if (resolvedMime.kind === 'text') {
      const fileText = fileBuf.toString('utf8').slice(0, MAX_DROPZONE_TEXT_CHARS).trim();
      const merged = [combinedText, fileText].filter(Boolean).join('\n\n').slice(0, MAX_DROPZONE_TEXT_CHARS);
      if (!merged.trim()) {
        throw new HttpRequestError(400, 'Uploaded text document is empty.');
      }
      return {
        sourceKind: 'document',
        fileName,
        text: merged,
      };
    }

    const sourceKind =
      resolvedMime.kind === 'pdf'
        ? 'pdf'
        : resolvedMime.kind === 'image'
          ? 'photo'
          : 'voice';
    return {
      sourceKind,
      fileName,
      text: combinedText ? combinedText.slice(0, MAX_DROPZONE_TEXT_CHARS) : undefined,
      media: {
        mimeType: resolvedMime.mimeType,
        data: fileBuf,
      },
    };
  }

  if (!combinedText.trim()) {
    throw new HttpRequestError(400, 'Provide text or a supported attachment to extract.');
  }
  if (Buffer.byteLength(combinedText, 'utf8') > MAX_DROPZONE_FILE_BYTES) {
    throw new HttpRequestError(
      413,
      `Text payload exceeds maximum size (${MAX_DROPZONE_FILE_BYTES} bytes).`,
      true
    );
  }
  return {
    sourceKind: 'forward',
    fileName,
    text: combinedText.slice(0, MAX_DROPZONE_TEXT_CHARS),
  };
}

async function parseDropzoneRequest(req: http.IncomingMessage): Promise<DropzoneExtractInput> {
  const rawContentType = String(req.headers['content-type'] || '');
  const mediaType = rawContentType.toLowerCase().split(';')[0].trim();

  if (mediaType === 'multipart/form-data') {
    if (!/boundary\s*=/i.test(rawContentType)) {
      req.resume();
      throw new HttpRequestError(400, 'multipart/form-data Content-Type must include a boundary.');
    }
    let rawBuf: Buffer;
    try {
      rawBuf = await readBufferBodyWithLimit(req, MAX_DROPZONE_MULTIPART_BODY_BYTES);
    } catch (err: any) {
      if (err?.message === 'PAYLOAD_TOO_LARGE') {
        throw new HttpRequestError(
          413,
          `Payload exceeds ${MAX_DROPZONE_MULTIPART_BODY_BYTES} bytes.`,
          true
        );
      }
      throw new HttpRequestError(400, 'Failed reading multipart upload body.');
    }

    let formData: FormData;
    try {
      const response = new Response(new Uint8Array(rawBuf), {
        headers: { 'content-type': rawContentType },
      });
      formData = await response.formData();
    } catch {
      throw new HttpRequestError(400, 'Invalid multipart/form-data payload.');
    }

    let fieldCount = 0;
    let fileEntry: { name?: string; type: string; data: Buffer } | null = null;
    const textFields: Record<string, string> = {};

    for (const [key, value] of formData.entries()) {
      fieldCount++;
      if (fieldCount > MAX_MULTIPART_FIELDS) {
        throw new HttpRequestError(400, `Too many multipart fields (max ${MAX_MULTIPART_FIELDS}).`);
      }
      if (typeof value === 'string') {
        const lowerKey = key.toLowerCase();
        if (
          lowerKey === 'text' ||
          lowerKey === 'caption' ||
          lowerKey === 'note' ||
          lowerKey === 'url' ||
          lowerKey === 'filename'
        ) {
          if (value.length > MAX_DROPZONE_TEXT_CHARS + 1024) {
            throw new HttpRequestError(413, 'Text field exceeds maximum allowed length.');
          }
          textFields[lowerKey] = textFields[lowerKey]
            ? `${textFields[lowerKey]}\n${value}`
            : value;
        }
        continue;
      }

      // File / Blob field
      if (fileEntry) {
        throw new HttpRequestError(400, 'Only one file attachment is supported per Dropzone upload.');
      }
      const arrBuf = await value.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      if (buf.byteLength > MAX_DROPZONE_FILE_BYTES) {
        throw new HttpRequestError(
          413,
          `Attachment exceeds maximum size (${MAX_DROPZONE_FILE_BYTES} bytes).`,
          true
        );
      }
      fileEntry = {
        name: typeof (value as File).name === 'string' ? (value as File).name : undefined,
        type: typeof value.type === 'string' ? value.type : '',
        data: buf,
      };
    }

    const combinedText = combineDropzoneTextFields(textFields);
    if (fileEntry) {
      const fileName = sanitizeUploadFileName(textFields.filename || fileEntry.name);
      const resolvedMime = resolveDropzoneMimeType(fileEntry.type, fileName);
      if (!resolvedMime) {
        throw new HttpRequestError(415, UNSUPPORTED_UPLOAD_MSG);
      }
      return buildDropzoneInputFromParts({
        combinedText,
        fileBuf: fileEntry.data,
        fileName,
        resolvedMime,
      });
    }

    return buildDropzoneInputFromParts({
      combinedText,
      fileName: sanitizeUploadFileName(textFields.filename),
    });
  }

  if (mediaType === 'application/json') {
    let rawBuf: Buffer;
    try {
      rawBuf = await readBufferBodyWithLimit(req, MAX_DROPZONE_JSON_BODY_BYTES);
    } catch (err: any) {
      if (err?.message === 'PAYLOAD_TOO_LARGE') {
        throw new HttpRequestError(
          413,
          `Payload exceeds ${MAX_DROPZONE_JSON_BODY_BYTES} bytes.`,
          true
        );
      }
      throw new HttpRequestError(400, 'Failed reading JSON request body.');
    }

    let parsed: Record<string, any>;
    try {
      const json = JSON.parse(rawBuf.toString('utf8'));
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new Error('NOT_OBJECT');
      }
      parsed = json as Record<string, any>;
    } catch {
      throw new HttpRequestError(400, 'Request body must be a valid JSON object.');
    }

    const combinedText = combineDropzoneTextFields({
      text: typeof parsed.text === 'string' ? parsed.text : undefined,
      caption: typeof parsed.caption === 'string' ? parsed.caption : undefined,
      note: typeof parsed.note === 'string' ? parsed.note : undefined,
      url: typeof parsed.url === 'string' ? parsed.url : undefined,
    });
    const fileName = sanitizeUploadFileName(parsed.fileName);
    const rawMime = typeof parsed.mimeType === 'string' ? parsed.mimeType : undefined;

    if (parsed.dataBase64 !== undefined && parsed.dataBase64 !== null) {
      if (typeof parsed.dataBase64 !== 'string') {
        throw new HttpRequestError(400, 'dataBase64 must be a base64 string.');
      }
      const trimmedB64 = parsed.dataBase64.trim();
      if (trimmedB64.length > 0) {
        let dataUrlMime: string | undefined;
        let payloadB64 = trimmedB64;
        if (trimmedB64.slice(0, 5).toLowerCase() === 'data:') {
          const commaIdx = trimmedB64.indexOf(',');
          if (commaIdx === -1) {
            throw new HttpRequestError(400, 'Invalid data URL in dataBase64.');
          }
          const meta = trimmedB64.slice(5, commaIdx);
          const metaParts = meta.split(';').map((p) => p.trim());
          const lastPart = metaParts[metaParts.length - 1]?.toLowerCase() || '';
          if (lastPart !== 'base64' || metaParts.length < 2 || !metaParts[0]) {
            throw new HttpRequestError(400, 'Data URL in dataBase64 must specify a MIME type and ;base64.');
          }
          dataUrlMime = metaParts[0];
          payloadB64 = trimmedB64.slice(commaIdx + 1);
        }
        const cleanB64 = payloadB64.replace(/\s+/g, '');
        if (
          cleanB64.length === 0 ||
          cleanB64.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)
        ) {
          throw new HttpRequestError(400, 'Invalid base64 encoding in dataBase64.');
        }
        const padBytes = cleanB64.endsWith('==') ? 2 : cleanB64.endsWith('=') ? 1 : 0;
        const estBytes = Math.floor((cleanB64.length * 3) / 4) - padBytes;
        if (estBytes > MAX_DROPZONE_FILE_BYTES) {
          throw new HttpRequestError(
            413,
            `Attachment exceeds maximum size (${MAX_DROPZONE_FILE_BYTES} bytes).`,
            true
          );
        }
        const fileBuf = Buffer.from(cleanB64, 'base64');
        if (fileBuf.byteLength === 0) {
          throw new HttpRequestError(400, 'Decoded attachment is empty.');
        }
        if (fileBuf.byteLength > MAX_DROPZONE_FILE_BYTES) {
          throw new HttpRequestError(
            413,
            `Attachment exceeds maximum size (${MAX_DROPZONE_FILE_BYTES} bytes).`,
            true
          );
        }
        const resolvedMime = resolveDropzoneMimeType(rawMime || dataUrlMime, fileName);
        if (!resolvedMime) {
          throw new HttpRequestError(415, UNSUPPORTED_UPLOAD_MSG);
        }
        return buildDropzoneInputFromParts({
          combinedText,
          fileBuf,
          fileName,
          resolvedMime,
        });
      }
    }

    return buildDropzoneInputFromParts({ combinedText, fileName });
  }

  // Raw file / text upload (e.g. Apple Shortcuts "Request Body: File")
  const headerFileName = extractHeaderFileName(req);
  const resolvedMime = resolveDropzoneMimeType(mediaType, headerFileName);
  if (!resolvedMime) {
    req.resume();
    throw new HttpRequestError(415, UNSUPPORTED_UPLOAD_MSG);
  }

  let rawBuf: Buffer;
  try {
    rawBuf = await readBufferBodyWithLimit(req, MAX_DROPZONE_FILE_BYTES);
  } catch (err: any) {
    if (err?.message === 'PAYLOAD_TOO_LARGE') {
      throw new HttpRequestError(
        413,
        `Attachment exceeds maximum size (${MAX_DROPZONE_FILE_BYTES} bytes).`,
        true
      );
    }
    throw new HttpRequestError(400, 'Failed reading upload body.');
  }

  if (resolvedMime.kind === 'text') {
    const textBody = rawBuf.toString('utf8').slice(0, MAX_DROPZONE_TEXT_CHARS).trim();
    if (!textBody) {
      throw new HttpRequestError(400, 'Text payload cannot be empty.');
    }
    return {
      sourceKind: headerFileName ? 'document' : 'forward',
      fileName: headerFileName,
      text: textBody,
    };
  }

  return buildDropzoneInputFromParts({
    combinedText: '',
    fileBuf: rawBuf,
    fileName: headerFileName,
    resolvedMime,
  });
}

async function parseJsonObjectBody(
  req: http.IncomingMessage,
  sendJson: SendJsonFn,
  res: http.ServerResponse,
  maxBytes: number = MAX_JSON_API_BYTES
): Promise<Record<string, any> | null> {
  const mediaType = String(req.headers['content-type'] || '')
    .toLowerCase()
    .split(';')[0]
    .trim();
  if (mediaType !== 'application/json') {
    req.resume();
    sendJson(res, 415, { error: 'Content-Type must be application/json' });
    return null;
  }
  let rawBuf: Buffer;
  try {
    rawBuf = await readBufferBodyWithLimit(req, maxBytes);
  } catch (err: any) {
    if (err?.message === 'PAYLOAD_TOO_LARGE') {
      sendJson(
        res,
        413,
        { error: `Payload exceeds ${maxBytes} bytes` },
        { Connection: 'close' }
      );
    } else {
      sendJson(res, 400, { error: 'Failed reading request body' });
    }
    return null;
  }
  try {
    const parsed = JSON.parse(rawBuf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 400, { error: 'Request body must be a JSON object' });
      return null;
    }
    return parsed as Record<string, any>;
  } catch {
    sendJson(res, 400, { error: 'Invalid JSON body' });
    return null;
  }
}

export function createPwaCompanionHandler(
  deps: PwaCompanionDeps
): (req: http.IncomingMessage, res: http.ServerResponse, nowMs: number) => Promise<void> {
  const nowFn = deps.nowFn ?? (() => new Date());
  let chatQueue: Promise<unknown> = Promise.resolve();
  let briefingInFlight = false;
  let dropzoneInFlight = 0;

  const enqueueChatOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chatQueue.then(fn, fn);
    chatQueue = next.catch(() => {});
    return next;
  };

  const resolveOwnerChatId = (): string =>
    deps.db.getPrimaryChatId() || LOCAL_FALLBACK_CHAT_ID;

  return async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    _nowMs: number
  ): Promise<void> => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      req.resume();
      deps.sendJson(res, 400, { ok: false, error: 'Malformed request URL.' });
      return;
    }
    const reqPath = parsedUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();
    const cfg = deps.supervisor.getConfig();
    const now = nowFn();

    // 1. Universal Share-Sheet / Shortcut Dropzone
    if (reqPath === '/api/dropzone') {
      if (method !== 'POST') {
        req.resume();
        deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
        return;
      }
      if (dropzoneInFlight >= MAX_CONCURRENT_DROPZONE_UPLOADS) {
        req.resume();
        deps.sendJson(
          res,
          429,
          { ok: false, error: 'Dropzone is busy processing other uploads. Retry shortly.' },
          { 'Retry-After': '5' }
        );
        return;
      }

      dropzoneInFlight++;
      try {
        let extractInput: DropzoneExtractInput;
        try {
          extractInput = await parseDropzoneRequest(req);
        } catch (err: any) {
          if (err instanceof HttpRequestError) {
            deps.sendJson(
              res,
              err.statusCode,
              { ok: false, error: err.message },
              err.closeConnection ? { Connection: 'close' } : {}
            );
            return;
          }
          deps.sendJson(res, 400, { ok: false, error: 'Failed parsing Dropzone upload.' });
          return;
        }

        let proposal;
        let modelUsed = 'fallback-template';
        let fallbackNotice: string | undefined;

        try {
          const extracted = await extractDropzoneProposal(
            {
              llm: deps.supervisor.llmProxy,
              vaultDir: cfg.vaultDir,
              timezone: cfg.timezone,
              now,
            },
            extractInput
          );
          proposal = extracted.proposal;
          modelUsed = extracted.modelUsed;
        } catch (err: any) {
          const safeErr = deps.scrubError(err);
          const fallbackText = (extractInput.text || '').trim();
          if (!fallbackText) {
            deps.sendJson(res, 502, {
              ok: false,
              error: `Dropzone extraction failed: ${safeErr || 'AI provider unavailable'}`,
            });
            return;
          }
          proposal = buildFallbackDropzoneProposal(extractInput.sourceKind, fallbackText, {
            vaultDir: cfg.vaultDir,
            now,
            fileName: extractInput.fileName,
          });
          fallbackNotice = 'AI extraction unavailable — saved text as a quick Inbox proposal.';
        }

        const payloadToStore = fallbackNotice
          ? { ...proposal, _fallbackNotice: fallbackNotice }
          : proposal;
        const pendingRow = deps.db.createPendingAction({
          chatId: resolveOwnerChatId(),
          kind: 'dropzone',
          sourceKind: extractInput.sourceKind,
          payloadJson: JSON.stringify(payloadToStore),
          modelUsed,
          createdAtMs: now.getTime(),
        });

        const delivery = await deps.deliveryRouter.deliverDropzoneProposal(
          pendingRow,
          fallbackNotice
        );
        const cardText = formatDropzoneProposalCard(
          pendingRow.id,
          extractInput.sourceKind,
          proposal,
          cfg.timezone,
          fallbackNotice,
          now
        );

        deps.sendJson(res, 200, {
          ok: true,
          id: pendingRow.id,
          kind: 'dropzone',
          sourceKind: extractInput.sourceKind,
          status: 'pending',
          modelUsed,
          fallbackNotice: fallbackNotice ?? null,
          proposal,
          cardText,
          createdAt: pendingRow.created_at,
          deliveredChannels: delivery.deliveredCount,
        });
      } finally {
        dropzoneInFlight--;
      }
      return;
    }

    // 2. Pending Actions Approval Inbox
    if (reqPath === '/api/pending-actions') {
      if (method !== 'GET') {
        req.resume();
        deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
        return;
      }
      const pending = deps.db
        .listAllPendingActions(50)
        .map((row) => serializePendingActionRow(row, cfg.vaultDir, cfg.timezone, now));
      const recentResolved = deps.db
        .listRecentResolvedPendingActions(15)
        .map((row) => serializePendingActionRow(row, cfg.vaultDir, cfg.timezone, now));
      deps.sendJson(res, 200, {
        ok: true,
        pending,
        recentResolved,
        dropzoneTelemetry: deps.db.getDropzoneTelemetry(),
      });
      return;
    }

    const decideMatch = /^\/api\/pending-actions\/(\d+)\/decide$/.exec(reqPath);
    if (decideMatch) {
      if (method !== 'POST') {
        req.resume();
        deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
        return;
      }
      const pendingId = Number(decideMatch[1]);
      if (!Number.isSafeInteger(pendingId) || pendingId <= 0) {
        req.resume();
        deps.sendJson(res, 400, { ok: false, error: 'Invalid pending action ID.' });
        return;
      }
      const body = await parseJsonObjectBody(req, deps.sendJson, res);
      if (!body) return;
      const rawDecision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : '';
      const existing = deps.db.getPendingAction(pendingId);
      if (!existing) {
        deps.sendJson(res, 404, { ok: false, error: 'Pending card not found.' });
        return;
      }

      if (existing.kind === 'user_profile') {
        let decision: UserProfileDecision;
        if (rawDecision === 'save' || rawDecision === 'all' || rawDecision === 'save_all') {
          decision = 'save';
        } else if (rawDecision === 'ignore') {
          decision = 'ignore';
        } else {
          deps.sendJson(res, 400, {
            ok: false,
            error: 'Invalid decision for user_profile (expected "save" or "ignore").',
          });
          return;
        }
        let result;
        try {
          result = commitUserProfileDecision(
            { db: deps.db, vaultDir: cfg.vaultDir, now },
            { pendingId, chatId: existing.chat_id, decision }
          );
        } catch (err) {
          deps.sendJson(res, 500, {
            ok: false,
            error: `Save failed: ${deps.scrubError(err)}`,
          });
          return;
        }
        if (result.outcome === 'not_found') {
          deps.sendJson(res, 404, { ok: false, error: result.message });
          return;
        }
        if (result.outcome === 'already_resolved') {
          deps.sendJson(res, 409, {
            ok: false,
            outcome: 'already_resolved',
            error: result.message,
            status: result.row.status,
            resolution: result.row.resolution,
          });
          return;
        }
        await deps.deliveryRouter.notifyPendingActionResolved(result.row, 'pwa');
        deps.sendJson(res, 200, {
          ok: true,
          outcome: 'resolved',
          id: pendingId,
          kind: existing.kind,
          decision: result.decision,
          status: result.row.status,
          resolution: result.row.resolution,
          replyText: result.replyText,
          receipts: result.receipts,
        });
        return;
      }

      // Default: dropzone card
      let decision: DropzoneDecision;
      if (rawDecision === 'all' || rawDecision === 'save_all') {
        decision = 'all';
      } else if (rawDecision === 'inbox' || rawDecision === 'inbox_only') {
        decision = 'inbox';
      } else if (rawDecision === 'ignore') {
        decision = 'ignore';
      } else {
        deps.sendJson(res, 400, {
          ok: false,
          error: 'Invalid decision (expected "all", "save_all", "inbox", "inbox_only", or "ignore").',
        });
        return;
      }

      let result;
      try {
        result = commitDropzoneDecision(
          { db: deps.db, vaultDir: cfg.vaultDir, timezone: cfg.timezone, now },
          {
            pendingId,
            chatId: existing.chat_id,
            reminderChatId: deps.db.getPrimaryChatId() || existing.chat_id || LOCAL_FALLBACK_CHAT_ID,
            decision,
          }
        );
      } catch (err) {
        deps.sendJson(res, 500, {
          ok: false,
          error: `Save failed: ${deps.scrubError(err)}`,
        });
        return;
      }
      if (result.outcome === 'not_found') {
        deps.sendJson(res, 404, { ok: false, error: result.message });
        return;
      }
      if (result.outcome === 'already_resolved') {
        deps.sendJson(res, 409, {
          ok: false,
          outcome: 'already_resolved',
          error: result.message,
          status: result.row.status,
          resolution: result.row.resolution,
        });
        return;
      }
      await deps.deliveryRouter.notifyPendingActionResolved(result.row, 'pwa');
      deps.sendJson(res, 200, {
        ok: true,
        outcome: 'resolved',
        id: pendingId,
        kind: existing.kind,
        decision: result.decision,
        status: result.row.status,
        resolution: result.row.resolution,
        replyText: result.replyText,
        receipts: result.receipts,
      });
      return;
    }

    // 3. Web Chat
    if (reqPath === '/api/chat/history') {
      if (method !== 'GET') {
        req.resume();
        deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
        return;
      }
      const chatId = resolveOwnerChatId();
      const rawLimit = Number(parsedUrl.searchParams.get('limit') || '40');
      const messages = deps.db.listVisibleChatMessages(chatId, rawLimit).map((m) => ({
        ...m,
        text: m.role === 'model' ? stripSpoofedReceipts(m.text) : m.text,
      }));
      deps.sendJson(res, 200, { ok: true, chatId, messages });
      return;
    }

    if (reqPath === '/api/chat') {
      if (method !== 'POST') {
        req.resume();
        deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
        return;
      }
      const body = await parseJsonObjectBody(req, deps.sendJson, res);
      if (!body) return;
      if (typeof body.message !== 'string') {
        deps.sendJson(res, 400, { ok: false, error: 'Field "message" must be a string.' });
        return;
      }
      const userText = body.message.trim();
      if (!userText) {
        deps.sendJson(res, 400, { ok: false, error: 'Message cannot be empty.' });
        return;
      }
      if (body.message.length > MAX_CHAT_MESSAGE_CHARS || userText.length > MAX_CHAT_MESSAGE_CHARS) {
        deps.sendJson(res, 413, {
          ok: false,
          error: `Message exceeds maximum length (${MAX_CHAT_MESSAGE_CHARS} characters).`,
        });
        return;
      }

      const chatId = resolveOwnerChatId();
      try {
        const result = await enqueueChatOp(async () => {
          const turnRes = await runAgentTurn(
            {
              vaultDir: deps.supervisor.getConfig().vaultDir,
              timezone: deps.supervisor.getConfig().timezone,
              db: deps.db,
              llm: deps.supervisor.llmProxy,
              tools: deps.supervisor.tools,
              calendarMode: getCalendarModeHint(deps.supervisor),
              surface: 'pwa',
              now: nowFn(),
            },
            chatId,
            userText
          );
          const undeliveredProposals = deps.db.listUndeliveredPendingActions(
            chatId,
            'user_profile'
          );
          for (const row of undeliveredProposals) {
            await deps.deliveryRouter.deliverUserProfileProposal(row).catch(() => {});
          }
          return turnRes;
        });

        deps.sendJson(res, 200, {
          ok: true,
          chatId,
          replyText: result.replyText,
          receipts: result.receipts,
          modelUsed: result.modelUsed,
          hopCount: result.hopCount,
          pendingCount: deps.db.listAllPendingActions(50).length,
        });
      } catch (err) {
        deps.sendJson(res, 502, {
          ok: false,
          error: `Chat turn failed: ${deps.scrubError(err)}`,
        });
      }
      return;
    }

    if (reqPath === '/api/chat/reset') {
      if (method !== 'POST') {
        req.resume();
        deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
        return;
      }
      const body = await parseJsonObjectBody(req, deps.sendJson, res);
      if (!body) return;
      const chatId = resolveOwnerChatId();
      const deletedTurns = await enqueueChatOp(async () => {
        let count = deps.db.clearChatHistory(chatId);
        if (chatId !== LOCAL_FALLBACK_CHAT_ID) {
          count += deps.db.clearChatHistory(LOCAL_FALLBACK_CHAT_ID);
        }
        return count;
      });
      deps.sendJson(res, 200, { ok: true, deletedTurns });
      return;
    }

    // 4. Morning Briefing
    if (reqPath === '/api/briefing') {
      if (method !== 'GET') {
        req.resume();
        deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
        return;
      }
      const backup = readBackupStatus(cfg.vaultDir, now);
      let openInboxItems: string[] = [];
      try {
        openInboxItems = readOpenInboxItems(cfg.vaultDir);
      } catch {
        openInboxItems = [];
      }
      const openInboxCount = openInboxItems.length;
      const todayYmd = formatLocalYmd(now, cfg.timezone);
      const calendarSummary = await getTodayCalendarSummarySafely(
        deps.supervisor.calendarProxy,
        cfg.timezone,
        now
      );
      const checkinState = buildDailyCheckinState({
        vaultDir: cfg.vaultDir,
        todayYmd,
        timezone: cfg.timezone,
        calendarSummary,
        openInboxItems,
      });
      deps.sendJson(res, 200, {
        ok: true,
        latest: readLatestBriefingSnapshot(deps.db, (e) => deps.scrubError(e)),
        agendaItems: deps.db.listAllPendingBriefingAgenda(),
        openInboxCount,
        pendingRemindersCount: deps.db.listPendingReminders().length,
        backupLine: formatBackupStatusLine(backup),
        todayGoals: {
          relevantItems: checkinState.relevantItems,
          momentumSummary: checkinState.momentumSummary,
        },
      });
      return;
    }

    if (reqPath === '/api/briefing/run') {
      if (method !== 'POST') {
        req.resume();
        deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
        return;
      }
      const body = await parseJsonObjectBody(req, deps.sendJson, res);
      if (!body) return;
      if (briefingInFlight) {
        deps.sendJson(res, 409, {
          ok: false,
          error: 'A Morning Briefing generation is already running. Please wait.',
        });
        return;
      }
      briefingInFlight = true;
      try {
        await runMorningBriefing({
          vaultDir: cfg.vaultDir,
          timezone: cfg.timezone,
          db: deps.db,
          llm: deps.supervisor.llmProxy,
          calendarProvider: deps.supervisor.calendarProxy,
          now: nowFn(),
          scrubErrorFn: (raw) => deps.scrubError(raw),
        });
        deps.sendJson(res, 200, {
          ok: true,
          latest: readLatestBriefingSnapshot(deps.db, (e) => deps.scrubError(e)),
        });
      } catch (err) {
        deps.sendJson(res, 502, {
          ok: false,
          error: `Briefing generation failed: ${deps.scrubError(err)}`,
        });
      } finally {
        briefingInFlight = false;
      }
      return;
    }

    if (reqPath === '/api/briefing/feedback') {
      if (method !== 'POST') {
        req.resume();
        deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
        return;
      }
      const body = await parseJsonObjectBody(req, deps.sendJson, res);
      if (!body) return;
      const runId = Number(body.runId);
      const feedback = typeof body.feedback === 'string' ? body.feedback.trim().toLowerCase() : '';
      if (
        !Number.isSafeInteger(runId) ||
        runId <= 0 ||
        (feedback !== 'up' && feedback !== 'down')
      ) {
        deps.sendJson(res, 400, {
          ok: false,
          error: 'Provide a positive integer runId and feedback ("up" or "down").',
        });
        return;
      }
      const updated = deps.db.setBriefingFeedback(runId, feedback as 'up' | 'down');
      if (!updated) {
        deps.sendJson(res, 404, { ok: false, error: 'Briefing run not found.' });
        return;
      }
      deps.sendJson(res, 200, { ok: true, runId, feedback });
      return;
    }

    // 4b. Closed-Loop Daily Check-In (Checklist + Comments + Rolling Momentum)
    if (reqPath === '/api/checkin') {
      const todayYmd = formatLocalYmd(now, cfg.timezone);
      if (method === 'GET') {
        const rawDate = (parsedUrl.searchParams.get('date') || '').trim();
        const selectedDate = rawDate || todayYmd;
        if (!isValidYmd(selectedDate)) {
          deps.sendJson(res, 400, {
            ok: false,
            error: 'Invalid date parameter (expected YYYY-MM-DD).',
          });
          return;
        }
        let openInboxItems: string[] = [];
        try {
          openInboxItems = readOpenInboxItems(cfg.vaultDir);
        } catch {
          openInboxItems = [];
        }
        const calendarSummary =
          selectedDate === todayYmd
            ? await getTodayCalendarSummarySafely(deps.supervisor.calendarProxy, cfg.timezone, now)
            : undefined;
        const state = buildDailyCheckinState({
          vaultDir: cfg.vaultDir,
          todayYmd: selectedDate,
          timezone: cfg.timezone,
          calendarSummary,
          openInboxItems,
        });
        deps.sendJson(res, 200, {
          ok: true,
          todayYmd,
          selectedDate,
          eveningCheckinTime: cfg.eveningCheckinTime,
          ...state,
        });
        return;
      }

      if (method === 'POST') {
        const body = await parseJsonObjectBody(req, deps.sendJson, res);
        if (!body) return;
        const rawDate = typeof body.date === 'string' && body.date.trim() ? body.date.trim() : '';
        const selectedDate = rawDate || todayYmd;
        if (!isValidYmd(selectedDate)) {
          deps.sendJson(res, 400, {
            ok: false,
            error: 'Invalid date field (expected YYYY-MM-DD).',
          });
          return;
        }

        const updates: CheckinItemUpdate[] = [];
        if (body.items !== undefined) {
          if (!Array.isArray(body.items) || body.items.length > 50) {
            deps.sendJson(res, 400, {
              ok: false,
              error: 'Field "items" must be an array of up to 50 goal updates.',
            });
            return;
          }
          for (const rawItem of body.items) {
            if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
              deps.sendJson(res, 400, { ok: false, error: 'Each check-in item must be an object.' });
              return;
            }
            const goalId =
              typeof rawItem.id === 'string'
                ? rawItem.id.trim()
                : typeof rawItem.goal === 'string'
                  ? rawItem.goal.trim()
                  : '';
            if (!goalId || typeof rawItem.done !== 'boolean') {
              deps.sendJson(res, 400, {
                ok: false,
                error: 'Each check-in item requires a non-empty id/goal string and boolean done.',
              });
              return;
            }
            if (rawItem.comment !== undefined && typeof rawItem.comment !== 'string') {
              deps.sendJson(res, 400, { ok: false, error: 'Item comment must be a string.' });
              return;
            }
            updates.push({
              goal: goalId,
              done: rawItem.done,
              ...(typeof rawItem.comment === 'string' ? { comment: rawItem.comment } : {}),
            });
          }
        }

        let loopPulse: LoopPulse | '' | undefined;
        if (body.loopPulse !== undefined) {
          if (typeof body.loopPulse !== 'string') {
            deps.sendJson(res, 400, { ok: false, error: 'Field "loopPulse" must be a string.' });
            return;
          }
          const trimmedPulse = body.loopPulse.trim().toLowerCase();
          if (trimmedPulse === '') {
            loopPulse = '';
          } else {
            const parsedPulse = parseLoopPulse(trimmedPulse);
            if (!parsedPulse) {
              deps.sendJson(res, 400, {
                ok: false,
                error: 'Invalid loopPulse (expected "smooth", "mvd", "friction", or "").',
              });
              return;
            }
            loopPulse = parsedPulse;
          }
        }

        const milestoneDeltas: MilestoneDeltaUpdate[] = [];
        if (body.milestoneDelta !== undefined) {
          if (!body.milestoneDelta || typeof body.milestoneDelta !== 'object' || Array.isArray(body.milestoneDelta)) {
            deps.sendJson(res, 400, { ok: false, error: 'Field "milestoneDelta" must be an object.' });
            return;
          }
          const msGoal =
            typeof body.milestoneDelta.id === 'string'
              ? body.milestoneDelta.id.trim()
              : typeof body.milestoneDelta.goal === 'string'
                ? body.milestoneDelta.goal.trim()
                : '';
          const msDelta = body.milestoneDelta.delta === -1 ? -1 : body.milestoneDelta.delta === 1 ? 1 : 0;
          if (!msGoal || msDelta === 0) {
            deps.sendJson(res, 400, {
              ok: false,
              error: 'milestoneDelta requires id/goal string and delta (1 or -1).',
            });
            return;
          }
          if (body.milestoneDelta.comment !== undefined && typeof body.milestoneDelta.comment !== 'string') {
            deps.sendJson(res, 400, { ok: false, error: 'milestoneDelta.comment must be a string.' });
            return;
          }
          milestoneDeltas.push({
            goal: msGoal,
            delta: msDelta as 1 | -1,
            ...(typeof body.milestoneDelta.comment === 'string'
              ? { comment: body.milestoneDelta.comment }
              : {}),
          });
        }

        if (body.eveningNote !== undefined && typeof body.eveningNote !== 'string') {
          deps.sendJson(res, 400, { ok: false, error: 'Field "eveningNote" must be a string.' });
          return;
        }
        const hasEveningNote = typeof body.eveningNote === 'string';
        if (
          updates.length === 0 &&
          milestoneDeltas.length === 0 &&
          loopPulse === undefined &&
          !hasEveningNote
        ) {
          deps.sendJson(res, 400, {
            ok: false,
            error: 'Provide at least one goal update, milestoneDelta, loopPulse, or eveningNote.',
          });
          return;
        }

        let result;
        try {
          result = saveDailyCheckin({
            vaultDir: cfg.vaultDir,
            dateYmd: selectedDate,
            items: updates,
            milestoneDeltas,
            loopPulse,
            eveningNote: hasEveningNote ? String(body.eveningNote) : undefined,
            updatedHm: formatLocalHm(now, cfg.timezone),
          });
        } catch (err) {
          deps.sendJson(res, 500, {
            ok: false,
            error: `Failed saving check-in: ${deps.scrubError(err)}`,
          });
          return;
        }

        if (
          result.matchedCount === 0 &&
          result.milestoneUpdatesCount === 0 &&
          !result.loopPulseUpdated &&
          !result.eveningNoteUpdated
        ) {
          deps.sendJson(res, 400, {
            ok: false,
            error: 'No matching goals found in vault/09-Goals/.',
          });
          return;
        }

        const ownerChatId = resolveOwnerChatId();
        deps.db.recordVerifiedAction({
          chatId: ownerChatId,
          surface: 'pwa',
          toolName: 'saveDailyCheckin',
          receipt: result.receipt,
          modelUsed: 'pwa-checklist',
          createdAtMs: now.getTime(),
        });

        if (
          selectedDate === todayYmd &&
          result.totalRelevant > 0 &&
          result.completedCount >= result.totalRelevant
        ) {
          deps.db.setKv(EVENING_CHECKIN_LAST_DATE_KV_KEY, todayYmd);
        }

        deps.sendJson(res, 200, {
          ok: true,
          todayYmd,
          selectedDate,
          eveningCheckinTime: cfg.eveningCheckinTime,
          receipt: result.receipt,
          state: result.state,
        });
        return;
      }

      req.resume();
      deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
      return;
    }

    // 4c. Goals Markdown Editor (vault/09-Goals/Goals.md) & Habit-Loop UX Feedback
    if (reqPath === '/api/goals') {
      if (method === 'GET') {
        try {
          const data = readVaultGoalsMarkdown(cfg.vaultDir);
          deps.sendJson(res, 200, { ok: true, ...data });
        } catch (err) {
          deps.sendJson(res, 500, {
            ok: false,
            error: `Failed reading Goals.md: ${deps.scrubError(err)}`,
          });
        }
        return;
      }
      if (method === 'POST') {
        const body = await parseJsonObjectBody(req, deps.sendJson, res, 64 * 1024);
        if (!body) return;
        if (typeof body.content !== 'string' || !body.content.trim()) {
          deps.sendJson(res, 400, { ok: false, error: 'Field "content" must be non-empty Markdown text.' });
          return;
        }
        if (body.content.length > 32_000) {
          deps.sendJson(res, 413, { ok: false, error: 'Goals.md exceeds 32,000 characters.' });
          return;
        }
        try {
          const saved = saveVaultGoalsMarkdown(cfg.vaultDir, body.content);
          deps.db.recordVerifiedAction({
            chatId: resolveOwnerChatId(),
            surface: 'pwa',
            toolName: 'saveGoalsMarkdown',
            receipt: saved.receipt,
            modelUsed: 'pwa-goals-editor',
            createdAtMs: now.getTime(),
          });
          deps.sendJson(res, 200, { ok: true, ...saved });
        } catch (err) {
          deps.sendJson(res, 500, {
            ok: false,
            error: `Failed saving Goals.md: ${deps.scrubError(err)}`,
          });
        }
        return;
      }
      req.resume();
      deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
      return;
    }

    if (reqPath === '/api/loop-feedback') {
      if (method !== 'POST') {
        req.resume();
        deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
        return;
      }
      const body = await parseJsonObjectBody(req, deps.sendJson, res);
      if (!body) return;
      if (typeof body.text !== 'string' || !body.text.trim()) {
        deps.sendJson(res, 400, { ok: false, error: 'Field "text" must be non-empty feedback.' });
        return;
      }
      try {
        const saved = appendLoopFeedback({
          vaultDir: cfg.vaultDir,
          dateYmd: formatLocalYmd(now, cfg.timezone),
          updatedHm: formatLocalHm(now, cfg.timezone),
          surface: 'pwa',
          text: body.text,
        });
        deps.db.recordVerifiedAction({
          chatId: resolveOwnerChatId(),
          surface: 'pwa',
          toolName: 'saveLoopFeedback',
          receipt: saved.receipt,
          modelUsed: 'pwa-feedback',
          createdAtMs: now.getTime(),
        });
        deps.sendJson(res, 200, { ok: true, receipt: saved.receipt });
      } catch (err) {
        deps.sendJson(res, 500, {
          ok: false,
          error: `Failed saving feedback: ${deps.scrubError(err)}`,
        });
      }
      return;
    }

    // 5. Trust Timeline (action_ledger + Inbox + Reminders + Telemetry)
    if (reqPath === '/api/ledger') {
      if (method !== 'GET') {
        req.resume();
        deps.sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
        return;
      }
      const rawLimit = parsedUrl.searchParams.get('limit');
      const parsedLimit = rawLimit ? Number(rawLimit) : 30;
      const limit = Number.isFinite(parsedLimit)
        ? Math.max(1, Math.min(100, Math.floor(parsedLimit)))
        : 30;

      const rawSurface = (parsedUrl.searchParams.get('surface') || '').trim().toLowerCase();
      let surfaceFilter: ActionSurface | undefined;
      if (rawSurface && rawSurface !== 'all') {
        if (!ALLOWED_LEDGER_SURFACES.has(rawSurface)) {
          deps.sendJson(res, 400, {
            ok: false,
            error: `Invalid surface filter "${path.basename(rawSurface).slice(0, 32)}".`,
          });
          return;
        }
        surfaceFilter = rawSurface as ActionSurface;
      }

      const entries = deps.db
        .listRecentVerifiedActions(limit, undefined, surfaceFilter)
        .map((row) => ({
          id: row.id,
          chatId: row.chat_id,
          surface: row.surface,
          toolName: row.tool_name,
          receipt: row.receipt,
          modelUsed: row.model_used,
          createdAt: row.created_at,
          localTime: formatLocalDateTime(new Date(row.created_at), cfg.timezone),
        }));

      let openInboxItems: string[] = [];
      try {
        openInboxItems = readOpenInboxItems(cfg.vaultDir).slice(0, 50);
      } catch {
        openInboxItems = [];
      }

      const pendingReminders = deps.db
        .listPendingReminders()
        .slice(0, 30)
        .map((r) => ({
          id: r.id,
          message: r.message,
          targetTime: r.target_time,
          localTime: formatLocalDateTime(new Date(r.target_time), cfg.timezone),
        }));

      deps.sendJson(res, 200, {
        ok: true,
        entries,
        openInboxItems,
        pendingReminders,
        telemetry: {
          verifiedActions7d: deps.db.countVerifiedActionsSince(now.getTime() - 7 * 86_400_000),
          activeUsefulDays14d: deps.db.countActiveUsefulDays(14, now, cfg.timezone),
          dropzone: deps.db.getDropzoneTelemetry(),
        },
      });
      return;
    }

    req.resume();
    deps.sendJson(res, 404, { error: 'Not found' });
  };
}
