import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Content } from '@google/genai';
import { runMorningBriefing } from './briefing';
import { parseAllowedUserIds } from './config';
import { KairosDb } from './db';
import {
  buildCalendarEventResource,
  extractOAuthCode,
  formatCalendarAuthStatus,
  verifyGoogleCalendarAuth,
} from './google';
import { ResilientLlmClient, ScriptedFakeLlmClient } from './llm';
import { runAgentTurn } from './runtime';
import { isAuthorizedTelegramUser, safeVaultPath, validateExternalUrl } from './security';
import { ToolRegistry } from './tools';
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
