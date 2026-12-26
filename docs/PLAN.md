# Kairos: Master Product & Engineering Plan (v5 — Lean PRD & Agile Vertical-Slice Roadmap)

> **Date:** 2026-12-25 · **Supersedes:** Plan v4 (`A1`–`A6`) · **Repo:** `/home/ubuntu/projects/kairos`

## Start a New Chat Session With This Prompt

```text
Read AGENTS.md, .agents/skills/ship-slice/SKILL.md, and docs/PLAN.md, inspect git log -n 5, and execute the next slice (S2 or the slice I name) using the 5-stage ship-slice pipeline.
```

---

## 1. Product Vision & Positioning

**"1Password for your personal AI context and life apps."**

Use any AI model and any email/calendar today; switch either tomorrow without losing a single memory, preference, or past commitment.

### Dual-Sided Abstraction Architecture
1. **Top plug — Any AI Model (`LLM_CHAIN`):** Hot-swap Gemini, Claude, OpenAI, Mistral EU, OpenRouter, or local Ollama anytime with zero amnesia. Honesty is enforced by **code** (out-of-band `✅ Verified Actions:` receipts + regex anti-spoofing + `action_ledger`), not prose.
2. **Middle layer — Kairos (What You Permanently Own):** Plain Markdown vault (`vault/`, Obsidian & Git-compatible) + embedded SQLite operational/trust ledger (`node:sqlite`: reminders, briefing agendas, briefing runs, `action_ledger`, `pending_actions`, capped chat history).
3. **Bottom plug — Any Email, Calendar & Backup (Open Protocols):**
   - **Backups:** Client-side encrypted **Restic** to any `RESTIC_REPOSITORY` (local disk, `sftp:`, `s3:` Cloudflare R2 / Backblaze / Hetzner, or `rclone:`).
   - **Calendar:** `CALENDAR_BACKEND=none|ics|caldav|google` (read-only `.ics` URLs, two-way `CalDAV`, optional Google OAuth, or cleanly disabled `none`).
   - **Email:** Compartmentalized **"Forward-to-Kairos"** read-only `IMAP` dropbox (zero `SMTP` send tool).

### Differentiation vs. Google Gemini
Google Gemini bundles Workspace Calendar/Gmail/Tasks inside one ecosystem. Kairos differentiates on:
- **Zero lock-in across mixed stacks** (iCloud / Fastmail / Proton / Posteo / custom domain + Obsidian + choice of LLM).
- **Compartmentalized least-privilege security** (small auditable codebase, no shell tool, strict path/SSRF guards, zero-tool untrusted ingestion, read-only dropbox).
- **Verifiable actions & outage-proof briefings** (code receipts + persistent `action_ledger` + deterministic fallback when an LLM is down).
- **User-owned plain Markdown memory** (not trapped in opaque vendor chat memory).

### The "1Password Rule" & 3-Gate Validation Strategy
*People stay for portability, but they sign up for daily convenience.*

| Stage | Goal | Exit Gate |
|---|---|---|
| **Stage 1 — Founder Dogfood** | Ship `S0`–`S6` on this single codebase. Run on Pay-As-You-Go API terms (not unpaid free tier) + local Ollama + ~€5 OpenRouter for cross-model testing. | **≥ 5 useful days/week** for 2 consecutive weeks (measured by `Active useful days (14d)` in `/status`). |
| **Stage 2 — Open-Source Launch** | Ship `S8` (`npm run setup` + clean 1-container README). Publish on GitHub, `r/selfhosted`, `r/ObsidianMD`, and `Show HN` with an EU-hosted waitlist link. | Organic engagement (stars/forks/issues) + **30+ hosted waitlist signups**. |
| **Stage 3 — Paid Concierge Beta** | Host 10–15 isolated `kairos` containers (€9–15/mo on an EU VPS with `<user>@in...` forwarding alias) **before** building any multi-tenant SaaS dashboard. | **≥ 40% paid Week-4 retention** → create separate private `kairos-cloud` repo for billing/routing. |

**Single-codebase rule:** Keep evolving `/home/ubuntu/projects/kairos` as the Core Engine (personal data stays strictly in git-ignored `./vault`, `.env`, and the `kairos_state` Docker volume).

---

## 2. Lean Product Specification

### 2.1 Three Core Daily Loops (Jobs-to-be-Done)
1. **07:00 Alignment Loop:** Wake up to one scannable, outage-proof Telegram briefing uniting calendar, briefing agenda, due reminders, open Inbox items, goals, and honest backup scope (`local-only` vs `offsite`).
2. **<10-Second Dropzone Capture Loop (`S3`, `S6`):** Toss a text thought, voice note, photo of a letter, PDF invoice, or forwarded email at Kairos → receive a structured proposal card → commit to `vault/` + SQLite reminders in **1 tap**.
3. **Cross-AI Continuity Loop (`S4`):** Open Antigravity, Claude Desktop, or Cursor and immediately read/write the exact same memory (`USER.md`, `vault/`), tasks, and `action_ledger` via local/Tailscale MCP.

### 2.2 Explicit Non-Goals (Anti-Scope-Creep Guardrails)
- **No custom web/mobile app UI in Stages 1–2:** Telegram + Obsidian Markdown + Desktop MCP *are* the UI.
- **No outbound third-party actions:** Zero `SMTP` sending, zero unrequested attendee invites, zero blind auto-writes from external emails/PDFs.
- **No opaque storage lock-in:** Durable user knowledge lives in human-readable Markdown, never trapped inside a proprietary vector DB.
- **No premature multi-tenant SaaS:** Wait for Stage 2 waitlist & Stage 3 concierge retention gates.

