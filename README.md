# Kairos

**"1Password for your personal AI context and life apps."**

Use any AI model and any email/calendar today; switch either tomorrow without losing a single memory, preference, or commitment.

Kairos is a self-hosted, single-container personal chief of staff that keeps your durable memory in plain **Markdown** (`vault/`, Obsidian & Git friendly), enforces honest tool execution via **code-level verified receipts**, and bridges **Telegram**, **Desktop MCP** (Antigravity, Claude Desktop, Cursor), **read-only IMAP email forwarding**, and **open calendar standards**.

---

## Architecture

```text
  ┌─────────────────────────────────────────────────────────────────────┐
  │  Top Plug — Any AI Model (LLM_CHAIN)                                │
  │  Gemini  •  OpenAI / OpenRouter / Mistral EU  •  Local Ollama       │
  └───────────────────────────────┬─────────────────────────────────────┘
                                  │  Canonical History Translator +
                                  │  core / full Tool Profiles
  ┌───────────────────────────────▼─────────────────────────────────────┐
  │  Middle Layer — Kairos (What You Permanently Own)                   │
  │  • Plain Markdown Vault (SOUL.md, USER.md, Inbox.md, 09-Goals/)     │
  │  • SQLite Ledger (reminders, agenda, action_ledger, pending_actions)│
  │  • Out-of-band "✅ Verified Actions:" Receipts + Anti-Spoofing      │
  └──────────┬────────────────────┬────────────────────┬────────────────┘
             │                    │                    │
  ┌──────────▼──────────┐ ┌───────▼─────────┐ ┌────────▼────────────────┐
  │ Calendar Backends   │ │ Email Dropbox   │ │ Encrypted Backups       │
  │ none | ics | caldav │ │ Read-only IMAP  │ │ Restic (local / sftp:   │
  │ | google            │ │ (zero SMTP!)    │ │ / s3: / rclone:)        │
  └─────────────────────┘ └─────────────────┘ └─────────────────────────┘
```

- **Front doors:** Telegram Bot (fail-closed allowlist) + Authenticated local/Tailscale MCP Server (`/mcp`).

---

## 5-Minute Quickstart (No CLI Needed)

### Prerequisites
- **Docker Desktop** (Mac / Windows) or **Docker Engine with Compose v2** (Linux)
- A **Telegram** account (optional — you can also run Kairos purely in your browser)
- Any **AI API key** (Google Gemini free starter key, OpenAI, OpenRouter, or local Ollama)

### 1. Download Kairos & double-click to launch
Download (or clone) this repo, then launch it:
- **macOS:** Double-click **`Start Kairos.command`**
- **Windows:** Double-click **`Start Kairos.bat`**
- **Linux:** Run **`./start.sh`** (or `npm start`)

On first run, Kairos opens a **Guided 3-Step Setup Wizard** right in your browser (`http://127.0.0.1:8787`):
1. **Connect Your AI** — Pick Gemini, OpenAI, OpenRouter, or Local Ollama, paste your key, and click **Test AI Connection**.
2. **Connect Telegram** *(optional)* — Follow the inline links to `@BotFather` and `@userinfobot`, click **Verify Bot**, and lock the bot to your numeric Telegram ID.
3. **Vault & 2027 Goals** — Create a fresh Obsidian-ready `./vault` or point Kairos at your existing Obsidian folder (`VAULT_HOST_PATH`), add your 2027 goals, and click **Finish & Start Kairos**.

### 2. Start using Kairos
- **Telegram:** Click **Open Telegram Bot**, tap **Start**, then send **`/checkin`** to try your 2027 daily checklist (or `/status` anytime).
- **Web App / Control Panel:** Click **Open Kairos Web App** — your browser signs in automatically to the **installable PWA Companion** (**Chat**, **Dropzone & 1-Tap Approvals**, **Morning Briefing**, **Check-In**, **Trust Timeline**, and **Settings**).

<details>
<summary><strong>Advanced: Headless CLI / Remote Server / Tailscale</strong></summary>

For headless servers without a browser, use the CLI wizard:
```bash
git clone <YOUR_REPO_URL>
cd kairos
./scripts/setup.sh --non-interactive \
  --bot-token "<TOKEN>" \
  --allowed-users "123456789" \
  --timezone "Europe/Berlin" \
  --vault-path "/path/to/your/obsidian-vault" \
  --llm-chain "ollama:qwen2.5:3b-instruct-q4_K_M@core" \
  --enable-mcp
```
Or re-open the guided browser wizard anytime with `./start.sh --setup` (or `npm run setup:web`).

