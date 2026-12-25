# Kairos Personal Assist: Implementation Plan

This plan breaks down the complex Kairos architecture into an agile, step-by-step roadmap. As a Product Manager and System Architect, my goal is to deliver an **MVP (Minimum Viable Product)** that provides immediate value, which we can progressively scale into the full autonomous V4 vision.

## User Review Required

> [!IMPORTANT]
> **Vendor Decisions**
> 1. We are using **CouchDB** for Obsidian LiveSync. Have you confirmed you want to run your own sync server rather than using Obsidian Sync?
> 2. For the **VPS**, are we strictly sticking to Oracle Cloud ARM64, or are you open to a $5/mo Hetzner/DigitalOcean instance to avoid Oracle's unpredictable termination risks?

## Open Questions

> [!TIP]
> 1. **Agent Language**: Which language do you prefer for building the OpenClaw agent and MCP servers? (TypeScript/Node.js is currently the most mature ecosystem for MCP, but Python is also highly supported).
> 2. **Telegram Bot**: Have you already registered a bot via BotFather on Telegram?

---

## 🚀 Phase 1: The Foundation & MVP
*Goal: Establish secure infrastructure, sync the knowledge base, and give Kairos a voice.*
**⏱️ Estimated Duration:** 2–3 Days
**🧠 Recommended Model:** Gemini 1.5 Flash (Fast, low-latency conversational responses via Telegram)

### 1. Secure Infrastructure (VPS)
- Provision the VPS (Ubuntu) and install **Docker Engine** & **Docker Compose**.
- Configure UFW (deny all incoming, allow SSH).
- Enforce SSH Key-only authentication (disable password auth).
- Install and authenticate **Tailscale** to add the VPS to your zero-trust mesh network.
- Create a single `docker-compose.yml` that will define all Kairos services.

### 2. Vault Sync & Sovereignty
- Deploy **CouchDB** via the `docker-compose.yml` stack on the VPS.
- Configure Obsidian LiveSync on your Desktop, Phone, and the VPS.
- Create the base folder structure for the **10 Life Domains** and the `SOUL.md` file in a host directory (e.g., `/home/ubuntu/obsidian-vault`).

### 3. The MVP Agent (OpenClaw Alpha)
- Initialize the OpenClaw agent codebase (Node or Python).
- Containerize OpenClaw and add it to `docker-compose.yml`. Volume mount the Obsidian Vault folder into the container so the agent can read `SOUL.md`.
- Connect the **Gemini API** using securely passed environment variables.
- Deploy the **Telegram Bot** webhook/polling mechanism within the container so you can chat with Kairos securely from your phone.

*At the end of Phase 1, you have a secure server, a synced personal vault, and a containerized Telegram bot that responds to you in the persona of Kairos.*

---

## ⚡ Phase 2: Agency & Local Context (CURRENT PHASE)
*Goal: Give Kairos the ability to read your life domains and act proactively without being prompted.*

### User Review Required
> [!IMPORTANT]
> 1. **Filesystem Tools vs True MCP**: Do you want me to write native Gemini Function Tools inside the Node agent to read/write files (faster, simpler), or do you want me to use the official `@modelcontextprotocol/server-filesystem` (more scalable, standard MCP architecture)? I recommend native tools for now since the vault is already mounted into the container.
> 2. **Proactive Telegram Messages**: The Heartbeat Cron will push a message to you every day at 7:00 AM. What timezone should this be based on? (Assuming UTC or your local timezone).

### Proposed Changes

#### [MODIFY] `agent/package.json`
- Install `node-cron` to handle the 7:00 AM background job.

#### [MODIFY] `agent/src/index.ts`
- **Filesystem Tools**: Add Gemini `FunctionDeclarations` (e.g., `readFile`, `listFiles`, `searchVault`) and implement the handler logic so Kairos can dynamically read your Obsidian files when you ask questions.
- **Heartbeat Job**: Implement a `cron.schedule('0 7 * * *')` that triggers the agent to synthesize a Morning Briefing and send it to your Telegram chat ID.

#### [MODIFY] `docker-compose.yml`
- Add **Uptime Kuma** as a new service to monitor CouchDB and the Agent.

### Verification Plan
- **Automated**: Update `regression.test.ts` to mock the new filesystem functions and ensure they don't break the existing MVP tests.
- **Manual**: Ask Kairos to list the files in the vault via Telegram, confirming the tool calling works. Simulate the cron job to verify the morning briefing is sent.-

## 🌐 Phase 3: The Extended Mind (CURRENT PHASE - AUTONOMOUS EXECUTION)
*Goal: Connect Kairos to the outside world and scale its memory.*

### Proposed Changes

#### [MODIFY] `docker-compose.yml`
- Add **ChromaDB** container for local, persistent Vector storage.

#### [MODIFY] `agent/package.json`
- Install `chromadb` (for communicating with the vector db).
- Install `cheerio` and `turndown` (for fetching and parsing web links into Markdown).

#### [MODIFY] `agent/src/index.ts`
- **Web Fetch Tool**: Implement a native tool `fetchWebpage` that downloads an HTML page, strips the noise, converts it to Markdown, and feeds it to the agent.
- **Semantic Memory Tool**: Implement a `searchMemory` tool that queries ChromaDB using Gemini `text-embedding-004`.
- **Memory Sync Cron**: Add a daily cron job that scans the `vault/` directory and upserts new notes into ChromaDB.

*Note on Google Suite: Google Calendar requires an interactive OAuth2 browser login (which cannot be done autonomously). I will scaffold the Web Fetch and Semantic Memory first, and leave the Google Suite for Phase 4.*

---

## ⚙️ Phase 4: Automation & Infrastructure Hardening
*Goal: Make the system resilient and capable of handling complex background data flows.*
**⏱️ Estimated Duration:** 3–4 Days
**🧠 Recommended Model:** Gemini 1.5 Flash (For n8n AI nodes to rapidly format raw wearable JSON data into Markdown for the vault)

### 1. Automation Gateway
- Deploy **n8n** (Core) to act as the universal API gateway.
- Configure n8n webhooks to receive Health/Sleep data from wearables and route it into the Obsidian Daily Journal.

### 2. Resiliency & Backups
- Implement **Restic** or **BorgBackup** for encrypted, deduplicated, version-controlled snapshots of your Vault and CouchDB data to Google Drive.
- Ensure the `docker-compose.yml` and backup scripts are tracked in a private git repo for instant disaster recovery on any server.

---

## Verification Plan

### Automated Tests
- `npm run test` or `pytest` for the OpenClaw agent logic.
- Uptime Kuma alerts firing successfully to Telegram on intentional simulated failures.

### Manual Verification
- Verify successful file sync via CouchDB across Phone, Desktop, and VPS.
- Successfully ask Kairos a question on Telegram that requires reading a file in the Vault via MCP.
- Confirm the Heartbeat cron triggers the morning briefing at the scheduled time.

---

*Please review the Open Questions and Vendor Decisions above. Click **Approve** if you are ready to begin Phase 1!*
