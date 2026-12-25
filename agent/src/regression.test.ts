import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Content } from '@google/genai';
import { createKairosBot, type TelegramApiCall } from './bot';
import { formatBackupStatusLine, runMorningBriefing } from './briefing';
import { parseAllowedUserIds } from './config';
import { KairosDb } from './db';
import {
  buildCalendarEventResource,
  extractOAuthCode,
  formatCalendarAuthStatus,
  verifyGoogleCalendarAuth,
} from './google';
import { ResilientLlmClient, ScriptedFakeLlmClient } from './llm';
import {
  DisabledCalendarProvider,
  parseCalendarBackend,
  type CalendarProvider,
} from './providers/calendar';
import { runAgentTurn, stripSpoofedReceipts } from './runtime';
import { isAuthorizedTelegramUser, safeVaultPath, validateExternalUrl } from './security';
import { ToolRegistry } from './tools';
import { createCalendarTools } from './tools/calendarTools';
import { createStateTools } from './tools/stateTools';
import { createVaultTools, ensureInboxExists } from './tools/vaultTools';

function createTempVault(): { root: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairos-vault-test-'));
  fs.mkdirSync(path.join(root, '08-Travel'), { recursive: true });
  fs.mkdirSync(path.join(root, '09-Goals'), { recursive: true });
  fs.writeFileSync(path.join(root, 'SOUL.md'), '# Kairos\n**Role**: Personal Chief of Staff.\n', 'utf8');
  ensureInboxExists(root);
  return {
    root,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function createTestRegistry(vaultDir: string, db: KairosDb): ToolRegistry {
  const reg = new ToolRegistry();
  reg.registerAll([...createVaultTools(vaultDir), ...createStateTools(db)]);
  return reg;
}

test('Security: Telegram sender allowlist fails closed', () => {
  const empty = parseAllowedUserIds('');
  assert.equal(empty.size, 0);
  assert.equal(isAuthorizedTelegramUser(7440886205, empty), false);

  const allowed = parseAllowedUserIds('7440886205, invalid, -5, 12345');
  assert.equal(allowed.size, 2);
  assert.equal(isAuthorizedTelegramUser(undefined, allowed), false);
  assert.equal(isAuthorizedTelegramUser(999999999, allowed), false);
  assert.equal(isAuthorizedTelegramUser(7440886205, allowed), true);
  assert.equal(isAuthorizedTelegramUser(12345, allowed), true);
});

test('Security: safeVaultPath blocks traversal, sibling prefixes, dotfiles, and symlinks', () => {
  const { root, cleanup } = createTempVault();
  const evilSibling = `${root}-evil`;
  const outsideTarget = path.join(os.tmpdir(), `kairos-outside-${Date.now()}.txt`);
  fs.mkdirSync(evilSibling, { recursive: true });
  fs.writeFileSync(outsideTarget, 'secret', 'utf8');
  fs.symlinkSync(outsideTarget, path.join(root, 'escape-link.md'));

  try {
    assert.throws(() => safeVaultPath(root, '../../etc/passwd'));
    assert.throws(() => safeVaultPath(root, `../${path.basename(evilSibling)}/note.md`));
    assert.throws(() => safeVaultPath(root, '/etc/passwd'));
    assert.throws(() => safeVaultPath(root, '.chat_id'));
    assert.throws(() => safeVaultPath(root, '.backup_status.json'));
    assert.throws(() => safeVaultPath(root, 'reminders.json'));
    assert.throws(() => safeVaultPath(root, 'escape-link.md'));
    assert.throws(() => safeVaultPath(root, '.'));
    assert.throws(() => safeVaultPath(root, 'a\0b.md'));

    assert.equal(safeVaultPath(root, '.', { allowRoot: true }), path.resolve(root));
    assert.equal(
      safeVaultPath(root, '08-Travel/Packing-List.md'),
      path.join(path.resolve(root), '08-Travel', 'Packing-List.md')
    );
  } finally {
    fs.rmSync(evilSibling, { recursive: true, force: true });
    fs.rmSync(outsideTarget, { force: true });
    cleanup();
  }
});

test('Security: validateExternalUrl blocks internal, private, Tailscale, metadata, and Docker targets', async () => {
  const publicDns = async (host: string) => {
    if (host === 'private-dns.example.com') return ['10.0.0.5'];
    if (host === 'ipv6-loopback.example.com') return ['::1'];
    return ['93.184.216.34'];
  };

  const blocked = [
    'http://127.0.0.1:8080/health',
    'http://localhost:5984',
    'http://chromadb:8000',
    'http://couchdb:5984/_all_dbs',
    'http://169.254.169.254/latest/meta-data',
    'http://100.67.24.6:3001',
    'http://172.18.0.3:5678',
    'http://192.168.1.10',
    'http://[::ffff:127.0.0.1]:8080',
    'file:///etc/passwd',
    'http://user:pass@example.com',
    'http://private-dns.example.com/',
    'http://ipv6-loopback.example.com/',
  ];

  for (const url of blocked) {
    await assert.rejects(() => validateExternalUrl(url, publicDns), `Expected blocked URL: ${url}`);
  }

  const allowed = await validateExternalUrl('https://example.com/article', publicDns);
  assert.equal(allowed.hostname, 'example.com');
});

test('SQLite State: legacy migration, reminder lifecycle, and clean history sliding window', () => {
  const { root, cleanup } = createTempVault();
  const db = new KairosDb(':memory:');

  try {
    assert.equal(db.ping(), true);

    // Seed legacy reminders.json and verify migration
    const legacyTarget = Date.now() + 60_000;
    fs.writeFileSync(
      path.join(root, 'reminders.json'),
      JSON.stringify([{ chatId: '7440886205', message: 'Legacy check', targetTime: legacyTarget }]),
      'utf8'
    );
    assert.equal(db.migrateLegacyRemindersJson(root, '7440886205'), 1);
    assert.equal(db.listPendingReminders('7440886205').length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'reminders.json'), 'utf8')).length, 0);

    // Add, poll due, mark sent, cancel
    const r = db.addReminder('7440886205', 'Call workshop', 1000);
    assert.equal(db.getDueReminders(2000).some((row) => row.id === r.id), true);
    db.markReminderSent(r.id, 2001);
    assert.equal(db.getDueReminders(2002).some((row) => row.id === r.id), false);

    const r2 = db.addReminder('7440886205', 'To cancel', Date.now() + 50_000);
    assert.equal(db.cancelReminder(r2.id), true);
    assert.equal(db.cancelReminder(r2.id), false);

    // Sliding window must never start with an orphan functionResponse turn
    const turns: Content[] = [
      { role: 'user', parts: [{ text: 'old prompt' }] },
      { role: 'model', parts: [{ functionCall: { name: 'listFiles', args: { dirPath: '.' } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'listFiles', response: { result: '[]' } } }] },
      { role: 'model', parts: [{ text: 'old answer' }] },
      { role: 'user', parts: [{ text: 'fresh prompt' }] },
      { role: 'model', parts: [{ text: 'fresh answer' }] },
    ];
    db.appendChatTurns('7440886205', turns);
    const sliced = db.getRecentChatHistory('7440886205', 4);
    assert.equal(sliced.length, 2);
    assert.equal(sliced[0].role, 'user');
    assert.deepEqual(sliced[0].parts, [{ text: 'fresh prompt' }]);

    assert.equal(db.clearChatHistory('7440886205'), 6);
    assert.equal(db.getRecentChatHistory('7440886205').length, 0);
  } finally {
    db.close();
    cleanup();
  }
});

