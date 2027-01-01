import { TELEGRAM_COMMAND_MENU, type KairosBotHandle } from './bot';
import type { PendingActionRow, ReminderRow } from './db';

export const LOCAL_FALLBACK_CHAT_ID = 'local';

export interface ChannelStatusSummary {
  id: string;
  enabled: boolean;
  detail: string;
}

export interface DeliveryChannel {
  readonly id: string;
  readonly enabled: boolean;
  getStatus(): ChannelStatusSummary;
  start?(): Promise<void> | void;
  stop?(signal?: string): Promise<void> | void;
  deliverMorningBriefing?(targetChatId: string): Promise<boolean>;
  deliverEveningCheckin?(targetChatId: string): Promise<boolean>;
  deliverUserProfileProposal?(row: PendingActionRow): Promise<boolean>;
  deliverDropzoneProposal?(row: PendingActionRow, fallbackNotice?: string): Promise<boolean>;
  deliverReminder?(reminder: ReminderRow): Promise<boolean>;
  onPendingActionResolved?(row: PendingActionRow): Promise<void>;
}

export interface DeliveryRouterDeps {
  channels?: DeliveryChannel[];
  runHeadlessBriefing?: () => Promise<void>;
  runHeadlessEveningCheckin?: () => Promise<void>;
  scrubErrorFn?: (err: unknown) => string;
  warnFn?: (msg: string) => void;
}

export class DeliveryRouter {
  private readonly channels: DeliveryChannel[] = [];
  private readonly runHeadlessBriefing?: () => Promise<void>;
  private readonly runHeadlessEveningCheckin?: () => Promise<void>;
  private readonly scrubErrorFn: (err: unknown) => string;
  private readonly warnFn: (msg: string) => void;

  constructor(deps: DeliveryRouterDeps = {}) {
    this.runHeadlessBriefing = deps.runHeadlessBriefing;
    this.runHeadlessEveningCheckin = deps.runHeadlessEveningCheckin;
    this.scrubErrorFn =
      deps.scrubErrorFn ?? ((err) => (err instanceof Error ? err.message : String(err)));
    this.warnFn = deps.warnFn ?? ((msg) => console.warn(msg));
    for (const ch of deps.channels ?? []) {
      this.registerChannel(ch);
    }
  }

  registerChannel(channel: DeliveryChannel): void {
    const idx = this.channels.findIndex((c) => c.id === channel.id);
    if (idx >= 0) {
      this.channels[idx] = channel;
    } else {
      this.channels.push(channel);
    }
  }

  getChannelStatuses(): ChannelStatusSummary[] {
    return this.channels.map((ch) => ch.getStatus());
  }

  formatStatusLine(): string {
    if (this.channels.length === 0) return 'none';
    return this.getChannelStatuses()
      .map((s) => `${s.id}: ${s.enabled ? 'on' : 'off'}`)
      .join(', ');
  }

  isChannelEnabled(id: string): boolean {
    const found = this.channels.find((c) => c.id === id);
    return Boolean(found?.enabled);
  }

  hasEnabledPushChannel(): boolean {
    return this.channels.some((ch) => ch.enabled);
  }

  async startAll(): Promise<void> {
    for (const ch of this.channels) {
      if (!ch.enabled || !ch.start) continue;
      await ch.start();
    }
  }

  async stopAll(signal?: string): Promise<void> {
    for (const ch of this.channels) {
      if (!ch.enabled || !ch.stop) continue;
      try {
        await ch.stop(signal);
      } catch (err) {
        this.warnFn(`[Delivery] Error stopping channel "${ch.id}": ${this.scrubErrorFn(err)}`);
      }
    }
  }

