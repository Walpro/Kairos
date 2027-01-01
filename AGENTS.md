# AGENTS.md — Kairos Contributor & Coding-Agent Rules

## Where to Start
- Read [docs/ARCHITECTURE.md](file:///home/ubuntu/projects/kairos/docs/ARCHITECTURE.md) **first** (≤ 220-line contract map: HTTP topology, SQLite/KV registry, vault contracts, extension recipes, and test tripwires). Do **not** bulk-read untouched `agent/src/*` files or `regression.test.ts` — follow [.agents/rules/architecture.md](file:///home/ubuntu/projects/kairos/.agents/rules/architecture.md) and update `docs/ARCHITECTURE.md` in the same slice when contracts change.
- Read [docs/PLAN.md](file:///home/ubuntu/projects/kairos/docs/PLAN.md) for the Lean PRD (v7 closed-loop daily continuity & multi-surface control plane), live operational state (`CALENDAR_BACKEND=none`, local Restic backups), and Agile vertical slices **`S0`–`S14`** (`S0`–`S12` shipped; `S13`–`S14` next).
- Follow [.agents/skills/ship-slice/SKILL.md](file:///home/ubuntu/projects/kairos/.agents/skills/ship-slice/SKILL.md) when executing any slice (`S2`–`S14`).
- **Single-codebase rule:** Evolve `/home/ubuntu/projects/kairos` as the Core Engine. Keep personal data strictly in git-ignored `./vault`, `.env`, and the `kairos_state` Docker volume. Any future commercial hosting/billing control plane belongs in a separate private `kairos-cloud` repo.

## Architecture Overview
- **Runtime:** Node 24 (`node:24-slim`), TypeScript, Telegraf (Telegram), `@google/genai`, built-in `node:sqlite`, `googleapis` (optional Google Calendar).
- **Source layout (`agent/src/`):**
  - `config.ts` — Environment configuration, defaults, `parseCalendarBackend`, and `LLM_CHAIN` resolution.
  - `security.ts` — Telegram sender allowlist, `safeVaultPath`, SSRF URL validation, `safeFetchWebpage`.
  - `db.ts` — `KairosDb` (`node:sqlite` `DatabaseSync`) for reminders, briefing agenda, briefing runs, `action_ledger`, `pending_actions` (atomic 1-tap confirmations), encrypted `runtime_settings`, capped chat history, dogfood telemetry, and KV state.
  - `runtimeSettings.ts` — HKDF-SHA256 + AES-256-GCM encrypted-at-rest `RuntimeSettingsStore` (strict key whitelist, per-key AAD, write-only redaction, read-only fail-closed when master key missing/short).
  - `delivery.ts` — Channel-agnostic `DeliveryRouter` with optional Telegram adapter and headless briefing/pull fallback.
  - `runtimeSupervisor.ts` — `RuntimeSupervisor` (serialized atomic in-memory hot-reload of `llm`, `calendarProvider`, `tools`, and `imapPoller` with stop/drain guarantees), `validateLlmBaseUrlForRuntime`, and `createKairosApp` bootstrap factory.
  - `controlPanel.ts` & `controlPanelUi.ts` — Authenticated local/Tailscale Control Panel & Connection Wizard on `:8787` (zero-bundler strict-CSP HTML/CSS/JS, `HttpOnly; SameSite=Strict` cookie + CSRF + rate-limit, provider presets, live calendar/IMAP probes with origin-change credential protection, CalDAV picker, Ollama discovery, in-browser `evalModel` benchmark, masked MCP JSON copy).
  - `pwaAssets.ts`, `pwaCompanion.ts` & `pwaUi.ts` — Installable zero-bundler PWA Companion & Universal Share-Sheet Dropzone on `:8787` (`manifest.webmanifest`, generated `192x192`/`512x512` PNG icons, static-only `/sw.js`, `POST /api/dropzone` supporting multipart/JSON+base64/raw uploads with zero tools, Web Chat, cross-surface synced 1-tap `pending_actions` inbox, Morning Briefing, and `action_ledger` Trust Timeline — full standalone operation without Telegram).
  - `llm.ts` — Multi-model `LLM_CHAIN` router (`createMultiModelLlmClient`), `OpenAiCompatibleLlmClient` (OpenAI/Ollama), canonical `chat_turns` translator (`translateContentsToOpenAiMessages` stripping `thought`/`thoughtSignature`), `core`/`full` tool profiles, secret scrubbing (`scrubLlmSecrets`), legacy `ResilientLlmClient`/`createGeminiLlmClient`, and `ScriptedFakeLlmClient`.
  - `evalModel.ts` — Non-destructive `npm run eval:model` readiness suite running 5 golden checks in `os.tmpdir()` + `:memory:` SQLite.
  - `setup.ts` — Interactive & `--non-interactive` 5-minute onboarding CLI (`npm run setup` / `scripts/setup.sh`) writing atomic `0600` `.env`, auto-generating `RESTIC_PASSWORD` & optional `MCP_AUTH_TOKEN`, seeding `vault/` from `vault.example/` without overwriting personal files.
  - `google.ts` — Google Calendar v3 helpers (`buildCalendarEventResource`, OAuth verification, CRUD).
  - `providers/calendar/` — `CalendarProvider` interface, `DisabledCalendarProvider` (`none`), `GoogleCalendarProvider` (`google`), read-only `IcsCalendarProvider` (`ics.ts`: HTTPS-only DNS-pinned fetch, 5 MB cap, RRULE expansion, stale-cache fallback), and two-way `CaldavCalendarProvider` (`caldav.ts`: `tsdav`, exact-origin lock, DNS-pinned HTTPS, RFC 5545 CRUD with CRLF defense & partial update merging).
  - `tools/` — Tool registry (`index.ts`) and domain tool modules (`vaultTools.ts`, `stateTools.ts`, `calendarTools.ts`, `webTools.ts`, `checkinTools.ts`).
  - `checkin.ts` — Plain-Markdown `09-Goals/` goal parser, calendar/vault daily relevance evaluator (busy-day MVD, weekly quota urgency, `"Missed yesterday"`, rolling 7d/28d momentum), atomic `09-Goals/Checkins.md` writer with symlink/FIFO & injection guards, Telegram checklist formatter (`ci:t:<YYYYMMDD>:<slug>`), and `EVENING_CHECKIN_TIME` parser.
  - `runtime.ts` — Shared agent turn loop (`runAgentTurn`), `core` tool-profile execution guard, `stripSpoofedReceipts`, `action_ledger` recording, and deterministic receipt footer.
  - `briefing.ts` — Deterministic context gathering (provider-aware calendar + relevant today goals/momentum + backup scope badge), LLM synthesis, and outage-proof fallback briefing.
  - `dropzone.ts` — Zero-tool (`functionDeclarations: []`) untrusted PDF/photo/voice/forward/email extraction, strict proposal sanitization, proposal card formatting, and atomic 1-tap `pending_actions` commit with disk snapshot rollback.
  - `imap.ts` — Read-only Forward-to-Kairos `IMAP` dropbox (`imapflow` with `{ readOnly: true }`, zero `SMTP`, RFC 3501 `UID`/`UIDVALIDITY` watermark + atomic DB commit, bounded MIME/HTML parser, TLS policy, secret scrubbing, and undelivered retry).
  - `userProfile.ts` — Portable `vault/USER.md` reader, 1-tap proposal sanitization, section-aware Markdown insertion, and atomic `up:` commit/rollback.
  - `mcp.ts` — Authenticated local/Tailscale-only JSON-RPC MCP server (`/mcp`, min 16-char Bearer token, timing-safe auth, Host/Origin defense, `surface='mcp'` audit logging, read-only calendar, zero web-fetch tools).
  - `bot.ts` — Extracted Telegraf factory (`createKairosBot`) supporting offline `callApiOverride` and `downloadFileOverride` Digital-Twin testing via `bot.handleUpdate`, plus Dropzone handlers, `USER.md` approvals, and telemetry in `/status`.
  - `vault.example/` — Clean starter templates (`SOUL.example.md`, `USER.example.md`, `Inbox.example.md`, `Goals.example.md`) with zero personal data.
  - `README.md` & root `package.json` — Launch documentation and top-level scripts (`setup`, `verify`, `deploy`, `eval:model`, `backup`).
  - `index.ts` — Slim entrypoint wiring config, providers, cron schedulers, and local `/health`.
  - `regression.test.ts` — 3-tier unit, adversarial security, golden replay, and Telegraf Digital-Twin tests (`node:test`).
- **Agentic harness:**
  - `.agents/hooks.json` & `.agents/hooks/pre_tool_guard.py` — `PreToolUse` guard blocking `.env` secret reads/dumps and live `./vault/` edits.
  - `.agents/skills/ship-slice/SKILL.md` — 5-stage slice delivery & parallel read-only review pipeline.
  - `scripts/verify.sh` — Deterministic gate (hook self-test, secret scan, zero-public-port scan, build, `--network=none` hermetic `npm test`, and optional `--deploy` `/health` cutover). Wired to `.git/hooks/pre-commit`.

## Non-Negotiable Security Invariants
1. **Fail-closed Telegram auth:** `ALLOWED_TELEGRAM_USER_IDS` must remain the first Telegraf middleware in `bot.ts`. Empty/invalid env config authorizes **no one**. Never mutate `primary_chat_id` or state for unauthorized users.
2. **Single path guard:** Every vault file operation must go through `safeVaultPath()` (blocks traversal, sibling prefix bypasses, symlinks escaping `/vault`, dotfiles like `.chat_id`/`.backup_status.json`, and `reminders.json`).
3. **SSRF guard:** Every model-driven HTTP fetch must go through `safeFetchWebpage()` / `validateExternalUrl()` (blocks private, loopback, link-local, CGNAT/Tailscale, Docker bridge, single-label internal hostnames, and non-HTTP(S) schemes on both initial URL and redirects).
4. **No public ports:** Host-published ports in `docker-compose.yml` must bind only to `127.0.0.1` (and optional Tailscale `100.64.x.y` in git-ignored `docker-compose.override.yml`), never `0.0.0.0`.
5. **No secrets in git or transcripts:** Never commit `.env`, read/dump `.env` values, or hardcode tokens/keys in source or test files.
6. **Healthcheck independence:** `/health` checks only local dependencies (SQLite `ping()` and `/vault` existence). Do not call external APIs inside `/health`.

## Reliability & Truthfulness Rules
- **Deterministic receipts & anti-spoofing:** Mutating tools emit a `receipt` string ONLY when the underlying operation succeeded. `runAgentTurn` strips LLM-forged `Verified Actions:` blocks from both replies and stored `chat_turns`, logs verified actions to `action_ledger`, and appends `✅ Verified Actions:` in code.
- **SQLite literal rule (Node 24):** Always use single quotes `'...'` for SQL string literals and `?` bound parameters (`SQLITE_DQS=0`).
- **Gemini 3.x tool calling:** Preserve `candidate.content` verbatim (including any `thoughtSignature` parts) when feeding `functionResponse` back to the model. Use `parametersJsonSchema` on `FunctionDeclaration`.

## Mandatory Testing Gate
Per `.agents/rules/testing.md`, after every feature, integration, or architectural change:
1. Update `agent/src/regression.test.ts` covering the new behavior (using temp dirs & `:memory:` SQLite — never touch live `./vault` or live APIs in tests).
2. Run the hermetic verification gate (and `--deploy` to cut over the live container only after green tests):
   ```bash
   ./scripts/verify.sh --pre-commit
   ./scripts/verify.sh --deploy
   ```