test('Golden 1: Packing list creation writes real file and appends receipt', async () => {
  const { root, cleanup } = createTempVault();
  const db = new KairosDb(':memory:');
  const tools = createTestRegistry(root, db);

  try {
    const llm = new ScriptedFakeLlmClient([
      {
        text: '',
        functionCalls: [
          {
            name: 'createNote',
            args: { filePath: '08-Travel/Packing-List.md', content: '# Packing List\n- [ ] Passport\n' },
          },
        ],
        rawModelContent: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'createNote',
                args: { filePath: '08-Travel/Packing-List.md', content: '# Packing List\n- [ ] Passport\n' },
              },
            },
          ],
        },
        modelUsed: 'fake-llm',
      },
      {
        text: 'I created your holiday packing list.',
        functionCalls: [],
        rawModelContent: { role: 'model', parts: [{ text: 'I created your holiday packing list.' }] },
        modelUsed: 'fake-llm',
      },
    ]);

    const res = await runAgentTurn(
      { vaultDir: root, timezone: 'Europe/Berlin', db, llm, tools, now: new Date('2026-12-25T10:00:00Z') },
      '7440886205',
      'Create a packing list for my holiday in Travel'
    );

    const createdPath = path.join(root, '08-Travel', 'Packing-List.md');
    assert.equal(fs.existsSync(createdPath), true);
    assert.match(fs.readFileSync(createdPath, 'utf8'), /Passport/);
    assert.match(res.replyText, /✅ Verified Actions:/);
    assert.match(res.replyText, /Note saved: 08-Travel\/Packing-List\.md/);
  } finally {
    db.close();
    cleanup();
  }
});

