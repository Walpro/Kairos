import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import { createKairosBot, scrubBotToken } from './bot';
import { LAST_HEADLESS_BRIEFING_KV_KEY, runMorningBriefing } from './briefing';
export { LAST_HEADLESS_BRIEFING_KV_KEY };
import {
  EVENING_CHECKIN_LAST_DATE_KV_KEY,
  LAST_HEADLESS_CHECKIN_KV_KEY,
  buildDailyCheckinState,
  formatLocalHm,
  getTodayCalendarSummarySafely,
  parseEveningCheckinTime,
} from './checkin';
export { EVENING_CHECKIN_LAST_DATE_KV_KEY, LAST_HEADLESS_CHECKIN_KV_KEY };
import { loadConfig, type AppConfig } from './config';
import { createControlPanelHandler, type ControlPanelProbeHooks } from './controlPanel';
import { KairosDb, type PendingActionRow } from './db';
import {
  DeliveryRouter,
  LOCAL_FALLBACK_CHAT_ID,
  createDisabledTelegramChannel,
  createTelegramDeliveryChannel,
} from './delivery';
import { hasGoogleCalendarConfig } from './google';
import { ImapDropzonePoller, scrubImapSecrets, type ImapConfig, type ImapMailboxClient } from './imap';
import {
  createMultiModelLlmClient,
  scrubLlmSecrets,
  validateOpenAiBaseUrl,
  type LlmClient,
  type LlmGenerateParams,
  type LlmGenerateResult,
} from './llm';
import { createKairosMcpServer, isMcpTokenConfigured } from './mcp';
import {
  createCalendarProvider,
  extractRawHostBeforeUrlParse,
  hasBackslashBeforePath,
  isAllowedPlaintextCaldavHost,
  isNonCanonicalNumericIpv4,
  normalizeIcsUrlScheme,
  parseIcsUrls,
  redactUrlSecretsInText,
  type CalendarProvider,
  type CalendarProviderStatus,
} from './providers/calendar';
import { isPrivateOrReservedIp } from './security';
import {
  RuntimeSettingsReadOnlyError,
  RuntimeSettingsStore,
  type PublicSettingsSnapshot,
} from './runtimeSettings';
import { ToolRegistry, formatLocalYmd } from './tools';
import { createCalendarTools } from './tools/calendarTools';
import { createCheckinTools } from './tools/checkinTools';
import { createStateTools } from './tools/stateTools';
import { createVaultTools, ensureInboxExists, readOpenInboxItems } from './tools/vaultTools';
import { createWebTools } from './tools/webTools';

const MAX_KNOWN_SECRETS = 64;
const ALLOWED_CALENDAR_BACKENDS = new Set(['none', 'ics', 'caldav', 'google']);
const ALLOWED_BOOL_VALUES = new Set(['true', 'false', '1', '0', 'yes', 'no']);

export function validateLlmBaseUrlForRuntime(rawUrl: string, label: string): string {
  const trimmed = (rawUrl || '').trim();
  if (hasBackslashBeforePath(trimmed)) {
    throw new Error(`Invalid ${label}: blocked backslash in URL authority.`);
  }
  const preParseHost = extractRawHostBeforeUrlParse(trimmed);
  if (preParseHost && isNonCanonicalNumericIpv4(preParseHost)) {
    throw new Error(`Invalid ${label}: blocked non-canonical numeric IPv4 host.`);
  }
  const normalized = validateOpenAiBaseUrl(trimmed);
  const parsed = new URL(normalized);
  const bareHost = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    bareHost === 'metadata.google.internal' ||
    bareHost.endsWith('.metadata.google.internal') ||
    bareHost === 'metadata.goog' ||
    bareHost.endsWith('.metadata.goog') ||
    bareHost === '169.254.169.254'
  ) {
    throw new Error(`Invalid ${label}: cloud metadata host is blocked.`);
  }
  if (parsed.protocol === 'http:') {
    if (!isAllowedPlaintextCaldavHost(bareHost)) {
      throw new Error(
        `Invalid ${label}: plaintext HTTP is allowed only for local, LAN, Tailscale, or host.docker.internal hosts.`
      );
    }
    return normalized;
  }
  if (
    !isAllowedPlaintextCaldavHost(bareHost) &&
    net.isIP(bareHost) !== 0 &&
    isPrivateOrReservedIp(bareHost)
  ) {
    throw new Error(`Invalid ${label}: private/reserved IP address is blocked.`);
  }
  return normalized;
}

