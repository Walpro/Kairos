# Kairos: Master Product & Engineering Plan (v7 — Closed-Loop Daily Continuity & Multi-Surface Control Plane)

> **Date:** 2027-01-01 · **Supersedes:** Plan v6 (`S0`–`S11`) · **Repo:** `/home/ubuntu/projects/kairos`

## Start a New Chat Session With This Prompt

```text
Read AGENTS.md, .agents/skills/ship-slice/SKILL.md, and docs/PLAN.md, inspect git log -n 5, and execute the next Wave 2 vertical slice (S13–S14) or hardening pass using the 5-stage ship-slice pipeline.
```

---

## 1. Product Vision, Consumer Evolution & Positioning

**"1Password for your personal AI context and life apps."**

Use any AI model, any chat surface, and any email/calendar/task app today; switch any of them tomorrow without losing a single memory, preference, or past commitment.

### Three-Layer Consumer Architecture (Any AI + Any Front-Door + Any Life App)
1. **Top Plug — Any AI Model (`LLM_CHAIN`) & Desktop MCP (`/mcp`):** Hot-swap Gemini, Claude, OpenAI, Mistral EU, OpenRouter, or local Ollama anytime with zero amnesia; connect Antigravity, Claude Desktop, and Cursor over authenticated `/mcp`. Honesty is enforced by **code** (out-of-band `✅ Verified Actions:` receipts + regex anti-spoofing + `action_ledger`), not prose.
2. **Middle Layer — Kairos Core & Local/Tailscale Control Plane (What You Permanently Own):** Plain Markdown vault (`vault/`, Obsidian & Git-compatible) + embedded SQLite operational/trust ledger (`node:sqlite`: reminders, briefing agendas, briefing runs, `action_ledger`, `pending_actions`, encrypted `runtime_settings`, capped chat history) + zero-bundler **Control Panel & PWA Companion** served on `:8787` (`127.0.0.1` + Tailscale only).
3. **Front-Door & Life-App Plugs (Zero Ecosystem Lock-In):**
   - **Interactive Surfaces (Telegram is Optional, Never Mandatory):** Built-in Tailscale/localhost **PWA Companion + Apple Shortcuts / iOS & Android Share Sheet** (`S11`), **Telegram** (`S0`–`S3`), and outbound-only **Slack (Socket Mode) & Discord** (`S13`).
   - **Calendar:** `CALENDAR_BACKEND=none|ics|caldav|google` with provider presets, live `[Test Connection]`, and multi-calendar discovery/picker (`S10`).
   - **Email:** Compartmentalized **"Forward-to-Kairos"** read-only `IMAP` dropbox (zero `SMTP` send tool).
   - **Tasks (`S14`):** `TASK_BACKEND=local|caldav_vtodo|todoist` syncing 1-tap confirmed tasks into Apple Reminders / Nextcloud Tasks (`VTODO`) or Todoist while keeping plain Markdown/SQLite as source of truth.
   - **Backups:** Client-side encrypted **Restic** to any `RESTIC_REPOSITORY` (local disk, `sftp:`, `s3:` Cloudflare R2 / Backblaze / Hetzner, or `rclone:`).

### Flagship Day-1 Use Case — Evidence-Backed Daily Goal Continuity (`S12`)
Standalone habit dashboards fail because they require pulling yourself into another app, punish daily inputs with annual lag counters, and discard narrative context. Kairos turns **closed-loop daily continuity** into its flagship Day-1 launch story (driving `Active useful days (14d)` without rebranding away from a Personal AI Chief of Staff):
- **Morning Relevance (07:00):** Reads plain-Markdown `vault/09-Goals/` + today's calendar load/keywords + open `Inbox.md` tasks + rolling **7-day / 28-day** momentum (`09-Goals/Checkins.md`) — highlighting only goals relevant *today* and suggesting Minimum Viable Doses (MVD) on busy calendar days.
- **Evening Checklist (21:00 or on-demand):** Quiet-smart push (skipped when no goals exist or all relevant items are already done) delivering a 1-tap Telegram inline checklist and a PWA **Check-In** tab supporting per-item comments and a day-level evening note.
- **Plain Markdown + Honest Code Receipts:** Every check-in commits atomically to `vault/09-Goals/Checkins.md` (Obsidian & Git friendly) and logs genuine `action_ledger` receipts across Telegram, PWA, and `/mcp`.

### Why v6 Evolves Beyond v5 (Closing Two Consumer Paradoxes)
- **Paradox 1 — Configuration Friction:** Promising *"switch your AI, email, or calendar tomorrow"* while requiring SSH, raw `.env` edits (`ollama:qwen2.5:3b-instruct-q4_K_M@core`), and Docker restarts fails real non-sysadmin users. Wave 2 ships a visual **Connect, Test & Hot-Swap Control Panel** (`S9`–`S10`).
- **Paradox 2 — Messenger Lock-In:** Hard-requiring `TELEGRAM_BOT_TOKEN` at boot excluded Apple/PWA, Slack, and Discord users. Wave 2 decouples Telegram into an optional adapter (`S9`) alongside a first-party **PWA + Share Sheet** (`S11`), **Slack/Discord** (`S13`), and external **Task App** connectors (`S14`).

