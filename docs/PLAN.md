# Kairos: Master Product & Engineering Plan (v4 — Vendor-Agnostic Continuity Layer)

> **Date:** 2026-12-25 · **Supersedes:** Plan v3 (`M0`–`M2` + `M4-lite` completed) · **Repo:** `/home/ubuntu/projects/kairos`

## Start a New Chat Session With This Prompt

```text
Read AGENTS.md and docs/PLAN.md, inspect git log -n 5, and execute Milestone A1 (or the milestone I name). Keep one milestone per session and run `docker compose exec -T kairos-agent npm test` before committing.
```

---

## 1. Product Vision & Positioning

**"1Password for your personal AI context and life apps."**

Use any AI model and any email/calendar today; switch either tomorrow without losing a single memory, preference, or past commitment.

### Dual-Sided Abstraction Architecture
1. **Top plug — Any AI Model (`LLM_CHAIN`):**
   - Hot-swap Gemini, Claude, OpenAI, Mistral EU, OpenRouter, or local Ollama anytime with zero amnesia.
   - Because tool-calling quality varies by model, honesty is enforced by **code**, not prose:
     - **Out-of-band `✅ Verified Actions:` receipts** appended by TypeScript after real tool execution (anti-spoofing stripped from model text).
     - **15-second Model Readiness Eval** testing any configured model against the golden tool-calling suite.
2. **Middle layer — Kairos (What You Permanently Own):**
   - Plain Markdown vault (`vault/`, Obsidian & Git-compatible) + embedded SQLite operational/action ledger (`node:sqlite`: reminders, briefing agendas, briefing run logs, capped chat history).
   - Daily convenience surfaces: **Telegram** (chat + outage-proof 07:00 briefing) and a personal **MCP Server** so desktop AI tools (Claude Desktop, Antigravity, Cursor) share the exact same memory and commitments.
3. **Bottom plug — Any Email, Calendar & Backup (Open Protocols):**
   - **Backups:** Client-side encrypted **Restic** to any `RESTIC_REPOSITORY` (local disk, `sftp:`, `s3:` Cloudflare R2 / Backblaze / Hetzner Object Storage, or `rclone:`).
   - **Calendar:** Read-only `.ics` URL(s), full read/write `CalDAV`, optional Google OAuth, or `none`.
   - **Email:** Compartmentalized **"Forward-to-Kairos"** read-only `IMAP` dropbox (zero `SMTP` send tool). Forwarding chosen emails keeps primary/sensitive accounts air-gapped, blocks zero-click prompt injection from strangers, works with every email provider (including Proton) without OAuth audits, and yields 100% signal.

### Why This Beats Competing With Google Gemini Directly
Google Gemini already covers Workspace Calendar/Gmail/Tasks, Scheduled Actions, Gems, and cloud memory inside one ecosystem. Kairos differentiates on:
- **Zero lock-in across mixed stacks** (iCloud + Fastmail/Proton/Posteo/custom domain + Obsidian + choice of LLM).
- **Compartmentalized least-privilege security** (small auditable codebase, no shell execution, strict path/SSRF guards, read-only dropbox).
- **Verifiable actions & outage-proof briefings** (code receipts + deterministic fallback when an LLM is down).
- **User-owned plain Markdown memory** (not trapped in opaque vendor chat memory).

### The "1Password Rule" & 3-Gate Build/Validation Strategy
*People stay for portability, but they sign up for daily convenience.* The daily Telegram command center + morning briefing + MCP memory sharing must feel effortless on Day 1—even before the user ever switches providers.

