import {
  createCalendarEvent,
  deleteCalendarEvent,
  formatCalendarAuthStatus,
  hasGoogleCalendarConfig,
  listCalendarEvents,
  updateCalendarEvent,
  verifyGoogleCalendarAuth,
  type CalendarEventInput,
  type ListCalendarOptions,
  type UpdateCalendarEventInput,
} from '../../google';
import {
  CaldavCalendarProvider,
  hasCaldavConfig,
} from './caldav';
import {
  IcsCalendarProvider,
  parseIcsUrls,
  redactUrlSecretsInText,
  type IcsCalendarProviderOptions,
} from './ics';

export {
  CaldavCalendarProvider,
  MAX_CALDAV_RESPONSE_BYTES,
  DEFAULT_CALDAV_TIMEOUT_MS,
  DEFAULT_CALDAV_CACHE_TTL_MS,
  isAllowedPlaintextCaldavHost,
  isSameCaldavSite,
  hasBackslashBeforePath,
  extractRawHostBeforeUrlParse,
  isNonCanonicalNumericIpv4,
  parseCaldavConfig,
  hasCaldavConfig,
  scrubCaldavSecrets,
  createSafeCaldavFetch,
  escapeIcsText,
  foldIcsLine,
  sanitizeCaldavUid,
  sanitizeRruleForIcs,
  buildVeventIcsString,
  type CaldavConfig,
  type CaldavCalendarProviderOptions,
  type DiscoveredCaldavCalendar,
  type CaldavDiscoveryResult,
} from './caldav';

export {
  IcsCalendarProvider,
  MAX_ICS_FETCH_BYTES,
  DEFAULT_ICS_CACHE_TTL_MS,
  DEFAULT_ICS_FETCH_TIMEOUT_MS,
  parseIcsUrls,
  normalizeIcsUrlScheme,
  redactIcsUrl,
  redactUrlSecretsInText,
  safeFetchIcsFeed,
  parseIcsCalendar,
  expandIcsCalendarEvents,
  normalizeIcsTimezone,
  zonedLocalToUtcMs,
  type IcsCalendarProviderOptions,
  type SafeFetchIcsOptions,
  type ParsedIcsCalendar,
  type ParsedIcsEvent,
  type ExpandedIcsEvent,
  type ExpandIcsOptions,
} from './ics';

export type CalendarBackendKind = 'none' | 'google' | 'ics' | 'caldav';

export interface CalendarProviderStatus {
  backend: CalendarBackendKind;
  status: 'disabled' | 'ok' | 'missing' | 'error';
  detail: string;
  readOnly: boolean;
}

export interface CalendarProvider {
  readonly backend: CalendarBackendKind;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  getStatus(): Promise<CalendarProviderStatus>;
  formatStatusLine(status: CalendarProviderStatus): string;
  listEvents(opts?: ListCalendarOptions | number): Promise<string>;
  createEvent?(input: CalendarEventInput): Promise<string>;
  updateEvent?(input: UpdateCalendarEventInput): Promise<string>;
  deleteEvent?(eventId: string): Promise<string>;
}

export class DisabledCalendarProvider implements CalendarProvider {
  readonly backend: CalendarBackendKind = 'none';
  readonly enabled = false;
  readonly readOnly = true;

  async getStatus(): Promise<CalendarProviderStatus> {
    return {
      backend: 'none',
      status: 'disabled',
      detail: 'CALENDAR_BACKEND=none',
      readOnly: true,
    };
  }

  formatStatusLine(_status: CalendarProviderStatus): string {
    return '⏸ disabled (CALENDAR_BACKEND=none)';
  }

  async listEvents(): Promise<string> {
    return 'Calendar disabled (CALENDAR_BACKEND=none).';
  }
}

export class GoogleCalendarProvider implements CalendarProvider {
  readonly backend: CalendarBackendKind = 'google';
  readonly enabled = true;
  readonly readOnly = false;
  private readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
  }

  async getStatus(): Promise<CalendarProviderStatus> {
    const res = await verifyGoogleCalendarAuth(this.env);
    return {
      backend: 'google',
      status: res.status,
      detail: res.detail,
      readOnly: false,
    };
  }

  formatStatusLine(status: CalendarProviderStatus): string {
    const mappedStatus =
      status.status === 'ok' || status.status === 'missing' ? status.status : 'error';
    return formatCalendarAuthStatus({ status: mappedStatus, detail: status.detail });
  }

  async listEvents(opts?: ListCalendarOptions | number): Promise<string> {
    return listCalendarEvents(opts, this.env);
  }

  async createEvent(input: CalendarEventInput): Promise<string> {
    return createCalendarEvent(input, this.env);
  }

  async updateEvent(input: UpdateCalendarEventInput): Promise<string> {
    return updateCalendarEvent(input, this.env);
  }

  async deleteEvent(eventId: string): Promise<string> {
    return deleteCalendarEvent(eventId, this.env);
  }
}

export function parseCalendarBackend(
  raw: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): CalendarBackendKind {
  if (raw && raw.trim().length > 0) {
    const normalized = raw.trim().toLowerCase();
    if (
      normalized === 'none' ||
      normalized === 'google' ||
      normalized === 'ics' ||
      normalized === 'caldav'
    ) {
      return normalized;
    }
    const safeRaw = redactUrlSecretsInText(raw.trim()).slice(0, 40);
    console.warn(
      `[Config] Unknown CALENDAR_BACKEND="${safeRaw}", falling back to "none".`
    );
    return 'none';
  }
  if (hasGoogleCalendarConfig(env)) return 'google';
  if (parseIcsUrls(env.ICS_URLS).length > 0) return 'ics';
  if (hasCaldavConfig(env)) return 'caldav';
  return 'none';
}

export function createCalendarProvider(
  backend: CalendarBackendKind,
  env: NodeJS.ProcessEnv = process.env,
  opts: Omit<IcsCalendarProviderOptions, 'env'> = {}
): CalendarProvider {
  switch (backend) {
    case 'none':
      return new DisabledCalendarProvider();
    case 'google':
      return new GoogleCalendarProvider(env);
    case 'ics':
      return new IcsCalendarProvider({ env, ...opts });
    case 'caldav':
      return new CaldavCalendarProvider({ env, timezone: opts.timezone });
  }
}
