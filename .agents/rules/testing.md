# Testing Requirement for Kairos

Whenever a new feature, integration, or architectural change is implemented (e.g., modifying `agent/src/index.ts`, adding an MCP server, or updating infrastructure):

1. **Update the Regression Tests**: You MUST update `agent/src/regression.test.ts` to include assertions covering the newly added functionality.
2. **Execute the Suite**: You MUST rebuild the necessary components and run `docker compose exec kairos-agent npm test` to prove that the new features work and that no existing MVP features have regressed.

Never skip this step after an implementation.
