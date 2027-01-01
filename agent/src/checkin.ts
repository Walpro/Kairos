import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isValidYmd } from './google';
import { stripSpoofedReceipts } from './runtime';
import { safeVaultPath } from './security';

export const GOALS_REL_PATH = path.posix.join('09-Goals', 'Goals.md');
export const CHECKINS_REL_PATH = path.posix.join('09-Goals', 'Checkins.md');
export const LOOP_FEEDBACK_REL_PATH = path.posix.join('09-Goals', 'Loop-Feedback.md');
export const CHECKIN_NOTE_PROMPT_KV_KEY = 'checkin_note_prompt_v1';
export const DEFAULT_EVENING_CHECKIN_TIME = '21:00';
export const EVENING_CHECKIN_LAST_DATE_KV_KEY = 'last_evening_checkin_date_v1';
export const LAST_HEADLESS_CHECKIN_KV_KEY = 'last_headless_checkin_v1';

const MAX_GOAL_FILE_BYTES = 64_000;
const MAX_GOALS_SAVE_CHARS = 32_000;
const MAX_CHECKINS_FILE_BYTES = 512_000;
const MAX_FEEDBACK_FILE_BYTES = 256_000;
const MAX_FEEDBACK_ENTRY_CHARS = 600;
const MAX_COMMENT_CHARS = 280;
const MAX_EVENING_NOTE_CHARS = 1_000;
const MAX_TITLE_CHARS = 120;
const MAX_MVD_CHARS = 140;
const MAX_WHY_CHARS = 200;
const MAX_PILLAR_CHARS = 48;
const MAX_UNIT_CHARS = 40;
const MAX_MILESTONE_LABEL_CHARS = 60;
const MAX_SHORT_LABEL_CHARS = 22;
const MAX_TELEGRAM_BUTTONS = 8;
const MAX_CALLBACK_DATA_BYTES = 64;
const BUSY_CALENDAR_THRESHOLD = 4;

const DAY_MS = 86_400_000;
const WEEKDAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
type WeekdaySlug = (typeof WEEKDAY_NAMES)[number];
const WEEKDAY_SET = new Set<string>(WEEKDAY_NAMES);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'into', 'every',
  'day', 'days', 'week', 'weeks', 'month', 'months', 'time', 'min', 'mins',
  'minutes', 'hour', 'hours', 'per', 'stay', 'keep', 'get', 'make', 'more',
  'less', 'not', 'but', 'all', 'one', 'two', 'three', 'about', 'after',
  'before', 'daily', 'weekly', 'biweekly', 'monthly', 'weekdays', 'weekends',
]);

export type GoalKind = 'habit' | 'project';
export type GoalTargetKind = 'daily' | 'weekdays' | 'weekly' | 'biweekly' | 'monthly' | 'project';
export type GoalRelevancePriority = 'high' | 'normal' | 'bonus';
export type LoopPulse = 'smooth' | 'mvd' | 'friction';
export type SprintPaceStatus = 'ahead' | 'on_pace' | 'behind';
export type CheckinViewMode = 'main' | 'milestones' | 'more' | 'progress';
export type CheckinCallbackAction =
  | 't'
  | 'all'
  | 'note'
  | 'msmenu'
  | 'ms'
  | 'msd'
  | 'back'
  | 'fb'
  | 'more'
  | 'prog';

export interface ParsedGoal {
  id: string;
  title: string;
  /** Phone-friendly label (≤ 22 chars): `short:` meta, else title-cased `[slug]`, else truncated title. */
  shortLabel: string;
  kind: GoalKind;
  section: string;
  sourceFile: string;
  targetKind: GoalTargetKind;
  targetCount: number; // per week for daily/weekdays/weekly; 1 for biweekly/monthly; 0 for project
  pillar?: string;
  sprintTarget?: number;
  annualTarget?: number;
  unit?: string;
  why?: string;
  milestoneTarget?: number;
  milestoneLabel?: string;
  daysOfWeek?: WeekdaySlug[];
  daysOfMonth?: number[];
  mvd?: string;
  keywords: string[];
}

export interface ParsedVaultGoals {
  visionText: string;
  goals: ParsedGoal[];
}

export interface CheckinEntryRecord {
  goalId: string;
  title: string;
  done: boolean;
  comment: string;
  updatedHm?: string;
}

export interface MilestoneEntryRecord {
  goalId: string;
  title: string;
  count: number;
  comment: string;
  updatedHm?: string;
}

export interface DayCheckinRecord {
  dateYmd: string;
  entries: Map<string, CheckinEntryRecord>;
  milestones: Map<string, MilestoneEntryRecord>;
  loopPulse?: LoopPulse;
  eveningNote: string;
}

export interface GoalRelevanceItem {
  id: string;
  title: string;
  shortLabel: string;
  kind: GoalKind;
  section: string;
  pillar?: string;
  targetKind: GoalTargetKind;
  targetLabel: string;
  unit?: string;
  why?: string;
  mvd?: string;
  quarterLabel: string;
  sprintDone: number;
  sprintTarget?: number;
  sprintExpectedByToday?: number;
  sprintPaceDelta?: number;
  sprintPaceStatus?: SprintPaceStatus;
  yearDone: number;
  annualTarget?: number;
  milestoneTarget?: number;
  milestoneLabel?: string;
  milestoneDoneQuarter: number;
  milestoneDoneYear: number;
  milestoneTodayCount: number;
  relevantToday: boolean;
  priority: GoalRelevancePriority;
  reasons: string[];
  suggestMvd: boolean;
  doneToday: boolean;
  commentToday: string;
  weekDone: number;
  weekTarget: number;
  done7d: number;
  expected7d: number;
  pct7d: number;
  done28d: number;
  expected28d: number;
  pct28d: number;
  missedYesterday: boolean;
}

export interface MomentumSummary {
  activeGoalsCount: number;
  relevantCount: number;
  completedRelevantCount: number;
  avgPct7d: number | null;
  avgPct28d: number | null;
  busyCalendarDay: boolean;
  calendarEventCountToday: number;
  quarterLabel: string;
  dayOfQuarter: number;
  daysInQuarter: number;
  todayPulse: LoopPulse | null;
  pulseCounts7d: { smooth: number; mvd: number; friction: number };
  loopCoachNote: string;
}

export interface RecentCheckinDaySummary {
  dateYmd: string;
  doneCount: number;
  totalCount: number;
  loopPulse: LoopPulse | null;
  eveningNote: string;
}

export interface DailyCheckinState {
  dateYmd: string;
  visionText: string;
  relevantItems: GoalRelevanceItem[];
  otherItems: GoalRelevanceItem[];
  eveningNote: string;
  momentumSummary: MomentumSummary;
  recentDays: RecentCheckinDaySummary[];
}

export interface CheckinItemUpdate {
  goal: string;
  done: boolean;
  comment?: string;
}

export interface MilestoneDeltaUpdate {
  goal: string;
  delta: 1 | -1;
  comment?: string;
}

export interface SaveCheckinResult {
  dateYmd: string;
  completedCount: number;
  totalRelevant: number;
  matchedCount: number;
  milestoneUpdatesCount: number;
  loopPulseUpdated: boolean;
  eveningNoteUpdated: boolean;
  receipt: string;
  state: DailyCheckinState;
}

export interface ParsedEveningCheckinTime {
  enabled: boolean;
  timeHm: string | null;
  invalidReason?: string;
}

export function parseEveningCheckinTime(raw: string | undefined): ParsedEveningCheckinTime {
  if (raw === undefined || raw.trim() === '') {
    return { enabled: true, timeHm: DEFAULT_EVENING_CHECKIN_TIME };
  }
  const norm = raw.trim().toLowerCase();
  if (norm === 'off' || norm === 'none' || norm === 'disabled' || norm === 'false') {
    return { enabled: false, timeHm: null };
  }
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(norm);
  if (!m) {
    return {
      enabled: false,
      timeHm: null,
      invalidReason: `Invalid EVENING_CHECKIN_TIME "${raw.trim()}" (expected 24h HH:MM or "off").`,
    };
  }
  return { enabled: true, timeHm: `${m[1]}:${m[2]}` };
}

export function formatLocalHm(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
}

function readRegularFileNoFollow(
  filePath: string,
  maxBytes: number
): { ok: true; text: string; truncated: boolean } | { ok: false; code: string } {
  const noFollowFlag = (fs.constants as any).O_NOFOLLOW ?? 0;
  const nonBlockFlag = (fs.constants as any).O_NONBLOCK ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollowFlag | nonBlockFlag);
  } catch (err: any) {
    return { ok: false, code: String(err?.code || 'ERR') };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, code: 'NOT_REGULAR_FILE' };
    }
    const truncated = stat.size > maxBytes;
    const size = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(size);
    const bytesRead = fs.readSync(fd, buf, 0, size, 0);
    return { ok: true, text: buf.subarray(0, bytesRead).toString('utf8'), truncated };
  } catch (err: any) {
    return { ok: false, code: String(err?.code || 'ERR') };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error
    }
  }
}

function assertNoSymlinkInsideVault(vaultDir: string, resolvedTarget: string): void {
  const resolvedRoot = path.resolve(vaultDir);
  let realRoot = resolvedRoot;
  if (fs.existsSync(resolvedRoot)) {
    const rootLstat = fs.lstatSync(resolvedRoot);
    if (rootLstat.isSymbolicLink()) {
      throw new Error('Refusing to access symlinked vault directory');
    }
    realRoot = fs.realpathSync(resolvedRoot);
  }

  let probe = resolvedTarget;
  while (probe !== resolvedRoot) {
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(probe);
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        st = null;
      } else {
        throw err;
      }
    }
    if (st) {
      if (st.isSymbolicLink()) {
        throw new Error('Refusing to access symlinked path inside 09-Goals/');
      }
      const realProbe = fs.realpathSync(probe);
      if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) {
        throw new Error('Symlink traversal blocked inside 09-Goals/');
      }
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
}

function stripInvisibleChars(raw: string): string {
  return raw.replace(
    /[\u0085\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFE0E\uFE0F\uFEFF]/g,
    ''
  );
}

function neutralizeInlineDelimiters(raw: string): string {
  let out = raw;
  let prev: string;
  do {
    prev = out;
    out = out
      .replace(/_\(\d{2}:\d{2}\)_/g, '')
      .replace(/\s+/g, ' ')
      .replace(/\s+—\s+/g, ' - ')
      .replace(/—/g, '-');
  } while (out !== prev);
  return out.trim();
}

