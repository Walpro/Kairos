export const CONTROL_PANEL_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#0f5fdc">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <title>Kairos Companion &amp; Control Panel</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="icon" href="/ui/icon.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/ui/icon-192.png">
  <link rel="stylesheet" href="/ui/styles.css">
  <script src="/ui/app.js" defer></script>
  <script type="module" src="/ui/pwa.js"></script>
</head>
<body>
  <main class="shell">
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark">K</span>
        <div>
          <h1>Kairos Companion</h1>
          <p class="subtitle">Chat, 1-tap Dropzone, Morning Briefing, Trust Timeline, and zero-restart Control Panel.</p>
        </div>
      </div>
      <div id="topbar-actions" class="topbar-actions hidden">
        <button id="refresh-btn" type="button" class="btn btn-secondary">Refresh</button>
        <button id="logout-btn" type="button" class="btn btn-secondary">Sign Out</button>
      </div>
    </header>

    <section id="disabled-section" class="card narrow hidden">
      <h2>Control Panel Disabled</h2>
      <p>Set <code>MCP_AUTH_TOKEN</code> (at least 16 characters; 32+ recommended to enable writable encrypted runtime settings) in your host <code>.env</code> and restart the container.</p>
    </section>

    <section id="login-section" class="card narrow hidden">
      <h2>Unlock Kairos</h2>
      <p class="muted">Enter your <code>MCP_AUTH_TOKEN</code> to manage local connections over <code>127.0.0.1</code> or Tailscale. Sessions use an <code>HttpOnly; SameSite=Strict</code> cookie.</p>
      <form id="login-form" class="stack">
        <label for="login-token">Access Token</label>
        <input id="login-token" type="password" autocomplete="current-password" placeholder="MCP_AUTH_TOKEN" required>
        <button type="submit" class="btn btn-primary">Unlock Control Panel</button>
      </form>
      <div id="login-banner" class="banner hidden"></div>
    </section>

    <section id="app-section" class="hidden">
      <nav id="pwa-tabbar" class="tabbar" role="tablist" aria-label="Kairos sections">
        <button type="button" class="tab-btn tab-active" role="tab" data-tab="chat" aria-selected="true">Chat</button>
        <button type="button" class="tab-btn" role="tab" data-tab="dropzone" aria-selected="false">Dropzone <span id="pending-count-badge" class="pill hidden">0</span></button>
        <button type="button" class="tab-btn" role="tab" data-tab="briefing" aria-selected="false">Briefing</button>
        <button type="button" class="tab-btn" role="tab" data-tab="checkin" aria-selected="false">Check-In</button>
        <button type="button" class="tab-btn" role="tab" data-tab="timeline" aria-selected="false">Trust Timeline</button>
        <button type="button" class="tab-btn" role="tab" data-tab="settings" aria-selected="false">Settings</button>
      </nav>

      <div id="tab-panel-chat">
        <section class="card">
          <div class="card-head">
            <h2>Web Chat</h2>
            <button id="chat-reset-btn" type="button" class="btn btn-secondary btn-xs">Clear History</button>
          </div>
          <div id="chat-banner" class="banner hidden"></div>
          <div id="chat-messages" class="chat-messages"></div>
          <form id="chat-form" class="inline-form">
            <input id="chat-input" type="text" placeholder="Ask Kairos, capture an Inbox item, schedule a reminder, or propose a USER.md fact..." autocomplete="off">
            <button id="chat-send-btn" type="submit" class="btn btn-primary">Send</button>
          </form>
        </section>
      </div>

      <div id="tab-panel-dropzone" class="hidden">
        <section class="card">
          <div class="card-head">
            <h2>Universal Dropzone</h2>
            <span class="pill pill-safe">Zero Tools</span>
          </div>
          <p class="muted">Drop a PDF, image, audio note, TXT/MD file, or paste forwarded text. Kairos extracts a pure JSON proposal with zero tools — nothing mutates your vault until you tap approve.</p>
          <div id="dropzone-banner" class="banner hidden"></div>
          <form id="dropzone-form" class="stack">
            <div id="dropzone-drop-area" class="drop-area">
              <p class="small">Drag &amp; drop a supported file here, or choose a file below (max 15 MiB).</p>
              <div class="inline-actions">
                <input id="dropzone-file-input" type="file" accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.ogg,.oga,.mp3,.m4a,.wav,.webm,.aac,.txt,.md,application/pdf,image/*,audio/*,text/plain,text/markdown">
                <span id="dropzone-file-label" class="muted small">No file selected</span>
              </div>
            </div>
            <label for="dropzone-text-input" class="small">Shared Text / Note / Forwarded Email</label>
            <textarea id="dropzone-text-input" rows="4" placeholder="Paste an email, invoice text, URL reference, or quick note..."></textarea>
            <div class="inline-actions">
              <button id="dropzone-submit-btn" type="submit" class="btn btn-primary">Extract Proposal</button>
            </div>
          </form>
        </section>

        <section class="card">
          <div class="card-head">
            <h2>Pending Approvals</h2>
            <span class="pill">Atomic 1-Tap</span>
          </div>
          <div id="pending-list" class="stack"></div>
        </section>

        <section class="card">
          <h2>Recently Resolved</h2>
          <div id="resolved-list" class="stack"></div>
        </section>

        <section class="card">
          <h2>Apple Shortcuts / Share-Sheet API</h2>
          <p class="muted small">Send text, JSON, multipart files, or raw file bodies to <code>POST /api/dropzone</code> with <code>Authorization: Bearer &lt;MCP_AUTH_TOKEN&gt;</code>.</p>
          <pre id="shortcut-curl-box" class="code-box"></pre>
        </section>
      </div>

      <div id="tab-panel-briefing" class="hidden">
        <section class="card">
          <div class="card-head">
            <h2>Morning Briefing</h2>
            <div class="inline-actions">
              <button id="briefing-run-btn" type="button" class="btn btn-primary btn-xs">Generate Briefing Now</button>
              <button id="briefing-up-btn" type="button" class="btn btn-secondary btn-xs" disabled>Useful</button>
              <button id="briefing-down-btn" type="button" class="btn btn-secondary btn-xs" disabled>Needs work</button>
            </div>
          </div>
          <div id="briefing-banner" class="banner hidden"></div>
          <p id="briefing-meta-line" class="muted small"></p>
          <div id="briefing-content" class="stack"></div>
        </section>
        <section class="card">
          <div class="card-head">
            <h2>Today's Relevant Goals &amp; Momentum</h2>
            <button id="briefing-open-checkin-btn" type="button" class="btn btn-secondary btn-xs">Open Check-In</button>
          </div>
          <div id="briefing-goals-list" class="status-list"></div>
        </section>
        <section class="card">
          <h2>Upcoming Briefing Agenda</h2>
          <div id="briefing-agenda-list" class="status-list"></div>
        </section>
      </div>

      <div id="tab-panel-checkin" class="hidden">
        <section class="card">
          <div class="card-head">
            <h2>Daily Check-In</h2>
            <div class="inline-actions">
              <button id="checkin-today-btn" type="button" class="btn btn-secondary btn-xs">Today</button>
              <button id="checkin-yesterday-btn" type="button" class="btn btn-secondary btn-xs">Yesterday</button>
              <input id="checkin-date-input" class="checkin-date-input" type="date" aria-label="Check-in date">
              <button id="checkin-reload-btn" type="button" class="btn btn-secondary btn-xs">Load</button>
            </div>
          </div>
          <p id="checkin-vision-line" class="muted small hidden"></p>
          <p id="checkin-meta-line" class="muted small"></p>
          <div id="checkin-coach-banner" class="banner banner-warn hidden"></div>
          <div id="checkin-banner" class="banner hidden"></div>
          <div id="checkin-receipt-box" class="hidden"></div>
          <div id="checkin-momentum-grid" class="overview-grid"></div>
        </section>

        <section class="card">
          <div class="card-head">
            <h2>Relevant Today</h2>
            <div class="inline-actions">
              <span class="pill">09-Goals/Checkins.md</span>
              <button id="checkin-toggle-goals-btn" type="button" class="btn btn-secondary btn-xs">Edit Goals.md</button>
            </div>
          </div>
          <div id="checkin-list" class="stack"></div>
          <div id="checkin-other-section" class="subpanel hidden">
            <h3>Off-Schedule / Weekly Target Met</h3>
            <div id="checkin-other-list" class="stack"></div>
          </div>
          <div class="divider"></div>
          <div class="field-row">
            <label>Loop Pulse (Calibrates Tomorrow's Briefing)</label>
            <div id="checkin-pulse-row" class="inline-actions">
              <button type="button" class="btn btn-secondary btn-xs" data-pulse="smooth">🔥 Smooth</button>
              <button type="button" class="btn btn-secondary btn-xs" data-pulse="mvd">⚡ Used MVD</button>
              <button type="button" class="btn btn-secondary btn-xs" data-pulse="friction">🧱 Friction</button>
            </div>
          </div>
          <div class="field-row">
            <label for="checkin-evening-note">Evening Note / Day Comment</label>
            <textarea id="checkin-evening-note" rows="3" placeholder="Quick reflection, win of the day, energy level, or note for tomorrow..."></textarea>
          </div>
          <div class="card-footer">
            <button id="checkin-save-btn" type="button" class="btn btn-primary">Save Check-In</button>
            <span class="muted small">Commits atomically to plain Markdown with verified action_ledger receipts.</span>
          </div>
        </section>

        <section id="goals-editor-card" class="card hidden">
          <div class="card-head">
            <h2>Edit 09-Goals/Goals.md</h2>
            <span class="pill">Plain Markdown</span>
          </div>
          <p class="muted small">Paste your personal vision and commitments below. Saves atomically to <code>vault/09-Goals/Goals.md</code>.</p>
          <div id="goals-banner" class="banner hidden"></div>
          <textarea id="goals-markdown-input" rows="12" placeholder="# 2027 Goals..."></textarea>
          <div class="card-footer">
            <button id="goals-save-btn" type="button" class="btn btn-primary">Save Goals.md</button>
          </div>
        </section>

        <section class="card">
          <h2>Loop &amp; UX Feedback</h2>
          <p class="muted small">Log what felt effortless or clunky in Telegram / PWA to <code>09-Goals/Loop-Feedback.md</code>.</p>
          <div id="loop-feedback-banner" class="banner hidden"></div>
          <div class="inline-form">
            <input id="loop-feedback-input" type="text" placeholder="e.g. Love the Q1 progress bar; add a weekly review summary...">
            <button id="loop-feedback-btn" type="button" class="btn btn-secondary">Log Feedback</button>
          </div>
        </section>

        <section class="card">
          <h2>Recent Check-In Days</h2>
          <div id="checkin-recent-list" class="status-list"></div>
        </section>
      </div>

      <div id="tab-panel-timeline" class="hidden">
        <section class="card">
          <div class="card-head">
            <h2>Trust Timeline (Verified Actions)</h2>
            <select id="ledger-surface-filter" aria-label="Filter by surface">
              <option value="all">All surfaces</option>
              <option value="pwa">pwa</option>
              <option value="telegram">telegram</option>
              <option value="confirm_card">confirm_card</option>
              <option value="mcp">mcp</option>
              <option value="cron">cron</option>
            </select>
          </div>
          <div id="timeline-banner" class="banner hidden"></div>
          <div id="timeline-telemetry" class="overview-grid"></div>
          <div class="divider"></div>
          <div id="ledger-list" class="stack"></div>
        </section>

        <div class="grid-two">
          <section class="card">
            <h2>Open Inbox Items</h2>
            <div id="timeline-inbox-list" class="status-list"></div>
          </section>
          <section class="card">
            <h2>Pending Reminders</h2>
            <div id="timeline-reminders-list" class="status-list"></div>
          </section>
        </div>
      </div>

      <div id="tab-panel-settings" class="hidden">
      <div id="readonly-banner" class="banner banner-warn hidden"></div>
      <div id="corrupted-banner" class="banner banner-warn hidden"></div>
      <div id="global-banner" class="banner hidden"></div>

      <section class="card">
        <h2>System Overview</h2>
        <div id="overview-grid" class="overview-grid"></div>
      </section>

      <div class="grid-two">
        <section class="card">
          <div class="card-head">
            <h2>1. AI Models (LLM_CHAIN)</h2>
            <span class="pill">Hot-Reload</span>
          </div>
          <p class="muted">Drag-free priority list: Kairos tries models from top to bottom and fails over seamlessly with canonical tool history translation.</p>

          <div class="preset-row" id="llm-presets"></div>

          <div class="inline-actions">
            <button id="discover-ollama-btn" type="button" class="btn btn-secondary">Discover Local Ollama Models</button>
          </div>
          <div id="ollama-chips" class="chip-row hidden"></div>

          <div id="llm-chain-list" class="chain-list"></div>

          <div class="inline-form">
            <input id="custom-model-input" type="text" placeholder="provider:model or model@core (e.g. ollama:qwen2.5:3b-instruct-q4_K_M@core)">
            <button id="add-model-btn" type="button" class="btn btn-secondary">Add Model</button>
          </div>

          <div id="eval-result-box" class="eval-box hidden"></div>

          <div class="field-group">
            <h3>Provider Endpoints &amp; Write-Only API Keys</h3>
            <div class="field-row">
              <label for="input-OPENAI_BASE_URL">OpenAI-Compatible Base URL</label>
              <input id="input-OPENAI_BASE_URL" type="text" placeholder="https://api.openai.com/v1">
            </div>
            <div class="field-row">
              <label for="input-OLLAMA_BASE_URL">Local Ollama Base URL</label>
              <input id="input-OLLAMA_BASE_URL" type="text" placeholder="http://host.docker.internal:11434/v1">
            </div>
            <div id="llm-secret-fields"></div>
          </div>

          <div class="card-footer">
            <button id="save-llm-btn" type="button" class="btn btn-primary">Save &amp; Hot-Reload AI Models</button>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <h2>2. Calendar Connection Wizard</h2>
            <span class="pill">none | ics | caldav | google</span>
          </div>
          <p class="muted">Pick a preset, test connectivity live, choose a discovered CalDAV calendar, and apply without restarting Docker.</p>

          <div class="preset-row" id="calendar-presets"></div>
          <p id="calendar-preset-note" class="muted small hidden"></p>

          <div class="field-row">
            <label for="input-CALENDAR_BACKEND">Calendar Backend</label>
            <select id="input-CALENDAR_BACKEND">
              <option value="none">Disabled (none)</option>
              <option value="ics">Read-Only .ics Feed (ics)</option>
              <option value="caldav">Two-Way CalDAV (caldav)</option>
              <option value="google">Google Calendar OAuth (google)</option>
            </select>
          </div>

          <div id="cal-panel-caldav" class="subpanel hidden">
            <div class="field-row">
              <label for="input-CALDAV_URL">CalDAV Server URL</label>
              <input id="input-CALDAV_URL" type="text" placeholder="https://caldav.icloud.com/">
            </div>
            <div class="field-row">
              <label for="input-CALDAV_USERNAME">Username / Email</label>
              <input id="input-CALDAV_USERNAME" type="text" autocomplete="username">
            </div>
            <div id="caldav-secret-fields"></div>
            <div class="field-row">
              <label for="caldav-picker">Discovered Calendar Picker</label>
              <select id="caldav-picker">
                <option value="">All calendars (auto)</option>
              </select>
            </div>
            <div class="field-row">
              <label for="input-CALDAV_CALENDAR_NAME">Selected Calendar Name / Slug</label>
              <input id="input-CALDAV_CALENDAR_NAME" type="text" placeholder="Leave empty for all VEVENT calendars">
            </div>
          </div>

          <div id="cal-panel-ics" class="subpanel hidden">
            <p class="muted small">Comma-separated HTTPS or <code>webcal://</code> URLs. Stored encrypted because feed URLs often contain private tokens.</p>
            <div id="ics-secret-fields"></div>
          </div>

          <div id="cal-panel-google" class="subpanel hidden">
            <div class="field-row">
              <label for="input-GOOGLE_CLIENT_ID">Google Client ID</label>
              <input id="input-GOOGLE_CLIENT_ID" type="text">
            </div>
            <div id="google-secret-fields"></div>
          </div>

          <div id="calendar-test-banner" class="banner hidden"></div>

          <div class="card-footer">
            <button id="test-calendar-btn" type="button" class="btn btn-secondary">Test Connection</button>
            <button id="save-calendar-btn" type="button" class="btn btn-primary">Save &amp; Hot-Reload Calendar</button>
          </div>
        </section>
      </div>

      <div class="grid-two">
        <section class="card">
          <div class="card-head">
            <h2>3. Email Dropbox (Read-Only IMAP)</h2>
            <span class="pill pill-safe">Zero SMTP</span>
          </div>
          <p class="muted">Forward emails into a dedicated folder. Kairos opens the mailbox strictly read-only and extracts cards with zero tools.</p>

          <div class="preset-row" id="imap-presets"></div>
          <p id="imap-preset-note" class="muted small hidden"></p>

          <div class="grid-fields">
            <div class="field-row">
              <label for="input-IMAP_HOST">IMAP Host</label>
              <input id="input-IMAP_HOST" type="text" placeholder="imap.fastmail.com">
            </div>
            <div class="field-row">
              <label for="input-IMAP_PORT">Port</label>
              <input id="input-IMAP_PORT" type="text" placeholder="993">
            </div>
          </div>
          <div class="checkbox-row">
            <input id="input-IMAP_TLS" type="checkbox" checked>
            <label for="input-IMAP_TLS">Use TLS (recommended; plaintext allowed only on local/LAN/Tailscale hosts)</label>
          </div>
          <div class="grid-fields">
            <div class="field-row">
              <label for="input-IMAP_USER">IMAP Username</label>
              <input id="input-IMAP_USER" type="text" autocomplete="username">
            </div>
            <div class="field-row">
              <label for="input-IMAP_MAILBOX">Mailbox Folder</label>
              <input id="input-IMAP_MAILBOX" type="text" placeholder="INBOX">
            </div>
          </div>
          <div id="imap-secret-fields"></div>
          <div class="grid-fields">
            <div class="field-row">
              <label for="input-IMAP_POLL_INTERVAL_SECONDS">Poll Interval (seconds, min 15)</label>
              <input id="input-IMAP_POLL_INTERVAL_SECONDS" type="text" placeholder="60">
            </div>
            <div class="field-row">
              <label for="input-IMAP_ALLOWED_SENDERS">Allowed Senders (optional CSV)</label>
              <input id="input-IMAP_ALLOWED_SENDERS" type="text" placeholder="you@domain.com,@trusted.org">
            </div>
          </div>

          <div id="imap-test-banner" class="banner hidden"></div>

          <div class="card-footer">
            <button id="test-imap-btn" type="button" class="btn btn-secondary">Test Read-Only Login</button>
            <button id="save-imap-btn" type="button" class="btn btn-primary">Save &amp; Hot-Reload Email Dropbox</button>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <h2>4. Desktop AI MCP, Channels &amp; Backups</h2>
            <span class="pill">Continuity</span>
          </div>
          <p class="muted">Point Claude Desktop, Cursor, or Antigravity at your local Kairos MCP server to share <code>vault/</code>, <code>USER.md</code>, reminders, and <code>action_ledger</code>.</p>

          <div class="field-row">
            <label for="mcp-local-token">Optional Client-Side Token Substitution (never sent to server)</label>
            <input id="mcp-local-token" type="password" autocomplete="off" placeholder="Paste MCP_AUTH_TOKEN to fill before copying">
          </div>
          <pre id="mcp-snippet-box" class="code-box"></pre>
          <p id="mcp-security-note" class="muted small"></p>
          <div class="inline-actions">
            <button id="copy-mcp-btn" type="button" class="btn btn-primary">Copy MCP Config JSON</button>
            <span id="copy-mcp-msg" class="inline-msg"></span>
          </div>

          <div class="divider"></div>

          <h3>Channels, Daily Loop &amp; Encrypted Backup Scope</h3>
          <div id="channels-list" class="status-list"></div>
          <div class="divider"></div>
          <div class="field-row">
            <label for="input-EVENING_CHECKIN_TIME">Evening Check-In Push Time (24h HH:MM or <code>off</code>)</label>
            <div class="inline-form">
              <input id="input-EVENING_CHECKIN_TIME" type="text" placeholder="21:00">
              <button id="save-checkin-time-btn" type="button" class="btn btn-secondary">Save Time</button>
            </div>
          </div>
          <div id="checkin-time-banner" class="banner hidden"></div>
          <div id="backup-card" class="backup-box"></div>
        </section>
      </div>
      </div>
    </section>
  </main>
</body>
</html>
`;

export const CONTROL_PANEL_CSS = `:root {
  color-scheme: light dark;
  --bg: #f4f6f9;
  --surface: #ffffff;
  --surface-alt: #f8fafc;
  --border: #d7dee8;
  --text: #172030;
  --muted: #556479;
  --primary: #0f5fdc;
  --primary-hover: #0c4db3;
  --ok-bg: #e7f6ec;
  --ok-fg: #146c38;
  --ok-bd: #9fd8b5;
  --warn-bg: #fff6e5;
  --warn-fg: #8c5200;
  --warn-bd: #f3ce85;
  --err-bg: #fdecec;
  --err-fg: #9b1c1c;
  --err-bd: #f2b4b4;
  --code-bg: #101723;
  --code-fg: #e5eefc;
  --radius: 12px;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0c1118;
    --surface: #141c26;
    --surface-alt: #1a2432;
    --border: #2a374a;
    --text: #eaf0f7;
    --muted: #9aaaba;
    --primary: #3b82f6;
    --primary-hover: #2563eb;
    --ok-bg: #0e2e1d;
    --ok-fg: #7ce3a1;
    --ok-bd: #1f5f3b;
    --warn-bg: #332508;
    --warn-fg: #f8d27d;
    --warn-bd: #6b4c0c;
    --err-bg: #361316;
    --err-fg: #fca5a5;
    --err-bd: #7f1d1d;
    --code-bg: #090d13;
    --code-fg: #dce7fa;
  }
}

* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.45;
}
.hidden { display: none !important; }
.shell { max-width: 1280px; margin: 0 auto; padding: 20px; }
.topbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 18px;
}
.brand { display: flex; align-items: center; gap: 12px; }
.brand-mark {
  width: 40px;
  height: 40px;
  border-radius: 10px;
  background: var(--primary);
  color: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-weight: 800;
  font-size: 20px;
}
.brand h1 { margin: 0; font-size: 20px; }
.subtitle { margin: 2px 0 0; color: var(--muted); font-size: 13px; }
.topbar-actions { display: flex; gap: 8px; }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 18px;
  margin-bottom: 16px;
}
.narrow { max-width: 520px; margin: 48px auto; }
.card h2 { margin: 0 0 8px; font-size: 16px; }
.card h3 { margin: 14px 0 8px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
.card-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 6px; }
.card-head h2 { margin: 0; }
.grid-two { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
@media (max-width: 960px) { .grid-two { grid-template-columns: 1fr; } }
.overview-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; }
.stat-tile {
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: 9px;
  padding: 10px 12px;
}
.stat-label { font-size: 11px; text-transform: uppercase; color: var(--muted); letter-spacing: 0.04em; }
.stat-value { font-size: 13px; font-weight: 600; margin-top: 4px; word-break: break-word; }
.pill {
  font-size: 11px;
  font-weight: 600;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  color: var(--muted);
  white-space: nowrap;
}
.pill-safe { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-bd); }
.pill-warn { background: var(--warn-bg); color: var(--warn-fg); border-color: var(--warn-bd); }
.pill-ui { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-bd); }
.muted { color: var(--muted); font-size: 13px; margin: 0 0 12px; }
.small { font-size: 12px; }
.stack { display: flex; flex-direction: column; gap: 10px; }
.field-row { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
.field-row label { font-size: 12px; font-weight: 600; color: var(--muted); display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.grid-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 600px) { .grid-fields { grid-template-columns: 1fr; } }
.checkbox-row { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; font-size: 13px; }
input[type="text"], input[type="password"], select, textarea {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 13px;
  font-family: inherit;
}
input:focus, select:focus, textarea:focus { outline: 2px solid var(--primary); outline-offset: 1px; }
.tabbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 16px;
}
.tab-btn {
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 7px 14px;
  background: var(--surface);
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tab-btn:hover { border-color: var(--primary); }
.tab-active {
  background: var(--primary);
  color: #fff;
  border-color: var(--primary);
}
.chat-messages {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 460px;
  overflow-y: auto;
  padding: 8px 0;
  margin-bottom: 8px;
}
.chat-bubble {
  border-radius: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  max-width: 92%;
}
.chat-user { align-self: flex-end; border-color: var(--primary); }
.chat-model { align-self: flex-start; }
.chat-role {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
  margin-bottom: 4px;
  font-weight: 700;
}
.chat-text { white-space: pre-wrap; font-size: 13px; word-break: break-word; }
.receipt-box {
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--border);
}
.receipt-title { font-size: 11px; font-weight: 700; color: var(--ok-fg); margin-bottom: 2px; }
.receipt-item { font-size: 12px; color: var(--ok-fg); }
.drop-area {
  border: 2px dashed var(--border);
  border-radius: 10px;
  padding: 14px;
  background: var(--surface-alt);
}
.drop-area.drag-over { border-color: var(--primary); }
.pending-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px;
  background: var(--surface-alt);
}
.pending-resolved { opacity: 0.8; }
.card-pre {
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  margin: 8px 0;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
}
.ledger-row {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 9px 10px;
  background: var(--surface-alt);
}
.secret-input-row { display: flex; gap: 6px; align-items: center; }
.secret-input-row input { flex: 1; }
.preset-row, .chip-row { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
.inline-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
.inline-form { display: flex; gap: 8px; margin: 10px 0; }
.inline-form input { flex: 1; }
.btn {
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 7px 12px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn-primary { background: var(--primary); color: #fff; }
.btn-primary:hover:not(:disabled) { background: var(--primary-hover); }
.btn-secondary { background: var(--surface-alt); color: var(--text); border-color: var(--border); }
.btn-secondary:hover:not(:disabled) { border-color: var(--primary); }
.btn-xs { padding: 4px 8px; font-size: 12px; border-radius: 6px; }
.btn-danger-ghost { background: transparent; color: var(--err-fg); border-color: var(--err-bd); }
.btn-active { border-color: var(--primary); box-shadow: 0 0 0 1px var(--primary); }
.chain-list { display: flex; flex-direction: column; gap: 8px; margin: 8px 0; }
.chain-item {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
}
.chain-rank { font-weight: 700; font-size: 12px; color: var(--muted); min-width: 24px; }
.chain-model { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; flex: 1; min-width: 140px; word-break: break-all; }
.chain-item select { width: auto; padding: 4px 6px; font-size: 12px; }
.card-footer { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border); }
.inline-msg { font-size: 12px; color: var(--muted); }
.banner {
  border-radius: 8px;
  padding: 9px 12px;
  font-size: 13px;
  margin: 10px 0;
  border: 1px solid var(--border);
  background: var(--surface-alt);
}
.banner-ok { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-bd); }
.banner-warn { background: var(--warn-bg); color: var(--warn-fg); border-color: var(--warn-bd); }
.banner-err { background: var(--err-bg); color: var(--err-fg); border-color: var(--err-bd); }
.eval-box {
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin: 10px 0;
  font-size: 12px;
}
.eval-row { display: flex; justify-content: space-between; gap: 8px; padding: 3px 0; border-top: 1px solid var(--border); }
.code-box {
  background: var(--code-bg);
  color: var(--code-fg);
  border-radius: 8px;
  padding: 12px;
  overflow-x: auto;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  margin: 8px 0;
}
.subpanel { margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--border); }
.divider { height: 1px; background: var(--border); margin: 14px 0; }
.status-list { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; }
.status-row {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 13px;
}
.backup-box {
  border-radius: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  font-size: 13px;
}
.checkin-date-input {
  width: auto;
  padding: 4px 8px;
  font-size: 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-alt);
  color: var(--text);
}
.checkin-item {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--surface-alt);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.checkin-item-done {
  border-color: var(--ok-bd);
  background: var(--ok-bg);
}
.checkin-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.checkin-check-label {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  cursor: pointer;
  font-size: 14px;
  font-weight: 600;
  flex: 1;
  min-width: 180px;
}
.checkin-check-label input[type="checkbox"] {
  width: 17px;
  height: 17px;
  margin-top: 2px;
  accent-color: var(--primary);
}
.checkin-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  align-items: center;
}
.checkin-reasons {
  font-size: 12px;
  color: var(--muted);
}
.checkin-comment {
  font-size: 12px;
}
.checkin-why {
  font-size: 12px;
  font-style: italic;
  color: var(--muted);
}
.checkin-sprint-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--muted);
}
.pbar {
  display: inline-flex;
  gap: 2px;
  vertical-align: middle;
}
.pbar-seg {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  background: var(--border);
}
.pbar-seg-fill {
  background: var(--primary);
}
.pulse-active {
  border-color: var(--primary);
  box-shadow: 0 0 0 1px var(--primary);
}
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
`;

export const CONTROL_PANEL_JS = `(function () {
  'use strict';

  var csrfToken = '';
  var appState = null;
  var chainEntries = [];
  var secretActions = {};

  var SECRET_GROUPS = {
    llm: [
      { key: 'GEMINI_API_KEY', label: 'Gemini API Key' },
      { key: 'OPENAI_API_KEY', label: 'OpenAI / OpenRouter API Key' },
      { key: 'OLLAMA_API_KEY', label: 'Ollama API Key (optional)' },
      { key: 'BRAVE_SEARCH_API_KEY', label: 'Brave Search API Key (optional)' }
    ],
    caldav: [
      { key: 'CALDAV_PASSWORD', label: 'CalDAV Password / App Password' }
    ],
    ics: [
      { key: 'ICS_URLS', label: 'Private .ics Feed URLs (CSV)' }
    ],
    google: [
      { key: 'GOOGLE_CLIENT_SECRET', label: 'Google Client Secret' },
      { key: 'GOOGLE_REFRESH_TOKEN', label: 'Google Refresh Token' }
    ],
    imap: [
      { key: 'IMAP_PASSWORD', label: 'IMAP Password / App Password' }
    ]
  };

  function byId(id) { return document.getElementById(id); }

  function clearEl(el) {
    while (el && el.firstChild) el.removeChild(el.firstChild);
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function setBanner(id, message, kind) {
    var node = byId(id);
    if (!node) return;
    if (!message) {
      node.className = 'banner hidden';
      node.textContent = '';
      return;
    }
    var cls = 'banner';
    if (kind === 'ok') cls += ' banner-ok';
    else if (kind === 'warn') cls += ' banner-warn';
    else if (kind === 'err') cls += ' banner-err';
    node.className = cls;
    node.textContent = message;
  }

  function apiFetch(url, options) {
    var opts = options || {};
    var headers = Object.assign({}, opts.headers || {});
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (opts.method && opts.method !== 'GET' && opts.method !== 'HEAD' && csrfToken) {
      headers['X-Kairos-Csrf'] = csrfToken;
    }
    return fetch(url, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin'
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data };
      });
    });
  }

  function parseChainString(raw) {
    if (!raw || !raw.trim()) return [];
    return raw.split(',').map(function (part) {
      var trimmed = part.trim();
      if (!trimmed) return null;
      var profile = null;
      var m = /^(.*)@(core|full)$/i.exec(trimmed);
      var base = trimmed;
      if (m) {
        base = m[1].trim();
        profile = m[2].toLowerCase();
      }
      var isOllama = base.toLowerCase().indexOf('ollama:') === 0;
      if (!base) return null;
      return {
        model: base,
        profile: profile || (isOllama ? 'core' : 'full')
      };
    }).filter(Boolean);
  }

  function serializeChain() {
    return chainEntries.map(function (entry) {
      return entry.model + '@' + entry.profile;
    }).join(',');
  }

  function renderChainList() {
    var list = byId('llm-chain-list');
    clearEl(list);
    if (chainEntries.length === 0) {
      list.appendChild(el('p', 'muted small', 'No models configured in LLM_CHAIN yet. Add a preset or custom model below.'));
      return;
    }
    chainEntries.forEach(function (entry, idx) {
      var row = el('div', 'chain-item');
      row.appendChild(el('span', 'chain-rank', '#' + (idx + 1)));
      row.appendChild(el('span', 'chain-model', entry.model));

      var sel = document.createElement('select');
      ['full', 'core'].forEach(function (p) {
        var opt = document.createElement('option');
        opt.value = p;
        opt.textContent = p;
        if (entry.profile === p) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener('change', function () {
        entry.profile = sel.value;
      });
      row.appendChild(sel);

      var upBtn = el('button', 'btn btn-secondary btn-xs', 'Up');
      upBtn.type = 'button';
      upBtn.disabled = idx === 0;
      upBtn.addEventListener('click', function () {
        var tmp = chainEntries[idx - 1];
        chainEntries[idx - 1] = chainEntries[idx];
        chainEntries[idx] = tmp;
        renderChainList();
      });
      row.appendChild(upBtn);

      var downBtn = el('button', 'btn btn-secondary btn-xs', 'Down');
      downBtn.type = 'button';
      downBtn.disabled = idx === chainEntries.length - 1;
      downBtn.addEventListener('click', function () {
        var tmp = chainEntries[idx + 1];
        chainEntries[idx + 1] = chainEntries[idx];
        chainEntries[idx] = tmp;
        renderChainList();
      });
      row.appendChild(downBtn);

      var benchBtn = el('button', 'btn btn-secondary btn-xs', 'Benchmark Model');
      benchBtn.type = 'button';
      benchBtn.addEventListener('click', function () {
        runModelBenchmark(entry.model + '@' + entry.profile, benchBtn);
      });
      row.appendChild(benchBtn);

      var rmBtn = el('button', 'btn btn-danger-ghost btn-xs', 'Remove');
      rmBtn.type = 'button';
      rmBtn.addEventListener('click', function () {
        chainEntries.splice(idx, 1);
        renderChainList();
      });
      row.appendChild(rmBtn);

      list.appendChild(row);
    });
  }

  function renderSecretGroup(containerId, fields, settings) {
    var box = byId(containerId);
    clearEl(box);
    fields.forEach(function (f) {
      var info = (settings && settings[f.key]) || { configured: false, source: 'none', hint: null };
      var row = el('div', 'field-row');
      var label = el('label', '', f.label + ' ');
      label.setAttribute('for', 'secret-' + f.key);

      var srcPill = el(
        'span',
        info.source === 'ui' ? 'pill pill-ui' : 'pill',
        info.source === 'ui' ? 'ui (encrypted)' : info.source === 'env' ? '.env' : 'not set'
      );
      label.appendChild(srcPill);
      if (info.configured && info.hint) {
        label.appendChild(el('span', 'pill', info.hint));
      }
      row.appendChild(label);

      var inputRow = el('div', 'secret-input-row');
      var input = document.createElement('input');
      input.type = 'password';
      input.id = 'secret-' + f.key;
      input.autocomplete = 'new-password';
      input.placeholder = info.configured ? 'Configured (enter new value to replace)' : 'Not configured';
      input.addEventListener('input', function () {
        if (input.value.length > 0) {
          delete secretActions[f.key];
          actionBadge.textContent = '';
          actionBadge.className = 'inline-msg hidden';
        }
      });
      inputRow.appendChild(input);

      var clearBtn = el('button', 'btn btn-secondary btn-xs', 'Clear');
      clearBtn.type = 'button';
      clearBtn.addEventListener('click', function () {
        input.value = '';
        secretActions[f.key] = 'clear';
        actionBadge.textContent = 'Will clear on save';
        actionBadge.className = 'inline-msg';
      });
      inputRow.appendChild(clearBtn);

      var resetBtn = el('button', 'btn btn-secondary btn-xs', 'Reset to .env');
      resetBtn.type = 'button';
      resetBtn.addEventListener('click', function () {
        input.value = '';
        secretActions[f.key] = 'reset';
        actionBadge.textContent = 'Will revert to .env on save';
        actionBadge.className = 'inline-msg';
      });
      inputRow.appendChild(resetBtn);

      row.appendChild(inputRow);
      var actionBadge = el('span', 'inline-msg hidden', '');
      row.appendChild(actionBadge);
      box.appendChild(row);
    });
  }

  function collectSecretPatch(fields) {
    var patch = {};
    fields.forEach(function (f) {
      var input = byId('secret-' + f.key);
      if (input && input.value.trim().length > 0) {
        patch[f.key] = input.value.trim();
      } else if (secretActions[f.key] === 'clear') {
        patch[f.key] = '';
      } else if (secretActions[f.key] === 'reset') {
        patch[f.key] = null;
      }
    });
    return patch;
  }

  function resetSecretDrafts(fields) {
    fields.forEach(function (f) {
      var input = byId('secret-' + f.key);
      if (input) input.value = '';
      delete secretActions[f.key];
    });
  }

  function buildLlmDraft() {
    var patch = {
      LLM_CHAIN: serializeChain(),
      OPENAI_BASE_URL: byId('input-OPENAI_BASE_URL').value.trim(),
      OLLAMA_BASE_URL: byId('input-OLLAMA_BASE_URL').value.trim()
    };
    return Object.assign(patch, collectSecretPatch(SECRET_GROUPS.llm));
  }

  function buildCalendarDraft() {
    var backend = byId('input-CALENDAR_BACKEND').value;
    var patch = { CALENDAR_BACKEND: backend };
    if (backend === 'caldav') {
      patch.CALDAV_URL = byId('input-CALDAV_URL').value.trim();
      patch.CALDAV_USERNAME = byId('input-CALDAV_USERNAME').value.trim();
      patch.CALDAV_CALENDAR_NAME = byId('input-CALDAV_CALENDAR_NAME').value.trim();
      Object.assign(patch, collectSecretPatch(SECRET_GROUPS.caldav));
    } else if (backend === 'ics') {
      Object.assign(patch, collectSecretPatch(SECRET_GROUPS.ics));
    } else if (backend === 'google') {
      patch.GOOGLE_CLIENT_ID = byId('input-GOOGLE_CLIENT_ID').value.trim();
      Object.assign(patch, collectSecretPatch(SECRET_GROUPS.google));
    }
    return patch;
  }

  function buildImapDraft() {
    var patch = {
      IMAP_HOST: byId('input-IMAP_HOST').value.trim(),
      IMAP_PORT: byId('input-IMAP_PORT').value.trim(),
      IMAP_TLS: byId('input-IMAP_TLS').checked ? 'true' : 'false',
      IMAP_USER: byId('input-IMAP_USER').value.trim(),
      IMAP_MAILBOX: byId('input-IMAP_MAILBOX').value.trim(),
      IMAP_POLL_INTERVAL_SECONDS: byId('input-IMAP_POLL_INTERVAL_SECONDS').value.trim(),
      IMAP_ALLOWED_SENDERS: byId('input-IMAP_ALLOWED_SENDERS').value.trim()
    };
    return Object.assign(patch, collectSecretPatch(SECRET_GROUPS.imap));
  }

  function toggleCalendarSubpanels() {
    var backend = byId('input-CALENDAR_BACKEND').value;
    byId('cal-panel-caldav').classList.toggle('hidden', backend !== 'caldav');
    byId('cal-panel-ics').classList.toggle('hidden', backend !== 'ics');
    byId('cal-panel-google').classList.toggle('hidden', backend !== 'google');
  }

  function renderMcpSnippet() {
    var customTok = byId('mcp-local-token').value.trim();
    var tokenValue = customTok || '<YOUR_MCP_AUTH_TOKEN>';
    var configObj = {
      mcpServers: {
        kairos: {
          url: window.location.origin + '/mcp',
          headers: {
            Authorization: 'Bearer ' + tokenValue
          }
        }
      }
    };
    byId('mcp-snippet-box').textContent = JSON.stringify(configObj, null, 2);
  }

  function renderOverview(data) {
    var rt = data.runtime;
    var snap = data.settingsSnapshot;
    var grid = byId('overview-grid');
    clearEl(grid);

    var tiles = [
      { label: 'Active Models', value: rt.modelChainLabel },
      { label: 'Calendar', value: rt.calendarStatusLine },
      { label: 'Email Dropbox', value: rt.imapStatusLine },
      { label: 'Verified Actions (7d)', value: String(rt.telemetry.verifiedActions7d) },
      { label: 'Active Useful Days (14d)', value: rt.telemetry.activeUsefulDays14d + '/14' },
      { label: 'Settings Store', value: snap.writable ? 'Writable (' + snap.keySource + ')' : 'Read-Only' }
    ];
    tiles.forEach(function (t) {
      var tile = el('div', 'stat-tile');
      tile.appendChild(el('div', 'stat-label', t.label));
      tile.appendChild(el('div', 'stat-value', t.value));
      grid.appendChild(tile);
    });

    if (!snap.writable) {
      setBanner('readonly-banner', 'Read-only runtime settings: ' + (snap.reason || 'Configure KAIROS_MASTER_KEY (>= 32 chars) or MCP_AUTH_TOKEN (>= 32 chars).'), 'warn');
    } else {
      setBanner('readonly-banner', '', '');
    }

    if (snap.corruptedKeys && snap.corruptedKeys.length > 0) {
      setBanner('corrupted-banner', 'Undecryptable or invalid runtime setting override(s) skipped: ' + snap.corruptedKeys.join(', '), 'warn');
    } else {
      setBanner('corrupted-banner', '', '');
    }

    var saveDisabled = !snap.writable;
    byId('save-llm-btn').disabled = saveDisabled;
    byId('save-calendar-btn').disabled = saveDisabled;
    byId('save-imap-btn').disabled = saveDisabled;
    if (byId('save-checkin-time-btn')) byId('save-checkin-time-btn').disabled = saveDisabled;

    var chList = byId('channels-list');
    clearEl(chList);
    (rt.channels || []).forEach(function (ch) {
      var row = el('div', 'status-row');
      row.appendChild(el('strong', '', ch.id));
      row.appendChild(el('span', ch.enabled ? '' : 'muted', ch.detail));
      chList.appendChild(row);
    });

    var bCard = byId('backup-card');
    clearEl(bCard);
    var scope = rt.backup.targetScope || 'unknown';
    var badgeCls = scope === 'offsite' ? 'pill pill-safe' : 'pill pill-warn';
    var head = el('div', 'inline-actions');
    head.appendChild(el('strong', '', 'Backup Status'));
    head.appendChild(el('span', badgeCls, scope === 'local' ? 'local-only' : scope));
    bCard.appendChild(head);
    bCard.appendChild(el('div', 'small', rt.backupLine));
  }

  function renderPresets(presets) {
    var llmBox = byId('llm-presets');
    clearEl(llmBox);
    (presets.models || []).forEach(function (p) {
      var btn = el('button', 'btn btn-secondary btn-xs', '+ ' + p.label);
      btn.type = 'button';
      btn.addEventListener('click', function () {
        if (!chainEntries.some(function (e) { return e.model === p.model && e.profile === p.profile; })) {
          chainEntries.push({ model: p.model, profile: p.profile });
          renderChainList();
        }
        if (p.openaiBaseUrl) {
          byId('input-OPENAI_BASE_URL').value = p.openaiBaseUrl;
        }
      });
      llmBox.appendChild(btn);
    });

    var calBox = byId('calendar-presets');
    clearEl(calBox);
    (presets.calendar || []).forEach(function (p) {
      var btn = el('button', 'btn btn-secondary btn-xs', p.label);
      btn.type = 'button';
      btn.addEventListener('click', function () {
        byId('input-CALENDAR_BACKEND').value = p.backend;
        if (p.caldavUrl !== undefined) byId('input-CALDAV_URL').value = p.caldavUrl;
        toggleCalendarSubpanels();
        var noteEl = byId('calendar-preset-note');
        if (p.note) {
          noteEl.textContent = p.note;
          noteEl.className = 'muted small';
        } else {
          noteEl.className = 'muted small hidden';
        }
      });
      calBox.appendChild(btn);
    });

    var imapBox = byId('imap-presets');
    clearEl(imapBox);
    (presets.imap || []).forEach(function (p) {
      var btn = el('button', 'btn btn-secondary btn-xs', p.label);
      btn.type = 'button';
      btn.addEventListener('click', function () {
        byId('input-IMAP_HOST').value = p.host || '';
        byId('input-IMAP_PORT').value = p.port || '';
        byId('input-IMAP_TLS').checked = p.tls !== false;
        byId('input-IMAP_MAILBOX').value = p.mailbox || 'INBOX';
        var noteEl = byId('imap-preset-note');
        if (p.note) {
          noteEl.textContent = p.note;
          noteEl.className = 'muted small';
        } else {
          noteEl.className = 'muted small hidden';
        }
      });
      imapBox.appendChild(btn);
    });
  }

  function applyStateToForms(data) {
    appState = data;
    secretActions = {};
    var s = data.settingsSnapshot.settings || {};

    var rawChain = (s.LLM_CHAIN && s.LLM_CHAIN.value) || '';
    if (rawChain.trim()) {
      chainEntries = parseChainString(rawChain);
    } else if (data.runtime && Array.isArray(data.runtime.configuredLlmChainIds)) {
      chainEntries = parseChainString(data.runtime.configuredLlmChainIds.join(','));
    } else {
      chainEntries = [];
    }
    renderChainList();

    byId('input-OPENAI_BASE_URL').value = (s.OPENAI_BASE_URL && s.OPENAI_BASE_URL.value) || '';
    byId('input-OLLAMA_BASE_URL').value = (s.OLLAMA_BASE_URL && s.OLLAMA_BASE_URL.value) || '';
    byId('input-CALENDAR_BACKEND').value = (s.CALENDAR_BACKEND && s.CALENDAR_BACKEND.value) || 'none';
    byId('input-CALDAV_URL').value = (s.CALDAV_URL && s.CALDAV_URL.value) || '';
    byId('input-CALDAV_USERNAME').value = (s.CALDAV_USERNAME && s.CALDAV_USERNAME.value) || '';
    byId('input-CALDAV_CALENDAR_NAME').value = (s.CALDAV_CALENDAR_NAME && s.CALDAV_CALENDAR_NAME.value) || '';
    byId('input-GOOGLE_CLIENT_ID').value = (s.GOOGLE_CLIENT_ID && s.GOOGLE_CLIENT_ID.value) || '';
    byId('input-IMAP_HOST').value = (s.IMAP_HOST && s.IMAP_HOST.value) || '';
    byId('input-IMAP_PORT').value = (s.IMAP_PORT && s.IMAP_PORT.value) || '';
    byId('input-IMAP_TLS').checked = ((s.IMAP_TLS && s.IMAP_TLS.value) || 'true').toLowerCase() !== 'false';
    byId('input-IMAP_USER').value = (s.IMAP_USER && s.IMAP_USER.value) || '';
    byId('input-IMAP_MAILBOX').value = (s.IMAP_MAILBOX && s.IMAP_MAILBOX.value) || 'INBOX';
    byId('input-IMAP_POLL_INTERVAL_SECONDS').value = (s.IMAP_POLL_INTERVAL_SECONDS && s.IMAP_POLL_INTERVAL_SECONDS.value) || '60';
    byId('input-IMAP_ALLOWED_SENDERS').value = (s.IMAP_ALLOWED_SENDERS && s.IMAP_ALLOWED_SENDERS.value) || '';
    if (byId('input-EVENING_CHECKIN_TIME')) {
      byId('input-EVENING_CHECKIN_TIME').value = (s.EVENING_CHECKIN_TIME && s.EVENING_CHECKIN_TIME.value) || '21:00';
    }

    renderSecretGroup('llm-secret-fields', SECRET_GROUPS.llm, s);
    renderSecretGroup('caldav-secret-fields', SECRET_GROUPS.caldav, s);
    renderSecretGroup('ics-secret-fields', SECRET_GROUPS.ics, s);
    renderSecretGroup('google-secret-fields', SECRET_GROUPS.google, s);
    renderSecretGroup('imap-secret-fields', SECRET_GROUPS.imap, s);

    toggleCalendarSubpanels();
    renderOverview(data);
    renderPresets(data.presets || {});
    byId('mcp-security-note').textContent = (data.runtime && data.runtime.mcpSecurityNote) || '';
    renderMcpSnippet();
  }

  function notifyAuthState(authenticated) {
    var detail = {
      authenticated: Boolean(authenticated),
      csrfToken: authenticated ? csrfToken : ''
    };
    window.__KAIROS_AUTH__ = detail;
    window.dispatchEvent(new CustomEvent('kairos:auth', { detail: detail }));
  }

  function loadState() {
    return apiFetch('/api/control/state').then(function (res) {
      if (res.status === 401) {
        notifyAuthState(false);
        showView('login');
        return;
      }
      if (!res.ok) {
        showView('app');
        setBanner('global-banner', (res.data && res.data.error) || 'Failed loading state.', 'err');
        return;
      }
      applyStateToForms(res.data);
      showView('app');
    });
  }

  function showView(view) {
    byId('disabled-section').classList.toggle('hidden', view !== 'disabled');
    byId('login-section').classList.toggle('hidden', view !== 'login');
    byId('app-section').classList.toggle('hidden', view !== 'app');
    byId('topbar-actions').classList.toggle('hidden', view !== 'app');
  }

  function savePatch(patch, resetGroup, bannerId, okMsg) {
    return apiFetch('/api/control/settings', {
      method: 'POST',
      body: { patch: patch }
    }).then(function (res) {
      if (res.status === 401) {
        showView('login');
        return;
      }
      if (!res.ok) {
        setBanner(bannerId, (res.data && res.data.error) || 'Failed saving settings.', 'err');
        return;
      }
      resetSecretDrafts(resetGroup);
      setBanner(bannerId, okMsg, 'ok');
      return loadState();
    });
  }

  function runModelBenchmark(target, btn) {
    var box = byId('eval-result-box');
    box.className = 'eval-box';
    clearEl(box);
    box.appendChild(el('div', 'muted', 'Running 5-check sandbox benchmark for ' + target + '...'));
    btn.disabled = true;
    apiFetch('/api/control/eval/model', {
      method: 'POST',
      body: { target: target, draft: buildLlmDraft() }
    }).then(function (res) {
      btn.disabled = false;
      clearEl(box);
      if (res.status === 401) {
        showView('login');
        return;
      }
      if (!res.ok || !res.data || !res.data.summary) {
        box.appendChild(el('div', '', (res.data && res.data.error) || 'Benchmark failed.'));
        return;
      }
      var sum = res.data.summary;
      var tierCls = sum.tier === 'READY' ? 'pill pill-safe' : sum.tier === 'USABLE AS FALLBACK' ? 'pill pill-warn' : 'pill';
      var head = el('div', 'inline-actions');
      head.appendChild(el('strong', '', sum.targetLabel + ' — ' + sum.passed + '/' + sum.total));
      head.appendChild(el('span', tierCls, sum.tier));
      box.appendChild(head);
      (sum.results || []).forEach(function (r) {
        var row = el('div', 'eval-row');
        row.appendChild(el('span', '', (r.passed ? 'PASS ' : 'FAIL ') + r.name));
        row.appendChild(el('span', 'muted', r.detail));
        box.appendChild(row);
      });
    });
  }

  byId('login-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var token = byId('login-token').value;
    apiFetch('/api/control/login', {
      method: 'POST',
      body: { token: token }
    }).then(function (res) {
      byId('login-token').value = '';
      if (!res.ok) {
        setBanner('login-banner', (res.data && res.data.error) || 'Login failed.', 'err');
        return;
      }
      csrfToken = res.data.csrfToken || '';
      setBanner('login-banner', '', '');
      notifyAuthState(true);
      loadState();
    });
  });

  byId('logout-btn').addEventListener('click', function () {
    apiFetch('/api/control/logout', { method: 'POST', body: {} }).then(function () {
      csrfToken = '';
      secretActions = {};
      byId('mcp-local-token').value = '';
      byId('mcp-snippet-box').textContent = '';
      notifyAuthState(false);
      showView('login');
    });
  });

  byId('refresh-btn').addEventListener('click', function () {
    setBanner('global-banner', '', '');
    window.dispatchEvent(new CustomEvent('kairos:refresh'));
    loadState();
  });

  function addCustomModelFromInput() {
    var input = byId('custom-model-input');
    var parsed = parseChainString(input.value);
    if (parsed.length === 0) return;
    parsed.forEach(function (p) { chainEntries.push(p); });
    input.value = '';
    renderChainList();
  }

  byId('add-model-btn').addEventListener('click', addCustomModelFromInput);
  byId('custom-model-input').addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      addCustomModelFromInput();
    }
  });

  byId('discover-ollama-btn').addEventListener('click', function () {
    var chips = byId('ollama-chips');
    chips.className = 'chip-row';
    clearEl(chips);
    chips.appendChild(el('span', 'muted small', 'Querying local Ollama...'));
    apiFetch('/api/control/discover/ollama', {
      method: 'POST',
      body: { draft: buildLlmDraft() }
    }).then(function (res) {
      clearEl(chips);
      if (res.status === 401) {
        showView('login');
        return;
      }
      if (!res.ok || !res.data || !res.data.ok) {
        chips.appendChild(el('span', 'muted small', (res.data && res.data.error) || (res.data && res.data.detail) || 'Ollama discovery failed.'));
        return;
      }
      var models = res.data.models || [];
      if (models.length === 0) {
        chips.appendChild(el('span', 'muted small', 'No installed Ollama models returned.'));
        return;
      }
      models.forEach(function (id) {
        var btn = el('button', 'btn btn-secondary btn-xs', '+ ollama:' + id + '@core');
        btn.type = 'button';
        btn.addEventListener('click', function () {
          chainEntries.push({ model: 'ollama:' + id, profile: 'core' });
          renderChainList();
        });
        chips.appendChild(btn);
      });
    });
  });

  byId('save-llm-btn').addEventListener('click', function () {
    savePatch(buildLlmDraft(), SECRET_GROUPS.llm, 'global-banner', 'AI models saved and hot-reloaded.');
  });

  byId('input-CALENDAR_BACKEND').addEventListener('change', toggleCalendarSubpanels);

  byId('caldav-picker').addEventListener('change', function () {
    byId('input-CALDAV_CALENDAR_NAME').value = byId('caldav-picker').value;
  });

  byId('test-calendar-btn').addEventListener('click', function () {
    setBanner('calendar-test-banner', 'Testing calendar connection...', '');
    apiFetch('/api/control/test/calendar', {
      method: 'POST',
      body: { draft: buildCalendarDraft() }
    }).then(function (res) {
      if (res.status === 401) {
        showView('login');
        return;
      }
      if (!res.ok) {
        setBanner('calendar-test-banner', (res.data && res.data.error) || 'Calendar test failed.', 'err');
        return;
      }
      var d = res.data;
      setBanner('calendar-test-banner', d.detail || (d.ok ? 'Connected.' : 'Failed.'), d.ok ? 'ok' : 'err');
      if (Array.isArray(d.calendars)) {
        var picker = byId('caldav-picker');
        var currentSelected = (byId('input-CALDAV_CALENDAR_NAME').value || '').trim().toLowerCase();
        clearEl(picker);
        picker.appendChild(el('option', '', 'All calendars (auto)'));
        picker.firstChild.value = '';
        d.calendars.forEach(function (c) {
          var opt = document.createElement('option');
          opt.value = c.slug || c.displayName || '';
          opt.textContent = c.displayName + (c.slug && c.slug !== c.displayName ? ' (' + c.slug + ')' : '');
          var matchesCurrent = currentSelected && (
            (c.slug && c.slug.toLowerCase() === currentSelected) ||
            (c.displayName && c.displayName.toLowerCase() === currentSelected)
          );
          if (matchesCurrent || (c.selected && d.calendars.length === 1)) {
            opt.selected = true;
          }
          picker.appendChild(opt);
        });
      }
    });
  });

  byId('save-calendar-btn').addEventListener('click', function () {
    var allCalSecrets = [].concat(SECRET_GROUPS.caldav, SECRET_GROUPS.ics, SECRET_GROUPS.google);
    savePatch(buildCalendarDraft(), allCalSecrets, 'calendar-test-banner', 'Calendar saved and hot-reloaded.');
  });

  byId('test-imap-btn').addEventListener('click', function () {
    setBanner('imap-test-banner', 'Testing read-only IMAP login...', '');
    apiFetch('/api/control/test/imap', {
      method: 'POST',
      body: { draft: buildImapDraft() }
    }).then(function (res) {
      if (res.status === 401) {
        showView('login');
        return;
      }
      if (!res.ok) {
        setBanner('imap-test-banner', (res.data && res.data.error) || 'IMAP test failed.', 'err');
        return;
      }
      setBanner('imap-test-banner', res.data.detail || (res.data.ok ? 'Connected.' : 'Failed.'), res.data.ok ? 'ok' : 'err');
    });
  });

  byId('save-imap-btn').addEventListener('click', function () {
    savePatch(buildImapDraft(), SECRET_GROUPS.imap, 'imap-test-banner', 'Email dropbox saved and hot-reloaded.');
  });

  if (byId('save-checkin-time-btn')) {
    byId('save-checkin-time-btn').addEventListener('click', function () {
      var val = byId('input-EVENING_CHECKIN_TIME').value.trim();
      savePatch(
        { EVENING_CHECKIN_TIME: val || '21:00' },
        [],
        'checkin-time-banner',
        'Evening check-in time saved and hot-reloaded.'
      );
    });
  }

  byId('mcp-local-token').addEventListener('input', renderMcpSnippet);

  byId('copy-mcp-btn').addEventListener('click', function () {
    var text = byId('mcp-snippet-box').textContent || '';
    var msg = byId('copy-mcp-msg');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        msg.textContent = 'Copied to clipboard.';
      }).catch(function () {
        fallbackCopy(text, msg);
      });
    } else {
      fallbackCopy(text, msg);
    }
  });

  function fallbackCopy(text, msg) {
    var ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      msg.textContent = 'Copied to clipboard.';
    } catch (e) {
      msg.textContent = 'Select and copy JSON manually.';
    }
    document.body.removeChild(ta);
  }

  window.addEventListener('kairos:unauthorized', function () {
    csrfToken = '';
    secretActions = {};
    byId('mcp-local-token').value = '';
    byId('mcp-snippet-box').textContent = '';
    notifyAuthState(false);
    showView('login');
  });

  apiFetch('/api/control/session').then(function (res) {
    if (!res.ok || !res.data) {
      notifyAuthState(false);
      showView('disabled');
      return;
    }
    if (!res.data.panelEnabled) {
      notifyAuthState(false);
      showView('disabled');
      return;
    }
    if (res.data.authenticated) {
      csrfToken = res.data.csrfToken || '';
      notifyAuthState(true);
      loadState();
      return;
    }
    notifyAuthState(false);
    showView('login');
  }).catch(function () {
    notifyAuthState(false);
    showView('disabled');
  });
})();
`;
