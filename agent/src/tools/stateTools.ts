import type { KairosDb } from '../db';
import { isValidYmd } from '../google';
import { formatLocalDateTime, type KairosTool } from './index';

export function createStateTools(db: KairosDb): KairosTool[] {
  return [
    {
      declaration: {
        name: 'scheduleReminder',
        description: 'Schedule a Telegram reminder notification either after delayMinutes OR at an exact ISO timestamp (triggerAtIso). Use addBriefingAgendaItem instead if the user wants it mentioned in a future morning briefing.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            message: {
              type: 'string',
              description: 'Reminder message text to send.',
            },
            delayMinutes: {
              type: 'number',
              description: 'Number of minutes from now before sending the reminder.',
            },
            triggerAtIso: {
              type: 'string',
              description: 'Absolute ISO 8601 timestamp with timezone offset (e.g. "2026-12-26T09:00:00+01:00").',
            },
          },
          required: ['message'],
        },
      },
      execute: async (args, ctx) => {
        const message = String(args.message || '').trim();
        if (!message) return { result: 'Error: Reminder message cannot be empty.' };

        let targetTimeMs: number | null = null;
        if (typeof args.triggerAtIso === 'string' && args.triggerAtIso.trim()) {
          const parsed = Date.parse(args.triggerAtIso.trim());
          if (!Number.isFinite(parsed)) {
            return { result: `Error: Invalid triggerAtIso timestamp "${args.triggerAtIso}".` };
          }
          if (parsed <= ctx.now.getTime()) {
            return { result: 'Error: triggerAtIso must be in the future.' };
          }
          targetTimeMs = parsed;
        } else if (typeof args.delayMinutes === 'number' && Number.isFinite(args.delayMinutes)) {
          if (args.delayMinutes <= 0) {
            return { result: 'Error: delayMinutes must be greater than 0.' };
          }
          targetTimeMs = ctx.now.getTime() + args.delayMinutes * 60_000;
        } else {
          return { result: 'Error: Provide either triggerAtIso or delayMinutes.' };
        }

        const row = db.addReminder(ctx.chatId, message, targetTimeMs);
        const formatted = formatLocalDateTime(new Date(row.target_time), ctx.timezone);
        return {
          result: `Scheduled reminder #${row.id} for ${formatted}: "${row.message}"`,
          receipt: `Reminder #${row.id} scheduled for ${formatted}: "${row.message}"`,
        };
      },
    },
    {
      declaration: {
        name: 'listReminders',
        description: 'List all pending Telegram reminders.',
        parametersJsonSchema: {
          type: 'object',
          properties: {},
        },
      },
      execute: async (_args, ctx) => {
        const pending = db.listPendingReminders(ctx.chatId);
        if (pending.length === 0) {
          return { result: 'No pending reminders.' };
        }
        return {
          result: pending
            .map((r) => `#${r.id} | ${formatLocalDateTime(new Date(r.target_time), ctx.timezone)} | ${r.message}`)
            .join('\n'),
        };
      },
    },
    {
      declaration: {
        name: 'cancelReminder',
        description: 'Cancel a pending Telegram reminder by its numeric ID.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            id: {
              type: 'number',
              description: 'Numeric reminder ID from listReminders.',
            },
          },
          required: ['id'],
        },
      },
      execute: async (args) => {
        const id = Number(args.id);
        if (!Number.isInteger(id) || id <= 0) {
          return { result: 'Error: Reminder id must be a positive integer.' };
        }
        const cancelled = db.cancelReminder(id);
        if (!cancelled) {
          return { result: `Error: Pending reminder #${id} not found.` };
        }
        return {
          result: `Cancelled reminder #${id}.`,
          receipt: `Reminder #${id} cancelled`,
        };
      },
    },
    {
      declaration: {
        name: 'addBriefingAgendaItem',
        description: 'Add a note or reminder to be included in a future Morning Briefing on a specific date (YYYY-MM-DD), e.g. "Remind me in Monday\'s briefing to start the bot".',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            targetDate: {
              type: 'string',
              description: 'Target briefing date in YYYY-MM-DD format.',
            },
            text: {
              type: 'string',
              description: 'Item to mention in that morning briefing.',
            },
          },
          required: ['targetDate', 'text'],
        },
      },
      execute: async (args) => {
        const targetDate = String(args.targetDate || '').trim();
        const text = String(args.text || '').trim();
        if (!isValidYmd(targetDate)) {
          return { result: `Error: targetDate must be YYYY-MM-DD (got "${targetDate}").` };
        }
        if (!text) {
          return { result: 'Error: Briefing agenda text cannot be empty.' };
        }
        const row = db.addBriefingAgendaItem(targetDate, text);
        return {
          result: `Added briefing agenda #${row.id} for ${row.target_date}: "${row.text}"`,
          receipt: `Briefing agenda added for ${row.target_date}: "${row.text}"`,
        };
      },
    },
    {
      declaration: {
        name: 'listBriefingAgenda',
        description: 'List pending agenda items scheduled for upcoming Morning Briefings.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            targetDate: {
              type: 'string',
              description: 'Optional YYYY-MM-DD filter (returns items on or before this date).',
            },
          },
        },
      },
      execute: async (args) => {
        const targetDate =
          typeof args.targetDate === 'string' && args.targetDate.trim()
            ? args.targetDate.trim()
            : undefined;
        if (targetDate && !isValidYmd(targetDate)) {
          return { result: `Error: targetDate must be YYYY-MM-DD (got "${targetDate}").` };
        }
        const rows = db.listPendingBriefingAgenda(targetDate);
        if (rows.length === 0) {
          return { result: 'No pending briefing agenda items.' };
        }
        return {
          result: rows.map((r) => `#${r.id} | ${r.target_date} | ${r.text}`).join('\n'),
        };
      },
    },
  ];
}
