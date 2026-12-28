import { google } from 'googleapis';

export interface ListCalendarOptions {
  maxResults?: number;
  timeMinIso?: string;
  timeMaxIso?: string;
  timezone?: string;
  now?: Date;
}

export interface CalendarEventInput {
  summary: string;
  startTimeIso?: string;
  endTimeIso?: string;
  allDayDate?: string;
  description?: string;
  attendees?: string[];
  recurrenceRule?: string;
  transparency?: 'opaque' | 'transparent';
}

export interface UpdateCalendarEventInput {
  eventId: string;
  summary?: string;
  startTimeIso?: string;
  endTimeIso?: string;
  allDayDate?: string;
  description?: string;
  attendees?: string[];
  recurrenceRule?: string;
  transparency?: 'opaque' | 'transparent';
}

export function isValidYmd(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function nextDayYmd(dateStr: string): string {
  if (!isValidYmd(dateStr)) {
    throw new Error(`Invalid date (expected YYYY-MM-DD): ${dateStr}`);
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  return dt.toISOString().slice(0, 10);
}

export function normalizeRecurrenceRule(rule: string): string {
  const trimmed = rule.trim().toUpperCase();
  if (!trimmed) throw new Error('Empty recurrence rule');
  return trimmed.startsWith('RRULE:') ? trimmed : `RRULE:${trimmed}`;
}

export function buildCalendarEventResource(input: CalendarEventInput): {
  resource: Record<string, any>;
  sendUpdates: 'all' | 'none';
} {
  const resource: Record<string, any> = {
    summary: input.summary,
    description: input.description || '',
  };

  if (input.allDayDate) {
    if (!isValidYmd(input.allDayDate)) {
      throw new Error(`Invalid allDayDate (expected YYYY-MM-DD): ${input.allDayDate}`);
    }
    resource.start = { date: input.allDayDate };
    resource.end = { date: nextDayYmd(input.allDayDate) };
  } else {
    if (!input.startTimeIso || !input.endTimeIso) {
      throw new Error('Provide either allDayDate (YYYY-MM-DD) or both startTimeIso and endTimeIso');
    }
    resource.start = { dateTime: input.startTimeIso };
    resource.end = { dateTime: input.endTimeIso };
  }

  if (input.recurrenceRule) {
    resource.recurrence = [normalizeRecurrenceRule(input.recurrenceRule)];
  }

  if (input.transparency) {
    resource.transparency = input.transparency;
  }

  const hasAttendees = Array.isArray(input.attendees) && input.attendees.length > 0;
  if (hasAttendees) {
    resource.attendees = input.attendees!.map((email) => ({ email }));
  }

  return {
    resource,
    sendUpdates: hasAttendees ? 'all' : 'none',
  };
}

export const DEFAULT_GOOGLE_REDIRECT_URI = 'http://localhost:3000/oauth2callback';

export function extractOAuthCode(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Authorization code or callback URL cannot be empty.');
  }

  let params: URLSearchParams | null = null;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const parsed = new URL(trimmed);
    params = parsed.searchParams;
  } else if (trimmed.includes('code=') || trimmed.includes('error=')) {
    const query = trimmed.startsWith('?') ? trimmed.slice(1) : trimmed;
    params = new URLSearchParams(query);
  }

  if (params) {
    const oauthError = params.get('error');
    if (oauthError) {
      throw new Error(`Google OAuth returned error: ${oauthError}`);
    }
    const code = params.get('code')?.trim();
    if (!code) {
      throw new Error('Callback URL or query string did not contain a "code" parameter.');
    }
    return code;
  }

  return trimmed;
}

function getOAuth2Client(env: NodeJS.ProcessEnv = process.env) {
  const GOOGLE_CLIENT_ID = env.GOOGLE_CLIENT_ID;
  const GOOGLE_CLIENT_SECRET = env.GOOGLE_CLIENT_SECRET;
  const GOOGLE_REFRESH_TOKEN = env.GOOGLE_REFRESH_TOKEN;
  const REDIRECT_URI = env.GOOGLE_REDIRECT_URI || DEFAULT_GOOGLE_REDIRECT_URI;

  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN) {
    return null;
  }

  const oauth2Client = new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    REDIRECT_URI
  );
  oauth2Client.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });
  return oauth2Client;
}

export function hasGoogleCalendarConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN);
}

export interface CalendarAuthCheckResult {
  status: 'ok' | 'missing' | 'error';
  detail: string;
}

export async function verifyGoogleCalendarAuth(
  env: NodeJS.ProcessEnv = process.env
): Promise<CalendarAuthCheckResult> {
  const clientId = env.GOOGLE_CLIENT_ID;
  const clientSecret = env.GOOGLE_CLIENT_SECRET;
  const refreshToken = env.GOOGLE_REFRESH_TOKEN;
  const redirectUri = env.GOOGLE_REDIRECT_URI || DEFAULT_GOOGLE_REDIRECT_URI;

  if (!clientId || !clientSecret || !refreshToken) {
    return { status: 'missing', detail: 'credentials missing in .env' };
  }

  try {
    const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
    oauth2Client.setCredentials({ refresh_token: refreshToken });
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const res = await calendar.calendarList.get({ calendarId: 'primary' });
    return { status: 'ok', detail: res.data.summary || 'primary' };
  } catch (error: any) {
    return { status: 'error', detail: error?.message || String(error) };
  }
}