### Differentiation vs. Google Gemini
Google Gemini bundles Workspace Calendar/Gmail/Tasks inside one ecosystem. Kairos differentiates on:
- **Zero lock-in across mixed stacks** (iCloud / Fastmail / Proton / Posteo / custom domain + Obsidian + Apple Reminders / Todoist + choice of LLM + choice of front-door).
- **Compartmentalized least-privilege security** (small auditable codebase, no shell tool, strict path/SSRF guards, zero-tool untrusted ingestion, read-only dropbox, zero public `0.0.0.0` ports).
- **Verifiable actions & outage-proof briefings** (code receipts + persistent `action_ledger` + deterministic fallback when an LLM is down).
- **User-owned plain Markdown memory** (not trapped in opaque vendor chat memory).

### The "1Password Rule" & 3-Gate Validation Strategy
*People stay for portability, but they sign up for daily convenience.*

| Stage | Goal | Exit Gate |
|---|---|---|
| **Stage 1 — Founder Multi-Surface Dogfood** | Ship `S0`–`S8` (✅ done) + `S9`–`S12` (Control Panel + PWA/Share Sheet + Closed-Loop Daily Check-In) while wiring live `/mcp`, Calendar/IMAP, and offsite Restic on Pay-As-You-Go API terms + local Ollama. | **≥ 5 active useful days/week** for 2 consecutive weeks (measured by `Active useful days (14d)`). |
| **Stage 2 — Consumer-Ready Open-Source Launch** | Ship visual 2-minute setup & `[Test Connection]` UI (`S10`), messenger-free PWA + Share Sheet (`S11`), flagship Daily Goal Continuity use case (`S12`), and multi-app plugs (`S13`/`S14`). Launch on GitHub, `r/ObsidianMD`, `r/selfhosted`, Mac/PKM communities, and `Show HN` with an EU-hosted waitlist link. | Organic engagement (stars/forks/issues) + **30+ hosted waitlist signups**. |
| **Stage 3 — Paid Concierge Beta** | Host 10–15 isolated `kairos` containers (€9–15/mo on an EU VPS) where customers onboard self-serve through the `S10`–`S11` Control Panel & PWA (zero SSH/`.env` barrier) **before** building any multi-tenant SaaS dashboard. | **≥ 40% paid Week-4 retention** → create separate private `kairos-cloud` repo for billing/routing. |

**Single-codebase rule:** Keep evolving `/home/ubuntu/projects/kairos` as the Core Engine (personal data stays strictly in git-ignored `./vault`, `.env`, and the `kairos_state` Docker volume).

---

## 2. Lean Consumer Product Specification

### 2.1 Five Core Consumer Loops (Jobs-to-be-Done)
1. **2-Minute Visual "Connect, Test & Switch" Loop (`S9`, `S10`):** Pick a provider preset (*iCloud, Fastmail, Nextcloud, Proton, Google, `.ics`, Local Ollama, OpenRouter*), click **`[Test Connection]`** / **`[Benchmark Model]`**, pick calendars from a dropdown, and hot-apply with zero Docker restarts.
2. **07:00 Outage-Proof Alignment Loop:** Morning briefing delivered to the user's preferred active channel(s) (PWA, Telegram, Slack, Discord) uniting calendar, briefing agenda, due reminders, open Inbox items, context-relevant goals with rolling 7d/28d momentum (`S12`), and honest backup scope (`local-only` vs `offsite`).
3. **21:00 Closed-Loop Evening Check-In (`S12`):** Smart-quiet evening push (skipped when no goals exist or all relevant items are already done) delivering a 1-tap Telegram inline checklist and a PWA **Check-In** tab with per-item comments and day-level evening notes written atomically to `vault/09-Goals/Checkins.md` (with verified `action_ledger` receipts).
4. **<10-Second Universal Dropzone Loop (`S3`, `S6`, `S11`–`S14`):** Capture from iOS/Android Share Sheet, PWA drag-and-drop, forwarded email, Telegram, Slack, or Discord → zero-tool JSON proposal → **1-tap** atomic commit on *any* surface into `vault/`, reminders, and optional `TaskProvider` (Apple Reminders / Nextcloud `VTODO` / Todoist).
5. **Cross-AI Desktop Continuity Loop (`S4`, `S10`, `S12`):** 1-click copy `/mcp` config into Antigravity, Claude Desktop, or Cursor to read/write the exact same memory (`USER.md`, `vault/`), check-ins, tasks, and `action_ledger`.