| Stage | Goal | Exit Gate |
|---|---|---|
| **Stage 1 — Founder Dogfood** | Ship `A1`–`A5` on this single codebase. Run on Pay-As-You-Go API terms (NOT unpaid AI Studio free tier, so prompts aren't used for training) + local Ollama + ~€5 OpenRouter for cross-model testing. | **≥ 5 useful days/week** for 2 consecutive weeks with zero primary-account lock-in. |
| **Stage 2 — Open-Source Launch** | Ship `A6` (`npm run setup` + clean 1-container README). Publish on GitHub, `r/selfhosted`, `r/ObsidianMD`, and `Show HN` with an EU-hosted waitlist link. | Organic engagement (stars/forks/issues) + **30+ hosted waitlist signups**. |
| **Stage 3 — Paid Concierge Beta** | Host 10–15 isolated `kairos` containers (€9–15/mo on an EU VPS with `<user>@in...` forwarding alias) **before** writing any multi-tenant SaaS dashboard. | **≥ 40% paid Week-4 retention** → build separate private `kairos-cloud` repo for signup/billing/routing. |

**Single-codebase rule:** Keep evolving `/home/ubuntu/projects/kairos` as the Core Engine (personal data stays strictly isolated in git-ignored `./vault`, `.env`, and the `kairos_state` Docker volume). Only create a second repo (`kairos-cloud`) later for commercial hosting/billing.

---

## 2. Current System Baseline (As of 2026-12-25)

### Completed Foundations
- **`05e925f`** — `M0`–`M2` + `M4-lite` core refactor:
  - Upgraded to `node:24-slim`, `@google/genai` v3.12.0, built-in `node:sqlite`.
  - Removed leaked scratch file `agent/testAuth.js`, dead `chromadb`, crash-looping `couchdb` and `n8n` (moved behind `profiles: ["optional"]`, `config/couchdb/local.ini` fixed to a file).
  - Locked down ports: zero `0.0.0.0` exposure (`uptime-kuma` bound strictly to `127.0.0.1:3001` and Tailscale `100.67.24.6:3001`).
  - Added fail-closed `ALLOWED_TELEGRAM_USER_IDS` middleware, `safeVaultPath()`, SSRF-guarded `safeFetchWebpage()`, 20 modular tools (`vaultTools`, `stateTools`, `calendarTools`, `webTools`), `ResilientLlmClient` failover, deterministic `✅ Verified Actions:` receipts, outage-proof 07:00 Morning Briefing with `👍/👎` feedback, `/briefing`, `/status`, `/reset`, and local-only `/health`.
- **`533fd05`** — Upgraded `agent/src/getGoogleToken.ts` & `google.ts` to use `http://localhost:3000/oauth2callback` and parse pasted callback URLs (`npm run auth:google`).
- **`da17f6c`** — `/status` now verifies Google Calendar auth live instead of checking `.env` presence.
- **Test baseline:** `docker compose exec -T kairos-agent npm test` → **13/13 passing (`fail 0`)**.

### Critical Live Operational State
> [!WARNING]
> On **2026-12-25**, the owner **intentionally disconnected their primary Google account** from this server:
> - `GOOGLE_REFRESH_TOKEN` currently returns `invalid_grant`.
> - The `rclone` `gdrive:` remote was revoked, so nightly backups in `scripts/backup.sh` will fail until **Milestone A1** switches `RESTIC_REPOSITORY` to a non-Google target.
> - Do **not** rely on `gdrive:` or primary-account Google OAuth. Milestones `A1` and `A2` replace both cleanly.

### Cost & Development Setup Note
- **Building Kairos:** Paid **Google AI Pro** in Antigravity is sufficient for all milestones (5-hour + weekly quota resets).
- **Running/Testing Kairos API:** Separate from Google AI Pro. Use a billed Pay-As-You-Go Gemini key (~€0.50–2/mo) or OpenRouter (~€5 prepaid covers Claude/GPT/Mistral/Qwen testing) + local Ollama (`€0`, already running on this host).

---

## 3. Execution Roadmap (`A1`–`A6` — One Milestone Per Session)

| ID | Milestone | Est. Effort | Status |
|---|---|---|---|
| **A1** | Agnostic backups (`RESTIC_REPOSITORY`) & receipt anti-spoofing | 1–2 h | ⬜ **NEXT** |
| **A2** | Agnostic calendar providers (`none` / `ics` / `caldav` / `google`) | 0.5–1 d | ⬜ |
| **A3** | Multi-model router (`LLM_CHAIN`) & Model Readiness Eval | 0.5–1 d | ⬜ |
| **A4** | Forward-to-Kairos read-only `IMAP` dropbox, PDF/media & 1-tap confirm | 1–1.5 d | ⬜ |
| **A5** | Portable context (`USER.md`), `vault.example/` & personal MCP Server | 0.5–1 d | ⬜ |
| **A6** | Open-source release prep & interactive `npm run setup` | 0.5 d | ⬜ |

---

### Milestone A1: Agnostic Backups & Receipt Anti-Spoofing (≈ 1–2 h) **[NEXT]**
- **Goal:** Restore working nightly encrypted backups with zero Google Drive dependency and prevent weak LLMs from forging `Verified Actions:` text.
- **Tasks:**
  1. Update `.env.example`, `.env`, and `scripts/backup.sh`:
     - Make `RESTIC_REPOSITORY` env-driven (supports local path, `sftp:`, `s3:` Cloudflare R2 / Backblaze / Hetzner, or `rclone:`).
     - Default gracefully to `/home/ubuntu/backups/kairos-restic` if unset so nightly encrypted backups succeed immediately without `gdrive:`.
     - Pass through optional S3/AWS env vars (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION`) when present.
  2. Harden `agent/src/runtime.ts`:
     - Strip any LLM-generated `✅ Verified Actions:` / `──────────────` block from `result.text` before appending the genuine code-generated receipt footer.
  3. Add unit test in `agent/src/regression.test.ts` verifying spoofed receipt text is stripped when zero mutating tools ran (and replaced cleanly when real tools ran).
  4. Verify: run `docker compose exec -T kairos-agent npm test` and `/bin/bash scripts/backup.sh` → confirm `vault/.backup_status.json` shows `"status":"ok"`.

### Milestone A2: Agnostic Calendar Providers (≈ 0.5–1 d)
- **Goal:** Replace hard Google Calendar coupling with a `CalendarProvider` interface driven by `CALENDAR_BACKEND=none|ics|caldav|google`.
- **Tasks:**
  1. Create `agent/src/providers/calendar/` with:
     - `index.ts` — `CalendarProvider` interface (`getStatus`, `listEvents`, optional `createEvent`/`updateEvent`/`deleteEvent`).
     - `none.ts` — clean disabled provider so `/status` and `/briefing` report `Calendar: disabled` instead of `invalid_grant`.
     - `ics.ts` — read-only `.ics` URL parser (multiple comma-separated URLs, recurring event expansion, SSRF-validated HTTPS fetch, clear read-only message on write tool calls).
     - `caldav.ts` — full read/write/recurrence via `tsdav` (`CALDAV_URL`, `CALDAV_USERNAME`, `CALDAV_PASSWORD`).
     - `google.ts` — wrap existing `agent/src/google.ts`.
  2. Wire `calendarTools.ts`, `briefing.ts`, and `/status` to the active `CalendarProvider`.
  3. Add unit tests for `none`, `ics` parsing, and read-only write refusal.

### Milestone A3: Multi-Model Router (`LLM_CHAIN`) & Readiness Eval (≈ 0.5–1 d)
- **Goal:** Support hot-swapping between Gemini, OpenAI, Claude/Mistral via OpenRouter, and local Ollama with automatic cross-vendor failover.
- **Tasks:**
  1. Add `OpenAiCompatibleLlmClient` in `agent/src/llm.ts` (`OPENAI_BASE_URL`, `OPENAI_API_KEY`) supporting chat completions + tool calling.
  2. Add `extra_hosts: ["host.docker.internal:host-gateway"]` for `kairos-agent` in `docker-compose.yml` to reach local Ollama cleanly.
  3. Parse `LLM_CHAIN` (e.g., `gemini:gemini-3.5-flash-lite,openai:anthropic/claude-sonnet-4.5,ollama:qwen3:14b`) while staying backwards-compatible with `GEMINI_MODEL` + `GEMINI_FALLBACK_MODELS`.
  4. Add a trimmed core-tool subset option for small local models (<14B params).
  5. Add `npm run eval:model` running the golden tool-calling suite against the active model and printing a pass score + tool-calling readiness warning, plus show active chain in `/status`.

### Milestone A4: Forward-to-Kairos `IMAP` Dropbox, Media/PDFs & 1-Tap Confirmation (≈ 1–1.5 d)
- **Goal:** Deliver the signature dropzone loop (*Drop → Extract → Confirm → Brief*) without primary-inbox OAuth or `SMTP` send risk.
- **Tasks:**
  1. Add read-only `IMAP` poller (`imapflow`, **no `SMTP` send tool**) driven by `IMAP_HOST`, `IMAP_PORT`, `IMAP_USER`, `IMAP_PASSWORD`, `IMAP_FOLDER`. Track processed UIDs in SQLite.
  2. Add Telegram document (PDF), photo, and voice-note ingestion.
  3. Wrap all external email/PDF content in `<untrusted_email_content>` tags; extract structured deadlines, notice periods (`Kündigungsfristen`), amounts, and tasks.
  4. Send a Telegram confirmation card (`[✅ Save Note + Reminder]` / `[🗑 Ignore]`); tapping confirm runs deterministic TypeScript writes into `vault/` and SQLite (never blind auto-writes).

### Milestone A5: Portable Context (`USER.md`) & Personal MCP Server (≈ 0.5–1 d)
- **Goal:** Make Kairos memory usable across *all* AI surfaces (Telegram + Claude Desktop / Antigravity / Cursor).
- **Tasks:**
  1. Add curated `USER.md` durable profile facts with 1-tap approval before persisting new facts extracted from chat.
  2. Add clean `vault.example/` template (`SOUL.example.md`, `USER.example.md`, `Inbox.example.md`, `Goals.example.md`).
  3. Expose an authenticated MCP Server endpoint (bound strictly to `127.0.0.1` / Tailscale IP) serving vault search, note read/write, reminders, calendar, and action ledger history.

### Milestone A6: Open-Source Release Prep & `npm run setup` (≈ 0.5 d)
- **Goal:** Make the repository clean, public-ready, and runnable in 5 minutes by a new user.
- **Tasks:**
  1. Add interactive `npm run setup` CLI wizard to generate `.env`, validate Telegram ID, run the Model Readiness Eval, and test backup/calendar/IMAP connections.
  2. Remove leftover prototype files (`n8n/`, `docs/archive/`, `docs/kairos-architecture.html`) and publish a fresh-history README with a 30-second demo GIF + EU-hosted waitlist hook.