export function validateBootConfig(config: AppConfig): { ok: boolean; reason?: string } {
  if (config.llmChain.length === 0) {
    return {
      ok: false,
      reason:
        'Missing runnable LLM_CHAIN model (configure GEMINI_API_KEY, OPENAI_API_KEY, or ollama:<model>).',
    };
  }
  if (!config.telegramBotToken && !isMcpTokenConfigured(config.mcpAuthToken)) {
    return {
      ok: false,
      reason:
        'No active front-door configured: set TELEGRAM_BOT_TOKEN or MCP_AUTH_TOKEN (>= 16 chars).',
    };
  }
  return { ok: true };
}

export class DynamicLlmClient implements LlmClient {
  private readonly getCurrent: () => LlmClient;

  constructor(getCurrent: () => LlmClient) {
    this.getCurrent = getCurrent;
  }

  generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
    return this.getCurrent().generate(params);
  }
}

export class DynamicCalendarProvider implements CalendarProvider {
  private readonly getCurrent: () => CalendarProvider;

  constructor(getCurrent: () => CalendarProvider) {
    this.getCurrent = getCurrent;
  }

  get backend() {
    return this.getCurrent().backend;
  }

  get enabled() {
    return this.getCurrent().enabled;
  }

  get readOnly() {
    return this.getCurrent().readOnly;
  }

  getStatus(): Promise<CalendarProviderStatus> {
    return this.getCurrent().getStatus();
  }

  formatStatusLine(status: CalendarProviderStatus): string {
    return this.getCurrent().formatStatusLine(status);
  }

  listEvents(opts?: Parameters<CalendarProvider['listEvents']>[0]): Promise<string> {
    return this.getCurrent().listEvents(opts);
  }

  async createEvent(input: Parameters<NonNullable<CalendarProvider['createEvent']>>[0]): Promise<string> {
    const provider = this.getCurrent();
    if (!provider.createEvent) {
      return `Error: Calendar backend "${provider.backend}" is read-only or disabled.`;
    }
    return provider.createEvent(input);
  }

  async updateEvent(input: Parameters<NonNullable<CalendarProvider['updateEvent']>>[0]): Promise<string> {
    const provider = this.getCurrent();
    if (!provider.updateEvent) {
      return `Error: Calendar backend "${provider.backend}" is read-only or disabled.`;
    }
    return provider.updateEvent(input);
  }

  async deleteEvent(eventId: string): Promise<string> {
    const provider = this.getCurrent();
    if (!provider.deleteEvent) {
      return `Error: Calendar backend "${provider.backend}" is read-only or disabled.`;
    }
    return provider.deleteEvent(eventId);
  }
}

export interface RuntimeSupervisorDeps {
  db: KairosDb;
  settingsStore: RuntimeSettingsStore;
  initialConfig?: AppConfig;
  initialEnv?: NodeJS.ProcessEnv;
  llmFactory?: (config: AppConfig) => LlmClient;
  calendarProviderFactory?: (config: AppConfig, env: NodeJS.ProcessEnv) => CalendarProvider;
  imapClientFactory?: (config: ImapConfig) => ImapMailboxClient;
  onCardReady?: (row: PendingActionRow, fallbackNotice?: string) => Promise<void>;
  resolveImapTargetChatId?: () => string | null;
  getFallbackApprovalChatId?: () => string | null;
  nowFn?: () => Date;
  warnFn?: (msg: string) => void;
  autoStartImap?: boolean;
}

function defaultLlmFactory(config: AppConfig): LlmClient {
  return createMultiModelLlmClient({
    chain: config.llmChain,
    geminiApiKey: config.geminiApiKey,
    openaiBaseUrl: config.openaiBaseUrl,
    openaiApiKey: config.openaiApiKey,
    ollamaBaseUrl: config.ollamaBaseUrl,
    ollamaApiKey: config.ollamaApiKey,
  });
}

function defaultCalendarProviderFactory(config: AppConfig, env: NodeJS.ProcessEnv): CalendarProvider {
  return createCalendarProvider(config.calendarBackend, env, {
    urls: config.icsUrls,
    timezone: config.timezone,
  });
}

function extractConfigSecrets(
  config: AppConfig | null,
  env: NodeJS.ProcessEnv
): Array<string | undefined> {
  return [
    config?.telegramBotToken || env.TELEGRAM_BOT_TOKEN || undefined,
    config?.geminiApiKey || env.GEMINI_API_KEY || undefined,
    config?.openaiApiKey || env.OPENAI_API_KEY || undefined,
    config?.ollamaApiKey || env.OLLAMA_API_KEY || undefined,
    config?.imap.password || env.IMAP_PASSWORD || undefined,
    config?.caldav.password || env.CALDAV_PASSWORD || undefined,
    config?.mcpAuthToken || env.MCP_AUTH_TOKEN || undefined,
    config?.braveSearchApiKey || env.BRAVE_SEARCH_API_KEY || undefined,
    env.GOOGLE_CLIENT_SECRET,
    env.GOOGLE_REFRESH_TOKEN,
    env.KAIROS_MASTER_KEY,
    env.ICS_URLS,
    ...(config?.icsUrls ?? []),
  ];
}