### 2.2 Explicit Non-Goals (Anti-Scope-Creep Guardrails)
- **No heavy SPA build chain or App Store native binaries in Stages 1–2:** The `:8787` Control Panel & installable PWA uses zero-bundler semantic HTML/ES modules/CSS served directly by `kairos-agent` (no React/webpack build step, no separate frontend container).
- **No public `0.0.0.0` admin or webhook ports:** Control Panel/PWA binds strictly to `127.0.0.1` + Tailscale (`100.64.0.0/10`); Slack and Discord use outbound WebSockets only.
- **No `.env` or `docker.sock` container mounts:** `.env` stays `0600` on the host; UI overrides are encrypted at rest in SQLite (`AES-256-GCM`) and hot-reloaded in memory.
- **No outbound third-party communications or blind auto-writes:** Zero `SMTP` sending, zero unrequested attendee invites, zero blind auto-writes from external emails/PDFs.
- **No opaque storage lock-in or premature multi-tenant SaaS:** Durable user knowledge lives in human-readable Markdown; wait for Stage 2 waitlist & Stage 3 concierge retention gates before building `kairos-cloud`.

### 2.3 UX, Reliability & Security Contracts
- **Out-of-band receipts + `action_ledger`:** Mutating tools emit receipts only on real success. `runAgentTurn` strips any LLM-forged `Verified Actions` block from both replies and stored `chat_turns`, logs verified actions in SQLite `action_ledger`, and exposes `/recent`.
- **Persistent 1-tap confirmations (`pending_actions` in `S3`):** Telegram `callback_data` is capped at 64 bytes; confirmation payloads live in SQLite so cards survive container restarts and reject double-taps atomically.
- **Zero-tool untrusted ingestion (`S3`, `S6`, `S11`, `S12`):** External emails, PDFs, photos, voice notes, and forwarded messages are parsed with **`functionDeclarations: []` (zero tools)** into pure JSON proposals—blocking prompt-injection exfiltration and unauthorized writes by construction.
- **Graceful degradation:** Disabled or unreachable external feeds (calendar/IMAP/LLM/task provider) never crash `/status`, `/briefing`, or the Control Panel; serve clear status or cached/deterministic fallback output.
- **SSRF vs. self-hosted endpoint rule:** Strict `validateExternalUrl()` applies to all LLM-driven `fetchWebpage` calls and `.ics` feed fetches. Operator-configured endpoints (`CALDAV_URL`, `IMAP_HOST`) may target LAN/Tailscale hosts (e.g., Nextcloud or Proton Bridge).
- **Backup honesty:** Local-disk Restic snapshots are labeled `local-only` in `/status`, `/briefing`, and the Control Panel so same-disk backups are never confused with offsite disaster recovery.
- **Write-only encrypted runtime settings (`S9`, `S10`):** Runtime provider credentials stored in SQLite `runtime_settings` are encrypted with `AES-256-GCM` (key derived via `HKDF-SHA256` from `KAIROS_MASTER_KEY`, or `MCP_AUTH_TOKEN` when ≥ 32 chars; otherwise UI mutations fail closed to read-only status mode). HTTP APIs NEVER echo raw secrets back (`{ configured: true, hint, source }` only).
- **Web Control Plane defense-in-depth (`S10`, `S11`):** Enforces `isAllowedMcpHostOrOrigin` (`127.0.0.1`/localhost/Tailscale IP only), timing-safe login exchanging token for an `HttpOnly; SameSite=Strict` session cookie (plus `Authorization: Bearer` for headless Shortcuts/API), CSRF token + `Origin`/`Sec-Fetch-Site` check on every state-changing route, auth rate-limiting, and strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'`).
- **Cross-surface atomic 1-tap resolution (`S9`, `S11`, `S12`):** Approving or ignoring a `pending_actions` card on PWA, Telegram, Slack, or Discord resolves the SQLite row atomically once and best-effort updates sibling channel cards so double-commits across apps cannot occur.

### 2.4 Product Telemetry (Built Into `/status` & Control Panel)
- `Verified actions (7d)` — real tool mutations persisted in `action_ledger`.
- `Active useful days (14d)` — distinct local dates with real user turns, verified actions, or `👍`-rated briefings across all surfaces (Telegram, PWA, MCP, Slack, Discord).
- Dropzone card confirm vs. ignore rate (tuning signal for extraction prompts).

---

## 3. Current Operational State (As of 2026-12-28)
- **Wave 1 Core Engine (`S0`–`S8`) + 4 post-launch hardening passes (`H1`–`H4`)** are 100% shipped and live (`kairos-agent` healthy on `127.0.0.1:8787` and optional Tailscale `100.64.x.y:8787` via git-ignored `docker-compose.override.yml`). Post-`S8` passes added Telegram Markdown-to-HTML chunking, briefing symlink & `O_NONBLOCK` FIFO guards, uniform secret scrubbing, cron-draining graceful shutdown, and OSS launch files (CI, `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`).
- Primary Google account remains intentionally disconnected (`GOOGLE_REFRESH_TOKEN` revoked; `gdrive:` rclone remote revoked).
- **`CALENDAR_BACKEND=none`** is active in `.env`, cleanly disabling Google Calendar tools and silencing `invalid_grant`.
- **`RESTIC_REPOSITORY=/home/ubuntu/backups/kairos-restic`** restores nightly encrypted backups (`local-only` scope until pointed at `sftp:` / `s3:` / `rclone:`).
- Local Ollama sibling container (`ollama-comparer`) runs `7B–12B` models (`mistral-nemo:latest`, `llama3.1:8b-instruct-q4_K_M`, `qwen2.5:3b-instruct-q4_K_M`). *Hygiene note:* host currently binds `ollama-comparer` to `0.0.0.0:11434`.

