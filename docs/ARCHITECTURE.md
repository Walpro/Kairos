# Kairos Architecture Contract Map

> **Maintenance Contract:** Hard cap **≤ 220 lines**. Read this file FIRST before reading any `agent/src/*` file. Update it in the same slice whenever HTTP routes, SQLite tables/KV keys, runtime settings, tool registries, UI tabs, or test tripwires change. Keep only contracts, extension recipes, and tripwires — never paste function bodies.

---

## 1. Runtime & HTTP Request Topology

Single container (`kairos-agent`, Node 24, `node:sqlite`, TypeScript, zero frontend bundler). Host binds **only** `127.0.0.1` and Tailscale (`100.64.0.0/10`), never `0.0.0.0`.

- **`:8080` (`HEALTH_PORT`, container `127.0.0.1` only):**
  - `GET /health` → checks local `db.ping()` + `fs.existsSync(vaultDir)` only (no external calls).
- **`:8787` (`MCP_PORT`, `mcp.ts` → `controlPanel.ts` → `pwaCompanion.ts`):**
  1. **`mcp.ts` (`createKairosMcpServer`)**
     - Handles `POST /mcp` (JSON-RPC `2025-03-26` / `2024-11-05`, `isAllowedMcpHostOrOrigin`, timing-safe `Bearer <MCP_AUTH_TOKEN>` ≥ 16 chars, 256 KiB cap, batch ≤ 20).
     - Auto-logs `execResult.receipt` to `action_ledger` (`surface='mcp'`).
     - Exposes read-only calendar (`listCalendarEvents` only), vault/Inbox/reminders/check-in tools, `listActionLedger`, and zero web-fetch tools.
     - Delegates every non-`/mcp` path to `controlPanelHandler`.
  2. **`controlPanel.ts` (`createControlPanelHandler`)**
     - Applies `isAllowedMcpHostOrOrigin` + `CONTROL_PANEL_CSP` (`default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`) to **every** response.
     - Serves static UI/PWA assets: `/`, `/app`, `/ui/styles.css`, `/ui/app.js`, `/ui/pwa.js`, `/manifest.webmanifest`, `/sw.js`, `/ui/icon.svg`, `/ui/icon-192.png`, `/ui/icon-512.png`, `/favicon.ico`.
     - Enforces `Sec-Fetch-Site !== 'cross-site'` + `isSameHostOrigin` on `/api/*`.
     - Control routes: `GET /api/control/session`, `POST /api/control/{login,logout,settings,test/calendar,test/imap,eval/model,discover/ollama}`, `GET /api/control/state`.
     - Runs `authenticateApiRequest` (`503` if token < 16 chars, `401` unauthed, `429` after 5 auth failures / 60s; Bearer **or** `HttpOnly; SameSite=Strict` `kairos_session` cookie + `X-Kairos-Csrf` on mutations) **before** delegating all other `/api/*` routes to `pwaCompanionHandler`.
  3. **`pwaCompanion.ts` (`createPwaCompanionHandler`)**
     - Inherits upstream Host/Origin/Auth/CSRF/CSP guards automatically.
     - Routes:
       - `POST /api/dropzone` (multipart / JSON+base64 / raw ≤ 15 MiB; **zero tools** `functionDeclarations: []`)
       - `GET /api/pending-actions`, `POST /api/pending-actions/:id/decide` (`409` on double-tap across surfaces)
       - `GET /api/chat/history`, `POST /api/chat`, `POST /api/chat/reset`
       - `GET /api/briefing` (includes `todayGoals`), `POST /api/briefing/run`, `POST /api/briefing/feedback`
       - `GET /api/checkin`, `POST /api/checkin` (supports `loopPulse`, `milestoneDelta`; logs `surface='pwa'` receipt to `action_ledger`)
       - `GET /api/goals`, `POST /api/goals` (atomic `09-Goals/Goals.md` editor; logs `saveGoalsMarkdown` receipt)
       - `POST /api/loop-feedback` (appends sanitized UX feedback to `09-Goals/Loop-Feedback.md`)
       - `GET /api/ledger` (filterable by `surface` + 7d/14d telemetry)