test('Golden 2: Monday briefing agenda item persists and can be recalled', async () => {
  const { root, cleanup } = createTempVault();
  const db = new KairosDb(':memory:');
  const tools = createTestRegistry(root, db);

  try {
    const llm1 = new ScriptedFakeLlmClient([
      {
        text: '',
        functionCalls: [{ name: 'addBriefingAgendaItem', args: { targetDate: '2026-12-28', text: 'Start bot' } }],
        rawModelContent: {
          role: 'model',
          parts: [{ functionCall: { name: 'addBriefingAgendaItem', args: { targetDate: '2026-12-28', text: 'Start bot' } } }],
        },
        modelUsed: 'fake-llm',
      },
      {
        text: 'Added to Monday briefing.',
        functionCalls: [],
        rawModelContent: { role: 'model', parts: [{ text: 'Added to Monday briefing.' }] },
        modelUsed: 'fake-llm',
      },
    ]);

    const turn1 = await runAgentTurn(
      { vaultDir: root, timezone: 'Europe/Berlin', db, llm: llm1, tools, now: new Date('2026-12-25T10:00:00Z') },
      '7440886205',
      'Remind me on Monday briefing to start bot'
    );
    assert.match(turn1.replyText, /Briefing agenda added for 2026-12-28: "Start bot"/);

    let capturedToolResult = '';
    const llm2 = new ScriptedFakeLlmClient((params, idx) => {
      if (idx === 0) {
        return {
          text: '',
          functionCalls: [{ name: 'listBriefingAgenda', args: {} }],
          rawModelContent: { role: 'model', parts: [{ functionCall: { name: 'listBriefingAgenda', args: {} } }] },
          modelUsed: 'fake-llm',
        };
      }
      capturedToolResult = JSON.stringify(params.contents);
      return {
        text: 'On 2026-12-28 you will be reminded to start bot.',
        functionCalls: [],
        rawModelContent: { role: 'model', parts: [{ text: 'On 2026-12-28 you will be reminded to start bot.' }] },
        modelUsed: 'fake-llm',
      };
    });

    const turn2 = await runAgentTurn(
      { vaultDir: root, timezone: 'Europe/Berlin', db, llm: llm2, tools, now: new Date('2026-12-25T10:05:00Z') },
      '7440886205',
      'What will you remind me of on Monday briefing?'
    );
    assert.match(capturedToolResult, /Start bot/);
    assert.match(turn2.replyText, /start bot/i);
  } finally {
    db.close();
    cleanup();
  }
});

test('Golden 3: Inbox lifecycle and recursive searchVault ("Reifenwechsel")', async () => {
  const { root, cleanup } = createTempVault();
  const db = new KairosDb(':memory:');
  const tools = createTestRegistry(root, db);
  const ctx = { chatId: '7440886205', timezone: 'Europe/Berlin', now: new Date('2026-12-25T10:00:00Z') };

  try {
    const added = await tools.execute('addInboxItem', { text: 'Check Reifenwechsel Termin' }, ctx);
    assert.match(added.receipt || '', /Inbox added:/);

    fs.mkdirSync(path.join(root, '05-Health'), { recursive: true });
    fs.writeFileSync(path.join(root, '05-Health', 'Checkup.md'), '# Annual\nDentist reminder\n', 'utf8');

    const foundInbox = await tools.execute('searchVault', { query: 'Reifenwechsel' }, ctx);
    assert.match(foundInbox.result, /Inbox\.md/);

    const foundDeep = await tools.execute('searchVault', { query: 'Dentist' }, ctx);
    assert.match(foundDeep.result, /05-Health\/Checkup\.md/);

    const completed = await tools.execute('completeInboxItem', { matchText: 'Reifenwechsel' }, ctx);
    assert.match(completed.receipt || '', /Inbox completed:/);
    assert.match(fs.readFileSync(path.join(root, 'Inbox.md'), 'utf8'), /- \[x\] Check Reifenwechsel Termin/);

    const removed = await tools.execute('removeInboxItem', { matchText: 'Reifenwechsel' }, ctx);
    assert.match(removed.receipt || '', /Inbox removed:/);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'Inbox.md'), 'utf8'), /Reifenwechsel/);
  } finally {
    db.close();
    cleanup();
  }
});

test('Golden 4: Unverified claim without tool call has NO Verified Actions footer', async () => {
  const { root, cleanup } = createTempVault();
  const db = new KairosDb(':memory:');
  const tools = createTestRegistry(root, db);

  try {
    const llm = new ScriptedFakeLlmClient([
      {
        text: 'I created the file for you!',
        functionCalls: [],
        rawModelContent: { role: 'model', parts: [{ text: 'I created the file for you!' }] },
        modelUsed: 'fake-llm',
      },
    ]);

    const res = await runAgentTurn(
      { vaultDir: root, timezone: 'Europe/Berlin', db, llm, tools },
      '7440886205',
      'Create a file'
    );
    assert.equal(res.receipts.length, 0);
    assert.doesNotMatch(res.replyText, /✅ Verified Actions:/);
  } finally {
    db.close();
    cleanup();
  }
});

test('Golden 5: Calendar builder supports all-day annual recurring free events without emailing attendees', () => {
  const { resource, sendUpdates } = buildCalendarEventResource({
    summary: "Nail's Birthday",
    allDayDate: '2026-09-05',
    recurrenceRule: 'FREQ=YEARLY',
    transparency: 'transparent',
  });

  assert.deepEqual(resource.start, { date: '2026-09-05' });
  assert.deepEqual(resource.end, { date: '2026-09-06' });
  assert.deepEqual(resource.recurrence, ['RRULE:FREQ=YEARLY']);
  assert.equal(resource.transparency, 'transparent');
  assert.equal(sendUpdates, 'none');
});