function validateRawEnvBeforeLoad(
  candidateEnv: NodeJS.ProcessEnv,
  secrets: Array<string | undefined>
): void {
  const scrub = (msg: string) =>
    scrubImapSecrets(scrubLlmSecrets(redactUrlSecretsInText(msg), secrets), secrets);

  const rawToolProfile = (candidateEnv.LLM_TOOL_PROFILE || '').trim().toLowerCase();
  if (rawToolProfile && rawToolProfile !== 'core' && rawToolProfile !== 'full') {
    throw new Error(`Invalid LLM_TOOL_PROFILE "${scrub(rawToolProfile)}" (expected "core" or "full").`);
  }

  const rawCalendarBackend = (candidateEnv.CALENDAR_BACKEND || '').trim().toLowerCase();
  if (rawCalendarBackend && !ALLOWED_CALENDAR_BACKENDS.has(rawCalendarBackend)) {
    throw new Error(
      `Invalid CALENDAR_BACKEND "${scrub(rawCalendarBackend)}" (expected none, ics, caldav, or google).`
    );
  }

  const rawImapTls = (candidateEnv.IMAP_TLS || '').trim().toLowerCase();
  if (rawImapTls && !ALLOWED_BOOL_VALUES.has(rawImapTls)) {
    throw new Error(`Invalid IMAP_TLS "${scrub(rawImapTls)}" (expected true or false).`);
  }

  const rawImapPoll = (candidateEnv.IMAP_POLL_INTERVAL_SECONDS || '').trim();
  if (rawImapPoll && (!/^\d+$/.test(rawImapPoll) || Number(rawImapPoll) < 15)) {
    throw new Error(
      `Invalid IMAP_POLL_INTERVAL_SECONDS "${scrub(rawImapPoll)}" (expected integer >= 15).`
    );
  }

  const eveningCheckin = parseEveningCheckinTime(candidateEnv.EVENING_CHECKIN_TIME);
  if (eveningCheckin.invalidReason) {
    throw new Error(scrub(eveningCheckin.invalidReason));
  }
}