export function sanitizeCheckinComment(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripSpoofedReceipts(
    stripInvisibleChars(raw)
      .replace(/[\x00-\x1F\x7F]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  ).replace(/^(?:#{1,6}|>+|\s*-\s*\[[ xX]\])\s*/g, '');
  return neutralizeInlineDelimiters(cleaned).slice(0, MAX_COMMENT_CHARS).trim();
}

export function sanitizeEveningNote(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const normalized = stripInvisibleChars(raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n'))
    .replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '');
  const stripped = stripSpoofedReceipts(normalized);
  const lines = stripped
    .split('\n')
    .map((line) =>
      line
        .trimEnd()
        .replace(/^\s*\*\*(Loop Pulse|Evening Note):\*\*\s*/i, '$1: ')
    )
    .slice(0, 12);
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n').slice(0, MAX_EVENING_NOTE_CHARS).trim();
}

function getDisplayMilestoneCount(item: GoalRelevanceItem): number {
  return item.targetKind === 'project'
    ? Math.max(item.yearDone, item.milestoneDoneYear)
    : item.milestoneDoneYear;
}

function sanitizeGoalText(raw: string, maxLen: number): string {
  const cleaned = stripSpoofedReceipts(
    stripInvisibleChars(raw)
      .replace(/[\x00-\x1F\x7F]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
  return neutralizeInlineDelimiters(cleaned).slice(0, maxLen).trim();
}

function slugifyGoalId(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  return slug || 'goal';
}

function extractKeywords(title: string, extra?: string): string[] {
  const result = new Set<string>();
  if (extra) {
    for (const part of extra.split(',')) {
      const kw = part.trim().toLowerCase().replace(/[^a-z0-9äöüß+-]/g, '');
      if (kw.length >= 2) result.add(kw);
    }
  }
  for (const token of title.toLowerCase().split(/[^a-z0-9äöüß]+/i)) {
    if (token.length >= 3 && !STOP_WORDS.has(token) && !/^\d+$/.test(token)) {
      result.add(token);
    }
  }
  return Array.from(result).slice(0, 16);
}

function stripHtmlComments(markdown: string): string {
  // Linear O(n) scanner to avoid ReDoS on repeated unclosed "<!--" sequences
  let out = '';
  let pos = 0;
  while (pos < markdown.length) {
    const start = markdown.indexOf('<!--', pos);
    if (start === -1) {
      out += markdown.slice(pos);
      break;
    }
    out += markdown.slice(pos, start);
    const end = markdown.indexOf('-->', start + 4);
    if (end === -1) {
      break;
    }
    pos = end + 3;
  }
  return out;
}

function parseDaysSpec(raw: string | undefined): {
  daysOfWeek?: WeekdaySlug[];
  daysOfMonth?: number[];
} {
  if (!raw) return {};
  const norm = raw.trim().toLowerCase();
  if (!norm || norm === 'daily' || norm === 'every day' || norm === 'everyday') {
    return { daysOfWeek: [...WEEKDAY_NAMES] };
  }
  if (norm === 'weekdays' || norm === 'weekday') {
    return { daysOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri'] };
  }
  if (norm === 'weekends' || norm === 'weekend') {
    return { daysOfWeek: ['sat', 'sun'] };
  }

  const weekDays: WeekdaySlug[] = [];
  const monthDays: number[] = [];
  for (const part of norm.split(/[,/\s]+/)) {
    const clean = part.trim();
    if (!clean) continue;
    const prefix = clean.slice(0, 3);
    if (WEEKDAY_SET.has(prefix)) {
      const slug = prefix as WeekdaySlug;
      if (!weekDays.includes(slug)) weekDays.push(slug);
      continue;
    }
    if (/^\d{1,2}$/.test(clean)) {
      const d = Number(clean);
      if (d >= 1 && d <= 31 && !monthDays.includes(d)) {
        monthDays.push(d);
      }
    }
  }
  return {
    ...(weekDays.length > 0 ? { daysOfWeek: weekDays } : {}),
    ...(monthDays.length > 0 ? { daysOfMonth: monthDays.sort((a, b) => a - b) } : {}),
  };
}

function parseTargetSpec(
  rawTarget: string | undefined,
  title: string,
  defaultKind: GoalKind
): { targetKind: GoalTargetKind; targetCount: number; inferredDays?: WeekdaySlug[] } {
  const norm = (rawTarget || '').trim().toLowerCase();

  if (norm) {
    if (norm === 'daily' || norm === '7/week' || norm === '7x/week') {
      return { targetKind: 'daily', targetCount: 7, inferredDays: [...WEEKDAY_NAMES] };
    }
    if (norm === 'weekdays' || norm === '5/week' || norm === '5x/week') {
      return { targetKind: 'weekdays', targetCount: 5 };
    }
    const perWeekMatch = /^([1-7])\s*(?:x|times?)?\s*(?:\/|per|a)?\s*(?:week|wk|w)$/.exec(norm);
    if (perWeekMatch) {
      const count = Number(perWeekMatch[1]);
      return {
        targetKind: count === 7 ? 'daily' : count === 5 ? 'weekdays' : 'weekly',
        targetCount: count,
      };
    }
    if (norm === 'biweekly' || norm === '1/14d' || norm === 'fortnightly') {
      return { targetKind: 'biweekly', targetCount: 1 };
    }
    if (norm === 'monthly' || norm === '1/month' || norm === '1/30d') {
      return { targetKind: 'monthly', targetCount: 1 };
    }
    if (norm === 'project' || norm === 'milestone' || norm === 'odyssey') {
      return { targetKind: 'project', targetCount: 0 };
    }
  }

  if (defaultKind === 'project') {
    return { targetKind: 'project', targetCount: 0 };
  }

  // Infer naturally from freeform bullet text
  if (/\b(every\s*day|daily)\b/i.test(title)) {
    return { targetKind: 'daily', targetCount: 7, inferredDays: [...WEEKDAY_NAMES] };
  }
  if (/\bweekdays?\b/i.test(title)) {
    return { targetKind: 'weekdays', targetCount: 5, inferredDays: ['mon', 'tue', 'wed', 'thu', 'fri'] };
  }
  if (/\bweekends?\b/i.test(title)) {
    return { targetKind: 'weekly', targetCount: 2, inferredDays: ['sat', 'sun'] };
  }
  const freqMatch = /\b([1-7])\s*(?:x|times?)\s*(?:a|per|\/)\s*week\b/i.exec(title);
  if (freqMatch) {
    const count = Number(freqMatch[1]);
    return { targetKind: count === 7 ? 'daily' : 'weekly', targetCount: count };
  }
  if (/\b(biweekly|every\s+two\s+weeks|every\s+2\s+weeks)\b/i.test(title)) {
    return { targetKind: 'biweekly', targetCount: 1 };
  }
  if (/\bmonthly|every\s+month\b/i.test(title)) {
    return { targetKind: 'monthly', targetCount: 1 };
  }
  for (const dayName of ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']) {
    if (new RegExp(`\\bevery\\s+${dayName}\\b`, 'i').test(title)) {
      return {
        targetKind: 'weekly',
        targetCount: 1,
        inferredDays: [dayName.slice(0, 3) as WeekdaySlug],
      };
    }
  }

  // Freeform habit bullet fallback
  return { targetKind: 'daily', targetCount: 7 };
}

export function parseLoopPulse(raw: unknown): LoopPulse | undefined {
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === 'smooth' || norm === 'mvd' || norm === 'friction') return norm;
  return undefined;
}

function parsePositiveIntInRange(raw: string | undefined, min: number, max: number): number | undefined {
  if (!raw) return undefined;
  const m = /^(\d+)$/.exec(raw.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n < min || n > max) return undefined;
  return n;
}

function parseMilestoneSpec(raw: string | undefined): { milestoneTarget?: number; milestoneLabel?: string } {
  if (!raw) return {};
  const cleaned = sanitizeGoalText(raw, MAX_MILESTONE_LABEL_CHARS);
  if (!cleaned) return {};
  const rangeMatch = /^(\d{1,3})\s*[-–]\s*(\d{1,3})\s+(.+)$/.exec(cleaned);
  if (rangeMatch) {
    const low = Number(rangeMatch[1]);
    const high = Number(rangeMatch[2]);
    if (low >= 1 && high >= low && high <= 500) {
      return {
        milestoneTarget: low,
        milestoneLabel: sanitizeGoalText(`${rangeMatch[3]} (target ${low}-${high})`, MAX_MILESTONE_LABEL_CHARS),
      };
    }
  }
  const singleMatch = /^(\d{1,3})\s+(.+)$/.exec(cleaned);
  if (singleMatch) {
    const target = Number(singleMatch[1]);
    if (target >= 1 && target <= 500) {
      return {
        milestoneTarget: target,
        milestoneLabel: sanitizeGoalText(singleMatch[2], MAX_MILESTONE_LABEL_CHARS),
      };
    }
  }
  return { milestoneLabel: cleaned };
}

const SHORT_LABEL_UPPER_WORDS = new Set(['ai', 'ml', 'ui', 'ux', 'mvp', 'api', 'llm', 'pr', 'okr', 'kpi']);

function truncateLabel(raw: string, maxLen: number): string {
  return raw.length > maxLen ? `${raw.slice(0, maxLen - 1).trimEnd()}…` : raw;
}

function deriveShortLabel(
  explicitShort: string | undefined,
  explicitSlug: string | undefined,
  title: string
): string {
  if (explicitShort) {
    const s = sanitizeGoalText(stripSurroundingQuotes(explicitShort), MAX_SHORT_LABEL_CHARS);
    if (s) return s;
  }
  if (explicitSlug) {
    const words = explicitSlug
      .split(/[-_]+/)
      .filter(Boolean)
      .map((w) =>
        /\d/.test(w) || SHORT_LABEL_UPPER_WORDS.has(w) ? w.toUpperCase() : `${w[0].toUpperCase()}${w.slice(1)}`
      );
    const s = truncateLabel(words.join(' ').trim(), MAX_SHORT_LABEL_CHARS);
    if (s) return s;
  }
  return truncateLabel(title, MAX_SHORT_LABEL_CHARS);
}

function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function isGoalFileExcluded(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (!lower.endsWith('.md') || lower.startsWith('.')) return true;
  if (lower === 'checkins.md' || lower.includes('checkin')) return true;
  if (lower === 'loop-feedback.md' || lower.endsWith('-feedback.md') || lower.endsWith('_feedback.md')) return true;
  if (lower.endsWith('-log.md') || lower.endsWith('_log.md') || lower === 'habit-log.md') return true;
  return false;
}

export function parseVaultGoals(vaultDir: string): ParsedVaultGoals {
  let goalsDir: string;
  try {
    goalsDir = safeVaultPath(vaultDir, '09-Goals');
  } catch {
    return { visionText: '', goals: [] };
  }

  let dirStat: fs.Stats;
  try {
    assertNoSymlinkInsideVault(vaultDir, goalsDir);
    dirStat = fs.lstatSync(goalsDir);
  } catch {
    return { visionText: '', goals: [] };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { visionText: '', goals: [] };
  }

  let entries: fs.Dirent[];
  try {
    entries = fs
      .readdirSync(goalsDir, { withFileTypes: true })
      .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && !isGoalFileExcluded(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return { visionText: '', goals: [] };
  }

  const visionLines: string[] = [];
  const goals: ParsedGoal[] = [];
  const usedIds = new Set<string>();

  const reserveUniqueId = (baseSlug: string): string => {
    let candidate = baseSlug;
    let n = 2;
    while (usedIds.has(candidate)) {
      const suffix = `-${n}`;
      candidate = `${baseSlug.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`;
      n++;
    }
    usedIds.add(candidate);
    return candidate;
  };

  for (const entry of entries) {
    const filePath = path.join(goalsDir, entry.name);
    const readRes = readRegularFileNoFollow(filePath, MAX_GOAL_FILE_BYTES);
    if (!readRes.ok) continue;

    const cleanedContent = stripHtmlComments(readRes.text);
    const lines = cleanedContent.split(/\r?\n/);

    let currentSection = 'Goals';
    let sectionMode: 'vision' | 'skip' | 'project' | 'habit' = 'habit';

    for (const rawLine of lines) {
      const headingMatch = /^(#{1,4})\s+(.+)$/.exec(rawLine.trim());
      if (headingMatch) {
        const headingText = headingMatch[2].trim();
        currentSection = sanitizeGoalText(headingText, 80) || 'Goals';
        if (/^(?:current\s+goals|goals|202\d\s+goals)$/i.test(headingText)) {
          sectionMode = 'habit';
        } else if (/\b(?:vision|principle|principles|inspiration)\b/i.test(headingText)) {
          sectionMode = 'vision';
        } else if (/\b(?:archive|archived|completed|retired)\b/i.test(headingText)) {
          sectionMode = 'skip';
        } else if (/\b(?:odyssey|project|projects|quarter|this\s+quarter|milestone|milestones)\b/i.test(headingText)) {
          sectionMode = 'project';
        } else {
          sectionMode = 'habit';
        }
        continue;
      }

      if (sectionMode === 'skip') continue;

      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      if (sectionMode === 'vision') {
        const vLine = trimmed.replace(/^[-*]\s+/, '').trim();
        if (vLine && visionLines.join(' ').length < 500) {
          visionLines.push(sanitizeGoalText(vLine, 300));
        }
        continue;
      }

      const bulletMatch = /^\s*[-*]\s+(.+)$/.exec(rawLine);
      if (!bulletMatch) continue;
      let body = bulletMatch[1].trim();
      // Skip already completed checkbox items in Goals.md
      if (/^\[[xX]\]\s+/.test(body)) continue;
      body = body.replace(/^\[\s\]\s+/, '').trim();
      if (!body) continue;

      const segments = body.split('|').map((s) => s.trim()).filter(Boolean);
      const firstSegment = segments[0] || '';
      if (!firstSegment) continue;

      let explicitSlug: string | undefined;
      let rawTitle = firstSegment;
      const slugMatch = /^\[([a-zA-Z0-9_-]{1,32})\]\s+(.+)$/.exec(firstSegment);
      if (slugMatch) {
        explicitSlug = slugMatch[1].toLowerCase().slice(0, 32);
        rawTitle = slugMatch[2].trim();
      }

      const title = sanitizeGoalText(rawTitle, MAX_TITLE_CHARS);
      if (!title) continue;

      const meta: Record<string, string> = {};
      for (let i = 1; i < segments.length; i++) {
        const colonIdx = segments[i].indexOf(':');
        if (colonIdx <= 0) continue;
        const k = segments[i].slice(0, colonIdx).trim().toLowerCase();
        const v = segments[i].slice(colonIdx + 1).trim();
        if (k && v) meta[k] = v;
      }

      const defaultKind: GoalKind = sectionMode === 'project' ? 'project' : 'habit';
      const targetInfo = parseTargetSpec(meta.target, title, defaultKind);
      const kind: GoalKind = targetInfo.targetKind === 'project' ? 'project' : 'habit';

      let daysSpec = parseDaysSpec(meta.days);
      if (!daysSpec.daysOfWeek && !daysSpec.daysOfMonth) {
        const parenMatch = /\(([^)]+)\)/.exec(title);
        if (parenMatch) {
          daysSpec = parseDaysSpec(parenMatch[1]);
        }
      }
      if (!daysSpec.daysOfWeek && !daysSpec.daysOfMonth && targetInfo.inferredDays) {
        daysSpec.daysOfWeek = targetInfo.inferredDays;
      }

      const mvd = meta.mvd ? sanitizeGoalText(meta.mvd, MAX_MVD_CHARS) : undefined;
      const pillar = meta.pillar ? sanitizeGoalText(meta.pillar, MAX_PILLAR_CHARS) : undefined;
      const unit = meta.unit ? sanitizeGoalText(meta.unit, MAX_UNIT_CHARS) : undefined;
      const why = meta.why ? sanitizeGoalText(stripSurroundingQuotes(meta.why), MAX_WHY_CHARS) : undefined;
      const sprintTarget = parsePositiveIntInRange(meta.sprint || meta.q1, 1, 1000);
      const annualTarget = parsePositiveIntInRange(meta.annual || meta.year, 1, 2000);
      const milestone = parseMilestoneSpec(meta.milestone);
      const id = reserveUniqueId(explicitSlug ? slugifyGoalId(explicitSlug) : slugifyGoalId(title));
      const keywords = extractKeywords(
        `${title} ${pillar || ''} ${milestone.milestoneLabel || ''}`,
        meta.keywords
      );

      goals.push({
        id,
        title,
        shortLabel: deriveShortLabel(meta.short || meta.label, explicitSlug, title),
        kind,
        section: currentSection,
        sourceFile: entry.name,
        targetKind: targetInfo.targetKind,
        targetCount: targetInfo.targetCount,
        ...(pillar ? { pillar } : {}),
        ...(sprintTarget !== undefined ? { sprintTarget } : {}),
        ...(annualTarget !== undefined ? { annualTarget } : {}),
        ...(unit ? { unit } : {}),
        ...(why ? { why } : {}),
        ...(milestone.milestoneTarget !== undefined ? { milestoneTarget: milestone.milestoneTarget } : {}),
        ...(milestone.milestoneLabel ? { milestoneLabel: milestone.milestoneLabel } : {}),
        daysOfWeek: daysSpec.daysOfWeek,
        daysOfMonth: daysSpec.daysOfMonth,
        mvd: mvd || undefined,
        keywords,
      });
    }
  }

  return {
    visionText: visionLines.join(' ').trim().slice(0, 500),
    goals,
  };
}

function parseMilestoneEntryLine(line: string): MilestoneEntryRecord | null {
  const m = /^\s*-\s+\[milestone\]\s+\[([a-zA-Z0-9_-]{1,36})\]\s+\+(\d{1,3})\s+(.+)$/i.exec(line);
  if (!m) return null;
  const goalId = m[1].toLowerCase();
  const count = Number(m[2]);
  if (!Number.isInteger(count) || count < 0 || count > 999) return null;
  let rest = m[3].trim();

  let updatedHm: string | undefined;
  const timeMatch = /\s*_\((\d{2}:\d{2})\)_\s*$/.exec(rest);
  if (timeMatch) {
    updatedHm = timeMatch[1];
    rest = rest.slice(0, timeMatch.index).trim();
  }

  let title = rest;
  let comment = '';
  const dashIdx = rest.indexOf(' — ');
  if (dashIdx !== -1) {
    title = rest.slice(0, dashIdx).trim();
    comment = rest.slice(dashIdx + 3).trim();
  }

  return {
    goalId,
    title: sanitizeGoalText(title, MAX_MILESTONE_LABEL_CHARS) || goalId,
    count,
    comment: sanitizeCheckinComment(comment),
    updatedHm,
  };
}

function parseCheckinEntryLine(line: string): CheckinEntryRecord | null {
  const m = /^\s*-\s+\[([ xX])\]\s+(?:\[([a-zA-Z0-9_-]{1,36})\]\s+)?(.+)$/.exec(line);
  if (!m) return null;
  const done = m[1].toLowerCase() === 'x';
  const explicitId = m[2] ? m[2].toLowerCase() : '';
  let rest = m[3].trim();

  let updatedHm: string | undefined;
  const timeMatch = /\s*_\((\d{2}:\d{2})\)_\s*$/.exec(rest);
  if (timeMatch) {
    updatedHm = timeMatch[1];
    rest = rest.slice(0, timeMatch.index).trim();
  }

  let title = rest;
  let comment = '';
  const dashIdx = rest.indexOf(' — ');
  if (dashIdx !== -1) {
    title = rest.slice(0, dashIdx).trim();
    comment = rest.slice(dashIdx + 3).trim();
  }

  const goalId = explicitId || slugifyGoalId(title);
  if (!goalId) return null;

  return {
    goalId,
    title: sanitizeGoalText(title, MAX_TITLE_CHARS) || goalId,
    done,
    comment: sanitizeCheckinComment(comment),
    updatedHm,
  };
}

export function readCheckinHistory(
  vaultDir: string,
  opts: { failOnTruncated?: boolean } = {}
): Map<string, DayCheckinRecord> {
  const history = new Map<string, DayCheckinRecord>();
  let checkinsPath: string;
  try {
    checkinsPath = safeVaultPath(vaultDir, CHECKINS_REL_PATH);
    assertNoSymlinkInsideVault(vaultDir, checkinsPath);
  } catch (err) {
    if (opts.failOnTruncated) throw err;
    return history;
  }

  const readRes = readRegularFileNoFollow(checkinsPath, MAX_CHECKINS_FILE_BYTES);
  if (!readRes.ok) {
    if (opts.failOnTruncated && readRes.code !== 'ENOENT') {
      throw new Error(`Refusing to overwrite unreadable Checkins.md (${readRes.code}).`);
    }
    return history;
  }
  if (opts.failOnTruncated && readRes.truncated) {
    throw new Error(
      `Checkins.md exceeds ${MAX_CHECKINS_FILE_BYTES} bytes; refusing to overwrite to prevent truncating older history. Archive older entries first.`
    );
  }

  const lines = readRes.text.split(/\r?\n/);
  let currentRecord: DayCheckinRecord | null = null;
  const noteBuffer: string[] = [];

  const flushNote = () => {
    if (currentRecord && noteBuffer.length > 0) {
      currentRecord.eveningNote = sanitizeEveningNote(noteBuffer.join('\n'));
    }
    noteBuffer.length = 0;
  };

  for (const rawLine of lines) {
    const dateHeading = /^##\s+(\d{4}-\d{2}-\d{2})\s*$/.exec(rawLine.trim());
    if (dateHeading && isValidYmd(dateHeading[1])) {
      flushNote();
      const dateYmd = dateHeading[1];
      let rec = history.get(dateYmd);
      if (!rec) {
        rec = { dateYmd, entries: new Map(), milestones: new Map(), eveningNote: '' };
        history.set(dateYmd, rec);
      }
      currentRecord = rec;
      continue;
    }

    if (!currentRecord) continue;

    if (/^\s*>\s*/.test(rawLine)) {
      const stripped = rawLine.replace(/^\s*>\s?/, '');
      if (noteBuffer.length === 0) {
        const pulseHead = /^\*\*Loop Pulse:\*\*\s*(.*)$/i.exec(stripped);
        if (pulseHead) {
          const parsedPulse = parseLoopPulse(pulseHead[1]);
          if (parsedPulse) {
            currentRecord.loopPulse = parsedPulse;
          }
          continue;
        }
      }
      const noteHead = /^\*\*Evening Note:\*\*\s*(.*)$/i.exec(stripped);
      if (noteHead) {
        noteBuffer.push(noteHead[1]);
      } else if (noteBuffer.length > 0 || stripped.trim().length > 0) {
        noteBuffer.push(stripped);
      }
      continue;
    }

    const parsedMilestone = parseMilestoneEntryLine(rawLine);
    if (parsedMilestone) {
      currentRecord.milestones.set(parsedMilestone.goalId, parsedMilestone);
      continue;
    }

    const parsedEntry = parseCheckinEntryLine(rawLine);
    if (parsedEntry) {
      currentRecord.entries.set(parsedEntry.goalId, parsedEntry);
    }
  }
  flushNote();

  return history;
}

function serializeCheckinsMarkdown(history: Map<string, DayCheckinRecord>): string {
  const dates = Array.from(history.keys()).sort((a, b) => b.localeCompare(a));
  const out: string[] = ['# Daily Check-Ins', ''];

  for (const dateYmd of dates) {
    const rec = history.get(dateYmd)!;
    if (rec.entries.size === 0 && rec.milestones.size === 0 && !rec.loopPulse && !rec.eveningNote) continue;
    out.push(`## ${dateYmd}`);
    for (const entry of rec.entries.values()) {
      const box = entry.done ? 'x' : ' ';
      const safeTitle = sanitizeGoalText(entry.title, MAX_TITLE_CHARS) || entry.goalId;
      const safeComment = sanitizeCheckinComment(entry.comment);
      const commentPart = safeComment ? ` — ${safeComment}` : '';
      const timePart = entry.updatedHm ? ` _(${entry.updatedHm})_` : '';
      out.push(`- [${box}] [${entry.goalId}] ${safeTitle}${commentPart}${timePart}`);
    }
    for (const ms of rec.milestones.values()) {
      if (ms.count <= 0) continue;
      const safeTitle = sanitizeGoalText(ms.title, MAX_MILESTONE_LABEL_CHARS) || ms.goalId;
      const safeComment = sanitizeCheckinComment(ms.comment);
      const commentPart = safeComment ? ` — ${safeComment}` : '';
      const timePart = ms.updatedHm ? ` _(${ms.updatedHm})_` : '';
      out.push(`- [milestone] [${ms.goalId}] +${ms.count} ${safeTitle}${commentPart}${timePart}`);
    }
    if (rec.loopPulse) {
      out.push(`> **Loop Pulse:** ${rec.loopPulse}`);
    }
    if (rec.eveningNote) {
      const noteLines = sanitizeEveningNote(rec.eveningNote).split('\n');
      if (noteLines.length > 0 && noteLines[0].trim()) {
        out.push(`> **Evening Note:** ${noteLines[0]}`);
        for (let i = 1; i < noteLines.length; i++) {
          out.push(noteLines[i] ? `> ${noteLines[i]}` : '>');
        }
      }
    }
    out.push('');
  }

  return `${out.join('\n').trimEnd()}\n`;
}

function writeCheckinsAtomically(vaultDir: string, content: string): void {
  const goalsDir = safeVaultPath(vaultDir, '09-Goals');
  const checkinsPath = safeVaultPath(vaultDir, CHECKINS_REL_PATH);

  assertNoSymlinkInsideVault(vaultDir, goalsDir);
  if (!fs.existsSync(goalsDir)) {
    fs.mkdirSync(goalsDir, { recursive: true, mode: 0o700 });
  }
  const dirStat = fs.lstatSync(goalsDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('Refusing to write Checkins.md inside non-directory or symlinked 09-Goals/');
  }

  assertNoSymlinkInsideVault(vaultDir, checkinsPath);

  const tmpName = `.checkins.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(goalsDir, tmpName);
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
    0o600
  );
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, 0o600);
  } catch (err) {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup
    }
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, checkinsPath);
}

// --- Pure UTC Date Arithmetic on YYYY-MM-DD ---

function ymdToNoonUtcMs(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return Date.UTC(y, m - 1, d, 12, 0, 0);
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  return new Date(ymdToNoonUtcMs(ymd) + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

function getWeekdaySlug(ymd: string): WeekdaySlug {
  const day = new Date(ymdToNoonUtcMs(ymd)).getUTCDay();
  return WEEKDAY_NAMES[day];
}

function getDayOfMonth(ymd: string): number {
  return Number(ymd.slice(8, 10));
}

function getQuarterBounds(ymd: string): {
  quarterLabel: string;
  startYmd: string;
  endYmd: string;
  dayOfQuarter: number;
  daysInQuarter: number;
} {
  const [y, m] = ymd.split('-').map(Number);
  const qIdx = Math.floor((m - 1) / 3); // 0..3
  const startMonth = qIdx * 3 + 1;
  const endMonth = startMonth + 2;
  const lastDay = new Date(Date.UTC(y, endMonth, 0, 12, 0, 0)).getUTCDate();
  const startYmd = `${y}-${String(startMonth).padStart(2, '0')}-01`;
  const endYmd = `${y}-${String(endMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  const daysInQuarter = Math.round((ymdToNoonUtcMs(endYmd) - ymdToNoonUtcMs(startYmd)) / DAY_MS) + 1;
  const rawDay = Math.round((ymdToNoonUtcMs(ymd) - ymdToNoonUtcMs(startYmd)) / DAY_MS) + 1;
  return {
    quarterLabel: `Q${qIdx + 1}`,
    startYmd,
    endYmd,
    dayOfQuarter: Math.max(1, Math.min(daysInQuarter, rawDay)),
    daysInQuarter,
  };
}

export function renderProgressBar(done: number, target: number, width: number = 8): string {
  const safeWidth = Math.max(4, Math.min(16, Math.floor(width)));
  if (target <= 0) return '░'.repeat(safeWidth);
  const ratio = Math.max(0, Math.min(1, done / target));
  const filled = Math.round(ratio * safeWidth);
  return '▓'.repeat(filled) + '░'.repeat(safeWidth - filled);
}

const PULSE_CHOICES: Array<[LoopPulse, string]> = [
  ['smooth', '😌 Easy'],
  ['mvd', '🪶 Minimum'],
  ['friction', '😤 Hard'],
];

function formatPulseLabel(pulse: LoopPulse): string {
  return PULSE_CHOICES.find(([p]) => p === pulse)?.[1] ?? pulse;
}

function formatPaceLabel(status: SprintPaceStatus, delta: number): string {
  if (status === 'ahead') return `${Math.abs(delta)} ahead`;
  if (status === 'behind') return `${Math.abs(delta)} behind`;
  return 'on pace';
}

function getIsoWeekInfo(ymd: string): { weekDates: string[]; daysRemainingIncludingToday: number } {
  const utcDay = new Date(ymdToNoonUtcMs(ymd)).getUTCDay(); // 0=Sun..6=Sat
  const offsetFromMonday = (utcDay + 6) % 7; // Mon=0..Sun=6
  const mondayYmd = addDaysYmd(ymd, -offsetFromMonday);
  const weekDates: string[] = [];
  for (let i = 0; i < 7; i++) {
    weekDates.push(addDaysYmd(mondayYmd, i));
  }
  return {
    weekDates,
    daysRemainingIncludingToday: 7 - offsetFromMonday,
  };
}

function formatTargetLabel(goal: ParsedGoal): string {
  switch (goal.targetKind) {
    case 'daily':
      return 'daily';
    case 'weekdays':
      return 'weekdays (5/wk)';
    case 'weekly':
      return `${goal.targetCount}/week`;
    case 'biweekly':
      return 'biweekly';
    case 'monthly':
      return 'monthly';
    case 'project':
      return 'project';
  }
}

function extractCalendarEventLinesForDay(
  calendarSummary: string | undefined,
  todayYmd: string,
  timezone?: string
): string[] {
  if (!calendarSummary) return [];
  const clean = calendarSummary
    .replace(/<\/?untrusted_calendar_content[^>]*>/gi, '')
    .trim();
  if (
    !clean ||
    /no upcoming events|calendar disabled|calendar unavailable|error loading calendar|error fetching calendar events/i.test(
      clean
    )
  ) {
    return [];
  }

  const tomorrowYmd = addDaysYmd(todayYmd, 1);
  const tzForConvert = timezone || 'UTC';
  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && /^[-•*]|\d{2}:\d{2}|\d{4}-\d{2}-\d{2}/.test(l));

  return lines.filter((line) => {
    // 1. Check ISO timestamps (convert UTC/offset to local YYYY-MM-DD in timezone)
    const isoTsMatches = line.match(
      /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g
    );
    if (isoTsMatches && isoTsMatches.length > 0) {
      const localDates = isoTsMatches
        .map((ts) => {
          const ms = Date.parse(ts);
          if (!Number.isFinite(ms)) return '';
          try {
            return new Intl.DateTimeFormat('en-CA', {
              timeZone: tzForConvert,
              year: 'numeric',
              month: '2-digit',
              day: '2-digit',
            }).format(new Date(ms));
          } catch {
            return ts.slice(0, 10);
          }
        })
        .filter(Boolean);
      if (localDates.length > 0) {
        return localDates.includes(todayYmd);
      }
    }

    // 2. Check multi-day date ranges spanning today (e.g. 2027-01-03–2027-01-05 or 2027-01-03 to 2027-01-05)
    const rangeMatch = /\b(\d{4}-\d{2}-\d{2})\s*(?:–|—|to|\.\.)\s*(\d{4}-\d{2}-\d{2})\b/i.exec(line);
    if (rangeMatch && isValidYmd(rangeMatch[1]) && isValidYmd(rangeMatch[2])) {
      return rangeMatch[1] <= todayYmd && todayYmd <= rangeMatch[2];
    }

    // 3. Explicit single dates
    const hasToday = line.includes(todayYmd) || /\btoday\b/i.test(line);
    const hasTomorrow = line.includes(tomorrowYmd) || /\btomorrow\b/i.test(line);
    const isoDateMatches = line.match(/\b\d{4}-\d{2}-\d{2}\b/g);
    if (isoDateMatches && !hasToday) {
      return false;
    }
    if (hasTomorrow && !hasToday) {
      return false;
    }
    return true;
  });
}

function stripCalendarFieldLabels(line: string): string {
  return line
    .replace(/\b(?:Summary|Location|Description|ID|Start|End|When|Status|Calendar)\s*:/gi, ' ')
    .replace(/ID:\s*\S+/gi, ' ');
}

function textMatchesKeywords(text: string, keywords: string[]): boolean {
  const lower = stripCalendarFieldLabels(text).toLowerCase();
  return keywords.some((kw) => {
    if (kw.length < 3) return false;
    if (/^[a-z0-9]+$/.test(kw)) {
      return new RegExp(`\\b${kw}\\b`, 'i').test(lower);
    }
    return lower.includes(kw);
  });
}

function expectedOccurrencesInWindow(goal: ParsedGoal, windowDays: number): number {
  switch (goal.targetKind) {
    case 'daily':
      return windowDays;
    case 'weekdays':
      return Math.round((windowDays * 5) / 7);
    case 'weekly':
      return Math.max(1, Math.round((windowDays * goal.targetCount) / 7));
    case 'biweekly':
      // Don't penalize rolling 7d momentum for biweekly cadence rituals
      return windowDays >= 14 ? Math.max(1, Math.floor(windowDays / 14)) : 0;
    case 'monthly':
      // Don't penalize rolling 7d momentum for monthly cadence rituals
      return windowDays >= 28 ? 1 : 0;
    case 'project':
      return 0;
  }
}

export function buildDailyCheckinState(opts: {
  vaultDir: string;
  todayYmd: string;
  timezone?: string;
  calendarSummary?: string;
  openInboxItems?: string[];
}): DailyCheckinState {
  const { vaultDir, todayYmd, timezone, calendarSummary, openInboxItems = [] } = opts;
  const parsedGoals = parseVaultGoals(vaultDir);
  const history = readCheckinHistory(vaultDir);
  const todayRecord = history.get(todayYmd);

  const weekday = getWeekdaySlug(todayYmd);
  const dayOfMonth = getDayOfMonth(todayYmd);
  const yesterdayYmd = addDaysYmd(todayYmd, -1);
  const isoWeek = getIsoWeekInfo(todayYmd);
  const monthPrefix = todayYmd.slice(0, 7);
  const yearPrefix = todayYmd.slice(0, 4);
  const quarter = getQuarterBounds(todayYmd);

  const pulseCounts7d = { smooth: 0, mvd: 0, friction: 0 };
  for (let i = 0; i < 7; i++) {
    const p = history.get(addDaysYmd(todayYmd, -i))?.loopPulse;
    if (p) pulseCounts7d[p]++;
  }
  const yesterdayPulse = history.get(yesterdayYmd)?.loopPulse ?? null;
  const todayPulse = todayRecord?.loopPulse ?? null;
  const frictionTriggeredMvd = yesterdayPulse === 'friction' || pulseCounts7d.friction >= 2;

  const todayCalLines = extractCalendarEventLinesForDay(calendarSummary, todayYmd, timezone);
  const busyCalendarDay = todayCalLines.length >= BUSY_CALENDAR_THRESHOLD;

  const getMilestoneCountOn = (goal: ParsedGoal, ymd: string): number => {
    const rec = history.get(ymd);
    if (!rec) return 0;
    const byId = rec.milestones.get(goal.id);
    if (byId) return byId.count;
    return 0;
  };

  const isDoneOn = (goal: ParsedGoal, ymd: string): boolean => {
    const rec = history.get(ymd);
    if (!rec) return false;
    const byId = rec.entries.get(goal.id);
    if (byId) return byId.done;
    for (const entry of rec.entries.values()) {
      if (entry.title.trim().toLowerCase() === goal.title.trim().toLowerCase()) {
        return entry.done;
      }
    }
    return false;
  };

  const getTodayEntry = (goal: ParsedGoal): CheckinEntryRecord | undefined => {
    if (!todayRecord) return undefined;
    const byId = todayRecord.entries.get(goal.id);
    if (byId) return byId;
    for (const entry of todayRecord.entries.values()) {
      if (entry.title.trim().toLowerCase() === goal.title.trim().toLowerCase()) {
        return entry;
      }
    }
    return undefined;
  };

  const relevantItems: GoalRelevanceItem[] = [];
  const otherItems: GoalRelevanceItem[] = [];

  for (const goal of parsedGoals.goals) {
    const todayEntry = getTodayEntry(goal);
    const doneToday = Boolean(todayEntry?.done);
    const commentToday = todayEntry?.comment ?? '';

    const weekDone = isoWeek.weekDates.reduce((acc, d) => acc + (isDoneOn(goal, d) ? 1 : 0), 0);
    const weekTarget =
      goal.targetKind === 'project'
        ? 0
        : goal.targetKind === 'biweekly' || goal.targetKind === 'monthly'
          ? 1
          : goal.targetCount;

    let done7d = 0;
    for (let i = 0; i < 7; i++) {
      if (isDoneOn(goal, addDaysYmd(todayYmd, -i))) done7d++;
    }
    let done28d = 0;
    let hadAnyPriorDone = false;
    for (let i = 0; i < 28; i++) {
      const ymd = addDaysYmd(todayYmd, -i);
      if (isDoneOn(goal, ymd)) {
        done28d++;
        if (i > 0) hadAnyPriorDone = true;
      }
    }

    const expected7d = expectedOccurrencesInWindow(goal, 7);
    const expected28d = expectedOccurrencesInWindow(goal, 28);
    const pct7d = expected7d > 0 ? Math.min(100, Math.round((done7d / expected7d) * 100)) : done7d > 0 ? 100 : 0;
    const pct28d = expected28d > 0 ? Math.min(100, Math.round((done28d / expected28d) * 100)) : done28d > 0 ? 100 : 0;

    const doneYesterday = isDoneOn(goal, yesterdayYmd);
    const missedYesterday =
      (goal.targetKind === 'daily' || (goal.targetKind === 'weekdays' && getWeekdaySlug(yesterdayYmd) !== 'sat' && getWeekdaySlug(yesterdayYmd) !== 'sun')) &&
      hadAnyPriorDone &&
      !doneYesterday;

    const matchesCalKeyword = todayCalLines.some((line) => textMatchesKeywords(line, goal.keywords));
    const matchesInboxKeyword = openInboxItems.some((item) => textMatchesKeywords(item, goal.keywords));

    const scheduledToday = Boolean(
      (goal.daysOfWeek && goal.daysOfWeek.includes(weekday)) ||
        (goal.daysOfMonth && goal.daysOfMonth.includes(dayOfMonth))
    );

    let doneInLast13Days = false;
    let doneThisMonth = false;
    if (goal.targetKind === 'biweekly') {
      for (let i = 1; i <= 13; i++) {
        if (isDoneOn(goal, addDaysYmd(todayYmd, -i))) {
          doneInLast13Days = true;
          break;
        }
      }
    } else if (goal.targetKind === 'monthly') {
      for (const d of history.keys()) {
        if (!d.startsWith(monthPrefix) || d === todayYmd) continue;
        if (isDoneOn(goal, d)) {
          doneThisMonth = true;
          break;
        }
      }
    }

    const reasons: string[] = [];
    let relevantToday = false;
    let priority: GoalRelevancePriority = 'normal';
    let suggestMvd = false;

    if (matchesCalKeyword) {
      relevantToday = true;
      priority = 'high';
      reasons.push("On today's calendar");
    }

    if (goal.targetKind === 'daily') {
      relevantToday = true;
      if (reasons.length === 0) reasons.push('Daily habit');
    } else if (goal.targetKind === 'weekdays') {
      if (weekday !== 'sat' && weekday !== 'sun') {
        relevantToday = true;
        if (reasons.length === 0) reasons.push('Weekday habit');
      } else if (weekDone < weekTarget) {
        relevantToday = true;
        priority = 'high';
        reasons.push(`Catch-up (${weekDone}/${weekTarget} this week)`);
      } else {
        reasons.push(`Weekly target met (${weekDone}/${weekTarget})`);
      }
    } else if (goal.targetKind === 'weekly') {
      const remaining = Math.max(0, weekTarget - weekDone);
      if (remaining === 0 && !doneToday && !matchesCalKeyword) {
        relevantToday = false;
        priority = 'bonus';
        reasons.push(`Weekly target met (${weekDone}/${weekTarget})`);
      } else {
        if (scheduledToday) {
          relevantToday = true;
          reasons.push(`Scheduled ${weekday.toUpperCase()}`);
        }
        if (remaining > 0 && remaining >= isoWeek.daysRemainingIncludingToday) {
          relevantToday = true;
          priority = 'high';
          reasons.push(`Needs today (${weekDone}/${weekTarget} this week)`);
        } else if (!relevantToday && !goal.daysOfWeek && !goal.daysOfMonth && remaining > 0) {
          relevantToday = true;
          reasons.push(`Open weekly quota (${weekDone}/${weekTarget})`);
        } else if (doneToday) {
          relevantToday = true;
        }
      }
    } else if (goal.targetKind === 'biweekly') {
      if (matchesCalKeyword || (!doneInLast13Days && (scheduledToday || !goal.daysOfMonth))) {
        relevantToday = true;
        reasons.push('Biweekly pulse due');
      } else if (doneToday) {
        relevantToday = true;
        reasons.push('Logged today');
      } else {
        priority = 'bonus';
        reasons.push(doneInLast13Days ? 'Done in last 14d' : 'Off-schedule');
      }
    } else if (goal.targetKind === 'monthly') {
      if (matchesCalKeyword || (!doneThisMonth && (scheduledToday || dayOfMonth <= 7))) {
        relevantToday = true;
        reasons.push('Monthly ritual due');
      } else if (doneToday) {
        relevantToday = true;
        reasons.push('Logged today');
      } else {
        priority = 'bonus';
        reasons.push(doneThisMonth ? 'Completed this month' : 'Off-schedule');
      }
    } else {
      // project / odyssey: surface when linked to today's calendar, open Inbox tasks, or already logged today
      if (matchesCalKeyword || matchesInboxKeyword || doneToday) {
        relevantToday = true;
        if (reasons.length === 0) reasons.push('Active focus project');
      } else {
        relevantToday = false;
        priority = 'bonus';
        reasons.push('Active quarterly focus');
      }
    }

    if (matchesInboxKeyword) {
      reasons.push('Linked open Inbox task');
    }
    if (missedYesterday && !doneToday) {
      priority = 'high';
      reasons.push('Missed yesterday — never miss twice');
    }
    if (busyCalendarDay && relevantToday && goal.mvd && !doneToday) {
      suggestMvd = true;
      reasons.push(`Busy calendar — MVD: ${goal.mvd}`);
    } else if (frictionTriggeredMvd && relevantToday && goal.mvd && !doneToday) {
      suggestMvd = true;
      reasons.push(`Recent friction — MVD: ${goal.mvd}`);
    }
    if (doneToday && !reasons.includes('Done today')) {
      reasons.unshift('Done today');
    }

    let yearDoneSessions = 0;
    let quarterDoneSessions = 0;
    let milestoneDoneYear = 0;
    let milestoneDoneQuarter = 0;
    for (const d of history.keys()) {
      if (d > todayYmd) continue;
      if (d.startsWith(yearPrefix)) {
        const msCount = getMilestoneCountOn(goal, d);
        if (msCount > 0) milestoneDoneYear += msCount;
        if (isDoneOn(goal, d)) yearDoneSessions++;
        if (d >= quarter.startYmd && d <= quarter.endYmd) {
          if (msCount > 0) milestoneDoneQuarter += msCount;
          if (isDoneOn(goal, d)) quarterDoneSessions++;
        }
      }
    }
    const milestoneTodayCount = getMilestoneCountOn(goal, todayYmd);
    const isProjectWithMilestones = goal.targetKind === 'project';
    const sprintDone = isProjectWithMilestones
      ? Math.max(milestoneDoneQuarter, quarterDoneSessions)
      : quarterDoneSessions;
    const yearDone = isProjectWithMilestones
      ? Math.max(milestoneDoneYear, yearDoneSessions)
      : yearDoneSessions;

    let sprintExpectedByToday: number | undefined;
    let sprintPaceDelta: number | undefined;
    let sprintPaceStatus: SprintPaceStatus | undefined;
    if (goal.sprintTarget !== undefined && goal.sprintTarget > 0) {
      const rawExpected = (goal.sprintTarget * quarter.dayOfQuarter) / quarter.daysInQuarter;
      sprintExpectedByToday =
        goal.sprintTarget <= 3 ? (rawExpected >= goal.sprintTarget ? goal.sprintTarget : 0) : Math.max(1, Math.round(rawExpected));
      sprintPaceDelta = sprintDone - sprintExpectedByToday;
      const tolerance = goal.sprintTarget <= 3 ? 0 : Math.max(1, Math.round(goal.sprintTarget * 0.05));
      sprintPaceStatus =
        sprintDone >= goal.sprintTarget || sprintPaceDelta > tolerance
          ? 'ahead'
          : sprintPaceDelta < -tolerance
            ? 'behind'
            : 'on_pace';
    }

    const item: GoalRelevanceItem = {
      id: goal.id,
      title: goal.title,
      shortLabel: goal.shortLabel,
      kind: goal.kind,
      section: goal.section,
      ...(goal.pillar ? { pillar: goal.pillar } : {}),
      targetKind: goal.targetKind,
      targetLabel: formatTargetLabel(goal),
      ...(goal.unit ? { unit: goal.unit } : {}),
      ...(goal.why ? { why: goal.why } : {}),
      mvd: goal.mvd,
      quarterLabel: quarter.quarterLabel,
      sprintDone,
      ...(goal.sprintTarget !== undefined ? { sprintTarget: goal.sprintTarget } : {}),
      ...(sprintExpectedByToday !== undefined ? { sprintExpectedByToday } : {}),
      ...(sprintPaceDelta !== undefined ? { sprintPaceDelta } : {}),
      ...(sprintPaceStatus ? { sprintPaceStatus } : {}),
      yearDone,
      ...(goal.annualTarget !== undefined ? { annualTarget: goal.annualTarget } : {}),
      ...(goal.milestoneTarget !== undefined ? { milestoneTarget: goal.milestoneTarget } : {}),
      ...(goal.milestoneLabel ? { milestoneLabel: goal.milestoneLabel } : {}),
      milestoneDoneQuarter,
      milestoneDoneYear,
      milestoneTodayCount,
      relevantToday,
      priority,
      reasons,
      suggestMvd,
      doneToday,
      commentToday,
      weekDone,
      weekTarget,
      done7d,
      expected7d,
      pct7d,
      done28d,
      expected28d,
      pct28d,
      missedYesterday,
    };

    if (relevantToday) {
      relevantItems.push(item);
    } else {
      otherItems.push(item);
    }
  }

  const priorityOrder: Record<GoalRelevancePriority, number> = { high: 0, normal: 1, bonus: 2 };
  relevantItems.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority]);

  const habitItems = [...relevantItems, ...otherItems].filter((i) => i.expected7d > 0);
  const avgPct7d =
    habitItems.length > 0
      ? Math.round(habitItems.reduce((sum, i) => sum + i.pct7d, 0) / habitItems.length)
      : null;
  const avgPct28d =
    habitItems.length > 0
      ? Math.round(habitItems.reduce((sum, i) => sum + i.pct28d, 0) / habitItems.length)
      : null;

  const hasMissedYesterday = relevantItems.some((i) => i.missedYesterday && !i.doneToday);
  let loopCoachNote = '';
  if (frictionTriggeredMvd) {
    loopCoachNote = 'Friction detected yesterday — go light today, the minimum version counts.';
  } else if (hasMissedYesterday) {
    loopCoachNote = 'Never miss twice — even the minimum version counts today.';
  } else if (pulseCounts7d.smooth >= 3) {
    loopCoachNote = 'Smooth week — put the extra energy into your creation goal.';
  }

  const recentDays: RecentCheckinDaySummary[] = Array.from(history.values())
    .sort((a, b) => b.dateYmd.localeCompare(a.dateYmd))
    .slice(0, 7)
    .map((rec) => {
      const vals = Array.from(rec.entries.values());
      return {
        dateYmd: rec.dateYmd,
        doneCount: vals.filter((e) => e.done).length,
        totalCount: vals.length,
        loopPulse: rec.loopPulse ?? null,
        eveningNote: rec.eveningNote,
      };
    });

  return {
    dateYmd: todayYmd,
    visionText: parsedGoals.visionText,
    relevantItems,
    otherItems,
    eveningNote: todayRecord?.eveningNote ?? '',
    momentumSummary: {
      activeGoalsCount: parsedGoals.goals.length,
      relevantCount: relevantItems.length,
      completedRelevantCount: relevantItems.filter((i) => i.doneToday).length,
      avgPct7d,
      avgPct28d,
      busyCalendarDay,
      calendarEventCountToday: todayCalLines.length,
      quarterLabel: quarter.quarterLabel,
      dayOfQuarter: quarter.dayOfQuarter,
      daysInQuarter: quarter.daysInQuarter,
      todayPulse,
      pulseCounts7d,
      loopCoachNote,
    },
    recentDays,
  };
}

export function formatBriefingGoalsSummary(state: DailyCheckinState): string {
  if (state.momentumSummary.activeGoalsCount === 0) {
    return '';
  }
  const lines: string[] = [];
  if (state.visionText) {
    lines.push(`Vision: ${state.visionText}`);
  }
  lines.push(
    `Sprint clock: ${state.momentumSummary.quarterLabel} Day ${state.momentumSummary.dayOfQuarter}/${state.momentumSummary.daysInQuarter}`
  );
  if (state.momentumSummary.loopCoachNote) {
    lines.push(`Adaptive feedback: ${state.momentumSummary.loopCoachNote}`);
  }
  if (state.momentumSummary.busyCalendarDay) {
    lines.push(
      `Calendar load today: busy (${state.momentumSummary.calendarEventCountToday} events) — prefer Minimum Viable Doses where listed.`
    );
  }
  const itemsToShow = state.relevantItems.slice(0, 10);
  for (const item of itemsToShow) {
    const mark = item.doneToday ? '[x]' : '[ ]';
    const momentum =
      item.expected7d > 0
        ? `7d:${item.pct7d}% 28d:${item.pct28d}% (${item.weekDone}/${item.weekTarget} wk)`
        : 'project';
    const sprintInfo =
      item.sprintTarget !== undefined && item.sprintPaceStatus
        ? ` | ${item.quarterLabel}: ${item.sprintDone}/${item.sprintTarget} (${formatPaceLabel(item.sprintPaceStatus, item.sprintPaceDelta ?? 0)})`
        : '';
    const msInfo =
      item.milestoneTarget !== undefined && item.milestoneLabel
        ? ` | ${getDisplayMilestoneCount(item)}/${item.milestoneTarget} ${item.milestoneLabel}`
        : '';
    const reasonStr = item.reasons.length > 0 ? ` — ${item.reasons.join('; ')}` : '';
    const whyStr =
      item.why && (item.priority === 'high' || item.missedYesterday) ? ` | Why: "${item.why}"` : '';
    lines.push(`- ${mark} ${item.title} [${momentum}${sprintInfo}${msInfo}]${reasonStr}${whyStr}`);
  }
  if (state.otherItems.length > 0) {
    lines.push(`(${state.otherItems.length} off-schedule or weekly-met goal(s) omitted from today's focus.)`);
  }
  return lines.join('\n');
}

function matchGoalFromQuery(
  goals: ParsedGoal[],
  rawQuery: string
): ParsedGoal | null {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return null;
  const exactId = goals.find((g) => g.id === q);
  if (exactId) return exactId;
  const exactTitle = goals.find((g) => g.title.toLowerCase() === q);
  if (exactTitle) return exactTitle;
  const substrMatches = goals.filter(
    (g) => g.id.includes(q) || g.title.toLowerCase().includes(q)
  );
  if (substrMatches.length === 1) return substrMatches[0];
  return null;
}

export function saveDailyCheckin(opts: {
  vaultDir: string;
  dateYmd: string;
  items?: CheckinItemUpdate[];
  milestoneDeltas?: MilestoneDeltaUpdate[];
  loopPulse?: LoopPulse | '';
  eveningNote?: string;
  updatedHm?: string;
}): SaveCheckinResult {
  const { vaultDir, dateYmd, items = [], milestoneDeltas = [], loopPulse, eveningNote, updatedHm } = opts;
  if (!isValidYmd(dateYmd)) {
    throw new Error(`Invalid check-in date "${dateYmd}" (expected YYYY-MM-DD).`);
  }

  const parsedGoals = parseVaultGoals(vaultDir);
  const history = readCheckinHistory(vaultDir, { failOnTruncated: true });
  let record = history.get(dateYmd);
  if (!record) {
    record = { dateYmd, entries: new Map(), milestones: new Map(), eveningNote: '' };
    history.set(dateYmd, record);
  }

  let matchedCount = 0;
  for (const upd of items) {
    if (!upd || typeof upd.goal !== 'string') continue;
    const matchedGoal = matchGoalFromQuery(parsedGoals.goals, upd.goal);
    const goalId = matchedGoal ? matchedGoal.id : slugifyGoalId(upd.goal);
    const existing = record.entries.get(goalId);
    if (!matchedGoal && !existing) {
      continue;
    }
    const title = matchedGoal ? matchedGoal.title : existing!.title;
    const nextComment =
      upd.comment !== undefined
        ? sanitizeCheckinComment(upd.comment)
        : existing?.comment ?? '';
    record.entries.set(goalId, {
      goalId,
      title,
      done: Boolean(upd.done),
      comment: nextComment,
      updatedHm: updatedHm || existing?.updatedHm,
    });
    matchedCount++;
  }

  let milestoneUpdatesCount = 0;
  for (const md of milestoneDeltas) {
    if (!md || typeof md.goal !== 'string') continue;
    const delta = md.delta === -1 ? -1 : 1;
    const matchedGoal = matchGoalFromQuery(parsedGoals.goals, md.goal);
    if (!matchedGoal) continue;
    const existingMs = record.milestones.get(matchedGoal.id);
    const existingCount = existingMs?.count ?? 0;
    const nextCount = Math.max(0, Math.min(999, existingCount + delta));
    const hasCommentUpdate = md.comment !== undefined;
    if (nextCount === existingCount && !hasCommentUpdate) {
      // No-op undo when count is already 0 — avoid misleading receipts or needless file rewrite
      continue;
    }
    const label = matchedGoal.milestoneLabel || matchedGoal.unit || matchedGoal.title;
    const nextComment =
      hasCommentUpdate
        ? sanitizeCheckinComment(md.comment)
        : existingMs?.comment ?? '';
    if (nextCount === 0) {
      record.milestones.delete(matchedGoal.id);
    } else {
      record.milestones.set(matchedGoal.id, {
        goalId: matchedGoal.id,
        title: sanitizeGoalText(label, MAX_MILESTONE_LABEL_CHARS) || matchedGoal.id,
        count: nextCount,
        comment: nextComment,
        updatedHm: updatedHm || existingMs?.updatedHm,
      });
    }
    milestoneUpdatesCount++;
  }

  let loopPulseUpdated = false;
  if (loopPulse !== undefined) {
    if (loopPulse === '') {
      record.loopPulse = undefined;
      loopPulseUpdated = true;
    } else {
      const parsedPulse = parseLoopPulse(loopPulse);
      if (parsedPulse) {
        record.loopPulse = parsedPulse;
        loopPulseUpdated = true;
      }
    }
  }

  let eveningNoteUpdated = false;
  if (eveningNote !== undefined) {
    record.eveningNote = sanitizeEveningNote(eveningNote);
    eveningNoteUpdated = true;
  }

  if (matchedCount > 0 || milestoneUpdatesCount > 0 || loopPulseUpdated || eveningNoteUpdated) {
    const serialized = serializeCheckinsMarkdown(history);
    writeCheckinsAtomically(vaultDir, serialized);
  }

  const state = buildDailyCheckinState({ vaultDir, todayYmd: dateYmd });
  const completedCount = state.momentumSummary.completedRelevantCount;
  const totalRelevant = state.momentumSummary.relevantCount;

  const extras: string[] = [];
  if (milestoneUpdatesCount > 0) extras.push(`${milestoneUpdatesCount} milestone`);
  if (loopPulseUpdated && record.loopPulse) extras.push(`pulse:${record.loopPulse}`);
  if (eveningNoteUpdated) extras.push(record.eveningNote ? 'evening note' : 'note cleared');
  const extraSuffix = extras.length > 0 ? ` + ${extras.join(' + ')}` : '';
  const receipt = `Check-in saved (${dateYmd}): ${completedCount}/${totalRelevant} done${extraSuffix} (09-Goals/Checkins.md)`;

  return {
    dateYmd,
    completedCount,
    totalRelevant,
    matchedCount,
    milestoneUpdatesCount,
    loopPulseUpdated,
    eveningNoteUpdated,
    receipt,
    state,
  };
}

export function adjustGoalMilestone(opts: {
  vaultDir: string;
  dateYmd: string;
  goal: string;
  delta: 1 | -1;
  comment?: string;
  updatedHm?: string;
}): SaveCheckinResult {
  const res = saveDailyCheckin({
    vaultDir: opts.vaultDir,
    dateYmd: opts.dateYmd,
    milestoneDeltas: [{ goal: opts.goal, delta: opts.delta, comment: opts.comment }],
    updatedHm: opts.updatedHm,
  });
  if (res.milestoneUpdatesCount === 0) {
    throw new Error(`Goal "${opts.goal}" not found in 09-Goals/.`);
  }
  return res;
}

export function readVaultGoalsMarkdown(vaultDir: string): {
  exists: boolean;
  content: string;
  parsedCount: number;
} {
  const goalsPath = safeVaultPath(vaultDir, GOALS_REL_PATH);
  assertNoSymlinkInsideVault(vaultDir, goalsPath);
  const res = readRegularFileNoFollow(goalsPath, MAX_GOAL_FILE_BYTES);
  if (!res.ok) {
    if (res.code === 'ENOENT') {
      return { exists: false, content: '', parsedCount: 0 };
    }
    throw new Error(`Could not read Goals.md (${res.code}).`);
  }
  return {
    exists: true,
    content: res.text,
    parsedCount: parseVaultGoals(vaultDir).goals.length,
  };
}

export function saveVaultGoalsMarkdown(
  vaultDir: string,
  rawContent: string
): { parsedCount: number; receipt: string } {
  if (typeof rawContent !== 'string') {
    throw new Error('Goals Markdown content must be a string.');
  }
  const normalized = rawContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\0/g, '');
  const trimmed = normalized.trim();
  if (!trimmed) {
    throw new Error('Goals.md content cannot be empty.');
  }
  if (trimmed.length > MAX_GOALS_SAVE_CHARS || Buffer.byteLength(`${trimmed}\n`, 'utf8') > MAX_GOAL_FILE_BYTES) {
    throw new Error(`Goals.md exceeds maximum size (${MAX_GOALS_SAVE_CHARS} chars / ${MAX_GOAL_FILE_BYTES} bytes).`);
  }
  const goalsDir = safeVaultPath(vaultDir, '09-Goals');
  const goalsPath = safeVaultPath(vaultDir, GOALS_REL_PATH);
  assertNoSymlinkInsideVault(vaultDir, goalsDir);
  if (!fs.existsSync(goalsDir)) {
    fs.mkdirSync(goalsDir, { recursive: true, mode: 0o700 });
  }
  const goalsDirStat = fs.lstatSync(goalsDir);
  if (goalsDirStat.isSymbolicLink() || !goalsDirStat.isDirectory()) {
    throw new Error('Refusing to write Goals.md inside non-directory or symlinked 09-Goals/.');
  }
  assertNoSymlinkInsideVault(vaultDir, goalsPath);

  const tmpPath = path.join(
    goalsDir,
    `.goals.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
    0o600
  );
  try {
    fs.writeFileSync(fd, `${trimmed}\n`, 'utf8');
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, 0o600);
  } catch (err) {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, goalsPath);

  const parsedCount = parseVaultGoals(vaultDir).goals.length;
  return {
    parsedCount,
    receipt: `Goals saved (${parsedCount} active commitment(s)) (09-Goals/Goals.md)`,
  };
}

export function appendLoopFeedback(opts: {
  vaultDir: string;
  dateYmd: string;
  updatedHm: string;
  surface: string;
  text: string;
}): { receipt: string } {
  if (!isValidYmd(opts.dateYmd)) {
    throw new Error(`Invalid feedback date "${opts.dateYmd}" (expected YYYY-MM-DD).`);
  }
  const flattened = stripInvisibleChars(
    String(opts.text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  )
    .replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '')
    .split('\n')
    .map((l) => l.trimEnd())
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleaned = stripSpoofedReceipts(flattened)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_FEEDBACK_ENTRY_CHARS);
  if (!cleaned) {
    throw new Error('Feedback text cannot be empty.');
  }

  const goalsDir = safeVaultPath(opts.vaultDir, '09-Goals');
  const feedbackPath = safeVaultPath(opts.vaultDir, LOOP_FEEDBACK_REL_PATH);
  assertNoSymlinkInsideVault(opts.vaultDir, goalsDir);
  if (!fs.existsSync(goalsDir)) {
    fs.mkdirSync(goalsDir, { recursive: true, mode: 0o700 });
  }
  const fbDirStat = fs.lstatSync(goalsDir);
  if (fbDirStat.isSymbolicLink() || !fbDirStat.isDirectory()) {
    throw new Error('Refusing to write Loop-Feedback.md inside non-directory or symlinked 09-Goals/.');
  }
  assertNoSymlinkInsideVault(opts.vaultDir, feedbackPath);

  let existing = '# Habit Loop & UX Feedback\n\n';
  const readRes = readRegularFileNoFollow(feedbackPath, MAX_FEEDBACK_FILE_BYTES);
  if (readRes.ok) {
    if (readRes.truncated) {
      throw new Error(
        `Loop-Feedback.md exceeds ${MAX_FEEDBACK_FILE_BYTES} bytes; archive older entries first.`
      );
    }
    existing = readRes.text.endsWith('\n') ? readRes.text : `${readRes.text}\n`;
  } else if (readRes.code !== 'ENOENT') {
    throw new Error(`Could not read Loop-Feedback.md (${readRes.code}).`);
  }

  const safeSurface = sanitizeGoalText(opts.surface || 'chat', 24).toLowerCase() || 'chat';
  const entry = `- ${opts.dateYmd} ${opts.updatedHm} [${safeSurface}] ${cleaned}\n`;
  const nextContent = `${existing}${entry}`;

  const tmpPath = path.join(
    goalsDir,
    `.feedback.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
    0o600
  );
  try {
    fs.writeFileSync(fd, nextContent, 'utf8');
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, 0o600);
  } catch (err) {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, feedbackPath);

  return {
    receipt: `Loop feedback logged (${opts.dateYmd}, ${safeSurface}) (09-Goals/Loop-Feedback.md)`,
  };
}

export function toggleDailyCheckinItem(opts: {
  vaultDir: string;
  dateYmd: string;
  goalId: string;
  updatedHm?: string;
}): SaveCheckinResult {
  const stateBefore = buildDailyCheckinState({ vaultDir: opts.vaultDir, todayYmd: opts.dateYmd });
  const target =
    stateBefore.relevantItems.find((i) => i.id === opts.goalId) ||
    stateBefore.otherItems.find((i) => i.id === opts.goalId);
  if (!target) {
    throw new Error(`Goal "${opts.goalId}" not found in 09-Goals/.`);
  }
  return saveDailyCheckin({
    vaultDir: opts.vaultDir,
    dateYmd: opts.dateYmd,
    items: [{ goal: target.id, done: !target.doneToday }],
    updatedHm: opts.updatedHm,
  });
}

export function markAllRelevantCheckinItemsDone(opts: {
  vaultDir: string;
  dateYmd: string;
  updatedHm?: string;
}): SaveCheckinResult {
  const stateBefore = buildDailyCheckinState({ vaultDir: opts.vaultDir, todayYmd: opts.dateYmd });
  return saveDailyCheckin({
    vaultDir: opts.vaultDir,
    dateYmd: opts.dateYmd,
    items: stateBefore.relevantItems.map((item) => ({ goal: item.id, done: true })),
    updatedHm: opts.updatedHm,
  });
}

export function buildCheckinCallbackData(
  action: CheckinCallbackAction,
  dateYmd: string,
  arg?: string
): string {
  const compactDate = dateYmd.replace(/-/g, '');
  let cb: string;
  if (
    action === 'all' ||
    action === 'note' ||
    action === 'msmenu' ||
    action === 'back' ||
    action === 'more' ||
    action === 'prog'
  ) {
    cb = `ci:${action}:${compactDate}`;
  } else if (action === 'fb') {
    const pulse = parseLoopPulse(arg);
    if (!pulse) {
      throw new Error(`Invalid loop pulse callback arg "${String(arg)}"`);
    }
    cb = `ci:fb:${compactDate}:${pulse}`;
  } else {
    const safeId = slugifyGoalId(arg || '').slice(0, 36);
    cb = `ci:${action}:${compactDate}:${safeId}`;
  }
  if (Buffer.byteLength(cb, 'utf8') > MAX_CALLBACK_DATA_BYTES) {
    throw new Error('Check-in callback_data exceeded 64 bytes');
  }
  return cb;
}

export function parseCheckinCallbackData(
  data: string
): { action: CheckinCallbackAction; dateYmd: string; goalId?: string; pulse?: LoopPulse } | null {
  const m = /^ci:(t|all|note|msmenu|ms|msd|back|fb|more|prog):(\d{4})(\d{2})(\d{2})(?::([a-z0-9_-]{1,36}))?$/.exec(
    data.trim()
  );
  if (!m) return null;
  const dateYmd = `${m[2]}-${m[3]}-${m[4]}`;
  if (!isValidYmd(dateYmd)) return null;
  const action = m[1] as CheckinCallbackAction;
  if ((action === 't' || action === 'ms' || action === 'msd') && !m[5]) return null;
  if (action === 'fb') {
    const pulse = parseLoopPulse(m[5]);
    if (!pulse) return null;
    return { action, dateYmd, pulse };
  }
  return {
    action,
    dateYmd,
    ...(m[5] ? { goalId: m[5] } : {}),
  };
}

type CheckinButton = { text: string; callbackData: string };
type CheckinButtonRows = Array<Array<CheckinButton>>;

function formatShortDateLabel(ymd: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(ymdToNoonUtcMs(ymd)));
  } catch {
    return ymd;
  }
}

function getMilestoneShortLabel(item: GoalRelevanceItem): string {
  const raw = item.milestoneLabel || item.unit || item.shortLabel;
  return raw.replace(/\s*\(target [^)]*\)\s*$/i, '').trim() || item.shortLabel;
}

