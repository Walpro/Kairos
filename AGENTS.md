# AGENTS.md — Kairos Contributor & Coding-Agent Rules

## Where to Start
- Read [docs/PLAN.md](file:///home/ubuntu/projects/kairos/docs/PLAN.md) for the current product vision (v4 vendor-agnostic continuity layer), live operational state (primary Google account intentionally disconnected; `A1` replaces `gdrive:` backups), and ordered milestones **`A1`–`A6`**.
- **Single-codebase rule:** Evolve `/home/ubuntu/projects/kairos` as the Core Engine. Keep personal data strictly in git-ignored `./vault`, `.env`, and the `kairos_state` Docker volume. Any future commercial hosting/billing control plane belongs in a separate private `kairos-cloud` repo.

## Architecture Overview
- **Runtime:** Node 24 (`node:24-slim`), TypeScript, Telegraf (Telegram), `@google/genai`, built-in `node:sqlite`, `googleapis` (Google Calendar).
- **Source layout (`agent/src/`):**
  - `config.ts` — Environment configuration & defaults.
  - `security.ts` — Telegram sender allowlist, `safeVaultPath`, SSRF URL validation, `safeFetchWebpage`.
  - `db.ts` — `KairosDb` (`node:sqlite` `DatabaseSync`) for reminders, briefing agenda, briefing runs, capped chat history, and KV state.
  - `llm.ts` — `LlmClient` abstraction, `GeminiLlmClient` (retry + fallback chain), and `ScriptedFakeLlmClient` for tests.
  - `google.ts` — Google Calendar v3 helpers (`buildCalendarEventResource`, list/create/update/delete).
  - `tools/` — Tool registry (`index.ts`) and domain tool modules (`vaultTools.ts`, `stateTools.ts`, `calendarTools.ts`, `webTools.ts`).
  - `runtime.ts` — Shared agent turn loop (`runAgentTurn`) with deterministic receipt appending.
  - `briefing.ts` — Deterministic context gathering, LLM synthesis, and outage-proof fallback briefing.
  - `index.ts` — Telegraf entrypoint, authorization middleware, cron schedulers, and local `/health` endpoint.
  - `regression.test.ts` — Behavioral unit tests and golden replay tests (`node:test`).

## Non-Negotiable Security Invariants
1. **Fail-closed Telegram auth:** `ALLOWED_TELEGRAM_USER_IDS` must remain the first Telegraf middleware. Empty/invalid env config authorizes **no one**. Never mutate `.chat_id` or state for unauthorized users.
2. **Single path guard:** Every vault file operation must go through `safeVaultPath()` (blocks traversal, sibling prefix bypasses, symlinks escaping `/vault`, dotfiles like `.chat_id`/`.backup_status.json`, and `reminders.json`).
3. **SSRF guard:** Every model-driven HTTP fetch must go through `safeFetchWebpage()` / `validateExternalUrl()` (blocks private, loopback, link-local, CGNAT/Tailscale, Docker bridge, single-label internal hostnames, and non-HTTP(S) schemes on both initial URL and redirects).
4. **No public ports:** Host-published ports in `docker-compose.yml` must bind only to `127.0.0.1` and the Tailscale IP (`100.67.24.6`), never `0.0.0.0`.
5. **No secrets in git:** Never commit `.env` or hardcode tokens/keys in source or test files.
6. **Healthcheck independence:** `/health` checks only local dependencies (SQLite `ping()` and `/vault` existence). Do not call external APIs inside `/health`.

## Reliability & Truthfulness Rules
- **Deterministic receipts:** Mutating tools emit a `receipt` string ONLY when the underlying operation succeeded. `runAgentTurn` appends `✅ Verified Actions:` in code—never rely solely on LLM prose.
- **SQLite literal rule (Node 24):** Always use single quotes `'...'` for SQL string literals and `?` bound parameters (`SQLITE_DQS=0`).
- **Gemini 3.x tool calling:** Preserve `candidate.content` verbatim (including any `thoughtSignature` parts) when feeding `functionResponse` back to the model. Use `parametersJsonSchema` on `FunctionDeclaration`.

## Mandatory Testing Gate
Per `.agents/rules/testing.md`, after every feature, integration, or architectural change:
1. Update `agent/src/regression.test.ts` covering the new behavior (using temp dirs & `:memory:` SQLite — never touch `/vault` or live APIs in tests).
2. Rebuild and run the suite inside Docker:
   ```bash
   docker compose up -d --build
   docker compose exec -T kairos-agent npm test
   ```
