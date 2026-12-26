import * as fs from 'fs';
import * as http from 'http';
import * as cron from 'node-cron';
import { createKairosBot } from './bot';
import { loadConfig } from './config';
import { KairosDb, type PendingActionRow } from './db';
import { ImapDropzonePoller, scrubImapSecrets } from './imap';
import { createMultiModelLlmClient } from './llm';
import { createKairosMcpServer, isMcpTokenConfigured } from './mcp';
import { createCalendarProvider } from './providers/calendar';
import { ToolRegistry } from './tools';
import { createCalendarTools } from './tools/calendarTools';
import { createStateTools } from './tools/stateTools';
import { createVaultTools, ensureInboxExists } from './tools/vaultTools';
import { createWebTools } from './tools/webTools';

const config = loadConfig();
for (const skipped of config.skippedLlmChain) {
  console.warn(
    `[LLM] Skipping ${skipped.entry.id} (${skipped.entry.toolProfile}): ${skipped.reason}.`
  );
}
if (!config.telegramBotToken || config.llmChain.length === 0) {
  console.error(
    'Missing required TELEGRAM_BOT_TOKEN or runnable LLM_CHAIN model (configure GEMINI_API_KEY, OPENAI_API_KEY, or ollama:<model>).'
  );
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

const llm = createMultiModelLlmClient({
  chain: config.llmChain,
  geminiApiKey: config.geminiApiKey,
  openaiBaseUrl: config.openaiBaseUrl,
  openaiApiKey: config.openaiApiKey,
  ollamaBaseUrl: config.ollamaBaseUrl,
  ollamaApiKey: config.ollamaApiKey,
});

const calendarProvider = createCalendarProvider(config.calendarBackend, process.env, {
  urls: config.icsUrls,
  timezone: config.timezone,
});
console.log(`Calendar backend: ${calendarProvider.backend} (enabled=${calendarProvider.enabled}, readOnly=${calendarProvider.readOnly})`);

const tools = new ToolRegistry();
tools.registerAll([
  ...createVaultTools(config.vaultDir, { db }),
  ...createStateTools(db),
  ...createCalendarTools(calendarProvider),
  ...createWebTools(config.braveSearchApiKey),
]);

const mcpEnabled = isMcpTokenConfigured(config.mcpAuthToken);
const mcpStatusLabel = mcpEnabled
  ? `✅ enabled (port ${config.mcpPort}, localhost/Tailscale)`
  : '⏸ disabled (set MCP_AUTH_TOKEN >= 16 chars in .env)';

const modelChainLabel = config.modelChainLabel;
let deliverUserProfileProposalFn: ((row: PendingActionRow) => Promise<void>) | undefined;
let deliverDropzoneProposalFn:
  | ((row: PendingActionRow, fallbackNotice?: string) => Promise<void>)
  | undefined;

if (config.calendarBackend === 'caldav' && config.caldav.misconfiguredReason) {
  console.warn(`[CalDAV] Misconfigured and disabled: ${config.caldav.misconfiguredReason}`);
}
if (config.imap.misconfiguredReason) {
  console.warn(
    `[IMAP] Misconfigured and disabled: ${scrubImapSecrets(config.imap.misconfiguredReason, [config.imap.password])}`
  );
}

const imapPoller = new ImapDropzonePoller({
  config: config.imap,
  db,
  llm,
  vaultDir: config.vaultDir,
  timezone: config.timezone,
  onCardReady: async (row, fallbackNotice) => {
    if (deliverDropzoneProposalFn) {
      await deliverDropzoneProposalFn(row, fallbackNotice);
    }
  },
});

const {
  bot,
  deliverMorningBriefingToChat,
  deliverUserProfileProposalToChat,
  deliverDropzoneProposalToChat,
} = createKairosBot({
  botToken: config.telegramBotToken,
  allowedTelegramUserIds: config.allowedTelegramUserIds,
  vaultDir: config.vaultDir,
  timezone: config.timezone,
  db,
  llm,
  tools,
  calendarProvider,
  modelChainLabel,
  mcpStatusLabel,
  getImapStatusLabel: () => imapPoller.getStatusLine(),
});
deliverUserProfileProposalFn = deliverUserProfileProposalToChat;
deliverDropzoneProposalFn = deliverDropzoneProposalToChat;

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

// Local-only Health Check Server (does NOT call external APIs)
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

const mcpServer = createKairosMcpServer({
  authToken: config.mcpAuthToken,
  vaultDir: config.vaultDir,
  timezone: config.timezone,
  db,
  calendarProvider,
  onUserProfileProposalCreated: async (row) => {
    if (deliverUserProfileProposalFn) {
      await deliverUserProfileProposalFn(row);
    }
  },
});
mcpServer.listen(config.mcpPort, config.mcpBindHost, () => {
  console.log(
    `Personal MCP server listening on ${config.mcpBindHost}:${config.mcpPort}/mcp (auth=${mcpEnabled ? 'enabled' : 'fail-closed-disabled'})`
  );
});

bot.launch().catch((err) => {
  console.error('Fatal Telegraf launch error:', err);
  process.exit(1);
});
if (config.imap.enabled) {
  imapPoller.start();
  console.log(
    `IMAP read-only dropbox poller started (host=${config.imap.host}, port=${config.imap.port}, tls=${config.imap.tls}, mailbox=${config.imap.mailbox}, interval=${config.imap.pollIntervalSeconds}s).`
  );
}
console.log(
  `Kairos v2 agent running (models=${config.modelChainLabel}, calendar=${calendarProvider.backend}, imap=${config.imap.enabled ? 'on' : 'off'}, mcp=${mcpEnabled ? 'on' : 'off'}, tz=${config.timezone}).`
);

const shutdown = (signal: string) => {
  console.log(`Shutting down on ${signal}...`);
  imapPoller.stop();
  bot.stop(signal);
  healthServer.close();
  mcpServer.close();
  db.close();
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