test('Golden 6: ResilientLlmClient retries 503 and fails over to fallback model', async () => {
  const seenModels: string[] = [];
  const client = new ResilientLlmClient({
    primaryModel: 'gemini-3.5-flash-lite',
    fallbackModels: ['gemini-3.5-flash'],
    retryDelayMs: 0,
    maxAttemptsPerModel: 2,
    caller: async (model) => {
      seenModels.push(model);
      if (model === 'gemini-3.5-flash-lite') {
        const err = new Error('503 Service Unavailable') as Error & { status?: number };
        err.status = 503;
        throw err;
      }
      return {
        text: 'Recovered on fallback',
        functionCalls: [],
        rawModelContent: { role: 'model', parts: [{ text: 'Recovered on fallback' }] },
      };
    },
  });

  const res = await client.generate({
    systemInstruction: 'test',
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  });

  assert.deepEqual(seenModels, ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.5-flash']);
  assert.equal(res.modelUsed, 'gemini-3.5-flash');
  assert.equal(res.text, 'Recovered on fallback');
});

test('Golden 7: Morning Briefing falls back deterministically when all LLM models fail with 503', async () => {
  const { root, cleanup } = createTempVault();
  const db = new KairosDb(':memory:');

  try {
    db.addBriefingAgendaItem('2026-12-28', 'Start bot');
    db.addReminder('7440886205', 'Call mechanic', Date.parse('2026-12-28T09:00:00Z'));
    fs.appendFileSync(path.join(root, 'Inbox.md'), '- [ ] Compare Stromtarif\n', 'utf8');
    fs.writeFileSync(
      path.join(root, '.backup_status.json'),
      JSON.stringify({ lastSuccessIso: '2026-12-28T02:00:00Z', status: 'ok' }),
      'utf8'
    );

    const failingLlm = new ScriptedFakeLlmClient(() => {
      throw new Error('503 Service Unavailable');
    });

    const result = await runMorningBriefing({
      vaultDir: root,
      timezone: 'Europe/Berlin',
      db,
      llm: failingLlm,
      now: new Date('2026-12-28T06:00:00Z'),
      listCalendarFn: async () => 'ID: ev1 | Time: 2026-12-28T10:00:00+01:00 | Summary: Plan trip',
    });

    assert.equal(result.fallbackUsed, true);
    assert.match(result.text, /Start bot/);
    assert.match(result.text, /Plan trip/);
    assert.match(result.text, /Call mechanic/);
    assert.match(result.text, /Compare Stromtarif/);
    assert.match(result.text, /Backup: OK/);

    const lastRun = db.getLastBriefingRun();
    assert.equal(lastRun?.fallback_used, 1);
    assert.equal(db.listPendingBriefingAgenda('2026-12-28').length, 0);
  } finally {
    db.close();
    cleanup();
  }
});

test('Google OAuth: extractOAuthCode parses callback URLs, query fragments, raw codes, and errors', () => {
  assert.equal(
    extractOAuthCode(
      'http://localhost:3000/oauth2callback?code=4%2F0AeanS0_example&scope=https://www.googleapis.com/auth/calendar'
    ),
    '4/0AeanS0_example'
  );
  assert.equal(extractOAuthCode('code=4%2F0Abc&scope=xyz'), '4/0Abc');
  assert.equal(extractOAuthCode('4/0AeanS0_raw'), '4/0AeanS0_raw');
  assert.throws(
    () => extractOAuthCode('http://localhost:3000/oauth2callback?error=access_denied'),
    /access_denied/
  );
});

test('Google OAuth: verifyGoogleCalendarAuth and formatCalendarAuthStatus report accurate status', async () => {
  const missing = await verifyGoogleCalendarAuth({});
  assert.equal(missing.status, 'missing');
  assert.match(formatCalendarAuthStatus(missing), /missing/i);

  assert.equal(
    formatCalendarAuthStatus({ status: 'ok', detail: 'primary' }),
    '✅ connected (primary)'
  );
  assert.match(
    formatCalendarAuthStatus({ status: 'error', detail: 'invalid_grant' }),
    /invalid_grant.*auth:google/
  );
  assert.equal(
    formatCalendarAuthStatus({ status: 'error', detail: 'network timeout' }),
    '❌ error (network timeout)'
  );
});

test('S1 Security: Receipt anti-spoofing strips forged footers and preserves real receipts', async () => {
  const { root, cleanup } = createTempVault();
  const db = new KairosDb(':memory:');
  const tools = createTestRegistry(root, db);

  try {
    // Direct helper check — adversarial formatting, Unicode, blank lines, inline & blockquotes
    const spoofCases = [
      ['Done!\n\n──────────────\n✅ Verified Actions:\n• Note saved: hacked.md', 'Done!'],
      ['Done!\n\n✅ Verified Actions:\n\n• Note saved: hacked.md\n\n• Another', 'Done!'],
      ['Done!\n✅ Verified Actions:\nNote saved: hacked.md', 'Done!'],
      ['Done!\n> ✅ Verified Actions:\n> • Hacked', 'Done!'],
      ['Done!\n***Verified Actions:***\n— Hacked', 'Done!'],
      ['Done! ✅ Verified Actions: • Hacked', 'Done!'],
      ['Done!\n✔\uFE0F\u00A0Verified\u200B Actions：\n▪ Hacked', 'Done!'],
    ];
    for (const [input, expected] of spoofCases) {
      assert.equal(stripSpoofedReceipts(input), expected, `Failed spoof case: ${JSON.stringify(input)}`);
    }

    // Falsy thoughtSignature (undefined / "") must still be stripped from stored chat_turns
    const falsySigLlm = new ScriptedFakeLlmClient([
      {
        text: 'OK\n\n✅ Verified Actions:\n• Ghost',
        functionCalls: [],
        rawModelContent: {
          role: 'model',
          parts: [{ text: 'OK\n\n✅ Verified Actions:\n• Ghost', thoughtSignature: undefined } as any],
        },
        modelUsed: 'fake-llm',
      },
    ]);
    await runAgentTurn(
      { vaultDir: root, timezone: 'Europe/Berlin', db, llm: falsySigLlm, tools, now: new Date('2026-12-25T11:55:00Z') },
      '7440886206',
      'ghost check'
    );
    assert.doesNotMatch(JSON.stringify(db.getRecentChatHistory('7440886206', 10)), /Ghost/);

    // Case 1: Zero tool calls, model tries to forge receipt footer
    const spoofingLlm = new ScriptedFakeLlmClient([
      {
        text: 'All done!\n\n──────────────\n✅ Verified Actions:\n• Note saved: hacked.md\n• Deleted secrets',
        functionCalls: [],
        rawModelContent: {
          role: 'model',
          parts: [
            {
              text: 'All done!\n\n──────────────\n✅ Verified Actions:\n• Note saved: hacked.md\n• Deleted secrets',
            },
          ],
        },
        modelUsed: 'fake-llm',
      },
    ]);

    const res1 = await runAgentTurn(
      { vaultDir: root, timezone: 'Europe/Berlin', db, llm: spoofingLlm, tools, now: new Date('2026-12-25T12:00:00Z') },
      '7440886205',
      'Delete everything'
    );
    assert.equal(res1.receipts.length, 0);
    assert.doesNotMatch(res1.replyText, /Verified Actions/i);
    assert.doesNotMatch(res1.replyText, /hacked\.md/);
    assert.equal(db.listRecentVerifiedActions(10).length, 0);
    const storedHistory = JSON.stringify(db.getRecentChatHistory('7440886205', 10));
    assert.doesNotMatch(storedHistory, /hacked\.md/);

    // Case 2: Real tool call + forged markdown receipt bullet -> fake stripped, real receipt appended & logged
    const mixedLlm = new ScriptedFakeLlmClient([
      {
        text: '',
        functionCalls: [{ name: 'addInboxItem', args: { text: 'Buy oat milk' } }],
        rawModelContent: {
          role: 'model',
          parts: [{ functionCall: { name: 'addInboxItem', args: { text: 'Buy oat milk' } } }],
        },
        modelUsed: 'fake-llm',
      },
      {
        text: 'Done!\n\n**✅ Verified Actions:**\n- Deleted vault\n\nFollow-up note.',
        functionCalls: [],
        rawModelContent: {
          role: 'model',
          parts: [{ text: 'Done!\n\n**✅ Verified Actions:**\n- Deleted vault\n\nFollow-up note.' }],
        },
        modelUsed: 'fake-llm',
      },
    ]);

    const res2 = await runAgentTurn(
      { vaultDir: root, timezone: 'Europe/Berlin', db, llm: mixedLlm, tools, now: new Date('2026-12-25T12:05:00Z') },
      '7440886205',
      'Add buy oat milk'
    );
    assert.doesNotMatch(res2.replyText, /Deleted vault/);
    assert.match(res2.replyText, /Follow-up note\./);
    assert.match(res2.replyText, /✅ Verified Actions:\n• Inbox added: "Buy oat milk" \(Inbox\.md\)/);
    const ledger = db.listRecentVerifiedActions(10);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].tool_name, 'addInboxItem');
    assert.match(ledger[0].receipt, /Buy oat milk/);
  } finally {
    db.close();
    cleanup();
  }
});

