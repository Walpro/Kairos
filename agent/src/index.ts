import * as fs from 'fs';
import * as http from 'http';
import * as cron from 'node-cron';
import { createKairosBot, scrubBotToken } from './bot';
import { loadConfig } from './config';
import { KairosDb, type PendingActionRow } from './db';
import { ImapDropzonePoller, scrubImapSecrets } from './imap';
import { createMultiModelLlmClient, scrubLlmSecrets } from './llm';
import { createKairosMcpServer, isMcpTokenConfigured } from './mcp';
import { createCalendarProvider } from './providers/calendar';
import { ToolRegistry } from './tools';
import { createCalendarTools } from './tools/calendarTools';
import { createStateTools } from './tools/stateTools';
import { createVaultTools, ensureInboxExists } from './tools/vaultTools';
import { createWebTools } from './tools/webTools';

const config = loadConfig();
const runtimeSecrets: Array<string | undefined> = [
  config.geminiApiKey,
  config.openaiApiKey,
  config.ollamaApiKey,
  config.imap.password,
  config.caldav.password,
  config.mcpAuthToken,
  config.braveSearchApiKey,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REFRESH_TOKEN,
];
const scrubRuntimeError = (err: unknown): string =>
  scrubLlmSecrets(scrubBotToken((err as any)?.message || String(err), config.telegramBotToken), runtimeSecrets);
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
  console.warn(`[CalDAV] Misconfigured and disabled: ${scrubRuntimeError(config.caldav.misconfiguredReason)}`);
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
  scrubSecrets: runtimeSecrets,
});
deliverUserProfileProposalFn = deliverUserProfileProposalToChat;
deliverDropzoneProposalFn = deliverDropzoneProposalToChat;

let shuttingDown = false;
let serversClosed = false;
let inFlightCronOps = 0;
let dbClosed = false;
let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
const closeDbOnce = () => {
  if (dbClosed) return;
  dbClosed = true;
  if (fallbackTimer) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  try {
    db.close();
  } catch {
    // Ignore close errors during shutdown
  }
};
const maybeCloseDbAfterDrain = () => {
  if (shuttingDown && serversClosed && inFlightCronOps === 0) {
    closeDbOnce();
  }
};

// Morning Briefing Cron (07:00 local time)
const briefingTask = cron.schedule(
  '0 7 * * *',
  async () => {
    if (shuttingDown) return;
    inFlightCronOps++;
    try {
      console.log('Triggering 07:00 Morning Briefing...');
      const chatId = db.getPrimaryChatId();
      if (!chatId) {
        console.log('No authorized primary chat ID recorded yet, skipping briefing.');
        return;
      }
      await deliverMorningBriefingToChat(chatId);
    } catch (err) {
      console.error('Morning Briefing Cron Error:', scrubRuntimeError(err));
    } finally {
      inFlightCronOps--;
      maybeCloseDbAfterDrain();
    }
  },
  { timezone: config.timezone }
);

// Reminder Cron (every minute — marks sent ONLY after Telegram delivery succeeds)
const reminderTask = cron.schedule('* * * * *', async () => {
  if (shuttingDown) return;
  inFlightCronOps++;
  try {
    const due = db.getDueReminders(Date.now());
    for (const reminder of due) {
      try {
        await bot.telegram.sendMessage(reminder.chat_id, `🔔 Reminder\n\n${reminder.message}`);
        db.markReminderSent(reminder.id, Date.now());
      } catch (sendErr) {
        console.error(
          `Failed to send reminder #${reminder.id} (will retry next minute):`,
          scrubRuntimeError(sendErr)
        );
      }
    }
  } catch (err) {
    console.error('Reminder Cron Error:', scrubRuntimeError(err));
  } finally {
    inFlightCronOps--;
    maybeCloseDbAfterDrain();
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
  console.error('Fatal Telegraf launch error:', scrubRuntimeError(err));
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
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down on ${signal}...`);
  briefingTask.stop();
  reminderTask.stop();
  imapPoller.stop();
  try {
    bot.stop(signal);
  } catch {
    // Ignore if bot.stop is called before bot.launch finishes initializing polling
  }

  let remainingServers = 2;
  const onServerClosed = () => {
    remainingServers--;
    if (remainingServers <= 0) {
      serversClosed = true;
      maybeCloseDbAfterDrain();
    }
  };
  fallbackTimer = setTimeout(closeDbOnce, 1500);
  fallbackTimer.unref();

  try {
    healthServer.close(onServerClosed);
  } catch {
    onServerClosed();
  }
  try {
    mcpServer.close(onServerClosed);
  } catch {
    onServerClosed();
  }
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