---

## 2. Module Map (Read Only What You Edit)

| Layer | File(s) | Responsibility |
|---|---|---|
| Boot & Hot-Reload | `index.ts`, `runtimeSupervisor.ts`, `config.ts` | Crons (`07:00` briefing, `* * * * *` reminders + evening check-in), `RuntimeSupervisor` atomic swap of `llm`/`calendarProvider`/`tools`/`imapPoller`, `KairosAppHandle`. |
| Settings & Auth | `runtimeSettings.ts`, `security.ts` | HKDF-SHA256 + AES-256-GCM (`enc:v1:`) SQLite settings store; Telegram allowlist, `safeVaultPath`, DNS-pinned SSRF guards. |
| Channels | `delivery.ts`, `bot.ts`, `imap.ts` | Optional Telegram adapter (`createKairosBot`), read-only IMAP poller (`{ readOnly: true }`, zero SMTP), `DeliveryRouter` fan-out & headless fallbacks. |
| Agent & LLM | `runtime.ts`, `llm.ts`, `evalModel.ts` | `runAgentTurn`, `stripSpoofedReceipts`, `LLM_CHAIN` multi-vendor translator, `core`/`full` tool profiles, 5-check sandbox eval. |
| Daily Loops | `briefing.ts`, `checkin.ts`, `dropzone.ts`, `userProfile.ts` | Morning briefing + offline fallback, `09-Goals/` parser & `Checkins.md` engine, zero-tool Dropzone extraction & atomic `pending_actions`, `USER.md` 1-tap proposals. |
| Tools | `tools/{index,vaultTools,stateTools,calendarTools,webTools,checkinTools}.ts` | `ToolRegistry` (`replaceAll` on hot-reload); mutating tools return `receipt` **only** after real success. |
| Storage | `db.ts` | `KairosDb` (`node:sqlite` `DatabaseSync`), chat history, reminders, briefing runs, `action_ledger`, `pending_actions`, `runtime_settings`. |
| UI & PWA | `controlPanel.ts`, `controlPanelUi.ts`, `pwaCompanion.ts`, `pwaUi.ts`, `pwaAssets.ts` | Zero-bundler strict-CSP web app (`Chat`, `Dropzone`, `Briefing`, `Check-In`, `Trust Timeline`, `Settings`), manifest, static-only SW, PNG icons. |
| Calendar | `providers/calendar/{index,ics,caldav}.ts`, `google.ts` | `none \| ics \| caldav \| google`; exact-origin lock & CRLF-safe RFC 5545 CRUD for CalDAV. |
| Onboarding | `setup.ts`, `setupWizard.ts`, `vault.example/*`, `start.sh`, `Start Kairos.{command,bat}` | Interactive/`--non-interactive`/`--web` `0600` `.env` generator, loopback-only guided browser wizard (AI/Telegram probes, `VAULT_HOST_PATH`, 2027 goals builder), double-click launchers, & 4-file starter vault seeder. |

---

## 3. SQLite Schema & KV Registry (`agent/src/db.ts`)

- **`SQLITE_DQS=0` rule:** Always use single quotes `'...'` for SQL literals and `?` bound parameters.
- **Tables:**
  - `kv_state` (`key`, `value`, `updated_at`)
  - `chat_turns` (`chat_id`, `role`, `parts_json`, `created_at` — capped at 60/chat; `'local'` migrates on first Telegram `setPrimaryChatId`)
  - `reminders` (`id`, `chat_id`, `message`, `target_time`, `status`, `sent_at`)
  - `briefing_agenda` (`id`, `target_date`, `text`, `status`, `delivered_at`)
  - `briefing_runs` (`id`, `run_date`, `telegram_message_id`, `status`, `model_used`, `fallback_used`, `error`, `feedback`)
  - `action_ledger` (`id`, `chat_id`, `surface`, `tool_name`, `receipt`, `model_used`, `created_at`; `ActionSurface`: `'telegram' | 'pwa' | 'confirm_card' | 'mcp' | 'cron'`; feeds `countActiveUsefulDays`)
  - `pending_actions` (`id`, `chat_id`, `kind`: `'dropzone' | 'user_profile'`, `source_kind`, `payload_json`, `status`, `resolution`, `telegram_message_id`)
  - `runtime_settings` (`key`, `value`, `is_secret`, `updated_at` — secrets encrypted via `HKDF-SHA256` + `AES-256-GCM` with per-key AAD when `KAIROS_MASTER_KEY` or `MCP_AUTH_TOKEN` ≥ 32 chars; read-only fail-closed otherwise)
