import { Context, Markup, Telegraf } from 'telegraf';
import { formatBackupStatusLine, readBackupStatus, runMorningBriefing } from './briefing';
import type { KairosDb, PendingActionRow } from './db';
import {
  MAX_DROPZONE_FILE_BYTES,
  buildDropzoneCallbackData,
  buildFallbackDropzoneProposal,
  commitDropzoneDecision,
  extractDropzoneProposal,
  formatDropzoneProposalCard,
  formatDropzoneTelemetryLine,
  normalizeDropzoneProposal,
  parseDropzoneCallbackData,
  resolveDropzoneMimeType,
  type DropzoneExtractInput,
} from './dropzone';
import type { LlmClient } from './llm';
import { scrubLlmSecrets } from './llm';
import { scrubImapSecrets } from './imap';
import { redactUrlSecretsInText, type CalendarProvider } from './providers/calendar';
import { runAgentTurn, type CalendarModeHint } from './runtime';
import { isAuthorizedTelegramUser } from './security';
import { formatLocalDateTime, type ToolRegistry } from './tools';
import { readOpenInboxItems } from './tools/vaultTools';
import {
  buildUserProfileCallbackData,
  commitUserProfileDecision,
  formatUserProfileProposalCard,
  parseUserProfileCallbackData,
  sanitizeUserFactProposal,
} from './userProfile';

export interface TelegramApiCall {
  method: string;
  payload: Record<string, any>;
}

export type TelegramCallApiFn = (
  method: string,
  payload: Record<string, any>
) => Promise<any>;

export type TelegramFileDownloader = (
  fileId: string
) => Promise<{ data: Buffer; filePath?: string }>;

export interface CreateKairosBotDeps {
  botToken?: string;
  allowedTelegramUserIds: Set<number>;
  vaultDir: string;
  timezone: string;
  db: KairosDb;
  llm: LlmClient;
  tools: ToolRegistry;
  calendarProvider: CalendarProvider;
  modelChainLabel: string;
  getModelChainLabel?: () => string;
  mcpStatusLabel?: string;
  getImapStatusLabel?: () => string;
  getChannelsStatusLabel?: () => string;
  scrubSecrets?: Array<string | undefined>;
  getScrubSecrets?: () => Array<string | undefined>;
  startedAtMs?: number;
  nowFn?: () => Date;
  callApiOverride?: TelegramCallApiFn;
  downloadFileOverride?: TelegramFileDownloader;
  onPendingActionResolved?: (row: PendingActionRow) => Promise<void>;
}

export interface KairosBotHandle {
  bot: Telegraf;
  deliverMorningBriefingToChat: (targetChatId: string) => Promise<void>;
  deliverUserProfileProposalToChat: (row: PendingActionRow) => Promise<void>;
  deliverDropzoneProposalToChat: (row: PendingActionRow, fallbackNotice?: string) => Promise<void>;
  syncResolvedPendingActionOnTelegram: (row: PendingActionRow) => Promise<void>;
}

function getSafeReopenLang(lang: string, safeMax: number): string {
  const clean = lang.trim();
  const limit = Math.max(0, Math.min(32, Math.floor(safeMax / 4)));
  if (!clean || clean.length > limit) return '';
  return /^[A-Za-z0-9_+-]+$/.test(clean) ? clean : '';
}

function updateOpenFenceState(text: string, initialLang: string | null): string | null {
  let openLang = initialLang;
  for (const line of text.split(/\r?\n/)) {
    const m = /^[ \t]{0,3}```([^\n`]*)$/.exec(line);
    if (!m) continue;
    const tag = m[1].trim();
    if (openLang === null) {
      openLang = tag;
    } else if (!tag) {
      openLang = null;
    }
  }
  return openLang;
}