function validateCandidateRuntimeConfig(
  candidateEnv: NodeJS.ProcessEnv,
  candidateConfig: AppConfig,
  secrets: Array<string | undefined>
): void {
  const scrub = (msg: string) =>
    scrubImapSecrets(scrubLlmSecrets(redactUrlSecretsInText(msg), secrets), secrets);

  if ((candidateEnv.LLM_CHAIN || '').trim().length > 0 && candidateConfig.configuredLlmChain.length === 0) {
    throw new Error('LLM_CHAIN contains no valid model entries.');
  }

  if (candidateConfig.llmChain.length === 0) {
    const skippedReasons = candidateConfig.skippedLlmChain
      .map((s) => `${s.entry.id}: ${s.reason}`)
      .join('; ');
    throw new Error(
      skippedReasons
        ? `No runnable LLM models (${scrub(skippedReasons)}).`
        : 'Missing runnable LLM_CHAIN model.'
    );
  }

  if (candidateConfig.calendarBackend === 'ics') {
    const rawTokens = (candidateEnv.ICS_URLS || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (rawTokens.length === 0 || candidateConfig.icsUrls.length === 0) {
      throw new Error('CALENDAR_BACKEND=ics requires at least one valid HTTPS/webcal URL in ICS_URLS.');
    }
    for (const token of rawTokens) {
      const normalized = parseIcsUrls(token);
      if (normalized.length !== 1) {
        throw new Error('ICS_URLS contains one or more invalid URLs.');
      }
      let parsed: URL;
      try {
        parsed = new URL(normalizeIcsUrlScheme(normalized[0]));
      } catch {
        throw new Error('ICS_URLS contains an invalid URL.');
      }
      if (parsed.protocol !== 'https:') {
        throw new Error('ICS_URLS entries must use https:// or webcal:// / webcals://.');
      }
    }
  }

  if (candidateConfig.calendarBackend === 'caldav') {
    if (candidateConfig.caldav.misconfiguredReason) {
      throw new Error(`Invalid CalDAV configuration: ${scrub(candidateConfig.caldav.misconfiguredReason)}`);
    }
    if (
      !candidateConfig.caldav.enabled ||
      !candidateConfig.caldav.url ||
      !candidateConfig.caldav.username ||
      !candidateConfig.caldav.password
    ) {
      throw new Error(
        'CALENDAR_BACKEND=caldav requires CALDAV_URL, CALDAV_USERNAME, and CALDAV_PASSWORD.'
      );
    }
  }

  if (candidateConfig.calendarBackend === 'google' && !hasGoogleCalendarConfig(candidateEnv)) {
    throw new Error(
      'CALENDAR_BACKEND=google requires GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REFRESH_TOKEN.'
    );
  }

  if (candidateConfig.imap.misconfiguredReason) {
    throw new Error(`Invalid IMAP configuration: ${scrub(candidateConfig.imap.misconfiguredReason)}`);
  }

  validateLlmBaseUrlForRuntime(candidateConfig.openaiBaseUrl, 'OPENAI_BASE_URL');
  validateLlmBaseUrlForRuntime(candidateConfig.ollamaBaseUrl, 'OLLAMA_BASE_URL');
}

export class RuntimeSupervisor {
  private readonly db: KairosDb;
  private readonly settingsStore: RuntimeSettingsStore;
  private readonly llmFactory: (config: AppConfig) => LlmClient;
  private readonly calendarProviderFactory: (config: AppConfig, env: NodeJS.ProcessEnv) => CalendarProvider;
  private readonly imapClientFactory?: (config: ImapConfig) => ImapMailboxClient;
  private readonly onCardReady?: (row: PendingActionRow, fallbackNotice?: string) => Promise<void>;
  private readonly resolveImapTargetChatId?: () => string | null;
  private readonly getFallbackApprovalChatId?: () => string | null;
  private readonly nowFn: () => Date;
  private readonly warnFn: (msg: string) => void;
  private readonly autoStartImap: boolean;

  private currentConfig: AppConfig;
  private currentLlm: LlmClient;
  private currentCalendarProvider: CalendarProvider;
  private currentImapPoller: ImapDropzonePoller;
  private readonly knownSecrets: string[] = [];
  private stopped = false;
  private patchQueue: Promise<unknown> = Promise.resolve();

  readonly llmProxy: DynamicLlmClient;
  readonly calendarProxy: DynamicCalendarProvider;
  readonly tools: ToolRegistry;

  constructor(deps: RuntimeSupervisorDeps) {
    this.db = deps.db;
    this.settingsStore = deps.settingsStore;
    this.llmFactory = deps.llmFactory ?? defaultLlmFactory;
    this.calendarProviderFactory = deps.calendarProviderFactory ?? defaultCalendarProviderFactory;
    this.imapClientFactory = deps.imapClientFactory;
    this.onCardReady = deps.onCardReady;
    this.resolveImapTargetChatId = deps.resolveImapTargetChatId;
    this.getFallbackApprovalChatId = deps.getFallbackApprovalChatId;
    this.nowFn = deps.nowFn ?? (() => new Date());
    this.warnFn = deps.warnFn ?? ((msg) => console.warn(msg));
    this.autoStartImap = deps.autoStartImap ?? true;

    const effectiveEnv = deps.initialEnv ?? this.settingsStore.buildEffectiveEnv();
    this.currentConfig = deps.initialConfig ?? loadConfig(effectiveEnv);
    this.recordSecrets(extractConfigSecrets(this.currentConfig, effectiveEnv));

    this.llmProxy = new DynamicLlmClient(() => this.currentLlm);
    this.calendarProxy = new DynamicCalendarProvider(() => this.currentCalendarProvider);

    this.currentLlm = this.llmFactory(this.currentConfig);
    this.currentCalendarProvider = this.calendarProviderFactory(this.currentConfig, effectiveEnv);

    this.tools = new ToolRegistry();
    this.tools.registerAll(this.buildToolsForConfig(this.currentConfig));

    this.currentImapPoller = this.buildImapPoller(this.currentConfig);
  }

  private recordSecrets(candidates: Array<string | undefined>): void {
    for (const raw of candidates) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const existingIdx = this.knownSecrets.indexOf(trimmed);
      if (existingIdx >= 0) {
        this.knownSecrets.splice(existingIdx, 1);
      }
      this.knownSecrets.push(trimmed);
      if (this.knownSecrets.length > MAX_KNOWN_SECRETS) {
        this.knownSecrets.shift();
      }
    }
  }

  private buildToolsForConfig(config: AppConfig) {
    return [
      ...createVaultTools(config.vaultDir, {
        db: this.db,
        getFallbackApprovalChatId: this.getFallbackApprovalChatId,
      }),
      ...createStateTools(this.db),
      ...createCheckinTools(config.vaultDir, this.calendarProxy),
      ...createCalendarTools(this.calendarProxy),
      ...createWebTools(config.braveSearchApiKey),
    ];
  }

  private buildImapPoller(config: AppConfig): ImapDropzonePoller {
    return new ImapDropzonePoller({
      config: config.imap,
      db: this.db,
      llm: this.llmProxy,
      vaultDir: config.vaultDir,
      timezone: config.timezone,
      nowFn: this.nowFn,
      warnFn: this.warnFn,
      clientFactory: this.imapClientFactory,
      resolveTargetChatId: this.resolveImapTargetChatId,
      onCardReady: this.onCardReady,
    });
  }

  getConfig(): AppConfig {
    return this.currentConfig;
  }

  getImapPoller(): ImapDropzonePoller {
    return this.currentImapPoller;
  }

  getImapStatusLine(): string {
    return this.currentImapPoller.getStatusLine();
  }

  getScrubSecrets(): Array<string | undefined> {
    return [...this.knownSecrets];
  }

  scrubError(err: unknown): string {
    const raw = (err as any)?.message || String(err);
    const botToken = this.currentConfig.telegramBotToken;
    const step1 = botToken ? scrubBotToken(raw, botToken) : raw;
    const step2 = scrubLlmSecrets(step1, this.knownSecrets);
    const step3 = scrubImapSecrets(step2, this.knownSecrets);
    return redactUrlSecretsInText(step3);
  }

  getPublicSettingsSnapshot(): PublicSettingsSnapshot {
    return this.settingsStore.getPublicSettingsSnapshot();
  }

  start(): void {
    this.stopped = false;
    if (this.autoStartImap && this.currentConfig.imap.enabled) {
      this.currentImapPoller.start();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.patchQueue.catch(() => {});
    await this.currentImapPoller.stopAndDrain();
  }

  applySettingsPatch(patch: Record<string, string | null>): Promise<PublicSettingsSnapshot> {
    const run = async (): Promise<PublicSettingsSnapshot> => {
      if (this.stopped) {
        throw new Error('RuntimeSupervisor is shutting down.');
      }
      if (!this.settingsStore.isWritable()) {
        const status = this.settingsStore.getWritabilityStatus();
        throw new RuntimeSettingsReadOnlyError(
          status.reason || 'Runtime settings store is read-only.'
        );
      }

      const validated = this.settingsStore.validatePatchInput(patch);
      const candidateEnv = this.settingsStore.buildEffectiveEnv(validated);
      const preSecrets = [...this.knownSecrets, ...extractConfigSecrets(null, candidateEnv)];
      const scrubRaw = (err: unknown): string => {
        const raw = (err as any)?.message || String(err);
        const step1 = candidateEnv.TELEGRAM_BOT_TOKEN
          ? scrubBotToken(raw, candidateEnv.TELEGRAM_BOT_TOKEN)
          : raw;
        return redactUrlSecretsInText(
          scrubImapSecrets(scrubLlmSecrets(step1, preSecrets), preSecrets)
        );
      };

      // Validate raw enum/boolean/interval strings BEFORE calling loadConfig() to avoid unscrubbed warnings
      try {
        validateRawEnvBeforeLoad(candidateEnv, preSecrets);
      } catch (err) {
        throw new Error(scrubRaw(err));
      }

      const candidateConfig = loadConfig(candidateEnv);
      const scrubList = [
        ...preSecrets,
        ...extractConfigSecrets(candidateConfig, candidateEnv),
      ];
      const scrubLocal = (err: unknown): string => {
        const raw = (err as any)?.message || String(err);
        const step1 = candidateConfig.telegramBotToken
          ? scrubBotToken(raw, candidateConfig.telegramBotToken)
          : raw;
        return redactUrlSecretsInText(scrubImapSecrets(scrubLlmSecrets(step1, scrubList), scrubList));
      };

      try {
        validateCandidateRuntimeConfig(candidateEnv, candidateConfig, scrubList);
      } catch (err) {
        throw new Error(scrubLocal(err));
      }

      let nextLlm: LlmClient;
      let nextCalendarProvider: CalendarProvider;
      try {
        nextLlm = this.llmFactory(candidateConfig);
        nextCalendarProvider = this.calendarProviderFactory(candidateConfig, candidateEnv);
      } catch (err) {
        throw new Error(scrubLocal(err));
      }

      if (this.stopped) {
        throw new Error('RuntimeSupervisor is shutting down.');
      }

      // Commit encrypted/plaintext settings atomically ONLY after candidate validation & construction pass
      this.settingsStore.commitValidatedPatch(validated, this.nowFn().getTime());

      // Drain old poller cleanly before swapping runtime references
      const oldPoller = this.currentImapPoller;
      await oldPoller.stopAndDrain();

      this.currentConfig = candidateConfig;
      this.currentLlm = nextLlm;
      this.currentCalendarProvider = nextCalendarProvider;
      this.recordSecrets(extractConfigSecrets(candidateConfig, candidateEnv));
      this.tools.replaceAll(this.buildToolsForConfig(candidateConfig));
      this.currentImapPoller = this.buildImapPoller(candidateConfig);

      if (!this.stopped && this.autoStartImap && candidateConfig.imap.enabled) {
        this.currentImapPoller.start();
      }

      return this.settingsStore.getPublicSettingsSnapshot();
    };

    const nextPromise = this.patchQueue.then(run, run);
    this.patchQueue = nextPromise.catch(() => {});
    return nextPromise;
  }
}

export interface CreateKairosAppOptions {
  baseEnv?: NodeJS.ProcessEnv;
  db?: KairosDb;
  llmFactory?: (config: AppConfig) => LlmClient;
  calendarProviderFactory?: (config: AppConfig, env: NodeJS.ProcessEnv) => CalendarProvider;
  imapClientFactory?: (config: ImapConfig) => ImapMailboxClient;
  telegramCallApiOverride?: (method: string, payload: Record<string, any>) => Promise<any>;
  launchTelegramBot?: boolean;
  autoStartImap?: boolean;
  nowFn?: () => Date;
  warnFn?: (msg: string) => void;
  onFatalLaunchError?: (err: unknown) => void;
  controlPanelDeps?: Partial<ControlPanelProbeHooks>;
}

export interface KairosAppHandle {
  db: KairosDb;
  settingsStore: RuntimeSettingsStore;
  supervisor: RuntimeSupervisor;
  deliveryRouter: DeliveryRouter;
  healthServer: http.Server;
  mcpServer: http.Server;
  getHealthPort: () => number;
  getMcpPort: () => number;
  runBriefingTick: () => Promise<void>;
  runReminderTick: () => Promise<void>;
  runEveningCheckinTick: () => Promise<void>;
  start: () => Promise<void>;
  stop: (signal?: string) => Promise<void>;
}

export function createKairosApp(opts: CreateKairosAppOptions = {}): KairosAppHandle {
  const baseEnv = { ...(opts.baseEnv ?? process.env) };
  const bootstrapConfig = loadConfig(baseEnv);
  ensureInboxExists(bootstrapConfig.vaultDir);

  const ownsDb = !opts.db;
  const db = opts.db ?? new KairosDb(bootstrapConfig.stateDbPath);
  const warnFn = opts.warnFn ?? ((msg: string) => console.warn(msg));
  const nowFn = opts.nowFn ?? (() => new Date());

  const settingsStore = new RuntimeSettingsStore({
    db,
    baseEnv,
    warnFn,
  });

  const effectiveEnv = settingsStore.buildEffectiveEnv();
  const initialConfig = loadConfig(effectiveEnv);
  const bootCheck = validateBootConfig(initialConfig);
  if (!bootCheck.ok) {
    if (ownsDb) {
      try {
        db.close();
      } catch {
        // Ignore close error on failed boot validation
      }
    }
    throw new Error(bootCheck.reason || 'Invalid Kairos boot configuration.');
  }

  const seededChatId = db.seedPrimaryChatIdFromVault(
    initialConfig.vaultDir,
    initialConfig.allowedTelegramUserIds
  );
  const migratedCount = db.migrateLegacyRemindersJson(initialConfig.vaultDir, seededChatId);
  if (migratedCount > 0) {
    console.log(`Migrated ${migratedCount} legacy reminder(s) from reminders.json into SQLite.`);
  }

  let deliveryRouter!: DeliveryRouter;
  let supervisor!: RuntimeSupervisor;

  const hasLocalPullSurface = () => isMcpTokenConfigured(supervisor.getConfig().mcpAuthToken);

  const resolveDefaultChatId = (): string => {
    const primary = db.getPrimaryChatId();
    if (primary) return primary;
    return hasLocalPullSurface() || !deliveryRouter.hasEnabledPushChannel()
      ? LOCAL_FALLBACK_CHAT_ID
      : 'mcp';
  };

  const getFallbackApprovalChatId = (): string | null =>
    hasLocalPullSurface() || !deliveryRouter.hasEnabledPushChannel()
      ? LOCAL_FALLBACK_CHAT_ID
      : null;

  const resolveImapTargetChatId = (): string | null => {
    const primary = db.getPrimaryChatId();
    if (primary) return primary;
    return hasLocalPullSurface() || !deliveryRouter.hasEnabledPushChannel()
      ? LOCAL_FALLBACK_CHAT_ID
      : null;
  };

  supervisor = new RuntimeSupervisor({
    db,
    settingsStore,
    initialConfig,
    initialEnv: effectiveEnv,
    llmFactory: opts.llmFactory,
    calendarProviderFactory: opts.calendarProviderFactory,
    imapClientFactory: opts.imapClientFactory,
    resolveImapTargetChatId,
    getFallbackApprovalChatId,
    nowFn,
    warnFn,
    autoStartImap: opts.autoStartImap ?? true,
    onCardReady: async (row, fallbackNotice) => {
      await deliveryRouter.deliverDropzoneProposal(row, fallbackNotice);
    },
  });

  const runHeadlessBriefing = async () => {
    const now = nowFn();
    const tz = supervisor.getConfig().timezone;
    await runMorningBriefing({
      vaultDir: supervisor.getConfig().vaultDir,
      timezone: tz,
      db,
      llm: supervisor.llmProxy,
      calendarProvider: supervisor.calendarProxy,
      now,
      scrubErrorFn: (raw) => supervisor.scrubError(raw),
    });
  };

  const runHeadlessEveningCheckin = async () => {
    const now = nowFn();
    const cfg = supervisor.getConfig();
    const todayYmd = formatLocalYmd(now, cfg.timezone);
    const state = buildDailyCheckinState({ vaultDir: cfg.vaultDir, todayYmd });
    db.setKv(
      LAST_HEADLESS_CHECKIN_KV_KEY,
      JSON.stringify({
        dateYmd: todayYmd,
        completedCount: state.momentumSummary.completedRelevantCount,
        relevantCount: state.momentumSummary.relevantCount,
        createdAtMs: now.getTime(),
      })
    );
  };

  deliveryRouter = new DeliveryRouter({
    runHeadlessBriefing,
    runHeadlessEveningCheckin,
    scrubErrorFn: (err) => supervisor.scrubError(err),
    warnFn,
  });

  const mcpEnabled = isMcpTokenConfigured(initialConfig.mcpAuthToken);
  const mcpStatusLabel = mcpEnabled
    ? `✅ enabled (port ${initialConfig.mcpPort}, localhost/Tailscale)`
    : '⏸ disabled (set MCP_AUTH_TOKEN >= 16 chars in .env)';

  if (initialConfig.telegramBotToken) {
    const botHandle = createKairosBot({
      botToken: initialConfig.telegramBotToken,
      allowedTelegramUserIds: initialConfig.allowedTelegramUserIds,
      vaultDir: initialConfig.vaultDir,
      timezone: initialConfig.timezone,
      db,
      llm: supervisor.llmProxy,
      tools: supervisor.tools,
      calendarProvider: supervisor.calendarProxy,
      modelChainLabel: initialConfig.modelChainLabel,
      getModelChainLabel: () => supervisor.getConfig().modelChainLabel,
      mcpStatusLabel,
      getImapStatusLabel: () => supervisor.getImapStatusLine(),
      getChannelsStatusLabel: () => deliveryRouter.formatStatusLine(),
      getScrubSecrets: () => supervisor.getScrubSecrets(),
      nowFn,
      callApiOverride: opts.telegramCallApiOverride,
      onPendingActionResolved: async (row) => {
        await deliveryRouter.notifyPendingActionResolved(row, 'telegram');
      },
    });
    deliveryRouter.registerChannel(
      createTelegramDeliveryChannel({
        botHandle,
        allowedUserCount: initialConfig.allowedTelegramUserIds.size,
        launchBot: opts.launchTelegramBot ?? true,
        onFatalLaunchError: opts.onFatalLaunchError,
      })
    );
  } else {
    deliveryRouter.registerChannel(createDisabledTelegramChannel('TELEGRAM_BOT_TOKEN unset'));
  }

  let shuttingDown = false;
  let serversClosed = false;
  let inFlightOps = 0;
  let dbClosed = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const closeDbOnce = () => {
    if (dbClosed || !ownsDb) return;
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
    if (shuttingDown && serversClosed && inFlightOps === 0) {
      closeDbOnce();
    }
  };

  const runBriefingTick = async () => {
    if (shuttingDown) return;
    inFlightOps++;
    try {
      const chatId = db.getPrimaryChatId();
      if (!chatId && deliveryRouter.hasEnabledPushChannel()) {
        if (hasLocalPullSurface()) {
          await runHeadlessBriefing();
        }
        return;
      }
      await deliveryRouter.deliverMorningBriefing(chatId);
    } catch (err) {
      console.error('Morning Briefing Cron Error:', supervisor.scrubError(err));
    } finally {
      inFlightOps--;
      maybeCloseDbAfterDrain();
    }
  };

  const runReminderTick = async () => {
    if (shuttingDown) return;
    inFlightOps++;
    try {
      const due = db.getDueReminders(nowFn().getTime());
      for (const reminder of due) {
        const sent = await deliveryRouter.deliverReminder(reminder);
        if (sent) {
          db.markReminderSent(reminder.id, nowFn().getTime());
        }
      }
    } catch (err) {
      console.error('Reminder Cron Error:', supervisor.scrubError(err));
    } finally {
      inFlightOps--;
      maybeCloseDbAfterDrain();
    }
  };

  const runEveningCheckinTick = async () => {
    if (shuttingDown) return;
    inFlightOps++;
    try {
      const cfg = supervisor.getConfig();
      if (!cfg.eveningCheckinTime) return;
      const now = nowFn();
      const currentHm = formatLocalHm(now, cfg.timezone);
      if (currentHm !== cfg.eveningCheckinTime) return;
      const todayYmd = formatLocalYmd(now, cfg.timezone);
      if (db.getKv(EVENING_CHECKIN_LAST_DATE_KV_KEY) === todayYmd) return;

      const calendarSummary = await getTodayCalendarSummarySafely(
        supervisor.calendarProxy,
        cfg.timezone,
        now
      );
      let openInboxItems: string[] = [];
      try {
        openInboxItems = readOpenInboxItems(cfg.vaultDir);
      } catch {
        openInboxItems = [];
      }
      const state = buildDailyCheckinState({
        vaultDir: cfg.vaultDir,
        todayYmd,
        timezone: cfg.timezone,
        calendarSummary,
        openInboxItems,
      });
      if (
        state.momentumSummary.activeGoalsCount === 0 ||
        state.momentumSummary.relevantCount === 0 ||
        state.momentumSummary.completedRelevantCount >= state.momentumSummary.relevantCount
      ) {
        // Smart-quiet: record date so we don't re-check or push unnecessary noise
        db.setKv(EVENING_CHECKIN_LAST_DATE_KV_KEY, todayYmd);
        return;
      }

      const chatId = db.getPrimaryChatId();
      if (!chatId && deliveryRouter.hasEnabledPushChannel()) {
        if (hasLocalPullSurface()) {
          await runHeadlessEveningCheckin();
          db.setKv(EVENING_CHECKIN_LAST_DATE_KV_KEY, todayYmd);
        }
        return;
      }
      const delivery = await deliveryRouter.deliverEveningCheckin(chatId);
      if (delivery.deliveredCount > 0 && !delivery.persistedHeadless) {
        await runHeadlessEveningCheckin();
      }
      if (delivery.deliveredCount > 0 || delivery.persistedHeadless) {
        db.setKv(EVENING_CHECKIN_LAST_DATE_KV_KEY, todayYmd);
      }
    } catch (err) {
      console.error('Evening Check-In Cron Error:', supervisor.scrubError(err));
    } finally {
      inFlightOps--;
      maybeCloseDbAfterDrain();
    }
  };

  // Local-only Health Check Server (does NOT call external APIs)
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      try {
        const dbOk = db.ping();
        const vaultOk = fs.existsSync(supervisor.getConfig().vaultDir);
        if (dbOk && vaultOk) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', db: 'ok', vault: 'ok' }));
          return;
        }
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'error',
            db: dbOk ? 'ok' : 'fail',
            vault: vaultOk ? 'ok' : 'fail',
          })
        );
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', message: supervisor.scrubError(err) }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const controlPanelHandler = createControlPanelHandler({
    authToken: initialConfig.mcpAuthToken,
    db,
    settingsStore,
    supervisor,
    deliveryRouter,
    nowFn,
    ...opts.controlPanelDeps,
  });

  const mcpServer = createKairosMcpServer({
    authToken: initialConfig.mcpAuthToken,
    vaultDir: initialConfig.vaultDir,
    timezone: initialConfig.timezone,
    db,
    calendarProvider: supervisor.calendarProxy,
    nowFn,
    resolveDefaultChatId,
    getFallbackApprovalChatId,
    onUserProfileProposalCreated: async (row) => {
      await deliveryRouter.deliverUserProfileProposal(row);
    },
    fallbackHandler: controlPanelHandler,
  });

  const getBoundPort = (server: http.Server, fallback: number): number => {
    const addr = server.address();
    return addr && typeof addr === 'object' ? addr.port : fallback;
  };

  const listenServer = (server: http.Server, port: number, host: string): Promise<void> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

  const closeServer = (server: http.Server): Promise<void> =>
    new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });

  return {
    db,
    settingsStore,
    supervisor,
    deliveryRouter,
    healthServer,
    mcpServer,
    getHealthPort: () => getBoundPort(healthServer, initialConfig.healthPort),
    getMcpPort: () => getBoundPort(mcpServer, initialConfig.mcpPort),
    runBriefingTick,
    runReminderTick,
    runEveningCheckinTick,
    start: async () => {
      await listenServer(healthServer, initialConfig.healthPort, '127.0.0.1');
      try {
        await listenServer(mcpServer, initialConfig.mcpPort, initialConfig.mcpBindHost);
      } catch (err) {
        await closeServer(healthServer);
        throw err;
      }
      await deliveryRouter.startAll();
      supervisor.start();
    },
    stop: async (signal?: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      fallbackTimer = setTimeout(closeDbOnce, 1500);
      fallbackTimer.unref?.();
      await deliveryRouter.stopAll(signal);
      await supervisor.stop();
      await Promise.all([closeServer(healthServer), closeServer(mcpServer)]);
      serversClosed = true;
      maybeCloseDbAfterDrain();
    },
  };
}
