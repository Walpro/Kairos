# Security Policy

Kairos is designed as a single-container, least-privilege personal AI hub. Security guarantees are enforced in code rather than prompt instructions.

## Non-Negotiable Security Invariants

1. **Fail-closed Telegram allowlist:** `ALLOWED_TELEGRAM_USER_IDS` is enforced as the first Telegraf middleware. If empty or malformed, **every** update is dropped.
2. **Strict vault path confinement (`safeVaultPath`):** All file tools resolve inside `vault/`, rejecting `..`, dotfiles, internal state files (`reminders.json`, `.backup_status.json`), dangling symlinks, intra-vault symlinks to dotfiles/internal files/root, and writes through symlinked parent directories or symlinked `Inbox.md`.
3. **SSRF & redirect protection:** LLM-driven `fetchWebpage` and read-only `.ics` fetches enforce `resolveAndValidateExternalUrl()` and DNS-pinned requests (`createPinnedLookup`) blocking loopback, RFC1918, CGNAT/Tailscale, link-local/metadata, non-canonical IPv4, and TLS downgrades. Operator-configured `.env` endpoints (`CALDAV_URL`, `IMAP_HOST`) may target private LAN/Tailscale hosts while strictly rejecting non-canonical IPv4, control characters, backslash authority smuggling, and cross-origin redirects.
4. **Zero public host port bindings:** `docker-compose.yml` binds services strictly to `127.0.0.1` or an operator Tailscale IP (`100.64.0.0/10`) — never `0.0.0.0`, `[::]`, or `network_mode: host`.
5. **Zero secrets in Git or logs:** `.env`, `./vault/`, and tokens are git-ignored. Runtime errors and setup logs scrub bot tokens (raw and URL-encoded), API keys, IMAP `LOGIN`/`AUTHENTICATE PLAIN`, CalDAV credentials, and `RESTIC_REPOSITORY` passwords.
6. **Local-only `/health`:** Health checks listen exclusively on `127.0.0.1:8080` inside the container.

## Untrusted Data Isolation

- **Zero-tool Dropzone & IMAP ingestion:** PDFs, photos, voice notes, forwarded messages, and emails are extracted with `functionDeclarations: []` (zero tools) into pure JSON proposals persisted in SQLite `pending_actions`. Nothing enters `vault/` or reminders without an explicit atomic 1-tap Telegram confirmation.
- **Read-only IMAP:** Kairos opens mailboxes with `{ readOnly: true }`, maintains zero `SMTP` send capability, and validates `IMAP_ALLOWED_SENDERS` fail-closed across all parsed sender addresses **when configured** (if left empty, any email reaching the dedicated dropbox mailbox is accepted as an untrusted proposal).
- **Authenticated read-only calendar MCP:** `/mcp` requires a timing-safe SHA-256 Bearer token (16+ chars), validates `Host`/`Origin` strictly against localhost/Tailscale, caps bodies at 256 KiB and JSON-RPC batches at 20 items, and never exposes calendar write/delete tools.

## Self-Hoster Hardening Checklist

- Keep `.env` permissions at `0600` (handled automatically by `npm run setup`).
- Set `ALLOWED_TELEGRAM_USER_IDS` to your exact numeric Telegram user ID(s).
- If enabling IMAP forwarding, explicitly set `IMAP_ALLOWED_SENDERS` (exact addresses or `@domain` allowlist) so unauthorized senders are dropped before download.
- Use `RESTIC_REPOSITORY` pointing to offsite encrypted storage (`sftp:`, `s3:`, or `rclone:`) for disaster recovery — `/status` flags local-disk repositories honestly as `local-only`.
- Review `docker-compose.yml` ports before booting and remove the sample `100.x.y.z` Tailscale lines if you only access services locally.
- Run `./scripts/verify.sh --pre-commit` after any local modification.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Report suspected issues privately via GitHub Security Advisories on the repository with:
- A concise description of the vulnerability and affected component/file.
- Minimal reproduction steps (using synthetic/temp data only).
- Potential impact and any suggested remediation.

We aim to acknowledge reports within 72 hours and coordinate a fix + regression test before public disclosure.