export function formatCalendarAuthStatus(check: CalendarAuthCheckResult): string {
  if (check.status === 'ok') {
    return `✅ connected (${check.detail})`;
  }
  if (check.status === 'missing') {
    return `⚠️ missing (${check.detail})`;
  }
  if (/invalid_grant/i.test(check.detail)) {
    return '❌ invalid_grant (expired/revoked — run "docker compose exec -it kairos-agent npm run auth:google", update .env, then "docker compose up -d kairos-agent")';
  }
  return `❌ error (${check.detail})`;
}

export async function listCalendarEvents(
  opts: ListCalendarOptions | number = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const normalized: ListCalendarOptions =
    typeof opts === 'number' ? { maxResults: opts } : opts;

  const oauth2Client = getOAuth2Client(env);
  if (!oauth2Client) {
    return 'Error: Google OAuth credentials are not fully configured in .env. Please ask the user to provide GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REFRESH_TOKEN.';
  }

  try {
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const params: Record<string, any> = {
      calendarId: 'primary',
      timeMin: normalized.timeMinIso || new Date().toISOString(),
      maxResults: normalized.maxResults ?? 15,
      singleEvents: true,
      orderBy: 'startTime',
    };
    if (normalized.timeMaxIso) {
      params.timeMax = normalized.timeMaxIso;
    }

    const response = await calendar.events.list(params);
    const events = response.data.items;
    if (!events || events.length === 0) {
      return 'No upcoming events found.';
    }

    return events
      .map((event: any) => {
        const start = event.start?.dateTime || event.start?.date || 'Unknown';
        const tags: string[] = [];
        if (event.transparency === 'transparent') tags.push('[Free]');
        if (event.recurringEventId || event.recurrence) tags.push('[Recurring]');
        const tagStr = tags.length > 0 ? ` ${tags.join(' ')}` : '';
        return `ID: ${event.id} | Time: ${start} | Summary: ${event.summary || '(Untitled)'}${tagStr}`;
      })
      .join('\n');
  } catch (error: any) {
    return `Error fetching calendar events: ${error.message}`;
  }
}

export async function createCalendarEvent(
  input: CalendarEventInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const oauth2Client = getOAuth2Client(env);
  if (!oauth2Client) {
    return 'Error: Google OAuth credentials are not fully configured in .env.';
  }

  try {
    const { resource, sendUpdates } = buildCalendarEventResource(input);
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const response = await calendar.events.insert({
      calendarId: 'primary',
      requestBody: resource,
      sendUpdates,
    });

    return `Successfully created event: ${response.data.summary} at ${response.data.htmlLink} (ID: ${response.data.id})`;
  } catch (error: any) {
    return `Error creating calendar event: ${error.message}`;
  }
}

export async function updateCalendarEvent(
  input: UpdateCalendarEventInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const oauth2Client = getOAuth2Client(env);
  if (!oauth2Client) {
    return 'Error: Google OAuth credentials are not fully configured in .env.';
  }

  try {
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    let targetEventId = input.eventId;

    let existing = await calendar.events.get({
      calendarId: 'primary',
      eventId: targetEventId,
    });

    // Updating recurrence on an expanded recurring instance must target the master event
    if (input.recurrenceRule && existing.data.recurringEventId) {
      targetEventId = existing.data.recurringEventId;
      existing = await calendar.events.get({
        calendarId: 'primary',
        eventId: targetEventId,
      });
    }

    const event = existing.data as Record<string, any>;
    if (input.summary !== undefined) event.summary = input.summary;
    if (input.description !== undefined) event.description = input.description;

    if (input.allDayDate) {
      if (!isValidYmd(input.allDayDate)) {
        throw new Error(`Invalid allDayDate (expected YYYY-MM-DD): ${input.allDayDate}`);
      }
      event.start = { date: input.allDayDate };
      event.end = { date: nextDayYmd(input.allDayDate) };
    } else {
      if (input.startTimeIso) {
        event.start = { dateTime: input.startTimeIso };
      }
      if (input.endTimeIso) {
        event.end = { dateTime: input.endTimeIso };
      }
    }

    if (input.recurrenceRule) {
      event.recurrence = [normalizeRecurrenceRule(input.recurrenceRule)];
    }

    if (input.transparency) {
      event.transparency = input.transparency;
    }

    const hasAttendees = Array.isArray(input.attendees) && input.attendees.length > 0;
    if (hasAttendees) {
      event.attendees = input.attendees!.map((email) => ({ email }));
    }

    const response = await calendar.events.update({
      calendarId: 'primary',
      eventId: targetEventId,
      requestBody: event,
      sendUpdates: hasAttendees ? 'all' : 'none',
    });

    return `Successfully updated event: ${response.data.summary} at ${response.data.htmlLink}`;
  } catch (error: any) {
    return `Error updating calendar event: ${error.message}`;
  }
}

export async function deleteCalendarEvent(
  eventId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const oauth2Client = getOAuth2Client(env);
  if (!oauth2Client) {
    return 'Error: Google OAuth credentials are not fully configured in .env.';
  }

  try {
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const existing = await calendar.events.get({ calendarId: 'primary', eventId });
    const hasAttendees = Array.isArray(existing.data.attendees) && existing.data.attendees.length > 0;

    await calendar.events.delete({
      calendarId: 'primary',
      eventId,
      sendUpdates: hasAttendees ? 'all' : 'none',
    });
    return `Successfully deleted event ID: ${eventId}`;
  } catch (error: any) {
    return `Error deleting calendar event: ${error.message}`;
  }
}