function getMilestoneGoals(state: DailyCheckinState): GoalRelevanceItem[] {
  return [...state.relevantItems, ...state.otherItems].filter(
    (g) => g.milestoneTarget !== undefined || g.targetKind === 'project'
  );
}

function getMilestoneTarget(item: GoalRelevanceItem): number | undefined {
  return item.milestoneTarget ?? item.annualTarget ?? item.sprintTarget;
}

/** At most ONE contextual nudge per card (busy/friction minimum > never-miss-twice). */
function buildCheckinNudge(state: DailyCheckinState): string {
  const pending = state.relevantItems.filter((i) => !i.doneToday);
  if (pending.length === 0) return '';
  const mvdItems = pending.filter((i) => i.suggestMvd && i.mvd).slice(0, 2);
  const busy = state.momentumSummary.busyCalendarDay;
  if (mvdItems.length > 0) {
    const prefix = busy ? 'Busy day — the minimum counts' : 'Go light today — the minimum counts';
    return `${prefix}: ${mvdItems.map((i) => `${i.shortLabel} ${truncateLabel(i.mvd!, 40)}`).join(' · ')}`;
  }
  if (busy) return 'Busy day — a small version still counts.';
  const missed = pending.find((i) => i.missedYesterday);
  if (missed) {
    return missed.why
      ? `Never miss twice — ${missed.shortLabel}: "${truncateLabel(missed.why, 90)}"`
      : `Never miss twice — ${missed.shortLabel} slipped yesterday.`;
  }
  return '';
}

