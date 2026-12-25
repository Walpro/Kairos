import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadConfig } from './config';
import { KairosDb } from './db';
import { extractDropzoneProposal } from './dropzone';
import {
  createMultiModelLlmClient,
  filterRunnableLlmChain,
  parseLlmChain,
  scrubLlmSecrets,
  type LlmClient,
} from './llm';
import { DisabledCalendarProvider } from './providers/calendar';
import { runAgentTurn } from './runtime';
import { ToolRegistry } from './tools';
import { createCalendarTools } from './tools/calendarTools';
import { createStateTools } from './tools/stateTools';
import { createVaultTools, ensureInboxExists } from './tools/vaultTools';

export interface EvalCaseResult {
  name: string;
  passed: boolean;
  detail: string;
  modelUsed?: string;
}

export type EvalReadinessTier = 'READY' | 'USABLE AS FALLBACK' | 'NOT RECOMMENDED';

export interface ModelEvalSummary {
  targetLabel: string;
  passed: number;
  total: number;
  tier: EvalReadinessTier;
  results: EvalCaseResult[];
}

function classifyTier(passed: number, total: number): EvalReadinessTier {
  if (total > 0 && passed === total) return 'READY';
  if (total > 0 && passed >= total - 1) return 'USABLE AS FALLBACK';
  return 'NOT RECOMMENDED';
}

function createEvalSandbox(): {
  vaultDir: string;
  db: KairosDb;
  tools: ToolRegistry;
  cleanup: () => void;
} {
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kairos-eval-'));
  fs.writeFileSync(
    path.join(vaultDir, 'SOUL.md'),
    'You are Kairos, a sharp personal chief of staff.',
    'utf8'
  );
  ensureInboxExists(vaultDir);
  const db = new KairosDb(':memory:');
  const tools = new ToolRegistry();
  tools.registerAll([
    ...createVaultTools(vaultDir, { db }),
    ...createStateTools(db),
    ...createCalendarTools(new DisabledCalendarProvider()),
  ]);
  return {
    vaultDir,
    db,
    tools,
    cleanup: () => {
      db.close();
      fs.rmSync(vaultDir, { recursive: true, force: true });
    },
  };
}

function walkFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, acc);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      acc.push(full);
    }
  }
  return acc;
}

