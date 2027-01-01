---
trigger: always_on
description: "Require updating regression tests and running the hermetic verify.sh gate before live cutover after code or infrastructure changes."
---

# Testing Requirement for Kairos

Whenever a new feature, integration, or architectural change is implemented (e.g., modifying `agent/src/bot.ts`, `agent/src/index.ts`, adding a provider/MCP server, or updating infrastructure):

1. **Update the Regression Tests**: You MUST update `agent/src/regression.test.ts` covering unit behavior, adversarial security cases, and offline `bot.handleUpdate` Digital-Twin flows where applicable. Always use `os.tmpdir()` vaults and `:memory:` SQLite — never touch live `./vault` or external APIs in tests.
2. **Execute the Hermetic Gate Before Live Cutover**: Run `./scripts/verify.sh --pre-commit` (which executes hook self-tests, secret & zero-public-port scans, image build, and `npm test` inside an air-gapped `--network=none` container with unmounted `/vault`). Only cut over the live bot with `./scripts/verify.sh --deploy` once the hermetic gate is green.

Never skip this step after an implementation.