export function splitTelegramMessage(text: string, maxLen: number = 4000): string[] {
  if (text.length <= maxLen) return [text];
  const safeMax = Math.max(20, maxLen);
  const chunks: string[] = [];
  let remaining = text;
  let openFenceLang: string | null = null;

  while (remaining.length > safeMax) {
    // Always reserve 4 chars for a potential closing "\n```" so chunks never exceed safeMax
    const effectiveMax = Math.max(10, safeMax - 4);
    let splitAt = remaining.lastIndexOf('\n', effectiveMax);
    if (splitAt < effectiveMax / 2) splitAt = effectiveMax;
    if (splitAt <= 0) splitAt = effectiveMax;

    const rawChunk = remaining.slice(0, splitAt);
    const tail = remaining.slice(splitAt).replace(/^\r?\n/, '');
    const nextOpenLang = updateOpenFenceState(rawChunk, openFenceLang);

    if (nextOpenLang !== null && tail.length > 0) {
      const reopenLang = getSafeReopenLang(nextOpenLang, safeMax);
      const reopen = '```' + reopenLang + '\n';
      const candidateRemaining = reopen + tail;
      // Hard forward-progress guarantee: never let remaining stall or grow
      if (candidateRemaining.length < remaining.length) {
        const closedChunk = rawChunk.replace(/\s+$/, '') + '\n```';
        chunks.push(closedChunk.length <= safeMax ? closedChunk : rawChunk.slice(0, safeMax));
        remaining = candidateRemaining;
        openFenceLang = reopenLang;
        continue;
      }
    }

    const trimmed = rawChunk.trim();
    if (trimmed) chunks.push(trimmed);
    const fallbackNext = tail.trim();
    // Strict decrease guarantee even if tail starts with whitespace
    if (fallbackNext.length >= remaining.length) {
      remaining = remaining.slice(effectiveMax);
    } else {
      remaining = fallbackNext;
    }
    openFenceLang = nextOpenLang;
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

function escapeTelegramHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeTelegramHtmlAttr(raw: string): string {
  return escapeTelegramHtml(raw).replace(/"/g, '&quot;');
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /\w/.test(ch);
}

/**
 * Converts common LLM Markdown (**bold**, *italic*, _italic_, `code`, ```blocks```,
 * # headings, ~~strike~~, * bullets, [links](https://...)) into Telegram-safe HTML.
 * Uses linear delimiter scanning with typed placeholders so untrusted input cannot
 * inject HTML, break out of attributes, trigger ReDoS, or produce cross-nested tags.
 */
export function markdownToTelegramHtml(raw: string): string {
  if (!raw) return '';
  const blockPlaceholders: string[] = [];
  const inlinePlaceholders: string[] = [];

  const stashBlock = (html: string): string => {
    const token = `\x00KTGB${blockPlaceholders.length}\x00`;
    blockPlaceholders.push(html);
    return token;
  };
  const stashInline = (html: string): string => {
    const token = `\x00KTGI${inlinePlaceholders.length}\x00`;
    inlinePlaceholders.push(html);
    return token;
  };

  const replaceInlineDelimiter = (
    input: string,
    delim: string,
    tag: 'b' | 'i' | 's' | 'bi',
    opts: { wordBoundary?: boolean; disallowAdjacentChar?: string },
    depth: number,
    activeTags: Set<'b' | 'i' | 's'>
  ): string => {
    let out = '';
    let pos = 0;
    const len = delim.length;

    while (pos < input.length) {
      const start = input.indexOf(delim, pos);
      if (start === -1) {
        out += input.slice(pos);
        break;
      }

      const prev = start > 0 ? input[start - 1] : undefined;
      const nextAfterOpen = input[start + len];
      const badOpen =
        !nextAfterOpen ||
        /\s/.test(nextAfterOpen) ||
        nextAfterOpen === '\n' ||
        (opts.wordBoundary && isWordChar(prev)) ||
        (opts.disallowAdjacentChar !== undefined &&
          (prev === opts.disallowAdjacentChar || nextAfterOpen === opts.disallowAdjacentChar));

      if (badOpen) {
        out += input.slice(pos, start + len);
        pos = start + len;
        continue;
      }

      const lineEnd = input.indexOf('\n', start + len);
      const searchLimit = lineEnd === -1 ? input.length : lineEnd;
      let searchFrom = start + len;
      let matchedEnd = -1;

      while (searchFrom < searchLimit) {
        const candidate = input.indexOf(delim, searchFrom);
        if (candidate === -1 || candidate >= searchLimit) break;
        const beforeClose = input[candidate - 1];
        const afterClose = input[candidate + len];
        const badClose =
          !beforeClose ||
          /\s/.test(beforeClose) ||
          (opts.wordBoundary && isWordChar(afterClose)) ||
          (opts.disallowAdjacentChar !== undefined &&
            (beforeClose === opts.disallowAdjacentChar || afterClose === opts.disallowAdjacentChar));
        if (!badClose) {
          const innerSlice = input.slice(start + len, candidate);
          if (!innerSlice.includes('\x00KTGB') && !innerSlice.includes('<') && !innerSlice.includes('>')) {
            matchedEnd = candidate;
            break;
          }
        }
        searchFrom = candidate + len;
      }

      if (matchedEnd === -1) {
        out += input.slice(pos, start + len);
        pos = start + len;
        continue;
      }

      out += input.slice(pos, start);
      const innerRaw = input.slice(start + len, matchedEnd);

      const nextActive = new Set(activeTags);
      let openTag = '';
      let closeTag = '';
      if (tag === 'bi') {
        if (!activeTags.has('b')) {
          openTag += '<b>';
          closeTag = '</b>' + closeTag;
          nextActive.add('b');
        }
        if (!activeTags.has('i')) {
          openTag += '<i>';
          closeTag = '</i>' + closeTag;
          nextActive.add('i');
        }
      } else if (!activeTags.has(tag)) {
        openTag = `<${tag}>`;
        closeTag = `</${tag}>`;
        nextActive.add(tag);
      }

      const innerFormatted =
        depth < 4 ? applyInlineFormatting(innerRaw, depth + 1, nextActive) : innerRaw;
      const wrapped = openTag ? `${openTag}${innerFormatted}${closeTag}` : innerFormatted;
      out += stashInline(wrapped);
      pos = matchedEnd + len;
    }

    return out;
  };

  const applyInlineFormatting = (
    input: string,
    depth: number = 0,
    activeTags: Set<'b' | 'i' | 's'> = new Set()
  ): string => {
    let s = input;
    s = replaceInlineDelimiter(s, '***', 'bi', { disallowAdjacentChar: '*' }, depth, activeTags);
    s = replaceInlineDelimiter(s, '**', 'b', { disallowAdjacentChar: '*' }, depth, activeTags);
    s = replaceInlineDelimiter(
      s,
      '__',
      'b',
      { wordBoundary: true, disallowAdjacentChar: '_' },
      depth,
      activeTags
    );
    s = replaceInlineDelimiter(s, '~~', 's', { disallowAdjacentChar: '~' }, depth, activeTags);
    s = replaceInlineDelimiter(s, '*', 'i', { disallowAdjacentChar: '*' }, depth, activeTags);
    s = replaceInlineDelimiter(
      s,
      '_',
      'i',
      { wordBoundary: true, disallowAdjacentChar: '_' },
      depth,
      activeTags
    );
    return s;
  };

  // Strip null bytes so input cannot spoof typed placeholders
  let out = raw.replace(/\x00/g, '');

  // 1. Protect fenced code blocks (multiline and single-line)
  out = out.replace(/```([^\n`]*)\r?\n([\s\S]*?)```/g, (_m, _lang: string, code: string) =>
    stashBlock(`<pre><code>${escapeTelegramHtml(code.replace(/\n$/, ''))}</code></pre>`)
  );
  out = out.replace(/```([^`\n]+)```/g, (_m, code: string) =>
    stashBlock(`<pre><code>${escapeTelegramHtml(code)}</code></pre>`)
  );

  // 2. Protect inline code `...`
  out = out.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    stashInline(`<code>${escapeTelegramHtml(code)}</code>`)
  );

  // 3. Protect safe http/https links BEFORE escaping so URL underscores stay untouched.
  // Reject any \x00 placeholders inside URL (prevents href attribute breakout) or KTGB inside label.
  out = out.replace(
    /\[([^\]\n]+)\]\((https?:\/\/[^\s)<>"'\x00]+)\)/g,
    (full, label: string, url: string) => {
      if (url.includes('\x00') || label.includes('\x00KTGB')) {
        return full;
      }
      const safeLabel = applyInlineFormatting(escapeTelegramHtml(label), 0, new Set());
      return stashInline(`<a href="${escapeTelegramHtmlAttr(url)}">${safeLabel}</a>`);
    }
  );

  // 4. Escape raw HTML in remaining text
  out = escapeTelegramHtml(out);

  // 5. Markdown headings (# .. ######) -> bold line (activeTags={'b'} suppresses nested <b><b>)
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*$/gm, (full, heading: string) => {
    if (heading.includes('\x00KTGB')) return full;
    return stashInline(`<b>${applyInlineFormatting(heading, 0, new Set(['b']))}</b>`);
  });

  // 6. Bullet lists starting with `* ` -> clean Unicode bullet `• `
  out = out.replace(/^([ \t]*)\*[ \t]+/gm, '$1• ');

  // 7. Linear, non-cross-nesting inline formatting
  out = applyInlineFormatting(out, 0, new Set());

  // 8. Restore typed placeholders until fixed point (strict acyclic DAG guarantees termination)
  const MAX_RESTORE_PASSES = 64;
  for (let pass = 0; pass < MAX_RESTORE_PASSES; pass++) {
    if (!out.includes('\x00KTG')) break;
    const next = out
      .replace(/\x00KTGI(\d+)\x00/g, (_m, idx: string) => inlinePlaceholders[Number(idx)] ?? '')
      .replace(/\x00KTGB(\d+)\x00/g, (_m, idx: string) => blockPlaceholders[Number(idx)] ?? '');
    if (next === out) break;
    out = next;
  }

  return out;
}

const MAX_HTML_SPLIT_DEPTH = 6;

async function sendChunkWithHtmlFallback(
  sendFn: (text: string, opts?: any) => Promise<any>,
  plainChunk: string,
  extra?: any,
  depth: number = 0
): Promise<any> {
  const htmlChunk = markdownToTelegramHtml(plainChunk);
  if (htmlChunk.length > 4096) {
    if (depth < MAX_HTML_SPLIT_DEPTH && plainChunk.length > 400) {
      const mid = Math.floor(plainChunk.length / 2);
      const nlBefore = plainChunk.lastIndexOf('\n', mid);
      const nlAfter = plainChunk.indexOf('\n', mid);
      const splitAt =
        nlBefore > plainChunk.length * 0.25
          ? nlBefore
          : nlAfter !== -1 && nlAfter < plainChunk.length * 0.75
            ? nlAfter
            : mid;
      const firstRaw = plainChunk.slice(0, splitAt);
      const secondRaw = plainChunk.slice(splitAt).replace(/^\r?\n/, '');
      const openLang = updateOpenFenceState(firstRaw, null);
      const safeReopenLang = openLang !== null ? getSafeReopenLang(openLang, plainChunk.length) : '';
      const first = openLang !== null ? firstRaw.replace(/\s+$/, '') + '\n```' : firstRaw;
      const second = openLang !== null ? '```' + safeReopenLang + '\n' + secondRaw : secondRaw;
      // Require strict shrinkage on both halves so recursion always terminates
      if (
        first.trim().length > 0 &&
        second.trim().length > 0 &&
        first.length < plainChunk.length &&
        second.length < plainChunk.length
      ) {
        await sendChunkWithHtmlFallback(sendFn, first, undefined, depth + 1);
        return sendChunkWithHtmlFallback(sendFn, second, extra, depth + 1);
      }
    }
    return sendFn(plainChunk.slice(0, 4096), extra);
  }

  const htmlExtra = { ...(extra || {}), parse_mode: 'HTML' };
  try {
    return await sendFn(htmlChunk, htmlExtra);
  } catch (err: any) {
    const desc = String(err?.description || err?.message || '');
    if (/can't parse entities|parse entities|entity|message is too long/i.test(desc)) {
      return await sendFn(plainChunk.slice(0, 4096), extra);
    }
    throw err;
  }
}

async function sendLongReply(ctx: any, text: string, extra?: any): Promise<any> {
  const chunks = splitTelegramMessage(text, 3500);
  let lastMsg: any;
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    lastMsg = await sendChunkWithHtmlFallback(
      (chunkText, opts) => ctx.reply(chunkText, opts),
      chunks[i],
      isLast ? extra : undefined
    );
  }
  return lastMsg;
}

function getCalendarModeHint(provider: CalendarProvider): CalendarModeHint {
  if (!provider.enabled) return 'disabled';
  return provider.readOnly ? 'readonly' : 'readwrite';
}

export function scrubBotToken(text: string, botToken: string): string {
  let out = text;
  if (botToken) {
    out = out.split(botToken).join('[REDACTED_TOKEN]');
    const encoded = encodeURIComponent(botToken);
    if (encoded && encoded !== botToken) {
      out = out.split(encoded).join('[REDACTED_TOKEN]');
    }
  }
  return out.replace(/\/bot[^/\s]+/gi, '/bot[REDACTED]');
}

export function isForwardedTelegramMessage(msg: Record<string, any> | undefined): boolean {
  if (!msg || typeof msg !== 'object') return false;
  return Boolean(
    msg.forward_origin ||
      msg.forward_date ||
      msg.forward_from ||
      msg.forward_from_chat ||
      msg.forward_sender_name
  );
}

async function defaultDownloadTelegramFile(
  bot: Telegraf,
  botToken: string,
  fileId: string,
  maxBytes: number
): Promise<{ data: Buffer; filePath?: string }> {
  try {
    const file = await bot.telegram.getFile(fileId);
    const filePath = file.file_path;
    if (!filePath || typeof filePath !== 'string') {
      throw new Error('Telegram did not return a file_path');
    }
    if (typeof file.file_size === 'number' && file.file_size > maxBytes) {
      throw new Error(`Attachment exceeds maximum size (${maxBytes} bytes)`);
    }
    if (
      filePath.includes('\0') ||
      filePath.includes('..') ||
      filePath.includes('\\') ||
      filePath.includes('?') ||
      filePath.includes('#') ||
      /%2e|%2f/i.test(filePath) ||
      /^https?:/i.test(filePath)
    ) {
      throw new Error('Invalid Telegram file_path');
    }
    const cleanPath = filePath.replace(/^\/+/, '');
    const expectedPrefix = `/file/bot${botToken}/`;
    const url = new URL(`https://api.telegram.org${expectedPrefix}${cleanPath}`);
    if (url.origin !== 'https://api.telegram.org' || !url.pathname.startsWith(expectedPrefix)) {
      throw new Error('Unexpected Telegram file origin');
    }

    const res = await fetch(url.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new Error('Unexpected redirect downloading Telegram file');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Telegram file download failed (HTTP ${res.status})`);
    }
    const cl = Number(res.headers.get('content-length') || '0');
    if (Number.isFinite(cl) && cl > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Attachment exceeds maximum size (${maxBytes} bytes)`);
    }
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new Error(`Attachment exceeds maximum size (${maxBytes} bytes)`);
      }
      return { data: buf, filePath };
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
          throw new Error(`Attachment exceeds maximum size (${maxBytes} bytes)`);
        }
        chunks.push(value);
      }
    }
    return { data: Buffer.concat(chunks), filePath };
  } catch (err: any) {
    throw new Error(scrubBotToken(err?.message || String(err), botToken));
  }
}

