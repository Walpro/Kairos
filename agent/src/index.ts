import * as http from 'http';
import * as fs from 'fs';
import * as cron from 'node-cron';
import { Markup, Telegraf } from 'telegraf';
import { formatBackupStatusLine, readBackupStatus, runMorningBriefing } from './briefing';
import { loadConfig } from './config';
import { KairosDb } from './db';
import { formatCalendarAuthStatus, verifyGoogleCalendarAuth } from './google';
import { createGeminiLlmClient } from './llm';
import { runAgentTurn } from './runtime';
import { isAuthorizedTelegramUser } from './security';
import { ToolRegistry } from './tools';
import { createCalendarTools } from './tools/calendarTools';
import { createStateTools } from './tools/stateTools';
import { createVaultTools, ensureInboxExists, readOpenInboxItems } from './tools/vaultTools';
import { createWebTools } from './tools/webTools';

const config = loadConfig();
if (!config.telegramBotToken || !config.geminiApiKey) {
  console.error('Missing required TELEGRAM_BOT_TOKEN or GEMINI_API_KEY in environment.');
  process.exit(1);
}

if (config.allowedTelegramUserIds.size === 0) {
  console.warn(
    '⚠️ WARNING: ALLOWED_TELEGRAM_USER_IDS is empty. Failing closed — ALL Telegram messages will be rejected until configured.'
  );
} else {
  console.log(
    `Auth allowlist active: ${config.allowedTelegramUserIds.size} authorized user ID(s).`
  );
}

ensureInboxExists(config.vaultDir);

const db = new KairosDb(config.stateDbPath);
const seededChatId = db.seedPrimaryChatIdFromVault(config.vaultDir, config.allowedTelegramUserIds);
const migratedCount = db.migrateLegacyRemindersJson(config.vaultDir, seededChatId);
if (migratedCount > 0) {
  console.log(`Migrated ${migratedCount} legacy reminder(s) from reminders.json into SQLite.`);
}

const llm = createGeminiLlmClient({
  apiKey: config.geminiApiKey,
  primaryModel: config.primaryModel,
  fallbackModels: config.fallbackModels,
});

const tools = new ToolRegistry();
tools.registerAll([
  ...createVaultTools(config.vaultDir),
  ...createStateTools(db),
  ...createCalendarTools(),
  ...createWebTools(config.braveSearchApiKey),
]);

const bot = new Telegraf(config.telegramBotToken);
const startedAtMs = Date.now();