- **Active `kv_state` keys:**
  - `primary_chat_id` — authorized Telegram private chat ID
  - `last_headless_briefing_v1` — latest briefing JSON snapshot for PWA
  - `last_evening_checkin_date_v1` — `YYYY-MM-DD` once-per-day evening push dedupe
  - `last_headless_checkin_v1` — latest evening check-in snapshot for PWA
  - `checkin_note_prompt_v1` — active Telegram `[📝 Add note]` 0-LLM reply prompt (15m TTL; prompt message deleted after capture)
  - `imap_uid_watermark_v1` — IMAP `{ uidValidity, lastUid }` watermark

---

## 4. Markdown Vault Contracts (`vault/`)

- **Starter templates (`VAULT_TEMPLATE_TARGETS` in `setup.ts`, exact count = 4):** `SOUL.md`, `USER.md`, `Inbox.md`, `09-Goals/Goals.md`.
- **Protected from direct write tools (`PROTECTED_WRITE_FILES`):** `soul.md`, `user.md`, `inbox.md`, `reminders.json`, plus all dotfiles (only `.backup_status.json` readable via `allowInternalDotfiles: true`). `USER.md` updates require 1-tap `user_profile` `pending_actions` approval.
- **`09-Goals/`:** `readGoalsSummary` (`briefing.ts`, 1,500-char cap) & `parseVaultGoals` (`checkin.ts`) exclude `Checkins.md`, `*checkin*`, `Loop-Feedback.md`, `*-feedback.md`, and `*-log.md` via `isGoalFileExcluded()`. `Goals.md` supports optional `short` (phone label), `pillar`, `sprint`/`q1`, `annual`/`year`, `unit`, `milestone`, `mvd`, `why`. `Checkins.md` stores toggles, `[milestone]` hits, `> **Loop Pulse:** smooth|mvd|friction`, and `> **Evening Note:**` atomically (`O_CREAT|O_EXCL` + `fs.fchmodSync(fd, 0o600)` + `renameSync`) and **refuses overwrite** above `512_000` bytes. `Loop-Feedback.md` refuses overwrite above `256_000` bytes.
- **File I/O invariant:** Always resolve through `safeVaultPath()`, verify `!lstatSync().isSymbolicLink()` on ancestors, and open reads with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstatSync(fd).isFile()`.

---

## 5. Canonical Extension Recipes (Exact Files to Touch)

- **Add a Tool:**
  1. Create/edit `agent/src/tools/*.ts` (`receipt` set **only** on confirmed mutation).
  2. Register in `RuntimeSupervisor.buildToolsForConfig` (`runtimeSupervisor.ts`).
  3. Register in `createMcpToolRegistry` (`mcp.ts`) if safe/non-destructive.
  4. Mention tool routing rule in `buildSystemInstruction` (`runtime.ts`).
  5. Do **not** alter `CORE_TOOL_NAMES` (`llm.ts`) unless changing the 11-tool `@core` contract.
- **Add a Runtime Setting:**
  1. `.env.example` → `docker-compose.yml` → `setup.ts` (`renderEnvFileContent`).
  2. `config.ts` (`AppConfig` + `loadConfig`).
  3. `runtimeSettings.ts` (`NON_SECRET_RUNTIME_SETTING_KEYS` or `SECRET_RUNTIME_SETTING_KEYS`).
  4. `runtimeSupervisor.ts` (`validateRawEnvBeforeLoad` / `validateCandidateRuntimeConfig` + `extractConfigSecrets` if secret).
  5. `controlPanelUi.ts` (input + `savePatch` wiring).
- **Add a PWA Route or Tab:**
  1. Route handler in `pwaCompanion.ts` (inherits auth/CSRF/CSP).
  2. Markup & CSS in `controlPanelUi.ts` (`CONTROL_PANEL_HTML`, `CONTROL_PANEL_CSS`).
  3. Client wiring in `pwaUi.ts` (`TABS`, `refreshActiveTab`, `clearPrivateDom`, event bindings).
- **Add a Scheduled Push / Channel Action:**
  1. Optional hook on `DeliveryChannel` + method on `DeliveryRouter` (`delivery.ts`).
  2. Channel implementation (`bot.ts`, etc.).
  3. `run*Tick` on `KairosAppHandle` (`runtimeSupervisor.ts`) with `inFlightOps` drain + `kv_state` dedupe.
  4. Schedule in `index.ts` (`node-cron`).

---

## 6. Hard Test, UI & Security Tripwires

- `CORE_TOOL_NAMES.size === 11` (`S5 Unit`).
- `createdVaultFiles.length === 4` in `runKairosSetup` (`S8 Unit`).
- `PWA_APP_JS`, `CONTROL_PANEL_HTML`, `CONTROL_PANEL_JS` (`S10`/`S11`/`S12` tests):
  - **Zero** `.innerHTML`, `.outerHTML`, `insertAdjacentHTML`, `localStorage`, `sessionStorage` (even inside comments!).
  - **Zero** inline `style="..."` or `el.style.*` (blocked by `CONTROL_PANEL_CSP` `default-src 'self'`).
  - `PWA_APP_JS` keeps **only** the single leading `export` and must execute cleanly inside `S11 Audit Regressions`'s minimal `vm.runInNewContext` mock DOM (null-guard `byId()`).
- **Telegram (`bot.ts`):** `allowedTelegramUserIds` middleware MUST remain first; `callback_data` ≤ 64 UTF-8 bytes (`briefing_fb:`, `up:`, `dz:`, `ci:{t,all,note,msmenu,ms,msd,back,fb,more,prog}:`); commands include `/checkin`, `/loop` (alias `/progress`), `/feedback`, `/cancel`; `TELEGRAM_COMMAND_MENU` (≤ 6, `setMyCommands` on launch in `delivery.ts`); avoid raw Markdown `_` unless `parse_mode` is set; cap message text ≤ 4096 chars.
- **Check-in card UX contract (`S12c`):** views `main | more | milestones | progress`; main text ≤ 4 lines (no duplicated goal titles — buttons are the checklist, labelled with `shortLabel` from `short:` meta / `[slug]` / truncated title), exactly one secondary row (`✅ All done` + `⋯ More`, or `📝 Add note` + `⋯ More`), ≤ 1 `💡` nudge, feel row (`😌 Easy / 🪶 Minimum / 😤 Hard` = `smooth/mvd/friction`) only once after loop closes.
- **Safety & Anti-Spoofing:** Strip forged `Verified Actions:` blocks via `stripSpoofedReceipts()` (`runtime.ts`); scrub errors via `supervisor.scrubError()`; avoid backtracking regexes on untrusted Markdown/input (use linear `indexOf` scanners).
- **Compose & Vault separation:** `docker-compose.yml` binds strictly `127.0.0.1` and mounts `${VAULT_HOST_PATH:-./vault}:/vault`; host-specific Tailscale bindings live in git-ignored `docker-compose.override.yml`. `scripts/backup.sh` backs up external `VAULT_HOST_PATH` and excludes `.env`/`.backup_status.json`.
- **Setup wizard (`setupWizard.ts`):** Must bind strictly `127.0.0.1`, enforce `CONTROL_PANEL_CSP` + `HttpOnly; SameSite=Strict` nonce cookie + `X-Kairos-Csrf` + Host/Origin/rate-limit (`429`), keep zero `.innerHTML`/`.outerHTML`/`insertAdjacentHTML`/`localStorage`/`sessionStorage`/inline `style=`, and refuse overwriting `.env` without `--force` (`409`).
- **Never bulk-read `agent/src/regression.test.ts` (>10,500 lines):** read lines `1–150` for imports and the last ~80 lines to append new tests.
