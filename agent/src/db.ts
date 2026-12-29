import * as fs from 'fs';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type { Content } from '@google/genai';

export interface ReminderRow {
  id: number;
  chat_id: string;
  message: string;
  target_time: number;
  status: string;
  created_at: number;
  sent_at: number | null;
}

export interface BriefingAgendaRow {
  id: number;
  target_date: string;
  text: string;
  status: string;
  created_at: number;
  delivered_at: number | null;
}

export interface BriefingRunRow {
  id: number;
  run_date: string;
  telegram_message_id: number | null;
  status: string;
  model_used: string | null;
  fallback_used: number;
  error: string | null;
  feedback: string | null;
  created_at: number;
}

export type ActionSurface = 'telegram' | 'pwa' | 'confirm_card' | 'mcp' | 'cron';

export interface VisibleChatMessage {
  id: number;
  role: 'user' | 'model';
  text: string;
  receipts: string[];
  createdAt: number;
}

export interface ActionLedgerRow {
  id: number;
  chat_id: string;
  surface: string;
  tool_name: string;
  receipt: string;
  model_used: string | null;
  created_at: number;
}

export type PendingActionStatus = 'pending' | 'confirmed' | 'ignored';
export type PendingActionResolution = 'save_all' | 'inbox_only' | 'ignore';

export interface PendingActionRow {
  id: number;
  chat_id: string;
  kind: string;
  source_kind: string;
  payload_json: string;
  status: PendingActionStatus;
  resolution: PendingActionResolution | null;
  telegram_message_id: number | null;
  model_used: string | null;
  created_at: number;
  resolved_at: number | null;
}

export interface DropzoneTelemetry {
  confirmed: number;
  ignored: number;
  pending: number;
  confirmRatePct: number | null;
}

export interface RuntimeSettingRow {
  key: string;
  value: string;
  is_secret: number;
  updated_at: number;
}