---

## 4. Agile Vertical-Slice Roadmap (`S0`–`S14`)

*Every slice ships end-to-end in ≤ 0.5–1 day via `.agents/skills/ship-slice/SKILL.md`: 3-tier tests → air-gapped `./scripts/verify.sh --pre-commit` → parallel read-only Security & QA review → `./scripts/verify.sh --deploy` → atomic commit.*

### Wave 1 — Core Trust, Open Protocols & Hermetic Engine (`S0`–`S8` + `H1`–`H4`): ✅ 100% COMPLETE

| Slice | Theme | Est. | Status |
|---|---|---|---|
| **S0** | World-class agentic harness (`hooks.json`, `verify.sh`, `--network=none` tests, Telegraf Digital Twin, `ship-slice` skill) | 0.5 d | ✅ **DONE** |
| **S1** | Day-0 recovery & trust ledger (`RESTIC_REPOSITORY` + scope badge, `CALENDAR_BACKEND=none\|google`, receipt anti-spoofing, `action_ledger`, `/recent`, 14d telemetry) | 1–2 h | ✅ **DONE** |
| **S2** | Read-only `.ics` calendar provider (comma-separated feeds, RRULE expansion, dedicated fetch limit + cache) | 0.5 d | ✅ **DONE** |
| **S3** | Telegram Dropzone & 1-tap confirm loop (`pending_actions` table, PDF/photo/voice/forward, zero-tool extraction) | 0.5 d | ✅ **DONE** |
| **S4** | Portable context (`USER.md` 1-tap proposals) & local/Tailscale MCP Server (read/write Vault, Inbox, Reminders, `action_ledger`) | 0.5 d | ✅ **DONE** |
| **S5** | Multi-model router (`LLM_CHAIN`, canonical history translator, per-model tool profile, `npm run eval:model`) | 0.5–1 d | ✅ **DONE** |
| **S6** | Forward-to-Kairos read-only `IMAP` adapter (zero `SMTP`, UID watermark, reuses `S3` pipeline) | 0.5 d | ✅ **DONE** |
| **S7** | Optional two-way `CalDAV` provider (`tsdav` — defer if `.ics` + reminders suffice in dogfooding) | 0.5 d | ✅ **DONE** |
| **S8** | 5-minute OSS onboarding (`npm run setup`, `vault.example/`, prototype cleanup, launch README) | 0.5 d | ✅ **DONE** |

### Wave 2 — Consumer Experience, Multi-Surface & Ecosystem (`S9`–`S14`)

| Slice | Theme | Est. | Status |
|---|---|---|---|
| **S9** | Channel-agnostic `DeliveryRouter` (Telegram optional at boot), HKDF + `AES-256-GCM` encrypted `runtime_settings`, write-only secret redaction, and `RuntimeSupervisor` in-memory hot-reload (`llm`, `calendarProvider`, `imapPoller`) | 0.5 d | ✅ **DONE** |
| **S10** | Local/Tailscale Control Panel & Connection Wizard on `:8787` (strict auth/CSRF/CSP, presets for iCloud/Fastmail/Nextcloud/Proton/Google/`.ics`, live `[Test Connection]` + CalDAV calendar picker, visual `LLM_CHAIN` editor + in-browser 5-check Readiness Benchmark via `evalModel`, 1-click MCP JSON copy, backup scope status) | 0.5–1 d | ✅ **DONE** |
| **S11** | Installable PWA Companion & Universal Share-Sheet Dropzone on `:8787` (`POST /api/dropzone` for Apple Shortcuts / iOS & Android Share Sheet, Web Chat, cross-surface synced 1-tap `pending_actions` approval inbox, Morning Briefing & `action_ledger` Trust Timeline — full standalone operation without Telegram) | 0.5–1 d | ✅ **DONE** |
| **S12** | Closed-Loop Daily Goal Relevance & Evening Checklist Check-In (plain-Markdown `09-Goals/` parser + atomic `09-Goals/Checkins.md` evidence log, calendar/vault relevance + busy-day MVD + rolling 7d/28d momentum in Morning Briefing, smart-quiet `EVENING_CHECKIN_TIME` scheduler, Telegram `/checkin` inline checklist, PWA Check-In tab with per-item comments & evening note, Chat/`/mcp` tools) | 0.5 d | ✅ **DONE** |
| **S13** | Pluggable Outbound Chat Front-Doors — Slack (Socket Mode) & Discord Gateway (100% outbound WebSockets, zero public ports, fail-closed sender ID allowlists, native interactive 1-tap approval buttons, file/audio Dropzone extraction, briefing delivery) | 0.5–1 d | ⏳ **NEXT** |
| **S14** | External Task App Connectors (`TaskProvider`: `TASK_BACKEND=local\|caldav_vtodo\|todoist` syncing 1-tap confirmed Dropzone tasks & reminders to Apple Reminders / Nextcloud Tasks via CalDAV `VTODO` or Todoist REST API with deterministic verified receipts and local Markdown/SQLite ownership) | 0.5 d | 📋 Planned |