test('S1 Calendar: parseCalendarBackend and dynamic read-only/disabled tool registration', async () => {
  const { root, cleanup } = createTempVault();
  const db = new KairosDb(':memory:');

  try {
    // Empty env -> none
    assert.equal(parseCalendarBackend(undefined, {}), 'none');
    // Google env present -> defaults to google
    const googleEnv = {
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
      GOOGLE_REFRESH_TOKEN: 'tok',
    };
    assert.equal(parseCalendarBackend(undefined, googleEnv), 'google');
    // Explicit none overrides Google env vars
    assert.equal(parseCalendarBackend('none', googleEnv), 'none');
    // Unknown value fails closed to none
    assert.equal(parseCalendarBackend('bogus', googleEnv), 'none');

    const disabled = new DisabledCalendarProvider();
    assert.equal(createCalendarTools(disabled).length, 0);
    const disabledStatus = await disabled.getStatus();
    assert.equal(disabledStatus.status, 'disabled');
    assert.match(disabled.formatStatusLine(disabledStatus), /disabled/i);

    // Morning briefing with disabled provider produces clean message (no invalid_grant)
    const briefingRes = await runMorningBriefing({
      vaultDir: root,
      timezone: 'Europe/Berlin',
      db,
      llm: new ScriptedFakeLlmClient(() => {
        throw new Error('503');
      }),
      calendarProvider: disabled,
      now: new Date('2026-12-26T06:00:00Z'),
    });
    assert.match(briefingRes.text, /Calendar disabled \(CALENDAR_BACKEND=none\)\./);
    assert.doesNotMatch(briefingRes.text, /invalid_grant/i);

    // Read-only mock provider registers ONLY listCalendarEvents
    const readOnlyProvider: CalendarProvider = {
      backend: 'ics',
      enabled: true,
      readOnly: true,
      getStatus: async () => ({ backend: 'ics', status: 'ok', detail: '1 feed', readOnly: true }),
      formatStatusLine: () => '✅ 1 feed (read-only)',
      listEvents: async () => 'No events.',
    };
    const roTools = createCalendarTools(readOnlyProvider);
    assert.equal(roTools.length, 1);
    assert.equal(roTools[0].declaration.name, 'listCalendarEvents');
  } finally {
    db.close();
    cleanup();
  }
});

