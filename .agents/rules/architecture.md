---
trigger: always_on
description: "Read docs/ARCHITECTURE.md first, use targeted line-range reads, and keep docs/ARCHITECTURE.md synchronized (<= 220 lines)."
---

# Architecture Map & Token-Efficiency Rule

1. **Read `docs/ARCHITECTURE.md` first:** Before opening `agent/src/*` files, read [docs/ARCHITECTURE.md](file:///home/ubuntu/projects/kairos/docs/ARCHITECTURE.md) for HTTP topology, SQLite schema/KV keys, vault contracts, extension recipes, and test tripwires.
2. **Read targeted ranges only:** Do **not** read untouched modules (e.g. `controlPanel.ts`, `llm.ts`, `setup.ts`, `db.ts`) or scan `agent/src/regression.test.ts` broadly just to rediscover architecture. Open only the specific `StartLine`–`EndLine` windows of files you are actually editing. For `regression.test.ts`, read lines `1–150` for imports and the trailing ~80 lines to append tests.
3. **Keep `docs/ARCHITECTURE.md` synchronized (hard cap ≤ 220 lines):** Whenever a change adds/removes HTTP routes, SQLite tables or `kv_state` keys, runtime settings, tools, UI tabs, or test/security tripwires, update `docs/ARCHITECTURE.md` in the same slice—concise contracts only, never pasted function bodies.