### Wave 2 Slice Acceptance Criteria (`S9`–`S14`)

- **S9 — `DeliveryRouter`, Encrypted `runtime_settings` & `RuntimeSupervisor` Hot-Reload:**
  - *Given* `TELEGRAM_BOT_TOKEN` is unset while a runnable `LLM_CHAIN` and valid `MCP_AUTH_TOKEN` (≥ 16 chars) are configured, *when* Kairos boots, *then* it starts cleanly without exiting, serves `/mcp` and `/health`, and routes briefings and `pending_actions` through `DeliveryRouter` with Telegram cleanly marked disabled.
  - *Given* a master key (`KAIROS_MASTER_KEY`, or `MCP_AUTH_TOKEN` ≥ 32 chars) is present, *when* provider settings are saved to SQLite `runtime_settings`, *then* secret fields are encrypted at rest with `HKDF-SHA256` + `AES-256-GCM` (random nonce + auth tag) and never returned in plaintext via public getters; without a valid master key, mutations fail closed to read-only status mode and corrupted ciphertexts degrade gracefully without crashing boot.
  - *Given* an operator updates `LLM_CHAIN`, `CALENDAR_BACKEND`, or `IMAP_*` via `RuntimeSupervisor`, *when* the new config is applied, *then* `llm`, `calendarProvider`, and `imapPoller` hot-reload in memory (stopping the old poller before starting the new one) with zero Docker restart, while invalid configs are rejected atomically leaving the prior active runtime intact.

- **S10 — Local/Tailscale Control Panel & Connection Wizard (`:8787`):**
  - *Given* a user opens the Control Panel on `127.0.0.1:8787` or the Tailscale IP, *when* they authenticate with the configured token, *then* a timing-safe login exchanges it for an `HttpOnly; SameSite=Strict` session cookie with CSRF protection, strict `Origin`/`Sec-Fetch-Site` checks, auth rate-limiting, and `Content-Security-Policy: default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'`; unauthorized requests and non-local/non-Tailscale `Host` headers are rejected fail-closed.
  - *Given* a user selects a preset (*iCloud, Fastmail, Nextcloud, Proton, Google, `.ics`, Ollama, OpenRouter*), *when* they click **`[Test Connection]`** or **`[Benchmark Model]`**, *then* Kairos probes the feed/IMAP/CalDAV endpoint (honoring SSRF and exact-origin guards, populating a CalDAV calendar picker dropdown) or runs `evalModel` in an isolated temp/`:memory:` sandbox, displaying pass/fail diagnostics with all secrets scrubbed and write-only secret inputs returning only `{ configured, hint, source }`.
  - *Given* a user reorders `LLM_CHAIN`, toggles MCP copy snippet, or views backups, *when* they save changes, *then* `RuntimeSupervisor` hot-reloads the updated provider immediately with zero `.env` or `docker.sock` mount, 1-click MCP JSON copies with a masked placeholder/explicit reveal notice, and backup scope honestly displays `local-only` vs `offsite`.

- **S11 — Installable PWA Companion & Universal Share-Sheet Dropzone:**
  - *Given* an iOS/Android Shortcut or browser sends text, PDF, image, or audio to `POST /api/dropzone` (via `Authorization: Bearer` or authenticated session cookie), *when* Kairos extracts it, *then* the exact `S3` zero-tool (`functionDeclarations: []`) pipeline persists a `pending_actions` card and returns the proposal ID/card so Kairos works standalone with zero Telegram dependency.
  - *Given* a user opens the installable zero-bundler PWA (`manifest.webmanifest` + semantic HTML/ES modules/CSS), *when* they chat, view the Morning Briefing, browse the `action_ledger` Trust Timeline, or tap `[✅ Save All]` / `[📥 Inbox Only]` / `[🗑 Ignore]`, *then* all mutating replies carry genuine out-of-band receipts and approval actions atomically resolve `pending_actions` once across every surface (best-effort updating sibling Telegram/Slack/Discord cards).
  - *Given* an unauthenticated request or oversized/unsupported upload hits `/api/dropzone` or `/api/chat`, *when* the handler runs, *then* it fails closed (`401`/`403`/`413`/`415`) with strict CSRF/rate-limit enforcement and zero vault mutations.