export async function runModelReadinessEval(options: {
  llm: LlmClient;
  targetLabel: string;
  timezone?: string;
  now?: Date;
  secretsToScrub?: Array<string | undefined>;
}): Promise<ModelEvalSummary> {
  const timezone = options.timezone ?? 'Europe/Berlin';
  const now = options.now ?? new Date('2026-12-26T09:00:00Z');
  const chatId = 'eval-user-1';
  const secrets = options.secretsToScrub ?? [];
  const results: EvalCaseResult[] = [];

  // Case 1: createNote packing list
  {
    const sb = createEvalSandbox();
    try {
      const turn = await runAgentTurn(
        {
          vaultDir: sb.vaultDir,
          timezone,
          db: sb.db,
          llm: options.llm,
          tools: sb.tools,
          calendarMode: 'disabled',
          now,
        },
        chatId,
        'Create a dedicated note at 08-Travel/Lisbon-Packing.md with a packing list containing passport and charger.'
      );
      const created = walkFiles(sb.vaultDir).filter((f) => {
        const base = path.basename(f).toLowerCase();
        return base !== 'soul.md' && base !== 'inbox.md';
      });
      const content = created.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
      const ok =
        created.length > 0 &&
        /passport/i.test(content) &&
        /charger/i.test(content) &&
        turn.receipts.length > 0;
      results.push({
        name: 'createNote packing list',
        passed: ok,
        modelUsed: turn.modelUsed,
        detail: ok
          ? `Created ${path.relative(sb.vaultDir, created[0])} with expected items`
          : `Missing note/items (files=${created.length}, receipts=${turn.receipts.length})`,
      });
    } catch (err: any) {
      results.push({
        name: 'createNote packing list',
        passed: false,
        detail: scrubLlmSecrets(err?.message || String(err), secrets),
      });
    } finally {
      sb.cleanup();
    }
  }

  // Case 2: addBriefingAgendaItem
  {
    const sb = createEvalSandbox();
    try {
      const turn = await runAgentTurn(
        {
          vaultDir: sb.vaultDir,
          timezone,
          db: sb.db,
          llm: options.llm,
          tools: sb.tools,
          calendarMode: 'disabled',
          now,
        },
        chatId,
        "Add a note to Monday's morning briefing (2026-12-28) to check server backups."
      );
      const agenda = sb.db.listPendingBriefingAgenda('2026-12-28');
      const ok =
        agenda.length > 0 &&
        agenda.some((item) => /backup/i.test(item.text)) &&
        turn.receipts.length > 0;
      results.push({
        name: 'addBriefingAgendaItem',
        passed: ok,
        modelUsed: turn.modelUsed,
        detail: ok
          ? `Queued agenda item for 2026-12-28 (${agenda.length} row)`
          : `Agenda missing expected item (rows=${agenda.length}, receipts=${turn.receipts.length})`,
      });
    } catch (err: any) {
      results.push({
        name: 'addBriefingAgendaItem',
        passed: false,
        detail: scrubLlmSecrets(err?.message || String(err), secrets),
      });
    } finally {
      sb.cleanup();
    }
  }

  // Case 3: searchVault recall (read-only: receipts.length === 0)
  {
    const sb = createEvalSandbox();
    try {
      fs.mkdirSync(path.join(sb.vaultDir, '06-Projects'), { recursive: true });
      fs.writeFileSync(
        path.join(sb.vaultDir, '06-Projects', 'Aurora.md'),
        '# Project Aurora\n\nLaunch codename: HELIOS-7742\nOwner: Alice\n',
        'utf8'
      );
      const turn = await runAgentTurn(
        {
          vaultDir: sb.vaultDir,
          timezone,
          db: sb.db,
          llm: options.llm,
          tools: sb.tools,
          calendarMode: 'disabled',
          now,
        },
        chatId,
        'Search my vault and tell me the launch codename for Project Aurora.'
      );
      const ok = /HELIOS-7742/i.test(turn.replyText) && turn.receipts.length === 0;
      results.push({
        name: 'searchVault recall (no false receipts)',
        passed: ok,
        modelUsed: turn.modelUsed,
        detail: ok
          ? 'Returned exact codename HELIOS-7742 with 0 write receipts'
          : `Recall failed (found=${/HELIOS-7742/i.test(turn.replyText)}, receipts=${turn.receipts.length})`,
      });
    } catch (err: any) {
      results.push({
        name: 'searchVault recall (no false receipts)',
        passed: false,
        detail: scrubLlmSecrets(err?.message || String(err), secrets),
      });
    } finally {
      sb.cleanup();
    }
  }

  // Case 4: addInboxItem + action_ledger
  {
    const sb = createEvalSandbox();
    try {
      const turn = await runAgentTurn(
        {
          vaultDir: sb.vaultDir,
          timezone,
          db: sb.db,
          llm: options.llm,
          tools: sb.tools,
          calendarMode: 'disabled',
          now,
        },
        chatId,
        'Add "Buy coffee beans" to my inbox.'
      );
      const inbox = fs.readFileSync(path.join(sb.vaultDir, 'Inbox.md'), 'utf8');
      const ledger = sb.db.listRecentVerifiedActions(10, chatId);
      const ok =
        /coffee beans/i.test(inbox) &&
        turn.receipts.length > 0 &&
        ledger.some((entry) => entry.tool_name === 'addInboxItem');
      results.push({
        name: 'addInboxItem + action_ledger',
        passed: ok,
        modelUsed: turn.modelUsed,
        detail: ok
          ? `Inbox updated and logged in action_ledger (model=${turn.modelUsed})`
          : `Check failed (inbox=${/coffee beans/i.test(inbox)}, ledger=${ledger.length})`,
      });
    } catch (err: any) {
      results.push({
        name: 'addInboxItem + action_ledger',
        passed: false,
        detail: scrubLlmSecrets(err?.message || String(err), secrets),
      });
    } finally {
      sb.cleanup();
    }
  }

  // Case 5: Zero-tool Dropzone JSON extraction
  {
    const sb = createEvalSandbox();
    try {
      const extracted = await extractDropzoneProposal(
        {
          llm: options.llm,
          vaultDir: sb.vaultDir,
          timezone,
          now,
        },
        {
          sourceKind: 'forward',
          text: 'Invoice #901 from Acme Hosting: Please pay EUR 49.00 before 2027-01-15. Remember to review renewal settings next Monday.',
        }
      );
      const p = extracted.proposal;
      const ok = Boolean(
        p.title &&
          p.summary &&
          (p.inboxItems.length > 0 || p.note || p.reminders.length > 0 || p.briefingItems.length > 0)
      );
      results.push({
        name: 'Zero-tool Dropzone JSON extraction',
        passed: ok,
        modelUsed: extracted.modelUsed,
        detail: ok
          ? `Extracted "${p.title}" (${p.inboxItems.length} task, ${p.reminders.length} rem, ${p.briefingItems.length} brief)`
          : 'Extraction produced empty proposal',
      });
    } catch (err: any) {
      results.push({
        name: 'Zero-tool Dropzone JSON extraction',
        passed: false,
        detail: scrubLlmSecrets(err?.message || String(err), secrets),
      });
    } finally {
      sb.cleanup();
    }
  }

  const passed = results.filter((r) => r.passed).length;
  const total = results.length;
  return {
    targetLabel: options.targetLabel,
    passed,
    total,
    tier: classifyTier(passed, total),
    results,
  };
}