### 2.3 UX, Reliability & Security Contracts
- **Out-of-band receipts + `action_ledger`:** Mutating tools emit receipts only on real success. `runAgentTurn` strips any LLM-forged `Verified Actions` block from both replies and stored `chat_turns`, logs verified actions in SQLite `action_ledger`, and exposes `/recent`.
- **Persistent 1-tap confirmations (`pending_actions` in `S3`):** Telegram `callback_data` is capped at 64 bytes; confirmation payloads live in SQLite so cards survive container restarts and reject double-taps atomically.
- **Zero-tool untrusted ingestion (`S3`, `S6`):** External emails, PDFs, photos, and forwarded messages are parsed with **`functionDeclarations: []` (zero tools)** into pure JSON proposals—blocking prompt-injection exfiltration and unauthorized writes by construction.
- **Graceful degradation:** Disabled or unreachable external feeds (calendar/IMAP/LLM) never crash `/status` or `/briefing`; serve clear status or cached/deterministic fallback output.
- **SSRF vs. self-hosted endpoint rule:** Strict `validateExternalUrl()` applies to all LLM-driven `fetchWebpage` calls and `.ics` feed fetches. Operator-configured `.env` endpoints (`CALDAV_URL`, `IMAP_HOST`) may target LAN/Tailscale hosts (e.g., Nextcloud or Proton Bridge).
- **Backup honesty:** Local-disk Restic snapshots are labeled `local-only` in `/status` and `/briefing` so same-disk backups are never confused with offsite disaster recovery.

### 2.4 Product Telemetry (Built Into `/status`)
- `Verified actions (7d)` — real tool mutations persisted in `action_ledger`.
- `Active useful days (14d)` — distinct local dates with real user turns, verified actions, or `👍`-rated briefings.
- Planned in `S3`: Dropzone card confirm vs. ignore rate (tuning signal for extraction prompts).

---

## 3. Current Operational State (As of 2026-12-25)
- Primary Google account intentionally disconnected on 2026-12-25 (`GOOGLE_REFRESH_TOKEN` revoked; `gdrive:` rclone remote revoked).
- **`CALENDAR_BACKEND=none`** is active in `.env`, cleanly disabling Google Calendar tools and silencing `invalid_grant`.
- **`RESTIC_REPOSITORY=/home/ubuntu/backups/kairos-restic`** restores nightly encrypted backups (`local-only` scope until pointed at `sftp:` / `s3:` / `rclone:`).
- Local Ollama sibling container (`ollama-comparer`) runs `7B–12B` models (`mistral-nemo:latest`, `llama3.1:8b-instruct-q4_K_M`, `qwen2.5:3b-instruct-q4_K_M`). *Hygiene note:* host currently binds `ollama-comparer` to `0.0.0.0:11434`.

---

## 4. Agile Vertical-Slice Roadmap (`S0`–`S8`)

*Every slice ships end-to-end in ≤ 0.5–1 day via `.agents/skills/ship-slice/SKILL.md`: 3-tier tests → air-gapped `./scripts/verify.sh --pre-commit` → parallel read-only Security & QA review → `./scripts/verify.sh --deploy` → atomic commit.*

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

### Completed Slice Acceptance Criteria (`S0`–`S8`)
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

*All planned slices `S0`–`S8` are complete. Ready for Stage 1 Founder Dogfooding (≥5 active useful days/week for 2 consecutive weeks) and Stage 2 Open-Source Launch.*

### Upcoming Slices (Rolling-Wave Outline)
- **S3 (Telegram Dropzone):** SQLite `pending_actions` table + inline `[✅ Save All]` / `[📥 Inbox Only]` / `[🗑 Ignore]` buttons surviving container restarts; zero-tool (`functionDeclarations: []`) structured extraction for PDFs, photos, voice notes, and forwarded messages; confirm-vs-ignore telemetry in `/status`.
- **S4 (`USER.md` & Personal MCP):** Durable `vault/USER.md` profile facts proposed via `pending_actions`; `vault.example/` templates; authenticated local/Tailscale MCP server serving vault search/read/write, Inbox, reminders, calendar, and `action_ledger`.
- **S5 (`LLM_CHAIN` & Eval):** Vendor-neutral `chat_turns` translator (deterministic `tool_call_id`s, strip `thoughtSignature` for non-Gemini targets), `OpenAiCompatibleLlmClient` (`host.docker.internal` for Ollama), empty `GEMINI_API_KEY` allowed when another provider is configured, per-model tool profile (`full` vs `core`), and `npm run eval:model` live behavioral suite.
- **S6 (`IMAP` Dropbox):** Read-only `imapflow` poller with SQLite UID watermark (zero `SMTP`) feeding the exact `S3` zero-tool extractor and confirmation card.
- **S7 (`CalDAV`):** Optional `tsdav` read/write provider (`CALDAV_URL`, `CALDAV_USERNAME`, `CALDAV_PASSWORD`), allowing operator LAN/Tailscale hosts.
- **S8 (OSS Prep):** Interactive `npm run setup`, remove prototype leftovers (`n8n/`, `docs/archive/`, `docs/kairos-architecture.html`), and publish launch README + EU-hosted waitlist hook.