- **S12 — Closed-Loop Daily Goal Relevance & Evening Checklist Check-In:**
  - *Given* structured (`[slug] Title | target: 3/week | days: mon,wed,fri | mvd: ...`) or plain freeform bullets exist in `vault/09-Goals/*.md` (excluding `Checkins.md` and `Vision`/`Archive` headings), *when* Morning Briefing runs (LLM or deterministic offline fallback), *then* Kairos computes today's relevant goals from schedule/quota, calendar load & keyword matches, open `Inbox.md` tasks, `"Missed yesterday"` context, and rolling 7d/28d momentum — highlighting Minimum Viable Doses on busy calendar days (`≥ 4` events) with zero fabricated goals.
  - *Given* `EVENING_CHECKIN_TIME` (default `21:00`, hot-reloadable in Settings, or `off` to disable) matches current local time, *when* Kairos runs `runEveningCheckinTick()`, *then* it skips silently if no active goals exist or all relevant goals are already checked off today, deduplicates strictly once per local date via SQLite KV, and otherwise pushes an interactive checklist card (Telegram inline toggle buttons with ≤ 64-byte `ci:t:<YYYYMMDD>:<slug>` callbacks + headless snapshot for PWA).
  - *Given* a user toggles items, adds per-item comments, or writes a multi-line evening note via Telegram (`/checkin` / buttons), PWA (`GET`/`POST /api/checkin`), Chat, or `/mcp` (`getDailyCheckinStatus` / `saveDailyCheckin`), *when* the check-in commits, *then* Kairos sanitizes CR/LF/control/heading/checkbox injection and forged `Verified Actions:` blocks, writes atomically to `vault/09-Goals/Checkins.md` (with symlink/FIFO guards), records genuine `action_ledger` receipts across `confirm_card`/`pwa`/`mcp`, and updates rolling 7d/28d momentum identically across all surfaces (with `CORE_TOOL_NAMES` kept strictly at 11 tools for `@core` models).

- **S13 — Outbound-Only Slack (Socket Mode) & Discord Gateway:**
  - *Given* Slack (`SLACK_APP_TOKEN` + `SLACK_BOT_TOKEN` + `SLACK_ALLOWED_USER_IDS`) or Discord (`DISCORD_BOT_TOKEN` + `DISCORD_ALLOWED_USER_IDS`) is enabled, *when* Kairos connects, *then* it uses 100% outbound WebSockets (zero `0.0.0.0` ports or public webhook URLs) and enforces fail-closed sender ID allowlists as the first handler middleware (empty allowlist authorizes nobody).
  - *Given* an authorized user sends a file/voice/message or triggers a briefing on Slack or Discord, *when* Kairos handles it, *then* untrusted attachments run through the zero-tool Dropzone extractor, native interactive buttons emit atomic `pending_actions` decisions synced across surfaces, and all secret tokens are scrubbed from logs/errors.
  - *Given* Slack or Discord is unconfigured or temporarily disconnects, *when* Kairos runs `/health`, `/status`, briefings, or other surfaces, *then* it degrades gracefully with honest connector status and bounded reconnect backoff without crashing the process.

- **S14 — External Task App Connectors (`TaskProvider`):**
  - *Given* `TASK_BACKEND=caldav_vtodo` (Apple Reminders / Nextcloud Tasks) or `TASK_BACKEND=todoist` is configured, *when* a user confirms a Dropzone task card or invokes a task tool, *then* Kairos keeps plain Markdown/SQLite as source of truth and syncs the task through `TaskProvider` with deterministic verified receipts gated on confirmed remote success (plus `action_ledger` logging).
  - *Given* `CALDAV_VTODO` executes WebDAV requests or `todoist` calls the HTTPS API, *when* outbound requests run, *then* exact-origin lock / DNS-pinned HTTPS, CRLF-safe `VTODO` serialization, and token scrubbing apply identically to `S7`, while untrusted task descriptions are framed as data and never execute tools.
  - *Given* `TASK_BACKEND=local` (default) or the external task API is unreachable, *when* a user approves a card or runs `/briefing`, *then* local `vault/` + SQLite reminders always succeed cleanly with an honest degraded sync status rather than losing the user's confirmed task.

### Completed Wave 1 Acceptance Criteria (`S0`–`S8`)
- **S0 — Hermetic Harness:**
  - *Given* an agent tries to read `.env` or write inside live `vault/`, *when* `pre_tool_guard.py` runs, *then* it emits `{"decision": "deny"}`.
  - *Given* `docker-compose.yml` contains any `0.0.0.0` or bare port mapping, *when* `verify.sh` runs, *then* it fails closed.
  - *Given* tests run via `verify.sh`, *when* executed inside `--network=none` with unmounted `/vault`, *then* all unit, security, and Telegraf `handleUpdate` Digital-Twin tests pass offline before live cutover.