**Publishing ports on Tailscale (`100.64.0.0/10`):** `docker-compose.yml` binds strictly to `127.0.0.1` by default (never `0.0.0.0`) so it works out of the box on any machine. To also expose Kairos on your own Tailscale IP, create a git-ignored `docker-compose.override.yml`:
```yaml
services:
  kairos-agent:
    ports:
      - "100.x.y.z:8787:8787"
```
Then run `docker compose up -d kairos-agent`.

**Separating personal data from Git:** Your `.env`, `docker-compose.override.yml`, and default `./vault` are all git-ignored. Point `VAULT_HOST_PATH` in `.env` at any folder outside the repo (for example `/home/you/obsidian-vault`) for complete physical separation.

</details>

---

## Four Core Daily Loops

1. **07:00 Outage-Proof Morning Briefing (With Today's Relevant Goals)**
   - Unites calendar events, scheduled briefing agenda items, due reminders, open `Inbox.md` items, `09-Goals/Goals.md` (scored by today's calendar load/keywords, weekly quota, and rolling 7d/28d momentum from `09-Goals/Checkins.md`, suggesting Minimum Viable Doses on busy days), `USER.md`, and honest backup status (`local-only` vs `offsite`).
   - If every configured LLM is down, Kairos still delivers a deterministic fallback briefing.

2. **21:00 Closed-Loop Evening Check-In (Checklist + Comments)**
   - Configured via `EVENING_CHECKIN_TIME` (default `21:00` in `TIMEZONE`, hot-reloadable in Settings, or `off` to disable).
   - Smart-quiet: skips silently if no active goals exist in `09-Goals/` or if every relevant goal for today is already checked off.
   - Delivers an interactive Telegram `/checkin` inline toggle checklist and a dedicated **Check-In** tab in the `:8787` PWA (with per-item comments and a day-level evening note). Everything commits atomically to plain Markdown (`vault/09-Goals/Checkins.md`) with verified `action_ledger` receipts.

3. **<10-Second 1-Tap Dropzone (PWA / Share Sheet + Telegram + Forward-to-Kairos Email)**
   - Send or forward any **PDF, photo, voice note, audio clip, text note, or forwarded email** via the **installable PWA**, **Apple Shortcuts / iOS & Android Share Sheet** (`POST /api/dropzone` with `Authorization: Bearer <MCP_AUTH_TOKEN>`, multipart, JSON+base64, or raw file body), **Telegram**, or **read-only IMAP**.
   - Untrusted content is parsed with **`functionDeclarations: []` (zero tools)** into a JSON proposal card stored in SQLite `pending_actions`.
   - Tap `[✅ Save All]`, `[📥 Inbox Only]`, or `[🗑 Ignore]` on *any* surface — atomic commits survive restarts, reject double-taps across surfaces, and clear sibling Telegram buttons best-effort.
   - Enable optional read-only `IMAP` polling (`IMAP_HOST`, `IMAP_USER`, `IMAP_PASSWORD`) to process forwarded emails with a persistent `UID`/`UIDVALIDITY` watermark and **zero SMTP send capability**.

4. **Cross-AI Desktop Continuity (`/mcp`)**
   - Set a 16+ character `MCP_AUTH_TOKEN` (auto-generated by `setup --enable-mcp`) and restart Kairos.
   - Point Claude Desktop, Cursor, or Antigravity at `http://127.0.0.1:8787/mcp` (or your Tailscale IP) with `Authorization: Bearer <MCP_AUTH_TOKEN>`:
     ```json
     {
       "mcpServers": {
         "kairos": {
           "url": "http://127.0.0.1:8787/mcp",
           "headers": {
             "Authorization": "Bearer <YOUR_MCP_AUTH_TOKEN>"
           }
         }
       }
     }
     ```
   - MCP clients share your exact `vault/`, `USER.md` (writes still require explicit 1-tap approval on PWA or Telegram), Inbox, reminders, daily check-ins (`getDailyCheckinStatus`, `saveDailyCheckin`), read-only calendar, and `action_ledger`.

---

## Multi-Model Router (`LLM_CHAIN`) & Model Readiness Eval

Switch vendors or mix cloud + local models in `.env` — Kairos automatically translates history across Gemini (preserving `thoughtSignature`), OpenAI-compatible APIs, and Ollama (stripping internal thought parts and matching deterministic `tool_call_id`s):

```env
LLM_CHAIN=gemini-3.5-flash-lite,openai:gpt-4o-mini,ollama:qwen2.5:3b-instruct-q4_K_M@core
```

- Use `@core` or `LLM_TOOL_PROFILE=core` to expose only the 11-tool safe subset for smaller local models (enforced both in tool declarations and at runtime).
- `GEMINI_API_KEY` is completely optional when an `openai:*` or `ollama:*` model is configured.
- Benchmark any model safely against an isolated temp vault + `:memory:` SQLite sandbox:
  ```bash
  npm run eval:model
  # or test a specific target:
  docker compose exec -T kairos-agent npm run eval:model -- --target ollama:qwen2.5:3b-instruct-q4_K_M@core
  ```

---

## Calendar Backends

Configure `CALENDAR_BACKEND` in `.env`:
- `none` — cleanly disabled (default); use reminders and briefing agenda instead
- `ics` — read-only comma-separated HTTPS/webcal feeds (`ICS_URLS`) with RRULE expansion, DNS-pinned fetch, 5 MiB cap, and stale-cache fallback
- `caldav` — two-way `tsdav` sync (`CALDAV_URL`, `CALDAV_USERNAME`, `CALDAV_PASSWORD`) for Nextcloud, Radicale, Baikal, Fastmail, or iCloud (exact-origin lock, DNS-pinned HTTPS, CRLF-safe RFC 5545 CRUD; MCP remains read-only)
- `google` — optional Google Calendar OAuth2 ([docs/google_credentials_setup.md](docs/google_credentials_setup.md))

---

## Security Architecture (Non-Negotiable Invariants)

1. **Fail-closed Telegram auth:** `ALLOWED_TELEGRAM_USER_IDS` is enforced as the very first Telegraf middleware; empty config authorizes nobody.
2. **Single vault path guard:** Every vault read/write passes through `safeVaultPath()` (blocks traversal, dotfiles, `reminders.json`, and symlink escapes).
3. **Strict SSRF & transport guards:** External fetches validate and pin resolved DNS IPs, block private/loopback/metadata/Tailscale/octal-IPv4 targets, forbid TLS downgrades, and enforce strict streaming byte caps.
4. **Zero public ports:** `docker-compose.yml` binds host ports exclusively to `127.0.0.1` and Tailscale (`100.x.y.z`), never `0.0.0.0`.
5. **No secrets in git or logs:** Secret scrubbing redacts API keys, tokens, passwords, and `Basic`/`Bearer`/`LOGIN` headers across errors and `/status`.
6. **Local-only `/health`:** Probes only local SQLite `ping()` and `/vault` existence.

Additional defenses:
- **Zero-tool untrusted ingestion:** PDFs, photos, voice notes, and emails run with `functionDeclarations: []`.
- **Anti-spoofing receipts:** LLM-forged `Verified Actions:` blocks are stripped from replies and stored history; genuine tool receipts are appended in code and persisted to `action_ledger`.
- **Explicit 1-tap approval:** Protected profile facts (`USER.md`) and Dropzone items require tapping an inline Telegram button before touching your vault.

---

## Backups & Verification

Run encrypted Restic backups (local disk, `sftp:`, `s3:`, or `rclone:`):
```bash
npm run backup
```
Local-disk repositories are honestly labeled `(local-only, ...)` in `/status` and `/briefing` so you never confuse same-disk backups with offsite disaster recovery.

Run the hermetic verification gate (hook self-tests, secret scan, zero-public-port scan, backup smoke test, Docker build, and air-gapped `--network=none` test suite):
```bash
npm run verify
```

Deploy safely with automated `/health` cutover:
```bash
npm run deploy
```

---

## Managed EU-Hosted Waitlist

Prefer not to maintain a VPS, backups, or your own forwarding mail alias? Follow the EU-hosted single-tenant waitlist discussion at [https://github.com/kairos-os/kairos/discussions](https://github.com/kairos-os/kairos/discussions) (isolated container per user, zero shared memory, same open-source core engine).

---

## License

MIT