function buildPulseRow(state: DailyCheckinState): CheckinButton[] {
  const selected = state.momentumSummary.todayPulse;
  return PULSE_CHOICES.map(([pulse, label]) => ({
    text: `${selected === pulse ? '✓ ' : ''}${label}`,
    callbackData: buildCheckinCallbackData('fb', state.dateYmd, pulse),
  }));
}

function capCardText(fullText: string): string {
  return fullText.length > 3950 ? `${fullText.slice(0, 3947).trimEnd()}…` : fullText;
}

/**
 * Telegram habit-loop card. Design rules (phone-first, habit-loop UX):
 * - Buttons ARE the checklist; message text stays ≤ ~4 short lines (no duplicated item list).
 * - Main view offers exactly one secondary row; extras live behind `⋯ More` (progressive disclosure).
 * - "How did today feel?" appears once, right after the loop closes, then disappears.
 * - First inline button on the main view is always `ci:t:<YYYYMMDD>:<firstRelevantId>`.
 */
export function formatTelegramCheckinCard(
  state: DailyCheckinState,
  viewMode: CheckinViewMode = 'main'
): {
  text: string;
  buttons: CheckinButtonRows;
} {
  const ms = state.momentumSummary;
  const dateLabel = formatShortDateLabel(state.dateYmd);
  if (ms.activeGoalsCount === 0) {
    return {
      text: [
        `🌙 Check-in · ${dateLabel}`,
        'No goals yet. Add them in the web app (Check-In → Edit Goals) or in vault/09-Goals/Goals.md.',
      ].join('\n'),
      buttons: [],
    };
  }

  const backRow: CheckinButton[] = [
    { text: '← Back', callbackData: buildCheckinCallbackData('back', state.dateYmd) },
  ];

  if (viewMode === 'progress') {
    return { text: formatLoopReviewCard(state), buttons: [backRow] };
  }

  const milestoneGoals = getMilestoneGoals(state);

  if (viewMode === 'milestones') {
    const lines: string[] = [`🏅 Milestones · ${dateLabel}`];
    lines.push(
      milestoneGoals.length === 0
        ? 'No milestones set yet (add "milestone: 2 Races" to a goal in Goals.md).'
        : 'Finished something big? Tap +1.'
    );
    const buttons: CheckinButtonRows = [];
    for (const g of milestoneGoals.slice(0, 6)) {
      const target = getMilestoneTarget(g);
      const count = getDisplayMilestoneCount(g);
      const label = truncateLabel(getMilestoneShortLabel(g), 24);
      const row: CheckinButton[] = [
        {
          text: `🏅 +1 ${label}${target ? ` · ${count}/${target}` : ` · ${count}`}`,
          callbackData: buildCheckinCallbackData('ms', state.dateYmd, g.id),
        },
      ];
      if (g.milestoneTodayCount > 0) {
        row.push({ text: '↩ Undo', callbackData: buildCheckinCallbackData('msd', state.dateYmd, g.id) });
      }
      buttons.push(row);
    }
    buttons.push(backRow);
    return { text: capCardText(lines.join('\n')), buttons };
  }

  if (viewMode === 'more') {
    const lines: string[] = [`⋯ More · ${dateLabel}`, 'How did today feel? Or add a note.'];
    if (ms.todayPulse) lines.push(`Felt: ${formatPulseLabel(ms.todayPulse)}`);
    const secondRow: CheckinButton[] = [
      { text: '📝 Add note', callbackData: buildCheckinCallbackData('note', state.dateYmd) },
    ];
    if (milestoneGoals.length > 0) {
      secondRow.push({ text: '🏅 Milestone', callbackData: buildCheckinCallbackData('msmenu', state.dateYmd) });
    }
    return {
      text: capCardText(lines.join('\n')),
      buttons: [
        buildPulseRow(state),
        secondRow,
        [
          { text: '📊 Progress', callbackData: buildCheckinCallbackData('prog', state.dateYmd) },
          ...backRow,
        ],
      ],
    };
  }

  // Main view
  const total = ms.relevantCount;
  const done = ms.completedRelevantCount;
  const allDone = total > 0 && done >= total;
  const lines: string[] = [];
  if (total === 0) {
    lines.push(`🌙 Check-in · ${dateLabel}`, 'Nothing scheduled today — enjoy your evening.');
  } else if (allDone) {
    lines.push(`✨ Check-in · ${dateLabel}`, `${done}/${total} done — loop closed!`);
    if (!ms.todayPulse) lines.push('How did today feel?');
  } else {
    lines.push(`🌙 Check-in · ${dateLabel}`, `${done}/${total} done — tap what you did today.`);
    const nudge = buildCheckinNudge(state);
    if (nudge) lines.push(`💡 ${nudge}`);
  }
  if (ms.todayPulse) lines.push(`Felt: ${formatPulseLabel(ms.todayPulse)}`);
  if (state.eveningNote) lines.push(`📝 ${truncateLabel(state.eveningNote.replace(/\s+/g, ' '), 120)}`);

  const buttons: CheckinButtonRows = [];
  for (const item of state.relevantItems.slice(0, MAX_TELEGRAM_BUTTONS)) {
    const icon = item.doneToday ? '✅' : '⬜';
    const sprintTag = item.sprintTarget !== undefined ? ` · ${item.sprintDone}/${item.sprintTarget}` : '';
    buttons.push([
      {
        text: `${icon} ${item.shortLabel}${sprintTag}`,
        callbackData: buildCheckinCallbackData('t', state.dateYmd, item.id),
      },
    ]);
  }

  const moreBtn: CheckinButton = { text: '⋯ More', callbackData: buildCheckinCallbackData('more', state.dateYmd) };
  if (total > 0 && !allDone) {
    buttons.push([{ text: '✅ All done', callbackData: buildCheckinCallbackData('all', state.dateYmd) }, moreBtn]);
  } else {
    if (allDone && !ms.todayPulse) buttons.push(buildPulseRow(state));
    buttons.push([{ text: '📝 Add note', callbackData: buildCheckinCallbackData('note', state.dateYmd) }, moreBtn]);
  }

  return { text: capCardText(lines.join('\n')), buttons };
}