- **S1 — Recovery & Trust Ledger:**
  - *Given* `RESTIC_REPOSITORY` points to a local path, *when* `scripts/backup.sh` runs, *then* encrypted backup excludes `.env` and `./backups`/repo self-recursion and writes `"targetScope":"local"` to `vault/.backup_status.json`, shown as `(local-only, ...)` in `/status`.
  - *Given* `CALENDAR_BACKEND=none`, *when* Kairos builds tools and runs `/briefing` or `/status`, *then* 0 calendar tools are registered and no `invalid_grant` error appears.
  - *Given* an LLM emits a forged `Verified Actions:` block, *when* `runAgentTurn` finishes, *then* the forged block is stripped from both `replyText` and stored `chat_turns`, and only genuine mutating tool receipts enter `action_ledger` (visible in `/recent`).

- **S2 — Read-Only `.ics` Calendar:**
  - *Given* `CALENDAR_BACKEND=ics` with one or more comma-separated `ICS_URLS`, *when* `createCalendarTools` runs, *then* ONLY `listCalendarEvents` is registered (no create/update/delete tools).
  - *Given* an `.ics` feed with recurring events (`RRULE:FREQ=WEEKLY` / `FREQ=YEARLY`) up to 5 MB, *when* `/briefing` runs, *then* today/tomorrow instances are expanded in `TIMEZONE` and SSRF checks validate each URL/redirect (HTTPS-only, DNS-pinned, no downgrade).
  - *Given* the `.ics` feed temporarily times out, *when* `/briefing` runs, *then* cached last-known events are served with a staleness note instead of crashing the briefing.

- **S3 — Telegram Dropzone & 1-Tap Confirm:**
  - *Given* a user sends a PDF, photo, voice note, or forwarded message, *when* Kairos extracts it, *then* the model is called with `functionDeclarations: []` (zero tools) and returns a pure JSON proposal rendered as a card with `[✅ Save All]` / `[📥 Inbox Only]` / `[🗑 Ignore]` buttons.
  - *Given* a proposal card is pending, *when* the container restarts, *then* the payload is still loaded from SQLite `pending_actions` (Telegram `callback_data` carries only a short ID ≤ 64 bytes) and tapping a button still works.
  - *Given* a user double-taps `[✅ Save All]`, *when* both callbacks arrive, *then* exactly one atomic commit writes to `vault/` + reminders (with disk snapshot rollback on mid-commit failure), emits one verified receipt batch in `action_ledger`, and the second tap is rejected.
  - *Given* cards were confirmed or ignored, *when* `/status` runs, *then* it shows the Dropzone confirm-vs-ignore rate.

- **S4 — Portable Context (`USER.md`) & Personal MCP Server:**
  - *Given* durable user preferences/facts emerge in chat or via MCP, *when* Kairos proposes saving them to `vault/USER.md`, *then* they are persisted as `pending_actions` cards and written to `USER.md` only after explicit 1-tap approval (never blindly auto-written).
  - *Given* a new self-hoster clones the repo, *when* they inspect `vault.example/`, *then* clean starter templates (`SOUL.example.md`, `USER.example.md`, `Inbox.example.md`, `Goals.example.md`) exist with zero personal data.
  - *Given* Antigravity, Claude Desktop, or Cursor connects to Kairos's MCP server, *when* it invokes authenticated tools over `127.0.0.1` or the Tailscale IP (zero `0.0.0.0` ports), *then* it can search/read/write the vault (via `safeVaultPath`), manage Inbox/reminders, read calendar events, and inspect `action_ledger`.

- **S5 — Multi-Model Router (`LLM_CHAIN`) & Model Readiness Eval:**
  - *Given* `LLM_CHAIN` lists mixed vendors (e.g., `gemini-3.5-flash-lite,openai:gpt-4o-mini,ollama:qwen2.5:3b-instruct-q4_K_M@core`), *when* the primary provider fails with a retryable error, *then* Kairos seamlessly fails over across vendors while preserving full tool-calling context via a vendor-neutral history translator (deterministic `tool_call_id`s, stripping Gemini `thoughtSignature` and `{ thought: true }` parts for non-Gemini targets), recording `model_used` in `action_ledger`, and displaying the chain in `/status`.
  - *Given* `GEMINI_API_KEY` is empty while another provider in `LLM_CHAIN` (e.g. `OPENAI_API_KEY` or `ollama:`) is configured, *when* Kairos starts, *then* it boots cleanly instead of exiting on a missing Gemini key.
  - *Given* a model runs with `LLM_TOOL_PROFILE=core` or `@core`, *when* declarations are sent, *then* only the 11-tool core subset is exposed (and empty `[]` preserved for zero-tool Dropzone), hallucinated non-core calls are blocked at runtime with zero side effects/receipts, and `npm run eval:model` scores any configured model in an isolated temp/`:memory:` sandbox (`READY` 5/5, `USABLE AS FALLBACK` 4/5, `NOT RECOMMENDED` ≤3/5).

