import { Context, Markup, Telegraf } from 'telegraf';
import { formatBackupStatusLine, readBackupStatus, runMorningBriefing } from './briefing';
import type { KairosDb } from './db';
import type { LlmClient } from './llm';
import type { CalendarProvider } from './providers/calendar';
import { runAgentTurn, type CalendarModeHint } from './runtime';
import { isAuthorizedTelegramUser } from './security';
import { formatLocalDateTime, type ToolRegistry } from './tools';
import { readOpenInboxItems } from './tools/vaultTools';

export interface TelegramApiCall {
  method: string;
  payload: Record<string, any>;
}

export type TelegramCallApiFn = (
  method: string,
  payload: Record<string, any>
) => Promise<any>;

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
  startedAtMs?: number;
  nowFn?: () => Date;
  callApiOverride?: TelegramCallApiFn;
}

export interface KairosBotHandle {
  bot: Telegraf;
  deliverMorningBriefingToChat: (targetChatId: string) => Promise<void>;
}

export function splitTelegramMessage(text: string, maxLen: number = 4000): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let splitAt = remaining.lastIndexOf('\n', maxLen);
    if (splitAt < maxLen / 2) splitAt = maxLen;
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

async function sendLongReply(ctx: any, text: string, extra?: any): Promise<any> {
  const chunks = splitTelegramMessage(text);
  let lastMsg: any;
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    lastMsg = await ctx.reply(chunks[i], isLast ? extra : undefined);
  }
  return lastMsg;
}

function getCalendarModeHint(provider: CalendarProvider): CalendarModeHint {
  if (!provider.enabled) return 'disabled';
  return provider.readOnly ? 'readonly' : 'readwrite';
}

export function createKairosBot(deps: CreateKairosBotDeps): KairosBotHandle {
  const token = deps.botToken || '000000000:TEST_OFFLINE_TOKEN';
  const startedAtMs = deps.startedAtMs ?? Date.now();
  const nowFn = deps.nowFn ?? (() => new Date());
  const calendarMode = getCalendarModeHint(deps.calendarProvider);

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
    });

    const keyboard = Markup.inlineKeyboard([
      Markup.button.callback('👍 Useful', `briefing_fb:up:${result.runId}`),
      Markup.button.callback('👎 Needs work', `briefing_fb:down:${result.runId}`),
    ]);

    const chunks = splitTelegramMessage(result.text);
    let lastMsg: any;
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      lastMsg = await bot.telegram.sendMessage(targetChatId, chunks[i], isLast ? keyboard : undefined);
    }
    if (lastMsg?.message_id) {
      deps.db.setBriefingTelegramMessageId(result.runId, lastMsg.message_id);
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
    const lastRun = deps.db.getLastBriefingRun();
    const briefingLine = lastRun
      ? `${lastRun.run_date} — ${lastRun.status} (${lastRun.model_used || 'n/a'}${lastRun.feedback ? `, rated ${lastRun.feedback}` : ''})`
      : 'No briefing runs recorded yet';

    await ctx.reply(
      [
        '🛠 Kairos Status',
        `• Uptime: ${uptimeHours}h`,
        `• Models: ${deps.modelChainLabel}`,
        `• Calendar (${calStatus.backend}): ${deps.calendarProvider.formatStatusLine(calStatus)}`,
        `• Open Inbox items: ${openInboxCount}`,
        `• Pending reminders: ${pendingReminders}`,
        `• Pending briefing agenda: ${pendingAgenda}`,
        `• Verified actions (7d): ${actions7d}`,
        `• Active useful days (14d): ${activeDays14d}/14`,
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
      console.error('[Briefing] Manual /briefing error:', err);
      await ctx.reply(`Failed to send briefing: ${err?.message || String(err)}`);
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

  bot.on('text', async (ctx) => {
    const userText = ctx.message.text.trim();
    if (!userText || userText.startsWith('/')) return;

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
          calendarMode,
          now: nowFn(),
        },
        chatId,
        userText
      );

      await sendLongReply(ctx, result.replyText);
      console.log(
        `--- COMPLETE (model=${result.modelUsed}, hops=${result.hopCount}, receipts=${result.receipts.length}) ---`
      );
    } catch (err: any) {
      console.error('Agent Turn Error:', err);
      await ctx.reply(
        `I hit an error while reaching the AI models (${err?.message || 'unknown error'}). No unverified actions were taken.`
      );
    }
  });

  return { bot, deliverMorningBriefingToChat };
}
