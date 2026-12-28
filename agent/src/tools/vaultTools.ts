import * as fs from 'fs';
import * as path from 'path';
import type { KairosDb } from '../db';
import { safeVaultPath } from '../security';
import {
  readUserProfileMarkdown,
  sanitizeUserFactProposal,
  userFactAlreadyExists,
} from '../userProfile';
import { formatLocalYmd, type KairosTool } from './index';

const PROTECTED_WRITE_FILES = new Set(['soul.md', 'user.md', 'inbox.md', 'reminders.json']);

interface VaultChunk {
  relPath: string;
  heading: string;
  text: string;
}

export function ensureInboxExists(vaultDir: string): string {
  const inboxPath = safeVaultPath(vaultDir, 'Inbox.md');
  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(inboxPath);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
    lstat = null;
  }
  if (lstat) {
    if (lstat.isSymbolicLink()) {
      throw new Error('Refusing to access symlinked Inbox.md');
    }
    return inboxPath;
  }
  try {
    fs.writeFileSync(inboxPath, '# Inbox\n\n---\n', { encoding: 'utf8', flag: 'wx' });
  } catch (err: any) {
    if (err?.code !== 'EEXIST') throw err;
    if (fs.lstatSync(inboxPath).isSymbolicLink()) {
      throw new Error('Refusing to access symlinked Inbox.md');
    }
  }
  return inboxPath;
}

export function readOpenInboxItems(vaultDir: string): string[] {
  const inboxPath = ensureInboxExists(vaultDir);
  const content = fs.readFileSync(inboxPath, 'utf8');
  return content
    .split(/\r?\n/)
    .filter((line) => /^\s*-\s+\[\s\]\s+/.test(line))
    .map((line) => line.replace(/^\s*-\s+\[\s\]\s+/, '').trim());
}

function normalizeRelativeMdPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error('filePath is required');
  if (
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.includes('\\') ||
    /[\x00-\x1F\x7F\u0085\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFE0E\uFE0F\uFEFF]/.test(
      trimmed
    ) ||
    /verified\s+actions/i.test(trimmed)
  ) {
    throw new Error('Invalid vault file path');
  }
  const posixNorm = path.posix.normalize(trimmed);
  if (
    !posixNorm ||
    posixNorm === '.' ||
    posixNorm.startsWith('/') ||
    posixNorm.endsWith('/') ||
    posixNorm.startsWith('../') ||
    posixNorm === '..'
  ) {
    throw new Error('Path traversal blocked');
  }
  if (PROTECTED_WRITE_FILES.has(posixNorm.toLowerCase())) {
    throw new Error(`${posixNorm} is protected and cannot be modified via direct note tools`);
  }
  return posixNorm.toLowerCase().endsWith('.md') ? posixNorm : `${posixNorm}.md`;
}

function assertWritableVaultFile(vaultDir: string, relPath: string): string {
  const resolved = safeVaultPath(vaultDir, relPath);
  const resolvedRoot = path.resolve(vaultDir);
  const relative = path.relative(resolvedRoot, resolved).replace(/\\/g, '/');
  if (
    !relative ||
    relative.includes('\\') ||
    relative.split('/').some((seg) => seg.startsWith('.')) ||
    PROTECTED_WRITE_FILES.has(relative.toLowerCase())
  ) {
    throw new Error(`${relative} is protected and cannot be modified via tools`);
  }
  if (fs.existsSync(resolvedRoot)) {
    const realRoot = fs.realpathSync(resolvedRoot);
    let probe = resolved;
    while (probe !== resolvedRoot) {
      let lstat: fs.Stats | null = null;
      try {
        lstat = fs.lstatSync(probe);
      } catch {
        lstat = null;
      }
      if (lstat) {
        if (lstat.isSymbolicLink()) {
          let realTarget: string;
          try {
            realTarget = fs.realpathSync(probe);
          } catch {
            throw new Error('Dangling symlink traversal blocked');
          }
          if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
            throw new Error('Symlink traversal blocked');
          }
          throw new Error('Refusing to write through a symlinked vault path');
        }
        const realTarget = fs.realpathSync(probe);
        if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
          throw new Error('Symlink traversal blocked');
        }
        if (realTarget !== realRoot) {
          const realRel = path.relative(realRoot, realTarget).replace(/\\/g, '/');
          if (
            !realRel ||
            realRel.split('/').some((seg) => seg.startsWith('.')) ||
            PROTECTED_WRITE_FILES.has(realRel.toLowerCase())
          ) {
            throw new Error(`${realRel} is protected and cannot be modified via tools`);
          }
        }
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return resolved;
}

function walkMarkdownFiles(vaultDir: string, currentDir: string, acc: string[]): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(vaultDir, full, acc);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      acc.push(full);
    }
  }
}

