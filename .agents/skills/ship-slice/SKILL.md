---
name: ship-slice
description: >-
  Standard 5-stage engineering pipeline for delivering a Kairos vertical slice
  (S1-S13): spec & threat check, modular build with 3-tier tests, deterministic
  hermetic verify.sh gate, parallel read-only Security & QA adversarial review,
  and safe live deploy + atomic commit.
---

# Kairos `ship-slice` Pipeline

Use this procedure for every vertical slice in `docs/PLAN.md`.

## Stage 1 — Just-In-Time Spec & Threat Check (Read-Only)
1. Read `AGENTS.md`, `docs/ARCHITECTURE.md` (≤ 220-line contract map), and ONLY the active slice section in `docs/PLAN.md`. Do **not** bulk-read untouched `agent/src/*` files or scan `agent/src/regression.test.ts` — inspect only targeted line ranges of files you will edit.
2. Confirm exact *Given / When / Then* acceptance criteria and affected files.
3. Verify no violation of the 6 non-negotiable security invariants in `AGENTS.md` (fail-closed Telegram allowlist, `safeVaultPath`, SSRF guard, zero `0.0.0.0` ports, no secrets in git, local-only `/health`).

## Stage 2 — Modular Build & 3-Tier Hermetic Tests
1. Implement the slice with dependency injection (no live APIs or hardcoded `/vault` inside core modules).
2. Update `docs/ARCHITECTURE.md` in the same slice (keeping it **≤ 220 lines**) if any route, DB table/`kv_state` key, runtime setting, tool, UI tab, or test tripwire changed.
3. Add tests to `agent/src/regression.test.ts` (read only lines `1–150` + trailing ~80 lines) covering all 3 tiers:
   - **Unit:** `:memory:` SQLite + `os.tmpdir()` vault, boundary/error cases.
   - **Adversarial Security:** Auth bypass, path/SSRF escape, spoofed receipts, zero-tool isolation.
   - **Digital-Twin / Golden Replay:** `bot.handleUpdate` with `callApiOverride` and `ScriptedFakeLlmClient`.

## Stage 3 — Deterministic Hermetic Gate (0 tokens)
Run:
```bash
cd /home/ubuntu/projects/kairos && ./scripts/verify.sh --pre-commit
```
This runs hook self-tests, secret scan, zero-public-port scan, Docker build, and `npm test` inside an air-gapped `--network=none` container with unmounted `/vault`.

## Stage 4 — Parallel Fresh-Context Adversarial Review (Read-Only)
Spawn two independent read-only reviewers in parallel before live cutover (either via `invoke_subagent(TypeName="research", ...)` or `run_workflow`):

```python
phase("Adversarial Review")
verdicts = await parallel(
    [
        ("Red-Team Security Auditor", "Audit git diff and changed files strictly for auth bypasses, receipt spoofing, SQLite SQLITE_DQS=0 bugs, secret leaks, SSRF/path bypasses, and backup recursion. Return JSON {verdict, blocking_issues, suggestions}."),
        ("QA & Acceptance Critic", "Compare the active slice acceptance criteria in docs/PLAN.md against agent/src/regression.test.ts and changed code. Flag missing edge cases, tautological mocks, or state-loss bugs. Also verify docs/ARCHITECTURE.md was updated if structural contracts changed and stays <= 220 lines. Return JSON {verdict, blocking_issues, suggestions}."),
    ],
    lambda item: agent(
        item[1],
        role=item[0],
        type_name="research",
        schema={
            "type": "object",
            "properties": {
                "verdict": {"type": "string", "enum": ["pass", "block"]},
                "blocking_issues": {"type": "array", "items": {"type": "string"}},
                "suggestions": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["verdict", "blocking_issues", "suggestions"],
        },
    ),
)
```

For any genuine `block` finding: add a failing regression test first, fix the code, and re-run `./scripts/verify.sh --pre-commit`.

## Stage 5 — Safe Live Deploy, Smoke Check & Atomic Commit
1. Deploy & verify local `/health`:
   ```bash
   cd /home/ubuntu/projects/kairos && ./scripts/verify.sh --deploy
   ```
2. Run slice-specific non-destructive smoke checks (e.g., `/bin/bash ./scripts/backup.sh` for backup slices, `npm run eval:model` once S5 lands).
3. Update slice status in `docs/PLAN.md` and create one atomic Git commit on `master` (the `.git/hooks/pre-commit` hook runs `./scripts/verify.sh --pre-commit` automatically).