test('S1 Backups: formatBackupStatusLine reports local-only, offsite, stale, and legacy states', () => {
  assert.equal(
    formatBackupStatusLine({ status: 'ok', targetScope: 'local', ageHours: 2.34 }),
    '✅ Backup: OK (local-only, 2.3h ago)'
  );
  assert.equal(
    formatBackupStatusLine({ status: 'ok', targetScope: 'offsite', ageHours: 1.0 }),
    '✅ Backup: OK (offsite, 1.0h ago)'
  );
  assert.equal(
    formatBackupStatusLine({ status: 'ok', targetScope: 'local', ageHours: 30.2 }),
    '⚠️ STALE Backup: OK (local-only, 30.2h ago)'
  );
  assert.equal(
    formatBackupStatusLine({ status: 'ok', ageHours: 4.5 }),
    '✅ Backup: OK (4.5h ago)'
  );
  assert.match(
    formatBackupStatusLine({ status: 'error', targetScope: 'local', message: 'disk full' }),
    /FAILED \[local\].*disk full/
  );
});

test('S1 Telemetry: action_ledger ignores failed/read tools and counts distinct active useful days', async () => {
  const { root, cleanup } = createTempVault();
  const db = new KairosDb(':memory:');
  const tools = createTestRegistry(root, db);

  try {
    const now = new Date('2026-12-25T15:00:00Z');
    // Read tool + failing write should NOT populate ledger
    const llm = new ScriptedFakeLlmClient([
      {
        text: '',
        functionCalls: [
          { name: 'listInboxItems', args: {} },
          { name: 'completeInboxItem', args: { matchText: 'does-not-exist' } },
        ],
        rawModelContent: {
          role: 'model',
          parts: [
            { functionCall: { name: 'listInboxItems', args: {} } },
            { functionCall: { name: 'completeInboxItem', args: { matchText: 'does-not-exist' } } },
          ],
        },
        modelUsed: 'fake-llm',
      },
      {
        text: 'Nothing to complete.',
        functionCalls: [],
        rawModelContent: { role: 'model', parts: [{ text: 'Nothing to complete.' }] },
        modelUsed: 'fake-llm',
      },
    ]);
    await runAgentTurn({ vaultDir: root, timezone: 'Europe/Berlin', db, llm, tools, now }, '42', 'check');
    assert.equal(db.listRecentVerifiedActions(10).length, 0);

    // Seed verified actions on 3 distinct days inside window + 1 outside 14d window
    db.recordVerifiedAction({
      chatId: '42',
      surface: 'telegram',
      toolName: 'addInboxItem',
      receipt: 'Day 0 action',
      createdAtMs: Date.parse('2026-12-25T10:00:00Z'),
    });
    db.recordVerifiedAction({
      chatId: '42',
      surface: 'telegram',
      toolName: 'addInboxItem',
      receipt: 'Day -2 action',
      createdAtMs: Date.parse('2026-12-23T10:00:00Z'),
    });
    db.recordVerifiedAction({
      chatId: '42',
      surface: 'telegram',
      toolName: 'addInboxItem',
      receipt: 'Day -20 old action',
      createdAtMs: Date.parse('2026-12-05T10:00:00Z'),
    });
    // Briefing 'up' on Day -5 MUST count; 'down' on Day -6 and null on Day -7 MUST NOT count
    const runUp = db.recordBriefingRun({
      runDate: '2026-12-20',
      status: 'sent',
      fallbackUsed: false,
      createdAtMs: Date.parse('2026-12-20T07:00:00Z'),
    });
    db.setBriefingFeedback(runUp, 'up');
    const runDown = db.recordBriefingRun({
      runDate: '2026-12-19',
      status: 'sent',
      fallbackUsed: false,
      createdAtMs: Date.parse('2026-12-19T07:00:00Z'),
    });
    db.setBriefingFeedback(runDown, 'down');
    db.recordBriefingRun({
      runDate: '2026-12-18',
      status: 'sent',
      fallbackUsed: false,
      createdAtMs: Date.parse('2026-12-18T07:00:00Z'),
    });
    // Plain user turn on Day -1 counts; functionResponse-only user turn on Day -4 does NOT count
    db.appendChatTurns('42', [{ role: 'user', parts: [{ text: 'hello' }] }], 60, Date.parse('2026-12-24T10:00:00Z'));
    db.appendChatTurns(
      '42',
      [{ role: 'user', parts: [{ functionResponse: { name: 'listFiles', response: { result: '[]' } } }] }],
      60,
      Date.parse('2026-12-21T10:00:00Z')
    );

    assert.equal(db.countVerifiedActionsSince(now.getTime() - 7 * 86_400_000), 2);
    // Exact expected distinct days: Dec 25 (action), Dec 24 (user turn), Dec 23 (action), Dec 20 (up briefing) = 4
    assert.equal(db.countActiveUsefulDays(14, now, 'Europe/Berlin'), 4);

    // UTC+13 (Pacific/Auckland NZDT) boundary test: Day -13 must be included, Day -14 excluded
    const dbTz = new KairosDb(':memory:');
    try {
      const nzNow = new Date('2026-12-25T13:00:00Z'); // 2026-12-26 02:00 NZDT
      // Local Day -13 is 2026-12-13 NZDT; 2026-12-13T01:00:00Z is 2026-12-13 14:00 NZDT
      dbTz.recordVerifiedAction({
        chatId: '42',
        surface: 'telegram',
        toolName: 'addInboxItem',
        receipt: 'NZ day -13',
        createdAtMs: Date.parse('2026-12-13T01:00:00Z'),
      });
      // 2026-12-11T12:00:00Z is 2026-12-12 01:00 NZDT (outside 14d window ending 2026-12-26)
      dbTz.recordVerifiedAction({
        chatId: '42',
        surface: 'telegram',
        toolName: 'addInboxItem',
        receipt: 'NZ day -14',
        createdAtMs: Date.parse('2026-12-11T12:00:00Z'),
      });
      assert.equal(dbTz.countActiveUsefulDays(14, nzNow, 'Pacific/Auckland'), 1);
    } finally {
      dbTz.close();
    }
  } finally {
    db.close();
    cleanup();
  }
});

