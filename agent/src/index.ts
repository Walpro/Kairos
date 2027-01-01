import * as cron from 'node-cron';
import { isMcpTokenConfigured } from './mcp';
import { createKairosApp, type KairosAppHandle } from './runtimeSupervisor';

let app: KairosAppHandle | undefined;
try {
  app = createKairosApp({
    baseEnv: process.env,
    onFatalLaunchError: (err) => {
      console.error('Fatal Telegraf launch error:', app?.supervisor.scrubError(err) || err);
      process.exit(1);
    },
  });
} catch (err: any) {
  console.error(err?.message || String(err));
  process.exit(1);
}

const config = app.supervisor.getConfig();
for (const skipped of config.skippedLlmChain) {
  console.warn(
    `[LLM] Skipping ${skipped.entry.id} (${skipped.entry.toolProfile}): ${skipped.reason}.`
  );
}
if (config.telegramBotToken) {
  if (config.allowedTelegramUserIds.size === 0) {
    console.warn(
      '⚠️ WARNING: ALLOWED_TELEGRAM_USER_IDS is empty. Failing closed — ALL Telegram messages will be rejected until configured.'
    );
  } else {
    console.log(
      `Auth allowlist active: ${config.allowedTelegramUserIds.size} authorized user ID(s).`
    );
  }
} else {
  console.log('Telegram channel disabled (TELEGRAM_BOT_TOKEN unset). Running headless/MCP mode.');
}

const cal = app.supervisor.calendarProxy;
console.log(`Calendar backend: ${cal.backend} (enabled=${cal.enabled}, readOnly=${cal.readOnly})`);

if (config.calendarBackend === 'caldav' && config.caldav.misconfiguredReason) {
  console.warn(
    `[CalDAV] Misconfigured and disabled: ${app.supervisor.scrubError(config.caldav.misconfiguredReason)}`
  );
}
if (config.imap.misconfiguredReason) {
  console.warn(
    `[IMAP] Misconfigured and disabled: ${app.supervisor.scrubError(config.imap.misconfiguredReason)}`
  );
}
if (config.eveningCheckinInvalidReason) {
  console.warn(`[Check-In] ${app.supervisor.scrubError(config.eveningCheckinInvalidReason)}`);
}

const mcpEnabled = isMcpTokenConfigured(config.mcpAuthToken);
const settingsWritability = app.settingsStore.getWritabilityStatus();
console.log(
  `Runtime settings store: ${settingsWritability.writable ? `writable (key=${settingsWritability.source})` : `read-only (${settingsWritability.reason})`}`
);

// Morning Briefing Cron (07:00 local time)
const briefingTask = cron.schedule(
  '0 7 * * *',
  async () => {
    console.log('Triggering 07:00 Morning Briefing...');
    await app.runBriefingTick();
  },
  { timezone: config.timezone }
);

// Reminder & Evening Check-In Cron (every minute — marks sent ONLY after channel delivery succeeds)
const reminderTask = cron.schedule('* * * * *', async () => {
  await app.runReminderTick();
  await app.runEveningCheckinTick();
});

app
  .start()
  .then(() => {
    console.log(`Health check server listening on 127.0.0.1:${app.getHealthPort()}`);
    console.log(
      `Control Panel & Personal MCP server listening on ${config.mcpBindHost}:${app.getMcpPort()} (/, /mcp; auth=${mcpEnabled ? 'enabled' : 'fail-closed-disabled'})`
    );
    if (config.imap.enabled) {
      console.log(
        `IMAP read-only dropbox poller started (host=${config.imap.host}, port=${config.imap.port}, tls=${config.imap.tls}, mailbox=${config.imap.mailbox}, interval=${config.imap.pollIntervalSeconds}s).`
      );
    }
    console.log(
      `Kairos v2 agent running (models=${config.modelChainLabel}, calendar=${cal.backend}, imap=${config.imap.enabled ? 'on' : 'off'}, mcp=${mcpEnabled ? 'on' : 'off'}, checkin=${config.eveningCheckinTime ?? 'off'}, channels=[${app.deliveryRouter.formatStatusLine()}], tz=${config.timezone}).`
    );
  })
  .catch((err) => {
    console.error('Fatal Kairos startup error:', app.supervisor.scrubError(err));
    process.exit(1);
  });

let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down on ${signal}...`);
  briefingTask.stop();
  reminderTask.stop();
  app.stop(signal).catch((err) => {
    console.error('Error during shutdown:', app.supervisor.scrubError(err));
  });
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
