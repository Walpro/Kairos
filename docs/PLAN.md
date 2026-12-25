# Kairos: Implementation Plan v3 (Trimmed)

> **Status:** Active (`M0`, `M1`, `M2`, and `M4-lite` shipped) · **Supersedes:** [implementation_plan_v1.md](file:///home/ubuntu/projects/kairos/docs/archive/implementation_plan_v1.md) · **Date:** 2026-12-25

## Vision & Principles
Kairos is a personal chief of staff accessed via Telegram, backed by an Obsidian-compatible Markdown vault and Google Calendar.

1. **Trust first ("Never Lie"):** Every mutating action emits a deterministic, code-generated `✅ Verified Actions:` receipt footer. No footer means nothing was written.
2. **Deterministic context, LLM synthesis:** Code gathers calendar events, reminders, briefing agenda items, open Inbox items, goals, and backup status before calling the model.
3. **Minimal moving parts:** Keep only containers that earn their keep (`kairos-agent` and `uptime-kuma`). Optional services (`couchdb`, `n8n`) live behind Docker Compose `profiles: ["optional"]`.
4. **Vault is the source of truth:** Plain Markdown in `/vault` belongs to you. Operational state (`reminders`, `briefing_agenda`, `briefing_runs`, capped chat turns) lives in SQLite (`node:sqlite`).

## Milestones

| Phase | Scope | Status |
|---|---|---|
| **M0 — Save & Secure** | Remove hardcoded secrets & scratch scripts, commit repo to Git, extend Restic backup to include repo & SQLite state, enforce fail-closed `ALLOWED_TELEGRAM_USER_IDS`, fix `config/couchdb/local.ini`, prune dead containers (`chromadb`), move `couchdb`/`n8n` to `optional` profile, bind host ports strictly to `127.0.0.1` and Tailscale IP (`100.67.24.6`), decouple `/health` from Google Calendar API. | ✅ Done |
| **M1 — Never Lie Core Loop** | Upgrade to Node 24 + `@google/genai` + `node:sqlite`. Model retry + fallback chain (`gemini-3.5-flash-lite` → `gemini-3.5-flash` → `gemini-3.1-flash-lite`). Full tool suite: `listFiles`, `readFile`, `createNote`, `appendToNote`, `searchVault`, `addInboxItem`, `listInboxItems`, `completeInboxItem`, `removeInboxItem`, `scheduleReminder`, `listReminders`, `cancelReminder`, `addBriefingAgendaItem`, `listBriefingAgenda`, upgraded Calendar (`allDayDate`, `recurrenceRule`, `transparency`), `webSearch` (Wikipedia + HN Algolia + arXiv + optional Brave), `fetchWebpage` (SSRF-guarded). Code-appended action receipts + golden replay tests. | ✅ Done |
| **M2 — Bulletproof Morning Briefing** | Unified briefing engine gathering Calendar, due briefing agenda, today's reminders, open Inbox, `09-Goals/`, and backup/briefing health. Single-turn LLM synthesis with deterministic plain-text fallback on outage. Runs recorded in `briefing_runs` with Telegram 👍/👎 feedback buttons, plus `/briefing`, `/status`, `/reset`. | ✅ Done |
| **M3 — Optional Vault Sync** | Only after 2 weeks of daily use: choose Obsidian Sync headless (`ob sync --continuous`) or CouchDB (`--profile optional`) + `livesync-bridge`. | ⬜ Deferred |
| **M4 — Search & Memory** | `M4-lite` recursive heading-chunked vault search (`searchVault`) shipped. Optional future upgrade: SQLite FTS5 + curated `MEMORY.md`/`USER.md` core facts. | 🟡 Partial (`M4-lite` done) |
| **M5 — Weekly Review & Telos** | Sunday review routing Inbox items into the 10 Life Domains + OKR drift checks in `09-Goals/`. | ⬜ Deferred |
| **M6 — Integrations** | Only when real daily need appears: voice transcription, read-only Gmail triage, Oura/n8n webhooks. | ⬜ Deferred |
