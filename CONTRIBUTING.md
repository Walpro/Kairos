# Contributing to Kairos

Thanks for helping improve Kairos! Keep changes small, well-tested, auditable, and aligned with the core security invariants in [SECURITY.md](SECURITY.md) and `AGENTS.md`.

## Local Development Workflow

1. **Setup** (generates `0600` `.env` and seeds starter `vault/` templates without touching existing files):
   ```bash
   npm run setup
   # or without host Node.js (runs inside Docker with --network=none):
   ./scripts/setup.sh
   ```
2. **Verify before committing** (hook self-tests, secret scan, zero-public-port scan, `backup.sh` smoke test, Docker build, and air-gapped `--network=none` test suite):
   ```bash
   npm run verify
   # equivalent to: ./scripts/verify.sh --pre-commit
   ```
3. **Deploy locally** (only after `verify` passes):
   ```bash
   npm run deploy
   ```
4. **Benchmark a model safely** (runs in an isolated temp vault + `:memory:` SQLite sandbox):
   ```bash
   npm run eval:model
   ```

## Hermetic Testing Rules

- **Never** touch live `vault/` or read/commit `.env` files.
- All unit, adversarial security, and Digital-Twin tests live in `agent/src/regression.test.ts` and must run offline inside `--network=none` using `os.tmpdir()` and `:memory:` SQLite.
- Bug fixes and security hardening must include a regression test that genuinely fails before the fix and passes after.
- Use single quotes `'...'` for SQLite string literals (`node:sqlite` compiles with `SQLITE_DQS=0`).

## Pull Request Checklist

- [ ] CI workflow (`.github/workflows/ci.yml`) passes cleanly.
- [ ] No secrets, tokens, personal notes, or `.env` files are tracked or added.
- [ ] No `0.0.0.0`, `[::]`, or `network_mode: host` port bindings are introduced in `docker-compose.yml`.
- [ ] Untrusted content parsers (Dropzone / IMAP) remain strictly zero-tool (`functionDeclarations: []`).
- [ ] Mutating tools emit receipts only on verified success (no fabricated receipts on errors).
- [ ] Changes are focused and include regression tests covering new behavior and edge cases.