  async deliverMorningBriefing(
    targetChatId?: string | null
  ): Promise<{ deliveredCount: number; persistedHeadless: boolean }> {
    const briefingChannels = this.channels.filter(
      (ch) => ch.enabled && typeof ch.deliverMorningBriefing === 'function'
    );
    if (briefingChannels.length === 0) {
      if (this.runHeadlessBriefing) {
        await this.runHeadlessBriefing();
        return { deliveredCount: 0, persistedHeadless: true };
      }
      return { deliveredCount: 0, persistedHeadless: false };
    }

    const cleanChatId = typeof targetChatId === 'string' ? targetChatId.trim() : '';
    if (!cleanChatId) {
      return { deliveredCount: 0, persistedHeadless: false };
    }

    let deliveredCount = 0;
    for (const ch of briefingChannels) {
      try {
        const sent = await ch.deliverMorningBriefing!(cleanChatId);
        if (sent) deliveredCount++;
      } catch (err) {
        this.warnFn(
          `[Delivery] Morning briefing failed on "${ch.id}": ${this.scrubErrorFn(err)}`
        );
      }
    }
    return { deliveredCount, persistedHeadless: false };
  }

  async deliverEveningCheckin(
    targetChatId?: string | null
  ): Promise<{ deliveredCount: number; persistedHeadless: boolean }> {
    const checkinChannels = this.channels.filter(
      (ch) => ch.enabled && typeof ch.deliverEveningCheckin === 'function'
    );
    if (checkinChannels.length === 0) {
      if (this.runHeadlessEveningCheckin) {
        await this.runHeadlessEveningCheckin();
        return { deliveredCount: 0, persistedHeadless: true };
      }
      return { deliveredCount: 0, persistedHeadless: false };
    }

    const cleanChatId = typeof targetChatId === 'string' ? targetChatId.trim() : '';
    if (!cleanChatId) {
      return { deliveredCount: 0, persistedHeadless: false };
    }

    let deliveredCount = 0;
    for (const ch of checkinChannels) {
      try {
        const sent = await ch.deliverEveningCheckin!(cleanChatId);
        if (sent) deliveredCount++;
      } catch (err) {
        this.warnFn(
          `[Delivery] Evening check-in failed on "${ch.id}": ${this.scrubErrorFn(err)}`
        );
      }
    }
    return { deliveredCount, persistedHeadless: false };
  }

  async deliverUserProfileProposal(
    row: PendingActionRow
  ): Promise<{ deliveredCount: number; queuedForPull: boolean }> {
    let deliveredCount = 0;
    for (const ch of this.channels) {
      if (!ch.enabled || !ch.deliverUserProfileProposal) continue;
      try {
        const sent = await ch.deliverUserProfileProposal(row);
        if (sent) deliveredCount++;
      } catch (err) {
        this.warnFn(
          `[Delivery] USER.md proposal #${row.id} failed on "${ch.id}": ${this.scrubErrorFn(err)}`
        );
      }
    }
    return { deliveredCount, queuedForPull: deliveredCount === 0 };
  }

  async deliverDropzoneProposal(
    row: PendingActionRow,
    fallbackNotice?: string
  ): Promise<{ deliveredCount: number; queuedForPull: boolean }> {
    let deliveredCount = 0;
    for (const ch of this.channels) {
      if (!ch.enabled || !ch.deliverDropzoneProposal) continue;
      try {
        const sent = await ch.deliverDropzoneProposal(row, fallbackNotice);
        if (sent) deliveredCount++;
      } catch (err) {
        this.warnFn(
          `[Delivery] Dropzone proposal #${row.id} failed on "${ch.id}": ${this.scrubErrorFn(err)}`
        );
      }
    }
    return { deliveredCount, queuedForPull: deliveredCount === 0 };
  }

  async deliverReminder(reminder: ReminderRow): Promise<boolean> {
    let delivered = false;
    for (const ch of this.channels) {
      if (!ch.enabled || !ch.deliverReminder) continue;
      try {
        const sent = await ch.deliverReminder(reminder);
        if (sent) delivered = true;
      } catch (err) {
        this.warnFn(
          `[Delivery] Reminder #${reminder.id} failed on "${ch.id}": ${this.scrubErrorFn(err)}`
        );
      }
    }
    return delivered;
  }

