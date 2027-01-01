# Kairos

### Your personal AI Chief of Staff — stored in plain Markdown, powered by any model, shared across every tool you use.

**Stop re-explaining your life, goals, and projects every time you switch AI apps — and stop handing cloud bots the keys to your inbox.**

Kairos runs in **one local Docker container** on top of a plain **Markdown folder** (Obsidian & Git ready). It briefs you at **07:00**, turns messy PDFs, photos, voice notes, and forwarded emails into **1-tap actions**, checks in on your goals at **21:00**, and gives **Claude Desktop, Cursor, Antigravity, Telegram, and its built-in Web App** one shared, permanent memory.

[**Try It in 60 Seconds**](#try-it-in-60-seconds) · [**See It in Action**](#what-kairos-actually-does-in-30-seconds) · [**Why Kairos?**](#why-kairos) · [**Connect Claude & Cursor (MCP)**](#one-memory-across-claude-cursor-and-antigravity) · [**Security Model**](#built-for-paranoid-self-hosters)

---

## What Kairos Actually Does (in 30 Seconds)

### 1. Drop any messy file, voice note, or forwarded email — confirm in 1 tap (with proof it ran)
Toss a flight PDF into the Web App, share a screenshot from your phone, send a voice note on Telegram, or forward an email. Kairos extracts untrusted files inside a **zero-tool sandbox** (a malicious PDF or email physically cannot touch your vault) and proposes a clean 1-tap card:

```text
📄 PDF Proposal #14
Lufthansa Booking — Berlin → Lisbon (Jan 18)

Flight LH1178 departs BER at 09:40. Hotel check-in opens at 15:00.

Planned actions:
• 📝 Vault note: 02-Travel/2027-01-Lisbon.md
• 📥 Inbox: Check in online 24h before LH1178
• 🔔 Reminder (Jan 17, 09:40): Check in for Lisbon flight
• 📌 Briefing (2027-01-18): Flight LH1178 BER → LIS at 09:40

[ ✅ Save All ]   [ 📥 Inbox Only ]   [ 🗑 Ignore ]
```

Tap **`✅ Save All`** from your browser or phone. Kairos commits the changes atomically and appends a **code-verified receipt** — AI models cannot fake this block (forged receipts are stripped automatically):

```text
──────────────
✅ Verified Actions:
• Created vault/02-Travel/2027-01-Lisbon.md
• Added 1 item to vault/Inbox.md
• Scheduled reminder #9 for 2027-01-17 09:40
```

### 2. A 07:00 Briefing & 21:00 Check-In that adapt when your day gets slammed
At **07:00**, Kairos reads your calendar, reminders, `Inbox.md`, and `09-Goals/Goals.md` — automatically suggesting a **Minimum Viable Dose** on packed calendar days (and delivering a deterministic offline briefing even if every AI provider is down). At **21:00**, you get a 5-second checklist that stays completely quiet if you already finished everything:

```text
🌙 Check-in · Tue, Jan 14
1/3 done — tap what you did today.
💡 Packed calendar today — a 15m brisk walk counts as your Minimum Viable Dose.

[ ✅ Protect 60m deep work · 6/48 ]
[ ⬜ 40m outdoor walk · 4/36 ]
[ ⬜ 20m skill practice · 8/60 ]
[ ✅ All done ]        [ ⋯ More ]
```

Every tap writes clean, human-readable Markdown straight to `vault/09-Goals/Checkins.md`.

### 3. Open Claude Desktop, Cursor, or Antigravity — they already know your context
Stop pasting background docs into new chats. Point your desktop AI apps at Kairos's local `/mcp` endpoint and they immediately share your exact `vault/`, `Inbox.md`, reminders, check-ins, and read-only calendar — while profile updates to `USER.md` still require your explicit 1-tap approval.

---

## Try It in 60 Seconds

**No `.env` editing. No terminal wizard required. Telegram is optional.**

All you need is **Docker Desktop** (Mac/Windows) or **Docker Engine with Compose v2** (Linux) and **any AI model** — a free Google Gemini key, OpenAI, OpenRouter, or **100% local Ollama**.

### 1. Launch Kairos
Download or clone this repo, then start it:
- **macOS:** Double-click **[`Start Kairos.command`](Start%20Kairos.command)**
- **Windows:** Double-click **[`Start Kairos.bat`](Start%20Kairos.bat)**
- **Linux / Terminal:**
  ```bash
  git clone https://github.com/Walpro/Kairos.git
  cd Kairos
  ./start.sh
  ```

### 2. Click through the 3-step Browser Setup (`http://127.0.0.1:8787` opens automatically)
1. **Connect Your AI** — Pick Gemini, OpenAI, OpenRouter, or Local Ollama, paste your key, and click **Test AI Connection**.
2. **Choose Your Markdown Vault & Goals** — Create a fresh `./vault` or point Kairos at your existing **Obsidian folder** (`VAULT_HOST_PATH`), and pick your starter goals.
3. **Optional Telegram Lock** — Connect a personal Telegram bot locked to your numeric user ID, or skip straight to the built-in **Web App**.

### 3. Three things to test in your first 2 minutes
- **Drop a PDF, screenshot, or voice note** into the **Dropzone** tab → tap **`✅ Save All`** and see the new Markdown file appear inside your vault on disk.
- **Open Check-In** (or send `/checkin` on Telegram) → tap off a goal and inspect `vault/09-Goals/Checkins.md` in any text editor or Obsidian.
- **Hot-swap models live in Settings** → switch from Gemini to OpenRouter or local Ollama with **zero Docker restart** and zero lost conversation history.

---

## Why Kairos?

| | Cloud AI Memory *(ChatGPT / Claude / Gemini)* | Typical DIY "Agent" Repos | **Kairos** |
|---|---|---|---|
| **Where memory lives** | Locked inside one vendor's cloud | Custom vector DBs or opaque JSON | **Plain Markdown folder (`vault/`, Obsidian & Git friendly)** |
| **Switch AI models tomorrow** | Start over from scratch | Breaks tool & reasoning history | **Hot-swap Gemini, OpenAI, OpenRouter, Mistral, or Ollama mid-chat** |
| **Did the action actually run?** | Can hallucinate *"Done!"* | Unverified LLM prose | **Code-enforced `✅ Verified Actions:` receipts + SQLite audit ledger** |
| **Untrusted PDFs & emails** | Broad workspace access | Prompt injection can trigger tools | **Parsed with zero tools (`functionDeclarations: []`) + 1-tap human gate** |
| **Blast radius** | Full account lock-in | Often binds `0.0.0.0` or shell tools | **`127.0.0.1` / Tailscale only, zero shell tool, read-only IMAP (zero SMTP)** |

---

## Plug Into Your Stack, Swap Anything Tomorrow

| Layer | Supported Today |
|---|---|
| **AI Models (`LLM_CHAIN`)** | **Google Gemini**, **OpenAI**, **OpenRouter**, **Mistral EU**, and **Local Ollama** — automatic cross-vendor chat/tool history translation, an 11-tool `@core` profile for small 3B–8B local models, and an in-browser / CLI sandbox benchmark (`eval:model`). |
| **Daily Surfaces** | Installable **`:8787` PWA Web App** (*Chat, Dropzone, Morning Briefing, Check-In, Trust Timeline, Settings*), **iOS/Android Share Sheet & Apple Shortcuts**, **Telegram Bot** *(optional)*, and **Desktop MCP**. |
| **Calendars (`CALENDAR_BACKEND`)** | Two-way **CalDAV** (*Apple iCloud, Fastmail, Nextcloud, Radicale, Baikal*), read-only **`.ics`** feeds, **Google Calendar** ([setup guide](docs/google_credentials_setup.md)), or **`none`** *(default)*. |
| **Email Dropbox** | Optional **"Forward-to-Kairos"** read-only **`IMAP`** poller (*Fastmail, Proton Bridge, Posteo, Gmail*) with **zero `SMTP` send capability** — Kairos can process emails you forward to it, and can *never* send an email as you. |
| **Vault & Backups** | Plain Markdown (`SOUL.md`, `USER.md`, `Inbox.md`, `09-Goals/`) + encrypted **Restic** backups to local disk, `sftp:`, `s3:` (*Cloudflare R2, Backblaze, Hetzner*), or `rclone:` — with honest `local-only` vs. `offsite` badges in `/status` and briefings. |

---

## One Memory Across Claude, Cursor, and Antigravity

Copy your ready-made MCP snippet with one click from **Settings** in the Kairos Web App (or paste this into Claude Desktop, Cursor, or Antigravity):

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

- **Shared immediately:** Vault notes, `Inbox.md`, reminders, daily goal check-ins (`getDailyCheckinStatus`, `saveDailyCheckin`), read-only calendar events, and the `action_ledger` audit trail.
- **Still protected:** `/mcp` runs strictly on `127.0.0.1` or your private Tailscale IP, exposes zero web-fetch or calendar-delete tools, and still requires explicit 1-tap approval on Web or Telegram before altering `USER.md`.

---

## How It Fits Together

```text
  ┌─────────────────────────────────────────────────────────────────────┐
  │  Any AI Model (Hot-Swappable LLM_CHAIN)  +  Desktop Apps (/mcp)     │
  │  Gemini • OpenAI • OpenRouter • Mistral • Local Ollama • Cursor     │
  └───────────────────────────────┬─────────────────────────────────────┘
                                  │  Cross-Vendor History Translator
                                  │  + Verified Tool Profiles (@core / full)
  ┌───────────────────────────────▼─────────────────────────────────────┐
  │  Kairos Local Container (127.0.0.1 / Tailscale Only — What You Own) │
  │  • Plain Markdown Vault (SOUL.md, USER.md, Inbox.md, 09-Goals/)     │
  │  • Built-in PWA Web App (:8787) + Optional Telegram Bot             │
  │  • SQLite Trust Ledger + Code-Verified "✅ Verified Actions:"       │
  └──────────┬────────────────────┬────────────────────┬────────────────┘
             │                    │                    │
  ┌──────────▼──────────┐ ┌───────▼─────────┐ ┌────────▼────────────────┐
  │ Open Calendars      │ │ Email Dropbox   │ │ Encrypted Backups       │
  │ CalDAV • .ics •     │ │ Read-only IMAP  │ │ Restic (local / sftp:   │
  │ Google • or none    │ │ (zero SMTP!)    │ │ / s3: / rclone:)        │
  └─────────────────────┘ └─────────────────┘ └─────────────────────────┘
```

---

## Built for Paranoid Self-Hosters

Security rules in Kairos are enforced **in code**, not prompt instructions (full details in **[SECURITY.md](SECURITY.md)**):

1. **Zero public ports:** `docker-compose.yml` binds exclusively to `127.0.0.1` (and optional private Tailscale `100.64.0.0/10` via git-ignored `docker-compose.override.yml`) — **never `0.0.0.0`**.
2. **Zero shell tool & strict vault confinement:** No bash/exec tool exists. Every file read/write resolves through `safeVaultPath()`, blocking path traversal, dotfiles, and symlink escapes.
3. **Zero-tool untrusted ingestion:** PDFs, photos, voice notes, and forwarded emails run with `functionDeclarations: []` into SQLite `pending_actions`. Nothing touches `vault/` or reminders until you tap confirm.
4. **Anti-spoofing receipts:** LLM-forged `Verified Actions:` blocks are stripped from replies and chat history; real receipts are generated in code only after confirmed mutations and logged to `action_ledger`.
5. **Fail-closed auth & CSRF/CSP web hardening:** Empty `ALLOWED_TELEGRAM_USER_IDS` authorizes **nobody**; the `:8787` Web App enforces timing-safe auth, `HttpOnly; SameSite=Strict` cookies, CSRF tokens, rate limiting, and strict `default-src 'self'` CSP.
6. **DNS-pinned SSRF & secret scrubbing:** External fetches validate and pin resolved IPs (blocking loopback, LAN, metadata, and Tailscale targets), while runtime errors and `/status` redact tokens, keys, and passwords automatically.

---

## Power-User & Ops Reference

<details>
<summary><strong>Headless Server Setup, Tailscale & External Obsidian Vault (<code>VAULT_HOST_PATH</code>)</strong></summary>

For headless Linux servers without a local browser, run the non-interactive CLI setup (runs inside Docker with `--network=none` if Node.js isn't installed on the host):
```bash
git clone https://github.com/Walpro/Kairos.git
cd Kairos
./scripts/setup.sh --non-interactive \
  --bot-token "<TOKEN>" \
  --allowed-users "123456789" \
  --timezone "Europe/Berlin" \
  --vault-path "/path/to/your/obsidian-vault" \
  --llm-chain "ollama:qwen2.5:3b-instruct-q4_K_M@core" \
  --enable-mcp
```
Re-open the guided browser wizard anytime with `./start.sh --setup` (or `npm run setup:web`).

**Publishing on Tailscale (`100.64.0.0/10`):** To access the PWA, Share Sheet Dropzone, and `/mcp` across your private Tailnet while keeping `docker-compose.yml` strictly on `127.0.0.1`, create a git-ignored `docker-compose.override.yml`:
```yaml
services:
  kairos-agent:
    ports:
      - "100.x.y.z:8787:8787"
```
Then run `docker compose up -d kairos-agent`.

**Physical separation of personal data:** `.env` (`0600`), `docker-compose.override.yml`, and `./vault` are all git-ignored. Set `VAULT_HOST_PATH=/path/to/your/obsidian-vault` in `.env` to keep your notes completely outside the repository directory.

</details>

<details>
<summary><strong>Multi-Model Fallback Chains (<code>LLM_CHAIN</code>) & Sandbox Benchmarking (<code>eval:model</code>)</strong></summary>

Chain cloud and local models in `.env` (or hot-swap them from the Web App **Settings** tab):
```env
LLM_CHAIN=gemini-3.5-flash-lite,openai:gpt-4o-mini,ollama:qwen2.5:3b-instruct-q4_K_M@core
```
- Append `@core` (or set `LLM_TOOL_PROFILE=core`) to restrict smaller local models to the safe 11-tool core subset, enforced both in tool declarations and at runtime.
- `GEMINI_API_KEY` is completely optional when using `openai:*` or `ollama:*` targets.
- Benchmark any model non-destructively against 5 golden checks in an isolated temp vault + `:memory:` SQLite sandbox:
  ```bash
  npm run eval:model
  # Or benchmark a specific model target:
  docker compose exec -T kairos-agent npm run eval:model -- --target ollama:qwen2.5:3b-instruct-q4_K_M@core
  ```

</details>

<details>
<summary><strong>Phone Share Sheet API, Encrypted Backups & Air-Gapped Verification</strong></summary>

- **Apple Shortcuts / iOS & Android Share Sheet:** `POST http://<127.0.0.1-or-tailscale-ip>:8787/api/dropzone` with `Authorization: Bearer <MCP_AUTH_TOKEN>` (accepts `multipart/form-data`, JSON+base64, or raw file body up to 15 MiB) to queue 1-tap proposals from any app on your phone.
- **Encrypted Restic Backups:**
  ```bash
  npm run backup
  ```
  Supports local paths, `sftp:`, `s3:`, and `rclone:` targets (excludes `.env` secrets automatically).
- **Hermetic Verification & Zero-Downtime Deploy:**
  ```bash
  npm run verify   # Hook self-tests, secret scan, zero-public-port scan, build, and --network=none test suite
  npm run deploy   # Verified build + container cutover + local /health probe
  ```
  See **[CONTRIBUTING.md](CONTRIBUTING.md)** for contributor guidelines and testing rules.

</details>

---

## Managed EU-Hosted Waitlist

Want Kairos without running Docker, backups, or a forwarding mail alias yourself? Join the single-tenant EU-hosted waitlist discussion at **[github.com/kairos-os/kairos/discussions](https://github.com/kairos-os/kairos/discussions)** — isolated container per user, zero shared memory, powered by this exact open-source engine.

---

## License

[Apache-2.0](LICENSE)