- **S6 — Forward-to-Kairos Read-Only `IMAP` Dropbox:**
  - *Given* `IMAP_HOST`, `IMAP_USER`, and `IMAP_PASSWORD` are configured, *when* the read-only `IMAP` poller runs, *then* it acquires `{ readOnly: true }` (zero `SMTP` send tools), fetches only unseen messages above the persisted SQLite `UID`/`UIDVALIDITY` watermark (defeating RFC 3501 `N:*` traps and committing `pending_actions` + watermark atomically), enforces `IMAP_TLS=true` default (allowing `IMAP_TLS=false` strictly for loopback/RFC1918/Tailscale/`host.docker.internal` and rejecting octal IPv4 forms), and retries undelivered `source_kind='email'` cards preserving `_fallbackNotice`.
  - *Given* a forwarded email arrives (plain text, safely stripped HTML, quoted-printable, RFC 2047 UTF-8, `message/rfc822`, and/or allowed attachments up to 15 MiB within a 20 MiB raw cap), *when* Kairos ingests it, *then* it feeds the exact `S3` zero-tool (`functionDeclarations: []`) extractor with `<untrusted_dropzone_content source="email">` framing, enforces fail-closed `IMAP_ALLOWED_SENDERS` across all envelope and unquoted `From` addresses when configured, and delivers `[✅ Save All]` / `[📥 Inbox Only]` / `[🗑 Ignore]` buttons to the authorized primary Telegram chat.
  - *Given* `IMAP` is unconfigured or temporarily unreachable, *when* Kairos boots or runs `/status` / `/briefing`, *then* it degrades gracefully without crashing or leaking credentials in logs, and `/status` reports honest `IMAP` health/watermark state.

- **S7 — Optional Two-Way `CalDAV` Provider (`tsdav`):**
  - *Given* `CALENDAR_BACKEND=caldav` with `CALDAV_URL`, `CALDAV_USERNAME`, and `CALDAV_PASSWORD` (plaintext HTTP restricted strictly to loopback/RFC1918/Tailscale/`host.docker.internal` with pre-`new URL()` octal/hex/integer/short IPv4 rejection), *when* `createCalendarTools` runs, *then* read/write calendar tools (`listCalendarEvents`, `createCalendarEvent`, `updateCalendarEvent`, `deleteCalendarEvent`) are registered with deterministic verified receipts gated on `!res.ok`, `<untrusted_calendar_content backend="caldav">` framing, while `mcp.ts` remains read-only (`listCalendarEvents` only).
  - *Given* `CALENDAR_BACKEND=caldav` executes WebDAV requests or mutations, *when* `createSafeCaldavFetch` handles redirects/URLs, *then* all requests are locked strictly to exact `origin` (blocking Basic Auth leakage, TLS downgrade, and multi-tenant DDNS/port pivoting), public HTTPS pins DNS IPs to defeat rebinding TOCTOU, responses are capped at 10 MiB, `escapeIcsText` neutralizes CRLF and bare `\r` injection, `parseRawVeventFields` preserves `<1h`/`DURATION` durations, raw `SUMMARY` URLs, quoted colons, and master `VEVENT` selection, and stale cache serves `/briefing` cleanly while refusing mutating `PUT`/`DELETE` against stale ETags.
  - *Given* `CALENDAR_BACKEND=caldav` is unconfigured, misconfigured, or unreachable, *when* Kairos boots or runs `/status` / `/briefing`, *then* it degrades gracefully with honest status and scrubbed secrets (zero crashes).

- **S8 — 5-Minute OSS Onboarding, Prototype Cleanup & Launch README:**
  - *Given* a fresh self-hoster clones the repo, *when* they run `npm run setup` (`./scripts/setup.sh`, falling back cleanly to Docker `--network=none` when host `node` or `agent/node_modules` is absent and failing closed with exit `2` on invalid `--project-dir`), *then* it creates `.env` atomically (mode `0600`, shell-safe single-quoting, auto-generating `RESTIC_PASSWORD` and optional `MCP_AUTH_TOKEN`, never overwriting an existing `.env` without `--force`), seeds `vault/` (`SOUL.md`, `USER.md`, `Inbox.md`, `09-Goals/Goals.md`) only if absent (refusing symlinks and preserving existing personal files even with `--force`), redacts all secrets in logs, and prints exact next steps.
  - *Given* someone reads `README.md`, *when* they inspect the quickstart, architecture, security invariants, and daily loops, *then* it accurately documents `LLM_CHAIN`, `none|ics|caldav|google`, read-only `IMAP` dropbox, encrypted Restic backups (`local-only` vs `offsite`), Telegram Dropzone, Desktop `/mcp`, `eval:model`, and EU-hosted waitlist with zero personal data or insecure `0.0.0.0` guidance.
  - *Given* obsolete prototype leftovers (`n8n/inbox_webhook.json`, `docs/archive/implementation_plan_v1.md`, `docs/kairos-architecture.html`) were deleted, *when* `verify.sh` runs, *then* zero broken references remain in code, `docker-compose.yml`, or scripts.

*Wave 1 (`S0`–`S8` + `H1`–`H4`), `S9`, `S10`, `S11`, and `S12` are complete. Next up: **`S13`** (Pluggable Outbound Chat Front-Doors — Slack Socket Mode & Discord Gateway).*