/** Compact quarter progress view (Telegram `/loop` + `📊 Progress`). One line per goal. */
export function formatLoopReviewCard(state: DailyCheckinState): string {
  const ms = state.momentumSummary;
  if (ms.activeGoalsCount === 0) {
    return '📊 No goals yet — add them in the web app (Check-In → Edit Goals), then try /loop again.';
  }

  const lines: string[] = [`📊 ${ms.quarterLabel} progress · Day ${ms.dayOfQuarter}/${ms.daysInQuarter}`, ''];
  const allGoals = [...state.relevantItems, ...state.otherItems];
  for (const item of allGoals) {
    if (item.sprintTarget !== undefined) {
      const bar = renderProgressBar(item.sprintDone, item.sprintTarget, 8);
      const pace =
        item.sprintPaceStatus && item.sprintPaceStatus !== 'on_pace'
          ? ` · ${formatPaceLabel(item.sprintPaceStatus, item.sprintPaceDelta ?? 0)}`
          : '';
      lines.push(`${item.shortLabel}  ${bar}  ${item.sprintDone}/${item.sprintTarget}${pace}`);
    } else if (item.expected7d > 0) {
      lines.push(`${item.shortLabel} · ${item.pct7d}% last 7 days`);
    } else {
      lines.push(`${item.shortLabel} · ${item.yearDone} this year`);
    }
  }

  const milestoneParts = getMilestoneGoals(state)
    .filter((g) => getMilestoneTarget(g) !== undefined)
    .map((g) => `${getMilestoneShortLabel(g)} ${getDisplayMilestoneCount(g)}/${getMilestoneTarget(g)}`);
  if (milestoneParts.length > 0) {
    lines.push(`🏅 ${milestoneParts.join(' · ')}`);
  }

  const footer: string[] = [];
  if (ms.avgPct7d !== null) footer.push(`Last 7 days: ${ms.avgPct7d}% of planned sessions`);
  const pc = ms.pulseCounts7d;
  if (pc.smooth + pc.mvd + pc.friction > 0) {
    footer.push(`Felt: 😌 ${pc.smooth} · 🪶 ${pc.mvd} · 😤 ${pc.friction}`);
  }
  if (ms.loopCoachNote) footer.push(`💡 ${ms.loopCoachNote}`);
  if (state.visionText) {
    const firstSentence = state.visionText.split(/(?<=[.!?])\s+/)[0] || state.visionText;
    footer.push(`🧭 ${truncateLabel(firstSentence, 120)}`);
  }
  if (footer.length > 0) {
    lines.push('', ...footer);
  }

  return capCardText(lines.join('\n'));
}

export async function getTodayCalendarSummarySafely(
  calendarProvider: { enabled: boolean; backend: string; listEvents: (opts: any) => Promise<string> } | undefined,
  timezone: string,
  now: Date,
  timeoutMs: number = 4_000
): Promise<string | undefined> {
  if (!calendarProvider || !calendarProvider.enabled || calendarProvider.backend === 'none') {
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeMinIso = new Date(now.getTime() - 2 * 3_600_000).toISOString();
    const timeMaxIso = new Date(now.getTime() + 36 * 3_600_000).toISOString();
    const timeoutPromise = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
      timer.unref?.();
    });
    const result = await Promise.race([
      calendarProvider.listEvents({ maxResults: 20, timeMinIso, timeMaxIso, timezone, now }),
      timeoutPromise,
    ]);
    return typeof result === 'string' ? result : undefined;
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