function formatYmdInTimezone(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

interface ChatTurnRow {
  id: number;
  chat_id: string;
  role: string;
  parts_json: string;
  created_at: number;
}

export class KairosDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        role TEXT NOT NULL,
        parts_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_turns_chat_id ON chat_turns (chat_id, id);

      CREATE TABLE IF NOT EXISTS reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        message TEXT NOT NULL,
        target_time INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_reminders_status_time ON reminders (status, target_time);

      CREATE TABLE IF NOT EXISTS briefing_agenda (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_date TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_briefing_agenda_status_date ON briefing_agenda (status, target_date);

      CREATE TABLE IF NOT EXISTS briefing_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_date TEXT NOT NULL,
        telegram_message_id INTEGER,
        status TEXT NOT NULL,
        model_used TEXT,
        fallback_used INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        feedback TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS action_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        surface TEXT NOT NULL DEFAULT 'telegram',
        tool_name TEXT NOT NULL,
        receipt TEXT NOT NULL,
        model_used TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_action_ledger_created_at ON action_ledger (created_at);

      CREATE TABLE IF NOT EXISTS pending_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'dropzone',
        source_kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        resolution TEXT,
        telegram_message_id INTEGER,
        model_used TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_pending_actions_chat_status ON pending_actions (chat_id, status, id);

      CREATE TABLE IF NOT EXISTS runtime_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        is_secret INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  ping(): boolean {
    const row = this.db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
    return row?.ok === 1;
  }

  getKv(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM kv_state WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setKv(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO kv_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, value, Date.now());
  }

  getPrimaryChatId(): string | null {
    return this.getKv('primary_chat_id');
  }

  setPrimaryChatId(chatId: string): void {
    const cleanId = String(chatId).trim();
    if (!cleanId) return;
    const prev = this.getPrimaryChatId();
    this.setKv('primary_chat_id', cleanId);
    // Seamlessly carry over standalone PWA ('local') history and pending reminders on first Telegram link
    if (!prev && cleanId !== 'local' && cleanId !== 'mcp') {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db
          .prepare(`UPDATE chat_turns SET chat_id = ? WHERE chat_id = 'local'`)
          .run(cleanId);
        this.db
          .prepare(
            `UPDATE reminders SET chat_id = ? WHERE chat_id = 'local' AND status = 'pending'`
          )
          .run(cleanId);
        this.db.exec('COMMIT');
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    }
  }

  seedPrimaryChatIdFromVault(vaultDir: string, allowedUserIds: Set<number>): string | null {
    const existing = this.getPrimaryChatId();
    if (existing) return existing;

    const chatIdPath = path.join(vaultDir, '.chat_id');
    if (!fs.existsSync(chatIdPath)) return null;

    const raw = fs.readFileSync(chatIdPath, 'utf8').trim();
    if (!/^\d+$/.test(raw)) return null;
    const numericId = Number(raw);
    if (!allowedUserIds.has(numericId)) return null;

    this.setPrimaryChatId(raw);
    return raw;
  }

  migrateLegacyRemindersJson(vaultDir: string, defaultChatId: string | null): number {
    const remindersPath = path.join(vaultDir, 'reminders.json');
    if (!fs.existsSync(remindersPath)) return 0;

    const raw = fs.readFileSync(remindersPath, 'utf8').trim();
    if (!raw) return 0;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return 0;
    }

    if (!Array.isArray(parsed) || parsed.length === 0) return 0;

    let migrated = 0;
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as { chatId?: string | number; message?: string; targetTime?: number };
      const message = typeof obj.message === 'string' ? obj.message.trim() : '';
      const targetTime = typeof obj.targetTime === 'number' ? obj.targetTime : NaN;
      const chatId = obj.chatId != null ? String(obj.chatId).trim() : defaultChatId || '';

      if (message && Number.isFinite(targetTime) && chatId) {
        this.addReminder(chatId, message, Math.round(targetTime));
        migrated++;
      }
    }

    if (migrated > 0) {
      fs.writeFileSync(remindersPath, '[]\n', 'utf8');
    }
    return migrated;
  }

  getRecentChatHistory(chatId: string, maxTurns: number = 20): Content[] {
    const rows = this.db
      .prepare(
        `SELECT id, chat_id, role, parts_json, created_at
         FROM chat_turns
         WHERE chat_id = ?
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(chatId, maxTurns) as unknown as ChatTurnRow[];

    rows.reverse();

    const parsed: Content[] = [];
    for (const row of rows) {
      try {
        const parts = JSON.parse(row.parts_json);
        if (Array.isArray(parts)) {
          parsed.push({ role: row.role, parts });
        }
      } catch {
        // Skip corrupted row defensively
      }
    }

    // Advance start index until the first turn is a plain user prompt (no orphan functionResponse)
    let startIdx = 0;
    while (startIdx < parsed.length) {
      const turn = parsed[startIdx];
      const hasFunctionResponse =
        Array.isArray(turn.parts) &&
        turn.parts.some((p) => p && typeof p === 'object' && 'functionResponse' in p);
      if (turn.role === 'user' && !hasFunctionResponse) {
        break;
      }
      startIdx++;
    }

    return parsed.slice(startIdx);
  }

  appendChatTurns(
    chatId: string,
    turns: Content[],
    maxStoredPerChat: number = 60,
    createdAtMs?: number
  ): void {
    if (turns.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO chat_turns (chat_id, role, parts_json, created_at)
       VALUES (?, ?, ?, ?)`
    );
    const now = Math.round(createdAtMs ?? Date.now());
    for (const turn of turns) {
      if (!turn.role || !Array.isArray(turn.parts) || turn.parts.length === 0) continue;
      stmt.run(chatId, turn.role, JSON.stringify(turn.parts), now);
    }

    // Prune older turns beyond retention limit
    this.db
      .prepare(
        `DELETE FROM chat_turns
         WHERE chat_id = ?
           AND id NOT IN (
             SELECT id FROM chat_turns
             WHERE chat_id = ?
             ORDER BY id DESC
             LIMIT ?
           )`
      )
      .run(chatId, chatId, maxStoredPerChat);
  }

  clearChatHistory(chatId: string): number {
    const res = this.db.prepare('DELETE FROM chat_turns WHERE chat_id = ?').run(chatId);
    return Number(res.changes);
  }

  listVisibleChatMessages(chatId: string, limit: number = 40): VisibleChatMessage[] {
    const finiteLimit = Number.isFinite(limit) ? limit : 40;
    const safeLimit = Math.max(1, Math.min(100, Math.floor(finiteLimit)));
    const rawFetchLimit = Math.min(500, Math.max(60, safeLimit * 12));
    const rows = this.db
      .prepare(
        `SELECT id, chat_id, role, parts_json, created_at
         FROM chat_turns
         WHERE chat_id = ?
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(chatId, rawFetchLimit) as unknown as ChatTurnRow[];

    rows.reverse();

    const parsedRows: Array<{
      id: number;
      role: 'user' | 'model';
      text: string;
      hasFunctionCall: boolean;
      createdAt: number;
    }> = [];
    const modelTimestamps = new Set<number>();

    for (const row of rows) {
      if (row.role !== 'user' && row.role !== 'model') continue;
      let parts: unknown;
      try {
        parts = JSON.parse(row.parts_json);
      } catch {
        continue;
      }
      if (!Array.isArray(parts)) continue;
      if (
        row.role === 'user' &&
        parts.some((p) => p && typeof p === 'object' && 'functionResponse' in p)
      ) {
        continue;
      }
      const hasFunctionCall =
        row.role === 'model' &&
        parts.some((p) => p && typeof p === 'object' && 'functionCall' in p);
      const textChunks: string[] = [];
      for (const p of parts) {
        if (!p || typeof p !== 'object') continue;
        const partObj = p as { text?: unknown; thought?: unknown };
        if (partObj.thought === true) continue;
        if (typeof partObj.text === 'string' && partObj.text.length > 0) {
          textChunks.push(partObj.text);
        }
      }
      const text = textChunks.join('\n').trim();
      parsedRows.push({
        id: row.id,
        role: row.role,
        text,
        hasFunctionCall,
        createdAt: row.created_at,
      });
      if (row.role === 'model' && !hasFunctionCall) {
        modelTimestamps.add(row.created_at);
      }
    }

    const receiptMap = new Map<number, string[]>();
    if (modelTimestamps.size > 0) {
      const tsList = Array.from(modelTimestamps);
      const placeholders = tsList.map(() => '?').join(', ');
      const ledgerRows = this.db
        .prepare(
          `SELECT created_at, receipt
           FROM action_ledger
           WHERE chat_id = ?
             AND surface IN ('pwa', 'telegram')
             AND created_at IN (${placeholders})
           ORDER BY id ASC`
        )
        .all(chatId, ...tsList) as unknown as Array<{ created_at: number; receipt: string }>;
      for (const lr of ledgerRows) {
        const list = receiptMap.get(lr.created_at) ?? [];
        if (!list.includes(lr.receipt)) {
          list.push(lr.receipt);
          receiptMap.set(lr.created_at, list);
        }
      }
    }

    const visibleCandidates = parsedRows.filter((item) => {
      if (item.role === 'user') return item.text.length > 0;
      if (item.text.length > 0) return true;
      return !item.hasFunctionCall && receiptMap.has(item.createdAt);
    });

    // Attach verified receipts only to the final non-functionCall model turn for a timestamp
    // so intermediate "Let me check..." + functionCall hops never suppress receipts.
    const finalModelCountByTs = new Map<number, number>();
    for (const item of visibleCandidates) {
      if (item.role === 'model' && !item.hasFunctionCall) {
        finalModelCountByTs.set(
          item.createdAt,
          (finalModelCountByTs.get(item.createdAt) ?? 0) + 1
        );
      }
    }

    const messages: VisibleChatMessage[] = visibleCandidates.map((item) => ({
      id: item.id,
      role: item.role,
      text: item.text,
      receipts:
        item.role === 'model' &&
        !item.hasFunctionCall &&
        finalModelCountByTs.get(item.createdAt) === 1
          ? receiptMap.get(item.createdAt) ?? []
          : [],
      createdAt: item.createdAt,
    }));

    return messages.slice(-safeLimit);
  }

  addReminder(chatId: string, message: string, targetTimeMs: number): ReminderRow {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO reminders (chat_id, message, target_time, status, created_at)
         VALUES (?, ?, ?, 'pending', ?)`
      )
      .run(chatId, message.trim(), Math.round(targetTimeMs), now);

    const id = Number(res.lastInsertRowid);
    return {
      id,
      chat_id: chatId,
      message: message.trim(),
      target_time: Math.round(targetTimeMs),
      status: 'pending',
      created_at: now,
      sent_at: null,
    };
  }

  listPendingReminders(chatId?: string): ReminderRow[] {
    if (chatId) {
      return this.db
        .prepare(
          `SELECT * FROM reminders
           WHERE status = 'pending' AND chat_id = ?
           ORDER BY target_time ASC, id ASC`
        )
        .all(chatId) as unknown as ReminderRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM reminders
         WHERE status = 'pending'
         ORDER BY target_time ASC, id ASC`
      )
      .all() as unknown as ReminderRow[];
  }

  getDueReminders(nowMs: number): ReminderRow[] {
    return this.db
      .prepare(
        `SELECT * FROM reminders
         WHERE status = 'pending' AND target_time <= ?
         ORDER BY target_time ASC, id ASC`
      )
      .all(Math.round(nowMs)) as unknown as ReminderRow[];
  }

  markReminderSent(id: number, sentAtMs: number = Date.now()): void {
    this.db
      .prepare(`UPDATE reminders SET status = 'sent', sent_at = ? WHERE id = ?`)
      .run(Math.round(sentAtMs), id);
  }

  cancelReminder(id: number): boolean {
    const res = this.db
      .prepare(`UPDATE reminders SET status = 'cancelled' WHERE id = ? AND status = 'pending'`)
      .run(id);
    return Number(res.changes) > 0;
  }

  addBriefingAgendaItem(targetDateYmd: string, text: string): BriefingAgendaRow {
    const now = Date.now();
    const trimmed = text.trim();
    const res = this.db
      .prepare(
        `INSERT INTO briefing_agenda (target_date, text, status, created_at)
         VALUES (?, ?, 'pending', ?)`
      )
      .run(targetDateYmd, trimmed, now);

    return {
      id: Number(res.lastInsertRowid),
      target_date: targetDateYmd,
      text: trimmed,
      status: 'pending',
      created_at: now,
      delivered_at: null,
    };
  }

  listPendingBriefingAgenda(upToDateYmd?: string): BriefingAgendaRow[] {
    if (upToDateYmd) {
      return this.db
        .prepare(
          `SELECT * FROM briefing_agenda
           WHERE status = 'pending' AND target_date <= ?
           ORDER BY target_date ASC, id ASC`
        )
        .all(upToDateYmd) as unknown as BriefingAgendaRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM briefing_agenda
         WHERE status = 'pending'
         ORDER BY target_date ASC, id ASC`
      )
      .all() as unknown as BriefingAgendaRow[];
  }

  listAllPendingBriefingAgenda(): BriefingAgendaRow[] {
    return this.listPendingBriefingAgenda();
  }

  markBriefingAgendaDelivered(ids: number[], deliveredAtMs: number = Date.now()): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare(
      `UPDATE briefing_agenda SET status = 'delivered', delivered_at = ? WHERE id = ?`
    );
    for (const id of ids) {
      stmt.run(Math.round(deliveredAtMs), id);
    }
  }

  recordBriefingRun(input: {
    runDate: string;
    telegramMessageId?: number | null;
    status: string;
    modelUsed?: string | null;
    fallbackUsed: boolean;
    error?: string | null;
    createdAtMs?: number;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO briefing_runs (run_date, telegram_message_id, status, model_used, fallback_used, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.runDate,
        input.telegramMessageId ?? null,
        input.status,
        input.modelUsed ?? null,
        input.fallbackUsed ? 1 : 0,
        input.error ?? null,
        Math.round(input.createdAtMs ?? Date.now())
      );
    return Number(res.lastInsertRowid);
  }

  setBriefingTelegramMessageId(runId: number, messageId: number): void {
    this.db
      .prepare('UPDATE briefing_runs SET telegram_message_id = ? WHERE id = ?')
      .run(messageId, runId);
  }

  setBriefingFeedback(runId: number, feedback: 'up' | 'down'): boolean {
    const res = this.db
      .prepare('UPDATE briefing_runs SET feedback = ? WHERE id = ?')
      .run(feedback, runId);
    return Number(res.changes) > 0;
  }

  getLastBriefingRun(): BriefingRunRow | null {
    const row = this.db
      .prepare('SELECT * FROM briefing_runs ORDER BY id DESC LIMIT 1')
      .get() as unknown as BriefingRunRow | undefined;
    return row ?? null;
  }

  recordVerifiedAction(input: {
    chatId: string;
    surface: ActionSurface;
    toolName: string;
    receipt: string;
    modelUsed?: string | null;
    createdAtMs?: number;
  }): ActionLedgerRow {
    const createdAt = Math.round(input.createdAtMs ?? Date.now());
    const cleanReceipt = input.receipt.trim();
    const res = this.db
      .prepare(
        `INSERT INTO action_ledger (chat_id, surface, tool_name, receipt, model_used, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        String(input.chatId),
        input.surface,
        input.toolName,
        cleanReceipt,
        input.modelUsed ?? null,
        createdAt
      );
    return {
      id: Number(res.lastInsertRowid),
      chat_id: String(input.chatId),
      surface: input.surface,
      tool_name: input.toolName,
      receipt: cleanReceipt,
      model_used: input.modelUsed ?? null,
      created_at: createdAt,
    };
  }

  listRecentVerifiedActions(
    limit: number = 10,
    chatId?: string,
    surface?: string
  ): ActionLedgerRow[] {
    const finiteLimit = Number.isFinite(limit) ? limit : 10;
    const safeLimit = Math.max(1, Math.min(100, Math.floor(finiteLimit)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (chatId) {
      conditions.push('chat_id = ?');
      params.push(String(chatId));
    }
    const cleanSurface = surface?.trim();
    if (cleanSurface) {
      conditions.push('LOWER(surface) = LOWER(?)');
      params.push(cleanSurface);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(safeLimit);
    return this.db
      .prepare(
        `SELECT * FROM action_ledger
         ${whereClause}
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(...params) as unknown as ActionLedgerRow[];
  }

  countVerifiedActionsSince(sinceMs: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM action_ledger WHERE created_at >= ?')
      .get(Math.round(sinceMs)) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  countActiveUsefulDays(
    windowDays: number,
    now: Date = new Date(),
    timezone: string = 'Europe/Berlin'
  ): number {
    const safeDays = Math.max(1, Math.floor(windowDays));
    const sinceMs = now.getTime() - safeDays * 86_400_000;

    // Build exact local YYYY-MM-DD allowlist for the trailing window (use UTC calendar date directly to avoid UTC+12..+14 shift)
    const allowedDates = new Set<string>();
    const todayYmd = formatYmdInTimezone(now, timezone);
    const [ty, tm, td] = todayYmd.split('-').map(Number);
    for (let offset = 0; offset < safeDays; offset++) {
      const d = new Date(Date.UTC(ty, tm - 1, td - offset, 12, 0, 0));
      allowedDates.add(d.toISOString().slice(0, 10));
    }

    const activeDates = new Set<string>();
    const recordTs = (ts: number) => {
      if (!Number.isFinite(ts)) return;
      const ymd = formatYmdInTimezone(new Date(ts), timezone);
      if (allowedDates.has(ymd)) {
        activeDates.add(ymd);
      }
    };

    const userTurnRows = this.db
      .prepare(
        `SELECT created_at, parts_json FROM chat_turns
         WHERE role = 'user' AND created_at >= ?`
      )
      .all(Math.round(sinceMs)) as unknown as Array<{ created_at: number; parts_json: string }>;

    for (const row of userTurnRows) {
      try {
        const parts = JSON.parse(row.parts_json);
        const isToolResponse =
          Array.isArray(parts) &&
          parts.some((p) => p && typeof p === 'object' && 'functionResponse' in p);
        if (!isToolResponse) {
          recordTs(row.created_at);
        }
      } catch {
        // Ignore malformed historical rows
      }
    }

    const ledgerRows = this.db
      .prepare('SELECT created_at FROM action_ledger WHERE created_at >= ?')
      .all(Math.round(sinceMs)) as unknown as Array<{ created_at: number }>;
    for (const row of ledgerRows) {
      recordTs(row.created_at);
    }

    const upBriefingRows = this.db
      .prepare(
        `SELECT created_at FROM briefing_runs
         WHERE feedback = 'up' AND created_at >= ?`
      )
      .all(Math.round(sinceMs)) as unknown as Array<{ created_at: number }>;
    for (const row of upBriefingRows) {
      recordTs(row.created_at);
    }

    return activeDates.size;
  }

  createPendingAction(input: {
    chatId: string;
    kind?: string;
    sourceKind: string;
    payloadJson: string;
    modelUsed?: string | null;
    createdAtMs?: number;
  }): PendingActionRow {
    const kind = input.kind || 'dropzone';
    const createdAt = Math.round(input.createdAtMs ?? Date.now());
    const chatId = String(input.chatId);
    const res = this.db
      .prepare(
        `INSERT INTO pending_actions (chat_id, kind, source_kind, payload_json, status, model_used, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(chatId, kind, input.sourceKind, input.payloadJson, input.modelUsed ?? null, createdAt);

    return {
      id: Number(res.lastInsertRowid),
      chat_id: chatId,
      kind,
      source_kind: input.sourceKind,
      payload_json: input.payloadJson,
      status: 'pending',
      resolution: null,
      telegram_message_id: null,
      model_used: input.modelUsed ?? null,
      created_at: createdAt,
      resolved_at: null,
    };
  }

  setPendingActionTelegramMessageId(id: number, messageId: number): void {
    this.db
      .prepare('UPDATE pending_actions SET telegram_message_id = ? WHERE id = ?')
      .run(Math.round(messageId), id);
  }

  getPendingAction(id: number, chatId?: string): PendingActionRow | null {
    if (chatId !== undefined) {
      const row = this.db
        .prepare('SELECT * FROM pending_actions WHERE id = ? AND chat_id = ?')
        .get(id, String(chatId)) as unknown as PendingActionRow | undefined;
      return row ?? null;
    }
    const row = this.db
      .prepare('SELECT * FROM pending_actions WHERE id = ?')
      .get(id) as unknown as PendingActionRow | undefined;
    return row ?? null;
  }

  listPendingActions(chatId: string, kind: string): PendingActionRow[] {
    return this.db
      .prepare(
        `SELECT * FROM pending_actions
         WHERE chat_id = ? AND kind = ? AND status = 'pending'
         ORDER BY id ASC`
      )
      .all(String(chatId), kind) as unknown as PendingActionRow[];
  }

  listAllPendingActions(limit: number = 50): PendingActionRow[] {
    const finiteLimit = Number.isFinite(limit) ? limit : 50;
    const safeLimit = Math.max(1, Math.min(100, Math.floor(finiteLimit)));
    return this.db
      .prepare(
        `SELECT * FROM pending_actions
         WHERE status = 'pending'
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(safeLimit) as unknown as PendingActionRow[];
  }

  listRecentResolvedPendingActions(limit: number = 15): PendingActionRow[] {
    const finiteLimit = Number.isFinite(limit) ? limit : 15;
    const safeLimit = Math.max(1, Math.min(100, Math.floor(finiteLimit)));
    return this.db
      .prepare(
        `SELECT * FROM pending_actions
         WHERE status != 'pending'
         ORDER BY resolved_at DESC, id DESC
         LIMIT ?`
      )
      .all(safeLimit) as unknown as PendingActionRow[];
  }

  listUndeliveredPendingActions(
    chatId: string,
    kind: string,
    sourceKind?: string
  ): PendingActionRow[] {
    if (sourceKind) {
      return this.db
        .prepare(
          `SELECT * FROM pending_actions
           WHERE chat_id = ? AND kind = ? AND source_kind = ? AND status = 'pending' AND telegram_message_id IS NULL
           ORDER BY id ASC`
        )
        .all(String(chatId), kind, sourceKind) as unknown as PendingActionRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM pending_actions
         WHERE chat_id = ? AND kind = ? AND status = 'pending' AND telegram_message_id IS NULL
         ORDER BY id ASC`
      )
      .all(String(chatId), kind) as unknown as PendingActionRow[];
  }

  resolvePendingActionAtomically<T>(
    input: {
      id: number;
      chatId: string;
      kind?: string;
      status: 'confirmed' | 'ignored';
      resolution: PendingActionResolution;
      resolvedAtMs?: number;
    },
    onClaimed: (row: PendingActionRow) => T
  ):
    | { outcome: 'not_found' }
    | { outcome: 'already_resolved'; row: PendingActionRow }
    | { outcome: 'resolved'; row: PendingActionRow; value: T } {
    const chatId = String(input.chatId);
    const kindFilter = input.kind ?? null;
    const resolvedAt = Math.round(input.resolvedAtMs ?? Date.now());
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = (
        kindFilter
          ? this.db
              .prepare('SELECT * FROM pending_actions WHERE id = ? AND chat_id = ? AND kind = ?')
              .get(input.id, chatId, kindFilter)
          : this.db
              .prepare('SELECT * FROM pending_actions WHERE id = ? AND chat_id = ?')
              .get(input.id, chatId)
      ) as unknown as PendingActionRow | undefined;
      if (!existing) {
        this.db.exec('COMMIT');
        return { outcome: 'not_found' };
      }
      if (existing.status !== 'pending') {
        this.db.exec('COMMIT');
        return { outcome: 'already_resolved', row: existing };
      }

      const updateRes = kindFilter
        ? this.db
            .prepare(
              `UPDATE pending_actions
               SET status = ?, resolution = ?, resolved_at = ?
               WHERE id = ? AND chat_id = ? AND kind = ? AND status = 'pending'`
            )
            .run(input.status, input.resolution, resolvedAt, input.id, chatId, kindFilter)
        : this.db
            .prepare(
              `UPDATE pending_actions
               SET status = ?, resolution = ?, resolved_at = ?
               WHERE id = ? AND chat_id = ? AND status = 'pending'`
            )
            .run(input.status, input.resolution, resolvedAt, input.id, chatId);

      if (Number(updateRes.changes) !== 1) {
        const latest = this.db
          .prepare('SELECT * FROM pending_actions WHERE id = ? AND chat_id = ?')
          .get(input.id, chatId) as unknown as PendingActionRow;
        this.db.exec('COMMIT');
        return { outcome: 'already_resolved', row: latest };
      }

      const updatedRow: PendingActionRow = {
        ...existing,
        status: input.status,
        resolution: input.resolution,
        resolved_at: resolvedAt,
      };
      const value = onClaimed(updatedRow);
      this.db.exec('COMMIT');
      return { outcome: 'resolved', row: updatedRow, value };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction was already aborted
      }
      throw err;
    }
  }

  createPendingActionWithKvAtomically(input: {
    chatId: string;
    kind?: string;
    sourceKind: string;
    payloadJson: string;
    modelUsed?: string | null;
    createdAtMs?: number;
    kvKey: string;
    kvValue: string;
  }): PendingActionRow {
    const kind = input.kind || 'dropzone';
    const createdAt = Math.round(input.createdAtMs ?? Date.now());
    const chatId = String(input.chatId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db
        .prepare(
          `INSERT INTO pending_actions (chat_id, kind, source_kind, payload_json, status, model_used, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?, ?)`
        )
        .run(chatId, kind, input.sourceKind, input.payloadJson, input.modelUsed ?? null, createdAt);

      this.db
        .prepare(
          `INSERT INTO kv_state (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .run(input.kvKey, input.kvValue, createdAt);

      this.db.exec('COMMIT');
      return {
        id: Number(res.lastInsertRowid),
        chat_id: chatId,
        kind,
        source_kind: input.sourceKind,
        payload_json: input.payloadJson,
        status: 'pending',
        resolution: null,
        telegram_message_id: null,
        model_used: input.modelUsed ?? null,
        created_at: createdAt,
        resolved_at: null,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction was already aborted
      }
      throw err;
    }
  }

  getDropzoneTelemetry(): DropzoneTelemetry {
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt
         FROM pending_actions
         WHERE kind = 'dropzone'
         GROUP BY status`
      )
      .all() as unknown as Array<{ status: string; cnt: number }>;

    let confirmed = 0;
    let ignored = 0;
    let pending = 0;
    for (const row of rows) {
      const count = Number(row.cnt ?? 0);
      if (row.status === 'confirmed') confirmed = count;
      else if (row.status === 'ignored') ignored = count;
      else if (row.status === 'pending') pending = count;
    }

    const decided = confirmed + ignored;
    return {
      confirmed,
      ignored,
      pending,
      confirmRatePct: decided > 0 ? Math.round((confirmed / decided) * 100) : null,
    };
  }

  listRuntimeSettings(): RuntimeSettingRow[] {
    return this.db
      .prepare('SELECT key, value, is_secret, updated_at FROM runtime_settings ORDER BY key ASC')
      .all() as unknown as RuntimeSettingRow[];
  }

  getRuntimeSetting(key: string): RuntimeSettingRow | null {
    const row = this.db
      .prepare('SELECT key, value, is_secret, updated_at FROM runtime_settings WHERE key = ?')
      .get(key) as unknown as RuntimeSettingRow | undefined;
    return row ?? null;
  }

  applyRuntimeSettingsBatch(
    upserts: Array<{ key: string; value: string; isSecret: boolean }>,
    deleteKeys: string[] = [],
    nowMs: number = Date.now()
  ): void {
    const ts = Math.round(nowMs);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delStmt = this.db.prepare('DELETE FROM runtime_settings WHERE key = ?');
      for (const key of deleteKeys) {
        delStmt.run(key);
      }
      const upsertStmt = this.db.prepare(
        `INSERT INTO runtime_settings (key, value, is_secret, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           is_secret = excluded.is_secret,
           updated_at = excluded.updated_at`
      );
      for (const item of upserts) {
        upsertStmt.run(item.key, item.value, item.isSecret ? 1 : 0, ts);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction was already aborted
      }
      throw err;
    }
  }
}
