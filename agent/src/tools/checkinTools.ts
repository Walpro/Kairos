import {
  buildDailyCheckinState,
  formatLocalHm,
  getTodayCalendarSummarySafely,
  parseLoopPulse,
  saveDailyCheckin,
  type CheckinItemUpdate,
  type MilestoneDeltaUpdate,
} from '../checkin';
import { isValidYmd } from '../google';
import type { CalendarProvider } from '../providers/calendar';
import { formatLocalYmd, type KairosTool } from './index';
import { readOpenInboxItems } from './vaultTools';

export function createCheckinTools(
  vaultDir: string,
  calendarProvider?: CalendarProvider
): KairosTool[] {
  return [
    {
      declaration: {
        name: 'getDailyCheckinStatus',
        description:
          'Read active goals from vault/09-Goals/, which goals are relevant for a given date (default today), current checked states, comments, evening note, and rolling 7d/28d momentum.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            date: {
              type: 'string',
              description: 'Optional date in YYYY-MM-DD format (defaults to today in user timezone).',
            },
          },
        },
      },
      execute: async (args, ctx) => {
        const rawDate = typeof args.date === 'string' && args.date.trim() ? args.date.trim() : '';
        const dateYmd = rawDate || formatLocalYmd(ctx.now, ctx.timezone);
        if (!isValidYmd(dateYmd)) {
          return { result: `Error: Invalid date "${dateYmd}" (expected YYYY-MM-DD).` };
        }
        const isToday = dateYmd === formatLocalYmd(ctx.now, ctx.timezone);
        const calendarSummary = isToday
          ? await getTodayCalendarSummarySafely(calendarProvider, ctx.timezone, ctx.now)
          : undefined;
        let openInboxItems: string[] = [];
        try {
          openInboxItems = readOpenInboxItems(vaultDir);
        } catch {
          openInboxItems = [];
        }
        const state = buildDailyCheckinState({
          vaultDir,
          todayYmd: dateYmd,
          timezone: ctx.timezone,
          calendarSummary,
          openInboxItems,
        });
        return {
          result: JSON.stringify(
            {
              dateYmd: state.dateYmd,
              visionText: state.visionText,
              momentumSummary: state.momentumSummary,
              relevantItems: state.relevantItems,
              otherItems: state.otherItems,
              eveningNote: state.eveningNote,
            },
            null,
            2
          ),
        };
      },
    },
    {
      declaration: {
        name: 'saveDailyCheckin',
        description:
          'Record daily goal checklist completions, per-item comments, and/or an evening note into plain Markdown vault/09-Goals/Checkins.md. Always use this tool when the user reports completing or skipping a habit/goal or gives an evening check-in note.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            date: {
              type: 'string',
              description: 'Optional date in YYYY-MM-DD format (defaults to today in user timezone).',
            },
            items: {
              type: 'array',
              description: 'List of goal updates matching by goal slug/id or unique title substring.',
              items: {
                type: 'object',
                properties: {
                  goal: {
                    type: 'string',
                    description: 'Goal slug/id or unique substring of its title from 09-Goals/.',
                  },
                  done: {
                    type: 'boolean',
                    description: 'True if completed (or MVD met), false if skipped/unchecked.',
                  },
                  comment: {
                    type: 'string',
                    description: 'Optional short evidence note or reason (max 280 chars).',
                  },
                },
                required: ['goal', 'done'],
              },
            },
            eveningNote: {
              type: 'string',
              description: 'Optional day-level reflection or evening note (max 1000 chars).',
            },
            loopPulse: {
              type: 'string',
              description: 'Optional daily habit-loop calibration pulse: "smooth", "mvd", or "friction".',
            },
            milestoneGoal: {
              type: 'string',
              description: 'Optional goal slug/title to increment or decrement its milestone counter (projects, races, books).',
            },
            milestoneDelta: {
              type: 'number',
              description: 'Optional milestone delta (+1 or -1; defaults to +1 when milestoneGoal is set).',
            },
          },
        },
      },
      execute: async (args, ctx) => {
        const rawDate = typeof args.date === 'string' && args.date.trim() ? args.date.trim() : '';
        const dateYmd = rawDate || formatLocalYmd(ctx.now, ctx.timezone);
        if (!isValidYmd(dateYmd)) {
          return { result: `Error: Invalid date "${dateYmd}" (expected YYYY-MM-DD).` };
        }

        const updates: CheckinItemUpdate[] = [];
        if (Array.isArray(args.items)) {
          if (args.items.length > 50) {
            return { result: 'Error: Too many check-in items (maximum 50 per call).' };
          }
          for (const rawItem of args.items) {
            if (!rawItem || typeof rawItem !== 'object') continue;
            const goal = typeof rawItem.goal === 'string' ? rawItem.goal.trim() : '';
            if (!goal || typeof rawItem.done !== 'boolean') continue;
            updates.push({
              goal,
              done: rawItem.done,
              ...(typeof rawItem.comment === 'string' ? { comment: rawItem.comment } : {}),
            });
          }
        }

        const hasEveningNote = typeof args.eveningNote === 'string';
        const rawPulse = typeof args.loopPulse === 'string' ? args.loopPulse.trim().toLowerCase() : '';
        const parsedPulse = rawPulse ? parseLoopPulse(rawPulse) : undefined;
        if (rawPulse && !parsedPulse) {
          return { result: 'Error: loopPulse must be "smooth", "mvd", or "friction".' };
        }
        const milestoneDeltas: MilestoneDeltaUpdate[] = [];
        if (typeof args.milestoneGoal === 'string' && args.milestoneGoal.trim()) {
          if (args.milestoneDelta !== undefined && args.milestoneDelta !== 1 && args.milestoneDelta !== -1) {
            return { result: 'Error: milestoneDelta must be 1 or -1.' };
          }
          const rawDelta: 1 | -1 = args.milestoneDelta === -1 ? -1 : 1;
          milestoneDeltas.push({ goal: args.milestoneGoal.trim(), delta: rawDelta });
        }

        if (updates.length === 0 && !hasEveningNote && !parsedPulse && milestoneDeltas.length === 0) {
          return {
            result: 'Error: Provide at least one item update, milestoneGoal, loopPulse, or eveningNote.',
          };
        }

        const res = saveDailyCheckin({
          vaultDir,
          dateYmd,
          items: updates,
          milestoneDeltas,
          loopPulse: parsedPulse,
          eveningNote: hasEveningNote ? String(args.eveningNote) : undefined,
          updatedHm: formatLocalHm(ctx.now, ctx.timezone),
        });

        if (
          res.matchedCount === 0 &&
          res.milestoneUpdatesCount === 0 &&
          !res.loopPulseUpdated &&
          !res.eveningNoteUpdated
        ) {
          return {
            result:
              'Error: No matching goals found in vault/09-Goals/. Call getDailyCheckinStatus first to check valid goal IDs.',
          };
        }

        return {
          result: `Saved check-in for ${res.dateYmd}: ${res.completedCount}/${res.totalRelevant} relevant goal(s) done.`,
          receipt: res.receipt,
        };
      },
    },
  ];
}