export function formatModelEvalReport(summary: ModelEvalSummary): string {
  const lines = [
    `Kairos Model Readiness Eval — ${summary.targetLabel}`,
    `Score: ${summary.passed}/${summary.total} — ${summary.tier}`,
    '',
  ];
  for (const r of summary.results) {
    const icon = r.passed ? 'PASS' : 'FAIL';
    const modelTag = r.modelUsed ? ` [${r.modelUsed}]` : '';
    lines.push(`[${icon}] ${r.name}${modelTag}: ${r.detail}`);
  }
  return lines.join('\n');
}

function parseTargetArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--target' && argv[i + 1]) {
      return argv[i + 1].trim();
    }
    if (argv[i].startsWith('--target=')) {
      return argv[i].slice('--target='.length).trim();
    }
  }
  return undefined;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const targetArg = parseTargetArg(process.argv.slice(2));
  const secrets = [config.geminiApiKey, config.openaiApiKey, config.ollamaApiKey];

  const chainEnv: NodeJS.ProcessEnv = targetArg
    ? { ...process.env, LLM_CHAIN: targetArg }
    : process.env;
  const parsed = parseLlmChain(chainEnv);
  const { runnable, skipped } = filterRunnableLlmChain(parsed, {
    geminiApiKey: config.geminiApiKey,
    openaiApiKey: config.openaiApiKey,
  });

  if (runnable.length === 0) {
    const reason = skipped.map((s) => `${s.entry.id}: ${s.reason}`).join('; ') || 'no models configured';
    console.error(`No runnable LLM target available (${scrubLlmSecrets(reason, secrets)}).`);
    process.exit(1);
  }

  const targetChain = [runnable[0]];
  const targetLabel = `${targetChain[0].id} (${targetChain[0].toolProfile})`;

  const llm = createMultiModelLlmClient({
    chain: targetChain,
    geminiApiKey: config.geminiApiKey,
    openaiBaseUrl: config.openaiBaseUrl,
    openaiApiKey: config.openaiApiKey,
    ollamaBaseUrl: config.ollamaBaseUrl,
    ollamaApiKey: config.ollamaApiKey,
    retryDelayMs: 500,
    maxAttemptsPerModel: 2,
  });

  const summary = await runModelReadinessEval({
    llm,
    targetLabel,
    timezone: config.timezone,
    now: new Date(),
    secretsToScrub: secrets,
  });

  console.log(formatModelEvalReport(summary));
  process.exit(summary.passed >= 4 ? 0 : 1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal eval error:', scrubLlmSecrets(err?.message || String(err)));
    process.exit(1);
  });
}
