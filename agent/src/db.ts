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
    this.setKv('primary_chat_id', String(chatId).trim());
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

  appendChatTurns(chatId: string, turns: Content[], maxStoredPerChat: number = 60): void {
    if (turns.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO chat_turns (chat_id, role, parts_json, created_at)
       VALUES (?, ?, ?, ?)`
    );
    const now = Date.now();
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
        Date.now()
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
}