export function createKairosBot(deps: CreateKairosBotDeps): KairosBotHandle {
  const token = deps.botToken || '000000000:TEST_OFFLINE_TOKEN';
  const scrubError = (raw: string) => {
    const secrets = deps.getScrubSecrets ? deps.getScrubSecrets() : deps.scrubSecrets;
    return redactUrlSecretsInText(
      scrubImapSecrets(scrubLlmSecrets(scrubBotToken(raw, token), secrets), secrets)
    );
  };
  const startedAtMs = deps.startedAtMs ?? Date.now();
  const nowFn = deps.nowFn ?? (() => new Date());

  let bot: Telegraf;
  if (deps.callApiOverride) {
    const overrideFn = deps.callApiOverride;
    class HermeticContext extends Context {
      constructor(update: any, tg: any, botInfo: any) {
        super(update, tg, botInfo);
        (this.tg as any).callApi = overrideFn;
      }
    }
    bot = new Telegraf(token, { contextType: HermeticContext as any });
    (bot.telegram as any).callApi = overrideFn;
  } else {
    bot = new Telegraf(token);
  }

  async function deliverMorningBriefingToChat(targetChatId: string): Promise<void> {
    const result = await runMorningBriefing({
      vaultDir: deps.vaultDir,
      timezone: deps.timezone,
      db: deps.db,
      llm: deps.llm,
      calendarProvider: deps.calendarProvider,
      now: nowFn(),
      scrubErrorFn: scrubError,
    });

    const keyboard = Markup.inlineKeyboard([
      Markup.button.callback('👍 Useful', `briefing_fb:up:${result.runId}`),
      Markup.button.callback('👎 Needs work', `briefing_fb:down:${result.runId}`),
    ]);

    const chunks = splitTelegramMessage(result.text, 3500);
    let lastMsg: any;
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      lastMsg = await sendChunkWithHtmlFallback(
        (chunkText, opts) => bot.telegram.sendMessage(targetChatId, chunkText, opts),
        chunks[i],
        isLast ? keyboard : undefined
      );
    }
    if (lastMsg?.message_id) {
      deps.db.setBriefingTelegramMessageId(result.runId, lastMsg.message_id);
    }
  }

  async function deliverDropzoneProposalToChat(
    row: PendingActionRow,
    fallbackNotice?: string
  ): Promise<void> {
    const now = nowFn();
    const raw = JSON.parse(row.payload_json);
    const proposal = normalizeDropzoneProposal(raw, {
      vaultDir: deps.vaultDir,
      now,
      skipPastWindowFilter: true,
    });
    const cardText = formatDropzoneProposalCard(
      row.id,
      row.source_kind,
      proposal,
      deps.timezone,
      fallbackNotice,
      now
    );
    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('✅ Save All', buildDropzoneCallbackData('all', row.id)),
        Markup.button.callback('📥 Inbox Only', buildDropzoneCallbackData('inbox', row.id)),
        Markup.button.callback('🗑 Ignore', buildDropzoneCallbackData('ignore', row.id)),
      ],
    ]);
    const chunks = splitTelegramMessage(cardText, 3500);
    let lastMsg: any;
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      lastMsg = await sendChunkWithHtmlFallback(
        (chunkText, opts) => bot.telegram.sendMessage(row.chat_id, chunkText, opts),
        chunks[i],
        isLast ? keyboard : undefined
      );
    }
    if (lastMsg?.message_id) {
      deps.db.setPendingActionTelegramMessageId(row.id, lastMsg.message_id);
    }
  }

  async function deliverUserProfileProposalToChat(row: PendingActionRow): Promise<void> {
    const raw = JSON.parse(row.payload_json);
    const proposal = sanitizeUserFactProposal(raw?.fact, raw?.section);
    if (!proposal) return;
    const cardText = formatUserProfileProposalCard(row.id, proposal);
    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback(
          '✅ Save to USER.md',
          buildUserProfileCallbackData('save', row.id)
        ),
        Markup.button.callback('🗑 Ignore', buildUserProfileCallbackData('ignore', row.id)),
      ],
    ]);
    const sentMsg = await bot.telegram.sendMessage(row.chat_id, cardText, keyboard);
    if (sentMsg?.message_id) {
      deps.db.setPendingActionTelegramMessageId(row.id, sentMsg.message_id);
    }
  }

  async function syncResolvedPendingActionOnTelegram(row: PendingActionRow): Promise<void> {
    if (!row.telegram_message_id || row.telegram_message_id <= 0) return;
    if (!row.chat_id || row.chat_id === 'local' || row.chat_id === 'mcp') return;
    try {
      await bot.telegram.editMessageReplyMarkup(
        row.chat_id,
        row.telegram_message_id,
        undefined,
        { inline_keyboard: [] }
      );
    } catch (err: any) {
      const msg = String(err?.description || err?.message || err);
      if (
        /message is not modified|message to edit not found|message can't be edited|chat not found/i.test(
          msg
        )
      ) {
        return;
      }
      console.warn(
        `[Sync] Failed clearing Telegram buttons for pending #${row.id}:`,
        scrubError(msg)
      );
    }
  }

  const downloadFile: TelegramFileDownloader =
    deps.downloadFileOverride ??
    ((fileId) => defaultDownloadTelegramFile(bot, token, fileId, MAX_DROPZONE_FILE_BYTES));

  async function handleDropzoneIngestion(ctx: any, input: DropzoneExtractInput): Promise<void> {
    const chatId = String(ctx.chat?.id || '');
    if (!chatId) return;
    if (ctx.chat?.type === 'private') {
      deps.db.setPrimaryChatId(chatId);
    }

    const now = nowFn();
    await ctx.sendChatAction('typing');

    let proposal;
    let modelUsed = 'fallback-template';
    let fallbackNotice: string | undefined;

    try {
      const extracted = await extractDropzoneProposal(
        {
          llm: deps.llm,
          vaultDir: deps.vaultDir,
          timezone: deps.timezone,
          now,
        },
        input
      );
      proposal = extracted.proposal;
      modelUsed = extracted.modelUsed;
    } catch (err: any) {
      console.error(
        `[Dropzone] Extraction failed (${input.sourceKind}):`,
        scrubError(err?.message || String(err))
      );
      const fallbackText = (input.text || '').trim();
      if (!fallbackText) {
        await ctx.reply(
          'Could not extract structured items from this attachment. No actions were taken.'
        );
        return;
      }
      proposal = buildFallbackDropzoneProposal(input.sourceKind, fallbackText, {
        vaultDir: deps.vaultDir,
        now,
        fileName: input.fileName,
      });
      fallbackNotice = 'AI extraction unavailable — saved text as a quick Inbox proposal.';
    }

    const pendingRow = deps.db.createPendingAction({
      chatId,
      kind: 'dropzone',
      sourceKind: input.sourceKind,
      payloadJson: JSON.stringify(proposal),
      modelUsed,
      createdAtMs: now.getTime(),
    });

    const cardText = formatDropzoneProposalCard(
      pendingRow.id,
      input.sourceKind,
      proposal,
      deps.timezone,
      fallbackNotice,
      now
    );
    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('✅ Save All', buildDropzoneCallbackData('all', pendingRow.id)),
        Markup.button.callback('📥 Inbox Only', buildDropzoneCallbackData('inbox', pendingRow.id)),
        Markup.button.callback('🗑 Ignore', buildDropzoneCallbackData('ignore', pendingRow.id)),
      ],
    ]);

    const sentMsg = await sendLongReply(ctx, cardText, keyboard);
    if (sentMsg?.message_id) {
      deps.db.setPendingActionTelegramMessageId(pendingRow.id, sentMsg.message_id);
    }
  }

  // FIRST middleware: fail-closed Telegram user allowlist
  bot.use(async (ctx, next) => {
    const userId = ctx.from?.id;
    if (!isAuthorizedTelegramUser(userId, deps.allowedTelegramUserIds)) {
      console.warn(
        `[Security] Blocked unauthorized Telegram update from user ID: ${String(userId ?? 'unknown')}`
      );
      return;
    }
    return next();
  });

  bot.start(async (ctx) => {
    if (ctx.chat?.id && ctx.chat?.type === 'private') {
      deps.db.setPrimaryChatId(String(ctx.chat.id));
    }
    await ctx.reply(
      [
        'Kairos is online.',
        '',
        'Commands:',
        "• /briefing — Send today's morning briefing now",
        '• /status — System health, calendar & telemetry',
        '• /recent — Recent verified actions audit log',
        '• /reset — Clear conversation memory',
        '• /help — Show this help',
      ].join('\n')
    );
  });

  bot.help(async (ctx) => {
    await ctx.reply(
      [
        'Kairos Commands:',
        '• /briefing — Generate Morning Briefing on demand',
        '• /status — Check health, backups, reminders, Inbox & dogfood stats',
        '• /recent — List last 5 verified actions from SQLite ledger',
        '• /reset — Clear recent chat history',
        '',
        'Every write action appends a "✅ Verified Actions:" receipt footer.',
        'Drop a PDF, photo, voice note, or forwarded message for 1-tap capture.',
      ].join('\n')
    );
  });

  bot.command('status', async (ctx) => {
    await ctx.sendChatAction('typing');
    const now = nowFn();
    const uptimeHours = ((now.getTime() - startedAtMs) / 3_600_000).toFixed(1);
    const openInboxCount = readOpenInboxItems(deps.vaultDir).length;
    const pendingReminders = deps.db.listPendingReminders().length;
    const pendingAgenda = deps.db.listAllPendingBriefingAgenda().length;
    const backupLine = formatBackupStatusLine(readBackupStatus(deps.vaultDir, now));
    const calStatus = await deps.calendarProvider.getStatus();
    const actions7d = deps.db.countVerifiedActionsSince(now.getTime() - 7 * 86_400_000);
    const activeDays14d = deps.db.countActiveUsefulDays(14, now, deps.timezone);
    const dropzoneLine = formatDropzoneTelemetryLine(deps.db.getDropzoneTelemetry());
    const lastRun = deps.db.getLastBriefingRun();
    const briefingLine = lastRun
      ? `${lastRun.run_date} — ${lastRun.status} (${lastRun.model_used || 'n/a'}${lastRun.feedback ? `, rated ${lastRun.feedback}` : ''})`
      : 'No briefing runs recorded yet';

    await ctx.reply(
      [
        '🛠 Kairos Status',
        `• Uptime: ${uptimeHours}h`,
        `• Models: ${deps.getModelChainLabel ? deps.getModelChainLabel() : deps.modelChainLabel}`,
        `• Calendar (${calStatus.backend}): ${deps.calendarProvider.formatStatusLine(calStatus)}`,
        ...(deps.mcpStatusLabel ? [`• MCP server: ${deps.mcpStatusLabel}`] : []),
        ...(deps.getImapStatusLabel ? [`• Email dropbox (IMAP): ${deps.getImapStatusLabel()}`] : []),
        ...(deps.getChannelsStatusLabel ? [`• Channels: ${deps.getChannelsStatusLabel()}`] : []),
        `• Open Inbox items: ${openInboxCount}`,
        `• Pending reminders: ${pendingReminders}`,
        `• Pending briefing agenda: ${pendingAgenda}`,
        `• Verified actions (7d): ${actions7d}`,
        `• Active useful days (14d): ${activeDays14d}/14`,
        `• ${dropzoneLine}`,
        `• ${backupLine}`,
        `• Last briefing: ${briefingLine}`,
      ].join('\n')
    );
  });

  bot.command('recent', async (ctx) => {
    const chatId = String(ctx.chat?.id || '');
    if (!chatId) return;
    const rows = deps.db.listRecentVerifiedActions(5, chatId);
    if (rows.length === 0) {
      await ctx.reply('No verified actions recorded yet.');
      return;
    }
    const lines = rows.map(
      (row) =>
        `• ${formatLocalDateTime(new Date(row.created_at), deps.timezone)} [${row.tool_name}] ${row.receipt}`
    );
    await sendLongReply(ctx, `🧾 Recent Verified Actions\n${lines.join('\n')}`);
  });

  bot.command('reset', async (ctx) => {
    const chatId = String(ctx.chat?.id || '');
    if (!chatId) return;
    const deleted = deps.db.clearChatHistory(chatId);
    await ctx.reply(`Conversation history cleared (${deleted} stored turns removed).`);
  });

  bot.command('briefing', async (ctx) => {
    const chatId = String(ctx.chat?.id || '');
    if (!chatId) return;
    if (ctx.chat?.type === 'private') {
      deps.db.setPrimaryChatId(chatId);
    }
    await ctx.sendChatAction('typing');
    try {
      await deliverMorningBriefingToChat(chatId);
    } catch (err: any) {
      const safeErr = scrubError(err?.message || String(err));
      console.error('[Briefing] Manual /briefing error:', safeErr);
      await ctx.reply(`Failed to send briefing: ${safeErr}`);
    }
  });

  bot.action(/^briefing_fb:(up|down):(\d+)$/, async (ctx) => {
    const rating = ctx.match[1] as 'up' | 'down';
    const runId = Number(ctx.match[2]);
    const updated = deps.db.setBriefingFeedback(runId, rating);
    await ctx.answerCbQuery(
      updated
        ? rating === 'up'
          ? 'Thanks! Marked useful.'
          : 'Got it — noted for improvement.'
        : 'Briefing run not found.'
    );
  });

  bot.action(/^up:(save|ignore):(\d+)$/, async (ctx) => {
    const parsedCb = parseUserProfileCallbackData(String((ctx.callbackQuery as any)?.data || ''));
    if (!parsedCb) {
      await ctx.answerCbQuery('Invalid action.').catch(() => {});
      return;
    }
    const { decision, pendingId } = parsedCb;
    const rawChatId = ctx.chat?.id ?? (ctx.callbackQuery as any)?.message?.chat?.id;
    const chatId = rawChatId !== undefined && rawChatId !== null ? String(rawChatId) : '';
    if (!chatId) {
      await ctx.answerCbQuery('Unable to verify chat.').catch(() => {});
      return;
    }

    let res;
    try {
      res = commitUserProfileDecision(
        {
          db: deps.db,
          vaultDir: deps.vaultDir,
          now: nowFn(),
        },
        { pendingId, chatId, decision }
      );
    } catch (err: any) {
      console.error(
        `[USER.md] Commit error for pending #${pendingId}:`,
        scrubError(err?.message || String(err))
      );
      await ctx.answerCbQuery('Save failed — nothing was changed.').catch(() => {});
      return;
    }

    if (res.outcome === 'not_found' || res.outcome === 'already_resolved') {
      await ctx.answerCbQuery(res.message).catch(() => {});
      return;
    }

    const toast = decision === 'save' ? 'Saved to USER.md!' : 'Discarded.';
    await ctx.answerCbQuery(toast).catch((err) => {
      console.warn('[USER.md] answerCbQuery warning:', scrubError(err?.message || String(err)));
    });
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await deps.onPendingActionResolved?.(res.row)?.catch(() => {});
    try {
      await sendLongReply(ctx, res.replyText);
    } catch (err: any) {
      console.error(
        `[USER.md] Failed sending commit reply for pending #${pendingId}:`,
        scrubError(err?.message || String(err))
      );
    }
  });

  bot.action(/^dz:(all|inbox|ignore):(\d+)$/, async (ctx) => {
    const parsedCb = parseDropzoneCallbackData(String((ctx.callbackQuery as any)?.data || ''));
    if (!parsedCb) {
      await ctx.answerCbQuery('Invalid action.').catch(() => {});
      return;
    }
    const { decision, pendingId } = parsedCb;
    const rawChatId = ctx.chat?.id ?? (ctx.callbackQuery as any)?.message?.chat?.id;
    const chatId = rawChatId !== undefined && rawChatId !== null ? String(rawChatId) : '';
    if (!chatId) {
      await ctx.answerCbQuery('Unable to verify chat.').catch(() => {});
      return;
    }

    let res;
    try {
      res = commitDropzoneDecision(
        {
          db: deps.db,
          vaultDir: deps.vaultDir,
          timezone: deps.timezone,
          now: nowFn(),
        },
        { pendingId, chatId, decision }
      );
    } catch (err: any) {
      console.error(
        `[Dropzone] Commit error for pending #${pendingId}:`,
        scrubError(err?.message || String(err))
      );
      await ctx.answerCbQuery('Save failed — nothing was changed.').catch(() => {});
      return;
    }

    if (res.outcome === 'not_found' || res.outcome === 'already_resolved') {
      await ctx.answerCbQuery(res.message).catch(() => {});
      return;
    }

    const toast =
      decision === 'all'
        ? 'Saved!'
        : decision === 'inbox'
          ? 'Saved to Inbox!'
          : 'Discarded.';
    await ctx.answerCbQuery(toast).catch((err) => {
      console.warn('[Dropzone] answerCbQuery warning:', scrubError(err?.message || String(err)));
    });
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await deps.onPendingActionResolved?.(res.row)?.catch(() => {});
    try {
      await sendLongReply(ctx, res.replyText);
    } catch (err: any) {
      console.error(
        `[Dropzone] Failed sending commit reply for pending #${pendingId}:`,
        scrubError(err?.message || String(err))
      );
    }
  });

  bot.on('document', async (ctx) => {
    const doc = (ctx.message as any)?.document;
    if (!doc?.file_id) return;
    if (typeof doc.file_size === 'number' && doc.file_size > MAX_DROPZONE_FILE_BYTES) {
      await ctx.reply(
        `File too large (limit ${(MAX_DROPZONE_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB).`
      );
      return;
    }
    const resolved = resolveDropzoneMimeType(doc.mime_type, doc.file_name);
    if (!resolved) {
      await ctx.reply(
        'Unsupported attachment type. Supported: PDF, images (JPG/PNG/WebP/HEIC), audio/voice, and TXT/MD.'
      );
      return;
    }
    try {
      const downloaded = await downloadFile(doc.file_id);
      if (downloaded.data.byteLength > MAX_DROPZONE_FILE_BYTES) {
        await ctx.reply(
          `File too large (limit ${(MAX_DROPZONE_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB).`
        );
        return;
      }
      const caption = typeof (ctx.message as any).caption === 'string'
        ? (ctx.message as any).caption.trim()
        : '';
      const sourceKind = resolved.kind === 'pdf' ? 'pdf' : resolved.kind === 'image' ? 'photo' : resolved.kind === 'audio' ? 'voice' : 'document';
      if (resolved.kind === 'text') {
        const textBody = downloaded.data.toString('utf8').slice(0, 40_000);
        const combined = caption ? `${caption}\n\n${textBody}` : textBody;
        await handleDropzoneIngestion(ctx, {
          sourceKind,
          fileName: doc.file_name,
          text: combined,
        });
        return;
      }
      await handleDropzoneIngestion(ctx, {
        sourceKind,
        fileName: doc.file_name,
        text: caption || undefined,
        media: { mimeType: resolved.mimeType, data: downloaded.data },
      });
    } catch (err: any) {
      console.error(
        '[Dropzone] Document download error:',
        scrubError(err?.message || String(err))
      );
      await ctx.reply('Failed to download attachment. No actions were taken.');
    }
  });

  bot.on('photo', async (ctx) => {
    const photos = (ctx.message as any)?.photo;
    if (!Array.isArray(photos) || photos.length === 0) return;
    const largest = photos[photos.length - 1];
    if (!largest?.file_id) return;
    if (typeof largest.file_size === 'number' && largest.file_size > MAX_DROPZONE_FILE_BYTES) {
      await ctx.reply(
        `Photo too large (limit ${(MAX_DROPZONE_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB).`
      );
      return;
    }
    try {
      const downloaded = await downloadFile(largest.file_id);
      if (downloaded.data.byteLength > MAX_DROPZONE_FILE_BYTES) {
        await ctx.reply(
          `Photo too large (limit ${(MAX_DROPZONE_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB).`
        );
        return;
      }
      const resolved = resolveDropzoneMimeType(undefined, downloaded.filePath) ?? {
        mimeType: 'image/jpeg',
        kind: 'image' as const,
      };
      const caption = typeof (ctx.message as any).caption === 'string'
        ? (ctx.message as any).caption.trim()
        : '';
      await handleDropzoneIngestion(ctx, {
        sourceKind: 'photo',
        text: caption || undefined,
        media: { mimeType: resolved.mimeType, data: downloaded.data },
      });
    } catch (err: any) {
      console.error(
        '[Dropzone] Photo download error:',
        scrubError(err?.message || String(err))
      );
      await ctx.reply('Failed to download photo. No actions were taken.');
    }
  });

  bot.on('voice', async (ctx) => {
    const voice = (ctx.message as any)?.voice;
    if (!voice?.file_id) return;
    if (typeof voice.file_size === 'number' && voice.file_size > MAX_DROPZONE_FILE_BYTES) {
      await ctx.reply(
        `Voice note too large (limit ${(MAX_DROPZONE_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB).`
      );
      return;
    }
    try {
      const downloaded = await downloadFile(voice.file_id);
      if (downloaded.data.byteLength > MAX_DROPZONE_FILE_BYTES) {
        await ctx.reply(
          `Voice note too large (limit ${(MAX_DROPZONE_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB).`
        );
        return;
      }
      const resolved = resolveDropzoneMimeType(voice.mime_type || 'audio/ogg', downloaded.filePath) ?? {
        mimeType: 'audio/ogg',
        kind: 'audio' as const,
      };
      const caption = typeof (ctx.message as any).caption === 'string'
        ? (ctx.message as any).caption.trim()
        : '';
      await handleDropzoneIngestion(ctx, {
        sourceKind: 'voice',
        text: caption || undefined,
        media: { mimeType: resolved.mimeType, data: downloaded.data },
      });
    } catch (err: any) {
      console.error(
        '[Dropzone] Voice download error:',
        scrubError(err?.message || String(err))
      );
      await ctx.reply('Failed to download voice note. No actions were taken.');
    }
  });

  bot.on('audio', async (ctx) => {
    const audio = (ctx.message as any)?.audio;
    if (!audio?.file_id) return;
    if (typeof audio.file_size === 'number' && audio.file_size > MAX_DROPZONE_FILE_BYTES) {
      await ctx.reply(
        `Audio file too large (limit ${(MAX_DROPZONE_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB).`
      );
      return;
    }
    const resolved = resolveDropzoneMimeType(audio.mime_type, audio.file_name);
    if (!resolved || resolved.kind !== 'audio') {
      await ctx.reply('Unsupported audio format. Supported: OGG, MP3, M4A, WAV, WebM, AAC.');
      return;
    }
    try {
      const downloaded = await downloadFile(audio.file_id);
      if (downloaded.data.byteLength > MAX_DROPZONE_FILE_BYTES) {
        await ctx.reply(
          `Audio file too large (limit ${(MAX_DROPZONE_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB).`
        );
        return;
      }
      const caption = typeof (ctx.message as any).caption === 'string'
        ? (ctx.message as any).caption.trim()
        : '';
      await handleDropzoneIngestion(ctx, {
        sourceKind: 'voice',
        fileName: audio.file_name,
        text: caption || undefined,
        media: { mimeType: resolved.mimeType, data: downloaded.data },
      });
    } catch (err: any) {
      console.error(
        '[Dropzone] Audio download error:',
        scrubError(err?.message || String(err))
      );
      await ctx.reply('Failed to download audio file. No actions were taken.');
    }
  });

  bot.on('text', async (ctx) => {
    const userText = ctx.message.text.trim();
    if (!userText) return;

    if (isForwardedTelegramMessage(ctx.message as any)) {
      await handleDropzoneIngestion(ctx, {
        sourceKind: 'forward',
        text: userText,
      });
      return;
    }

    if (userText.startsWith('/')) return;

    const chatId = String(ctx.chat?.id || '');
    if (!chatId) return;
    if (ctx.chat?.type === 'private') {
      deps.db.setPrimaryChatId(chatId);
    }

    try {
      console.log(`\n--- NEW MESSAGE (chat ${chatId}): ${userText} ---`);
      await ctx.sendChatAction('typing');

      const result = await runAgentTurn(
        {
          vaultDir: deps.vaultDir,
          timezone: deps.timezone,
          db: deps.db,
          llm: deps.llm,
          tools: deps.tools,
          calendarMode: getCalendarModeHint(deps.calendarProvider),
          now: nowFn(),
        },
        chatId,
        userText
      );

      await sendLongReply(ctx, result.replyText);
      const undeliveredProposals = deps.db.listUndeliveredPendingActions(chatId, 'user_profile');
      for (const row of undeliveredProposals) {
        await deliverUserProfileProposalToChat(row).catch((err) => {
          console.error(
            `[USER.md] Failed delivering proposal #${row.id}:`,
            scrubError(err?.message || String(err))
          );
        });
      }
      console.log(
        `--- COMPLETE (model=${result.modelUsed}, hops=${result.hopCount}, receipts=${result.receipts.length}) ---`
      );
    } catch (err: any) {
      const safeErr = scrubError(err?.message || String(err));
      console.error('Agent Turn Error:', safeErr);
      await ctx.reply(
        `I hit an error while reaching the AI models (${safeErr || 'unknown error'}). No unverified actions were taken.`
      );
    }
  });

  return {
    bot,
    deliverMorningBriefingToChat,
    deliverUserProfileProposalToChat,
    deliverDropzoneProposalToChat,
    syncResolvedPendingActionOnTelegram,
  };
}