function splitTelegramMessage(text: string, maxLen: number = 4000): string[] {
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

async function deliverMorningBriefingToChat(targetChatId: string): Promise<void> {
  const result = await runMorningBriefing({
    vaultDir: config.vaultDir,
    timezone: config.timezone,
    db,
    llm,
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
    db.setBriefingTelegramMessageId(result.runId, lastMsg.message_id);
  }
}

// FIRST middleware: fail-closed Telegram user allowlist
bot.use(async (ctx, next) => {
  const userId = ctx.from?.id;
  if (!isAuthorizedTelegramUser(userId, config.allowedTelegramUserIds)) {
    console.warn(`[Security] Blocked unauthorized Telegram update from user ID: ${String(userId ?? 'unknown')}`);
    return;
  }
  return next();
});

bot.start(async (ctx) => {
  if (ctx.chat?.id) db.setPrimaryChatId(String(ctx.chat.id));
  await ctx.reply(
    'Kairos is online.\n\nCommands:\n• /briefing — Send today\'s morning briefing now\n• /status — System health & queue counts\n• /reset — Clear conversation memory\n• /help — Show this help'
  );
});

bot.help(async (ctx) => {
  await ctx.reply(
    'Kairos Commands:\n• /briefing — Generate Morning Briefing on demand\n• /status — Check health, backups, reminders & Inbox\n• /reset — Clear recent chat history\n\nEvery write action appends a "✅ Verified Actions:" receipt footer.'
  );
});

bot.command('status', async (ctx) => {
  await ctx.sendChatAction('typing');
  const uptimeHours = ((Date.now() - startedAtMs) / 3_600_000).toFixed(1);
  const openInboxCount = readOpenInboxItems(config.vaultDir).length;
  const pendingReminders = db.listPendingReminders().length;
  const pendingAgenda = db.listAllPendingBriefingAgenda().length;
  const backupLine = formatBackupStatusLine(readBackupStatus(config.vaultDir));
  const calAuth = await verifyGoogleCalendarAuth();
  const lastRun = db.getLastBriefingRun();
  const briefingLine = lastRun
    ? `${lastRun.run_date} — ${lastRun.status} (${lastRun.model_used || 'n/a'}${lastRun.feedback ? `, rated ${lastRun.feedback}` : ''})`
    : 'No briefing runs recorded yet';

  await ctx.reply(
    [
      '🛠 Kairos Status',
      `• Uptime: ${uptimeHours}h`,
      `• Models: ${config.primaryModel} → ${config.fallbackModels.join(' → ') || '(none)'}`,
      `• Calendar OAuth: ${formatCalendarAuthStatus(calAuth)}`,
      `• Open Inbox items: ${openInboxCount}`,
      `• Pending reminders: ${pendingReminders}`,
      `• Pending briefing agenda: ${pendingAgenda}`,
      `• ${backupLine}`,
      `• Last briefing: ${briefingLine}`,
    ].join('\n')
  );
});

bot.command('reset', async (ctx) => {
  const chatId = String(ctx.chat?.id || '');
  if (!chatId) return;
  const deleted = db.clearChatHistory(chatId);
  await ctx.reply(`Conversation history cleared (${deleted} stored turns removed).`);
});

bot.command('briefing', async (ctx) => {
  const chatId = String(ctx.chat?.id || '');
  if (!chatId) return;
  db.setPrimaryChatId(chatId);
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
  const updated = db.setBriefingFeedback(runId, rating);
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
  db.setPrimaryChatId(chatId);

  try {
    console.log(`\n--- NEW MESSAGE (chat ${chatId}): ${userText} ---`);
    await ctx.sendChatAction('typing');

    const result = await runAgentTurn(
      {
        vaultDir: config.vaultDir,
        timezone: config.timezone,
        db,
        llm,
        tools,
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

// Morning Briefing Cron (07:00 local time)
cron.schedule(
  '0 7 * * *',
  async () => {
    console.log('Triggering 07:00 Morning Briefing...');
    const chatId = db.getPrimaryChatId();
    if (!chatId) {
      console.log('No authorized primary chat ID recorded yet, skipping briefing.');
      return;
    }
    try {
      await deliverMorningBriefingToChat(chatId);
    } catch (err) {
      console.error('Morning Briefing Cron Error:', err);
    }
  },
  { timezone: config.timezone }
);

// Reminder Cron (every minute — marks sent ONLY after Telegram delivery succeeds)
cron.schedule('* * * * *', async () => {
  try {
    const due = db.getDueReminders(Date.now());
    for (const reminder of due) {
      try {
        await bot.telegram.sendMessage(reminder.chat_id, `🔔 Reminder\n\n${reminder.message}`);
        db.markReminderSent(reminder.id, Date.now());
      } catch (sendErr) {
        console.error(`Failed to send reminder #${reminder.id} (will retry next minute):`, sendErr);
      }
    }
  } catch (err) {
    console.error('Reminder Cron Error:', err);
  }
});

// Local-only Health Check Server (does NOT call external Google APIs)
const healthServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    try {
      const dbOk = db.ping();
      const vaultOk = fs.existsSync(config.vaultDir);
      if (dbOk && vaultOk) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', db: 'ok', vault: 'ok' }));
        return;
      }
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', db: dbOk ? 'ok' : 'fail', vault: vaultOk ? 'ok' : 'fail' }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', message: err?.message || String(err) }));
    }
    return;
  }
  res.writeHead(404);
  res.end();
});

healthServer.listen(config.healthPort, '127.0.0.1', () => {
  console.log(`Health check server listening on 127.0.0.1:${config.healthPort}`);
});

bot.launch().catch((err) => {
  console.error('Fatal Telegraf launch error:', err);
  process.exit(1);
});
console.log(`Kairos v2 agent running (model=${config.primaryModel}, tz=${config.timezone}).`);

const shutdown = (signal: string) => {
  console.log(`Shutting down on ${signal}...`);
  bot.stop(signal);
  healthServer.close();
  db.close();
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