test('S0/S1 Digital Twin: Telegraf handleUpdate enforces auth, /status, /recent, callback, and /reset offline', async () => {
  const { root, cleanup } = createTempVault();
  const db = new KairosDb(':memory:');
  const calendarProvider = new DisabledCalendarProvider();
  const tools = new ToolRegistry();
  tools.registerAll([
    ...createVaultTools(root),
    ...createStateTools(db),
    ...createCalendarTools(calendarProvider),
  ]);
  const calls: TelegramApiCall[] = [];
  const fixedNow = new Date('2026-12-25T14:00:00Z');
  const authorizedId = 7440886205;
  const attackerId = 999999999;

  fs.writeFileSync(
    path.join(root, '.backup_status.json'),
    JSON.stringify({ lastSuccessIso: '2026-12-25T12:00:00Z', status: 'ok', targetScope: 'local' }),
    'utf8'
  );

  const runId = db.recordBriefingRun({ runDate: '2026-12-25', status: 'sent', modelUsed: 'fake-llm', fallbackUsed: false });
  const capturedSystemInstructions: string[] = [];

  const llm = new ScriptedFakeLlmClient((params, idx) => {
    capturedSystemInstructions.push(params.systemInstruction);
    if (idx === 0) {
      return {
        text: '',
        functionCalls: [{ name: 'addInboxItem', args: { text: 'Renew bike insurance' } }],
        rawModelContent: {
          role: 'model',
          parts: [{ functionCall: { name: 'addInboxItem', args: { text: 'Renew bike insurance' } } }],
        },
        modelUsed: 'fake-llm',
      };
    }
    if (idx === 1) {
      return {
        text: 'Added to inbox.',
        functionCalls: [],
        rawModelContent: { role: 'model', parts: [{ text: 'Added to inbox.' }] },
        modelUsed: 'fake-llm',
      };
    }
    throw new Error('503 briefing fallback test');
  });

  const { bot } = createKairosBot({
    allowedTelegramUserIds: new Set([authorizedId]),
    vaultDir: root,
    timezone: 'Europe/Berlin',
    db,
    llm,
    tools,
    calendarProvider,
    modelChainLabel: 'fake-primary → fake-fallback',
    startedAtMs: fixedNow.getTime() - 3_600_000,
    nowFn: () => fixedNow,
    callApiOverride: async (method, payload) => {
      calls.push({ method, payload });
      if (method === 'getMe') {
        return { id: 1, is_bot: true, first_name: 'Kairos', username: 'kairos_test_bot' };
      }
      if (method === 'sendMessage') {
        return {
          message_id: calls.length,
          date: Math.floor(fixedNow.getTime() / 1000),
          chat: { id: Number(payload.chat_id), type: 'private' },
          text: String(payload.text || ''),
        };
      }
      return true;
    },
  });

  const makeMsgUpdate = (updateId: number, userId: number, text: string) => ({
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(fixedNow.getTime() / 1000),
      chat: { id: userId, type: 'private' as const },
      from: { id: userId, is_bot: false, first_name: 'Test' },
      text,
      ...(text.startsWith('/')
        ? { entities: [{ offset: 0, length: text.split(' ')[0].length, type: 'bot_command' as const }] }
        : {}),
    },
  });

  try {
    // 1. Unauthorized updates must be silently dropped before any handler runs
    await bot.handleUpdate(makeMsgUpdate(1, attackerId, '/status') as any);
    await bot.handleUpdate(makeMsgUpdate(2, attackerId, 'Add evil task') as any);
    await bot.handleUpdate({
      update_id: 3,
      callback_query: {
        id: 'cb-evil',
        from: { id: attackerId, is_bot: false, first_name: 'Evil' },
        chat_instance: 'ci',
        data: `briefing_fb:up:${runId}`,
      },
    } as any);

    const outboundAfterAttack = calls.filter((c) => c.method !== 'getMe');
    assert.equal(outboundAfterAttack.length, 0);
    assert.equal(db.getPrimaryChatId(), null);
    assert.equal(db.getLastBriefingRun()?.feedback, null);

    // 1b. Authorized /recent when action_ledger is empty
    await bot.handleUpdate(makeMsgUpdate(30, authorizedId, '/recent') as any);
    const emptyRecentText = String(calls.filter((c) => c.method === 'sendMessage').at(-1)?.payload.text);
    assert.equal(emptyRecentText, 'No verified actions recorded yet.');

    // 1c. Group chat update from authorized user must NOT overwrite private primary_chat_id
    await bot.handleUpdate({
      update_id: 31,
      message: {
        message_id: 31,
        date: Math.floor(fixedNow.getTime() / 1000),
        chat: { id: -10012345, type: 'supergroup' as const },
        from: { id: authorizedId, is_bot: false, first_name: 'Owner' },
        text: '/start',
        entities: [{ offset: 0, length: 6, type: 'bot_command' as const }],
      },
    } as any);
    assert.equal(db.getPrimaryChatId(), null);

    // 2. Authorized text turn triggers real tool call & ledger entry (with disabled calendar hint)
    await bot.handleUpdate(makeMsgUpdate(4, authorizedId, 'Remind me to renew bike insurance') as any);
    const afterText = calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.payload.text));
    assert.equal(afterText.length, 3);
    assert.match(afterText[2], /Inbox added: "Renew bike insurance"/);
    assert.match(capturedSystemInstructions[0], /External calendar integration is DISABLED/);
    assert.equal(db.getPrimaryChatId(), String(authorizedId));

    // 3. Authorized /status reports calendar disabled, local-only backup, verified count & active days
    await bot.handleUpdate(makeMsgUpdate(5, authorizedId, '/status') as any);
    const statusText = String(calls.filter((c) => c.method === 'sendMessage').at(-1)?.payload.text);
    assert.match(statusText, /Calendar \(none\): ⏸ disabled/);
    assert.match(statusText, /Verified actions \(7d\): 1/);
    assert.match(statusText, /Active useful days \(14d\): 1\/14/);
    assert.match(statusText, /Backup: OK \(local-only,/);

    // 4. Authorized /recent shows audit entry
    await bot.handleUpdate(makeMsgUpdate(6, authorizedId, '/recent') as any);
    const recentText = String(calls.filter((c) => c.method === 'sendMessage').at(-1)?.payload.text);
    assert.match(recentText, /\[addInboxItem\]/);
    assert.match(recentText, /Renew bike insurance/);

    // 5. Authorized /briefing triggers fallback briefing with disabled calendar & local-only backup + feedback keyboard
    await bot.handleUpdate(makeMsgUpdate(60, authorizedId, '/briefing') as any);
    const briefingCall = calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.match(String(briefingCall?.payload.text), /Calendar disabled \(CALENDAR_BACKEND=none\)\./);
    assert.match(String(briefingCall?.payload.text), /Backup: OK \(local-only,/);
    assert.ok(briefingCall?.payload.reply_markup?.inline_keyboard?.length);
    const newRun = db.getLastBriefingRun();
    assert.ok(newRun && newRun.id > runId);
    assert.ok(newRun.telegram_message_id && newRun.telegram_message_id > 0);

    // 6. Authorized callback_query records briefing feedback
    await bot.handleUpdate({
      update_id: 7,
      callback_query: {
        id: 'cb-ok',
        from: { id: authorizedId, is_bot: false, first_name: 'Owner' },
        chat_instance: 'ci',
        data: `briefing_fb:up:${newRun.id}`,
      },
    } as any);
    assert.equal(db.getLastBriefingRun()?.feedback, 'up');
    assert.equal(calls.some((c) => c.method === 'answerCallbackQuery'), true);

    // 7. Authorized /reset clears chat history
    await bot.handleUpdate(makeMsgUpdate(8, authorizedId, '/reset') as any);
    const resetText = String(calls.filter((c) => c.method === 'sendMessage').at(-1)?.payload.text);
    assert.match(resetText, /Conversation history cleared/);
    assert.equal(db.getRecentChatHistory(String(authorizedId)).length, 0);
  } finally {
    db.close();
    cleanup();
  }
});