  async notifyPendingActionResolved(
    row: PendingActionRow,
    excludeChannelId?: string
  ): Promise<void> {
    for (const ch of this.channels) {
      if (!ch.enabled || !ch.onPendingActionResolved) continue;
      if (excludeChannelId && ch.id === excludeChannelId) continue;
      try {
        await ch.onPendingActionResolved(row);
      } catch (err) {
        this.warnFn(
          `[Delivery] Pending resolution sync #${row.id} failed on "${ch.id}": ${this.scrubErrorFn(err)}`
        );
      }
    }
  }
}

export function createTelegramDeliveryChannel(opts: {
  botHandle: KairosBotHandle;
  allowedUserCount: number;
  launchBot?: boolean;
  onFatalLaunchError?: (err: unknown) => void;
}): DeliveryChannel {
  const { botHandle, allowedUserCount, launchBot = true, onFatalLaunchError } = opts;
  const isTelegramChatId = (id: string | undefined | null): boolean =>
    Boolean(id && id !== LOCAL_FALLBACK_CHAT_ID && id !== 'mcp');
  return {
    id: 'telegram',
    enabled: true,
    getStatus: () => ({
      id: 'telegram',
      enabled: true,
      detail:
        allowedUserCount > 0
          ? `✅ enabled (${allowedUserCount} allowed user ID(s))`
          : '⚠️ enabled (empty allowlist — failing closed)',
    }),
    start: () => {
      if (!launchBot) return;
      botHandle.bot.telegram.setMyCommands([...TELEGRAM_COMMAND_MENU]).catch(() => {
        // Non-fatal: the command menu is a discoverability nicety
      });
      botHandle.bot.launch().catch((err) => {
        if (onFatalLaunchError) {
          onFatalLaunchError(err);
        } else {
          console.error('Fatal Telegraf launch error:', err);
          process.exit(1);
        }
      });
    },
    stop: (signal?: string) => {
      try {
        botHandle.bot.stop(signal);
      } catch {
        // Ignore if bot.stop is called before bot.launch finishes initializing polling
      }
    },
    deliverMorningBriefing: async (targetChatId: string) => {
      if (!isTelegramChatId(targetChatId)) return false;
      await botHandle.deliverMorningBriefingToChat(targetChatId);
      return true;
    },
    deliverEveningCheckin: async (targetChatId: string) => {
      if (!isTelegramChatId(targetChatId)) return false;
      await botHandle.deliverEveningCheckinToChat(targetChatId);
      return true;
    },
    deliverUserProfileProposal: async (row: PendingActionRow) => {
      if (!isTelegramChatId(row.chat_id)) return false;
      await botHandle.deliverUserProfileProposalToChat(row);
      return true;
    },
    deliverDropzoneProposal: async (row: PendingActionRow, fallbackNotice?: string) => {
      if (!isTelegramChatId(row.chat_id)) return false;
      await botHandle.deliverDropzoneProposalToChat(row, fallbackNotice);
      return true;
    },
    deliverReminder: async (reminder: ReminderRow) => {
      if (!isTelegramChatId(reminder.chat_id)) return false;
      await botHandle.bot.telegram.sendMessage(
        reminder.chat_id,
        `🔔 Reminder\n\n${reminder.message}`
      );
      return true;
    },
    onPendingActionResolved: async (row: PendingActionRow) => {
      await botHandle.syncResolvedPendingActionOnTelegram(row);
    },
  };
}

export function createDisabledTelegramChannel(
  reason: string = 'TELEGRAM_BOT_TOKEN unset'
): DeliveryChannel {
  return {
    id: 'telegram',
    enabled: false,
    getStatus: () => ({
      id: 'telegram',
      enabled: false,
      detail: `⏸ disabled (${reason})`,
    }),
  };
}