function splitIntoHeadingChunks(relPath: string, content: string): VaultChunk[] {
  const lines = content.split(/\r?\n/);
  const chunks: VaultChunk[] = [];
  let heading = 'Top';
  let buffer: string[] = [];

  const flush = () => {
    const joined = buffer.join('\n').trim();
    if (joined) {
      chunks.push({ relPath, heading, text: joined });
    }
    buffer = [];
  };

  for (const line of lines) {
    const m = line.match(/^(#{1,4})\s+(.+)$/);
    if (m) {
      flush();
      heading = m[2].trim();
    } else {
      buffer.push(line);
    }
  }
  flush();
  return chunks;
}

export function searchVaultMarkdown(vaultDir: string, query: string, limit: number = 8): string {
  const cleaned = query.trim();
  if (!cleaned) return 'No search query provided.';
  if (!fs.existsSync(vaultDir)) return 'Vault directory not found.';

  const tokens = cleaned
    .toLowerCase()
    .split(/[^a-z0-9äöüß]+/i)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) {
    tokens.push(cleaned.toLowerCase());
  }

  const mdFiles: string[] = [];
  walkMarkdownFiles(vaultDir, path.resolve(vaultDir), mdFiles);

  const scored: Array<{ score: number; chunk: VaultChunk }> = [];
  const root = path.resolve(vaultDir);

  for (const file of mdFiles) {
    const relPath = path.relative(root, file).replace(/\\/g, '/');
    const relLower = relPath.toLowerCase();
    const content = fs.readFileSync(file, 'utf8');
    const chunks = splitIntoHeadingChunks(relPath, content);

    for (const chunk of chunks) {
      const headingLower = chunk.heading.toLowerCase();
      const textLower = chunk.text.toLowerCase();
      let score = 0;

      if (textLower.includes(cleaned.toLowerCase())) score += 6;
      if (relLower.includes(cleaned.toLowerCase())) score += 5;

      for (const token of tokens) {
        if (textLower.includes(token)) score += 2;
        if (headingLower.includes(token)) score += 3;
        if (relLower.includes(token)) score += 3;
      }

      if (score > 0) {
        scored.push({ score, chunk });
      }
    }
  }

  if (scored.length === 0) {
    return `No vault notes matched "${cleaned}".`;
  }

  scored.sort((a, b) => b.score - a.score);
  return scored
    .slice(0, limit)
    .map(({ chunk }) => {
      const snippet =
        chunk.text.length > 400 ? chunk.text.slice(0, 400).trim() + '…' : chunk.text;
      return `File: ${chunk.relPath} | Section: ${chunk.heading}\n${snippet}`;
    })
    .join('\n\n---\n\n');
}

function parseTaskLineText(line: string): string {
  return line.replace(/^\s*-\s+\[[ xX]\]\s+/, '').trim();
}

function findMatchingTaskIndices(lines: string[], matchText: string, openOnly: boolean): number[] {
  const needle = matchText.trim().toLowerCase();
  if (!needle) throw new Error('matchText cannot be empty');

  const pattern = openOnly ? /^\s*-\s+\[\s\]\s+/ : /^\s*-\s+\[[ xX]\]\s+/;
  const candidateIndices: number[] = [];
  const exactIndices: number[] = [];

  lines.forEach((line, idx) => {
    if (!pattern.test(line)) return;
    const taskBody = parseTaskLineText(line).toLowerCase();
    if (taskBody === needle) {
      exactIndices.push(idx);
    } else if (taskBody.includes(needle)) {
      candidateIndices.push(idx);
    }
  });

  if (exactIndices.length === 1) return exactIndices;
  return [...exactIndices, ...candidateIndices];
}

export interface CreateVaultToolsOptions {
  db?: KairosDb;
  getFallbackApprovalChatId?: () => string | null;
}

export function createVaultTools(
  vaultDir: string,
  opts: CreateVaultToolsOptions = {}
): KairosTool[] {
  const tools: KairosTool[] = [
    {
      declaration: {
        name: 'listFiles',
        description: 'List visible files and folders in a directory inside the Obsidian vault.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            dirPath: {
              type: 'string',
              description: 'Relative path inside the vault. Use "." for root.',
            },
          },
          required: ['dirPath'],
        },
      },
      execute: async (args) => {
        const dirPath = typeof args.dirPath === 'string' ? args.dirPath : '.';
        const fullPath = safeVaultPath(vaultDir, dirPath, { allowRoot: true });
        if (!fs.existsSync(fullPath)) return { result: 'Directory not found.' };
        const stat = fs.statSync(fullPath);
        if (!stat.isDirectory()) return { result: 'Error: Target path is a file, not a directory.' };
        const visible = fs
          .readdirSync(fullPath)
          .filter((name) => !name.startsWith('.') && name !== 'reminders.json')
          .sort();
        return { result: JSON.stringify(visible) };
      },
    },
    {
      declaration: {
        name: 'readFile',
        description: 'Read the contents of a Markdown or text file inside the vault.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            filePath: {
              type: 'string',
              description: 'Relative path of the file inside the vault.',
            },
          },
          required: ['filePath'],
        },
      },
      execute: async (args) => {
        const filePath = String(args.filePath || '');
        const fullPath = safeVaultPath(vaultDir, filePath);
        if (!fs.existsSync(fullPath)) return { result: 'File not found.' };
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          return { result: 'Error: Target path is a directory, not a file. Use listFiles instead.' };
        }
        return { result: fs.readFileSync(fullPath, 'utf8') };
      },
    },
    {
      declaration: {
        name: 'createNote',
        description: 'Create a new Markdown note inside the vault (e.g. "08-Travel/Packing-List.md"). Refuses to overwrite an existing file unless overwrite=true.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            filePath: {
              type: 'string',
              description: 'Relative path inside the vault (e.g. "08-Travel/Packing-List.md").',
            },
            content: {
              type: 'string',
              description: 'Markdown content to write into the note.',
            },
            overwrite: {
              type: 'boolean',
              description: 'Set true only when explicitly replacing an existing note.',
            },
          },
          required: ['filePath', 'content'],
        },
      },
      execute: async (args) => {
        const relPath = normalizeRelativeMdPath(String(args.filePath || ''));
        const fullPath = assertWritableVaultFile(vaultDir, relPath);
        const canonicalRel = path.relative(path.resolve(vaultDir), fullPath).replace(/\\/g, '/');
        const overwrite = Boolean(args.overwrite);

        if (fs.existsSync(fullPath) && !overwrite) {
          return {
            result: `Error: "${canonicalRel}" already exists. Use appendToNote to add content or pass overwrite=true.`,
          };
        }

        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        const content = String(args.content ?? '');
        fs.writeFileSync(fullPath, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
        return {
          result: `Created note "${canonicalRel}" (${content.length} chars).`,
          receipt: `Note saved: ${canonicalRel}`,
        };
      },
    },
    {
      declaration: {
        name: 'appendToNote',
        description: 'Append Markdown text to an existing note in the vault (or create it if missing).',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            filePath: {
              type: 'string',
              description: 'Relative path of the note inside the vault.',
            },
            content: {
              type: 'string',
              description: 'Markdown text to append.',
            },
          },
          required: ['filePath', 'content'],
        },
      },
      execute: async (args) => {
        const relPath = normalizeRelativeMdPath(String(args.filePath || ''));
        const fullPath = assertWritableVaultFile(vaultDir, relPath);
        const canonicalRel = path.relative(path.resolve(vaultDir), fullPath).replace(/\\/g, '/');
        const addition = String(args.content ?? '').trim();
        if (!addition) return { result: 'Error: Cannot append empty content.' };

        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        const existing = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';
        const separator = existing.length === 0 ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
        fs.writeFileSync(fullPath, `${existing}${separator}${addition}\n`, 'utf8');
        return {
          result: `Appended ${addition.length} chars to "${canonicalRel}".`,
          receipt: `Note appended: ${canonicalRel}`,
        };
      },
    },
    {
      declaration: {
        name: 'searchVault',
        description: 'Search across ALL folders and Markdown notes in the Obsidian vault by keyword (including Inbox.md and all 10 Life Domain folders).',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Keywords or phrase to search for.',
            },
          },
          required: ['query'],
        },
      },
      execute: async (args) => {
        const query = String(args.query || '');
        return { result: searchVaultMarkdown(vaultDir, query) };
      },
    },
    {
      declaration: {
        name: 'addInboxItem',
        description: 'Capture a task, thought, or note into Inbox.md.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description: 'The task or note text to add to Inbox.md.',
            },
          },
          required: ['text'],
        },
      },
      execute: async (args, ctx) => {
        const cleanText = String(args.text || '').replace(/\r?\n/g, ' ').trim();
        if (!cleanText) return { result: 'Error: Inbox item text cannot be empty.' };

        const inboxPath = ensureInboxExists(vaultDir);
        const dateStr = formatLocalYmd(ctx.now, ctx.timezone);
        const existing = fs.readFileSync(inboxPath, 'utf8');
        const prefix = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
        const line = `- [ ] ${cleanText} _(Added ${dateStr})_`;
        fs.writeFileSync(inboxPath, `${existing}${prefix}${line}\n`, 'utf8');

        return {
          result: `Added to Inbox.md: ${cleanText}`,
          receipt: `Inbox added: "${cleanText}" (Inbox.md)`,
        };
      },
    },
    {
      declaration: {
        name: 'listInboxItems',
        description: 'List open (and optionally completed) items from Inbox.md.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            includeCompleted: {
              type: 'boolean',
              description: 'Set true to include completed [x] items.',
            },
          },
        },
      },
      execute: async (args) => {
        const inboxPath = ensureInboxExists(vaultDir);
        const includeCompleted = Boolean(args.includeCompleted);
        const pattern = includeCompleted ? /^\s*-\s+\[[ xX]\]\s+/ : /^\s*-\s+\[\s\]\s+/;
        const lines = fs
          .readFileSync(inboxPath, 'utf8')
          .split(/\r?\n/)
          .filter((l) => pattern.test(l));

        if (lines.length === 0) {
          return { result: includeCompleted ? 'Inbox has no task items.' : 'Inbox has no open items.' };
        }
        return {
          result: lines.map((l, i) => `${i + 1}. ${l.trim()}`).join('\n'),
        };
      },
    },
    {
      declaration: {
        name: 'completeInboxItem',
        description: 'Mark an open task in Inbox.md as completed ([x]). Refuses to guess if multiple items match.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            matchText: {
              type: 'string',
              description: 'Substring matching the open task to complete.',
            },
          },
          required: ['matchText'],
        },
      },
      execute: async (args, ctx) => {
        const matchText = String(args.matchText || '').trim();
        const inboxPath = ensureInboxExists(vaultDir);
        const lines = fs.readFileSync(inboxPath, 'utf8').split(/\r?\n/);
        const matches = findMatchingTaskIndices(lines, matchText, true);

        if (matches.length === 0) {
          return { result: `No open Inbox item matched "${matchText}".` };
        }
        if (matches.length > 1) {
          const choices = matches.map((i) => `- ${parseTaskLineText(lines[i])}`).join('\n');
          return {
            result: `Multiple open Inbox items matched "${matchText}". Please clarify which one:\n${choices}`,
          };
        }

        const idx = matches[0];
        const taskBody = parseTaskLineText(lines[idx]);
        const doneDate = formatLocalYmd(ctx.now, ctx.timezone);
        lines[idx] = `- [x] ${taskBody} _(Done ${doneDate})_`;
        fs.writeFileSync(inboxPath, lines.join('\n'), 'utf8');

        return {
          result: `Completed Inbox item: ${taskBody}`,
          receipt: `Inbox completed: "${taskBody}" (Inbox.md)`,
        };
      },
    },
    {
      declaration: {
        name: 'removeInboxItem',
        description: 'Delete a task line (open or completed) from Inbox.md. Refuses to guess if multiple items match.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            matchText: {
              type: 'string',
              description: 'Substring matching the Inbox task to remove.',
            },
          },
          required: ['matchText'],
        },
      },
      execute: async (args) => {
        const matchText = String(args.matchText || '').trim();
        const inboxPath = ensureInboxExists(vaultDir);
        const lines = fs.readFileSync(inboxPath, 'utf8').split(/\r?\n/);
        const matches = findMatchingTaskIndices(lines, matchText, false);

        if (matches.length === 0) {
          return { result: `No Inbox item matched "${matchText}".` };
        }
        if (matches.length > 1) {
          const choices = matches.map((i) => `- ${parseTaskLineText(lines[i])}`).join('\n');
          return {
            result: `Multiple Inbox items matched "${matchText}". Please clarify which one:\n${choices}`,
          };
        }

        const idx = matches[0];
        const removedBody = parseTaskLineText(lines[idx]);
        lines.splice(idx, 1);
        fs.writeFileSync(inboxPath, lines.join('\n'), 'utf8');

        return {
          result: `Removed Inbox item: ${removedBody}`,
          receipt: `Inbox removed: "${removedBody}" (Inbox.md)`,
        };
      },
    },
    {
      declaration: {
        name: 'readUserProfile',
        description: 'Read durable user profile facts and preferences from vault/USER.md.',
        parametersJsonSchema: {
          type: 'object',
          properties: {},
        },
      },
      execute: async () => {
        const content = readUserProfileMarkdown(vaultDir);
        return {
          result: content || 'USER.md is empty or not created yet.',
        };
      },
    },
  ];

  if (opts.db) {
    const db = opts.db;
    tools.push({
      declaration: {
        name: 'proposeUserFact',
        description:
          'Propose a durable personal fact or preference to add to vault/USER.md. Queues a 1-tap Telegram approval card instead of writing directly — never claim USER.md was updated until approved.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            fact: {
              type: 'string',
              description: 'Short durable fact or preference (one sentence, max 240 chars).',
            },
            section: {
              type: 'string',
              description: 'Optional USER.md section heading (default: "Preferences & Facts").',
            },
          },
          required: ['fact'],
        },
      },
      execute: async (args, ctx) => {
        const proposal = sanitizeUserFactProposal(args.fact, args.section);
        if (!proposal) {
          return { result: 'Error: Valid fact text is required.' };
        }
        const approvalChatId =
          (ctx.chatId && ctx.chatId !== 'mcp' ? ctx.chatId : db.getPrimaryChatId()) ||
          opts.getFallbackApprovalChatId?.() ||
          '';
        if (!approvalChatId) {
          return {
            result:
              'Error: No primary Telegram chat registered yet. Send /start to Kairos on Telegram first so 1-tap USER.md approvals can be delivered.',
          };
        }
        if (userFactAlreadyExists(readUserProfileMarkdown(vaultDir, 32_000), proposal.fact)) {
          return { result: 'Fact is already recorded in USER.md.' };
        }
        const pendingRows = db.listPendingActions(approvalChatId, 'user_profile');
        const normalizedFact = proposal.fact.trim().toLowerCase();
        for (const existing of pendingRows) {
          try {
            const parsed = JSON.parse(existing.payload_json) as { fact?: string };
            if (typeof parsed.fact === 'string' && parsed.fact.trim().toLowerCase() === normalizedFact) {
              return {
                result: `Fact is already pending approval in USER.md proposal #${existing.id}. Awaiting user 1-tap confirmation on Telegram.`,
              };
            }
          } catch {
            // Ignore malformed pending payload defensively
          }
        }
        const row = db.createPendingAction({
          chatId: approvalChatId,
          kind: 'user_profile',
          sourceKind: ctx.sourceKind || (ctx.chatId === 'mcp' ? 'mcp' : 'chat'),
          payloadJson: JSON.stringify(proposal),
          createdAtMs: ctx.now.getTime(),
        });
        return {
          result: `Proposed USER.md update #${row.id} ([${proposal.section}] "${proposal.fact}"). Awaiting user 1-tap confirmation on Telegram — not written to USER.md yet.`,
        };
      },
    });
  }

  return tools;
}
