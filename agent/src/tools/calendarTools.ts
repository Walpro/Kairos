import {
  GoogleCalendarProvider,
  type CalendarProvider,
} from '../providers/calendar';
import type { KairosTool } from './index';

export function createCalendarTools(
  provider: CalendarProvider = new GoogleCalendarProvider()
): KairosTool[] {
  if (!provider.enabled) {
    return [];
  }

  const listTool: KairosTool = {
    declaration: {
      name: 'listCalendarEvents',
      description: `List upcoming events from the user's ${provider.backend === 'google' ? 'Google ' : ''}Calendar.`,
      parametersJsonSchema: {
        type: 'object',
        properties: {
          maxResults: {
            type: 'number',
            description: 'Maximum number of events to return (default 15).',
          },
          timeMinIso: {
            type: 'string',
            description: 'Optional ISO 8601 start bound (defaults to now).',
          },
          timeMaxIso: {
            type: 'string',
            description: 'Optional ISO 8601 end bound.',
          },
        },
      },
    },
    execute: async (args, ctx) => {
      const res = await provider.listEvents({
        maxResults: typeof args.maxResults === 'number' ? args.maxResults : 15,
        timeMinIso: typeof args.timeMinIso === 'string' ? args.timeMinIso : undefined,
        timeMaxIso: typeof args.timeMaxIso === 'string' ? args.timeMaxIso : undefined,
        timezone: ctx.timezone,
        now: ctx.now,
      });
      const safeRes = res.replace(/<\/?untrusted_calendar_content[^>]*>/gi, '');
      return {
        result: `<untrusted_calendar_content backend="${provider.backend}">\n${safeRes}\n</untrusted_calendar_content>`,
      };
    },
  };

  if (
    provider.readOnly ||
    !provider.createEvent ||
    !provider.updateEvent ||
    !provider.deleteEvent
  ) {
    return [listTool];
  }

  const createEventFn = provider.createEvent.bind(provider);
  const updateEventFn = provider.updateEvent.bind(provider);
  const deleteEventFn = provider.deleteEvent.bind(provider);

  return [
    listTool,
    {
      declaration: {
        name: 'createCalendarEvent',
        description: `Create a ${provider.backend === 'google' ? 'Google ' : ''}Calendar event. Supports timed events, all-day events (allDayDate), annual/weekly recurrence (recurrenceRule like "FREQ=YEARLY"), and free/non-blocking events (transparency="transparent").`,
        parametersJsonSchema: {
          type: 'object',
          properties: {
            summary: { type: 'string', description: 'Title of the event.' },
            startTimeIso: { type: 'string', description: 'Start time in ISO 8601 format with offset.' },
            endTimeIso: { type: 'string', description: 'End time in ISO 8601 format with offset.' },
            allDayDate: { type: 'string', description: 'YYYY-MM-DD for an all-day event (use instead of startTimeIso/endTimeIso).' },
            description: { type: 'string', description: 'Optional description.' },
            attendees: {
              type: 'array',
              description: 'Optional email addresses to invite (sends invite emails).',
              items: { type: 'string' },
            },
            recurrenceRule: {
              type: 'string',
              description: 'Optional RRULE such as "FREQ=YEARLY", "FREQ=MONTHLY", or "RRULE:FREQ=WEEKLY;BYDAY=MO".',
            },
            transparency: {
              type: 'string',
              description: '"opaque" (busy, default) or "transparent" (free / non-blocking).',
              enum: ['opaque', 'transparent'],
            },
          },
          required: ['summary'],
        },
      },
      execute: async (args) => {
        const res = await createEventFn({
          summary: String(args.summary || ''),
          startTimeIso: typeof args.startTimeIso === 'string' ? args.startTimeIso : undefined,
          endTimeIso: typeof args.endTimeIso === 'string' ? args.endTimeIso : undefined,
          allDayDate: typeof args.allDayDate === 'string' ? args.allDayDate : undefined,
          description: typeof args.description === 'string' ? args.description : undefined,
          attendees: Array.isArray(args.attendees) ? args.attendees.map(String) : undefined,
          recurrenceRule: typeof args.recurrenceRule === 'string' ? args.recurrenceRule : undefined,
          transparency:
            args.transparency === 'opaque' || args.transparency === 'transparent'
              ? args.transparency
              : undefined,
        });
        if (res.startsWith('Error:')) {
          return { result: res };
        }
        return {
          result: res,
          receipt: `Calendar created: "${String(args.summary).replace(/[\r\n\x00-\x1F\x7F\u0085\u2028\u2029\u202A-\u202E\u2066-\u2069]+/g, ' ').trim().slice(0, 120)}"`,
        };
      },
    },
    {
      declaration: {
        name: 'updateCalendarEvent',
        description: `Update an existing ${provider.backend === 'google' ? 'Google ' : ''}Calendar event using its eventId from listCalendarEvents.`,
        parametersJsonSchema: {
          type: 'object',
          properties: {
            eventId: { type: 'string', description: 'Calendar event ID.' },
            summary: { type: 'string', description: 'New title (optional).' },
            startTimeIso: { type: 'string', description: 'New start ISO 8601 time (optional).' },
            endTimeIso: { type: 'string', description: 'New end ISO 8601 time (optional).' },
            allDayDate: { type: 'string', description: 'Convert to all-day event on YYYY-MM-DD (optional).' },
            description: { type: 'string', description: 'New description (optional).' },
            attendees: {
              type: 'array',
              description: 'Optional replacement attendee emails.',
              items: { type: 'string' },
            },
            recurrenceRule: {
              type: 'string',
              description: 'Optional RRULE such as "FREQ=YEARLY".',
            },
            transparency: {
              type: 'string',
              description: '"opaque" (busy) or "transparent" (free / non-blocking).',
              enum: ['opaque', 'transparent'],
            },
          },
          required: ['eventId'],
        },
      },
      execute: async (args) => {
        const res = await updateEventFn({
          eventId: String(args.eventId || ''),
          summary: typeof args.summary === 'string' ? args.summary : undefined,
          startTimeIso: typeof args.startTimeIso === 'string' ? args.startTimeIso : undefined,
          endTimeIso: typeof args.endTimeIso === 'string' ? args.endTimeIso : undefined,
          allDayDate: typeof args.allDayDate === 'string' ? args.allDayDate : undefined,
          description: typeof args.description === 'string' ? args.description : undefined,
          attendees: Array.isArray(args.attendees) ? args.attendees.map(String) : undefined,
          recurrenceRule: typeof args.recurrenceRule === 'string' ? args.recurrenceRule : undefined,
          transparency:
            args.transparency === 'opaque' || args.transparency === 'transparent'
              ? args.transparency
              : undefined,
        });
        if (res.startsWith('Error:')) {
          return { result: res };
        }
        return {
          result: res,
          receipt: `Calendar updated: event ${String(args.eventId).replace(/[\r\n\x00-\x1F\x7F\u0085\u2028\u2029\u202A-\u202E\u2066-\u2069]+/g, ' ').trim().slice(0, 120)}`,
        };
      },
    },
    {
      declaration: {
        name: 'deleteCalendarEvent',
        description: `Delete a ${provider.backend === 'google' ? 'Google ' : ''}Calendar event by its eventId.`,
        parametersJsonSchema: {
          type: 'object',
          properties: {
            eventId: { type: 'string', description: 'Calendar event ID to delete.' },
          },
          required: ['eventId'],
        },
      },
      execute: async (args) => {
        const eventId = String(args.eventId || '');
        const res = await deleteEventFn(eventId);
        if (res.startsWith('Error:')) {
          return { result: res };
        }
        return {
          result: res,
          receipt: `Calendar deleted: event ${eventId.replace(/[\r\n\x00-\x1F\x7F\u0085\u2028\u2029\u202A-\u202E\u2066-\u2069]+/g, ' ').trim().slice(0, 120)}`,
        };
      },
    },
  ];
}
