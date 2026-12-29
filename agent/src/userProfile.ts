import * as fs from 'fs';
import type { KairosDb, PendingActionRow } from './db';
import { stripSpoofedReceipts } from './runtime';
import { safeVaultPath } from './security';

export const MAX_USER_FACT_CHARS = 240;
export const MAX_USER_SECTION_CHARS = 60;
export const MAX_USER_MD_PROMPT_CHARS = 4_000;
export const DEFAULT_USER_SECTION = 'Preferences & Facts';
const MAX_CALLBACK_DATA_BYTES = 64;

export type UserProfileDecision = 'save' | 'ignore';

export interface UserFactProposal {
  fact: string;
  section: string;
}

export function buildUserProfileCallbackData(
  decision: UserProfileDecision,
  pendingId: number
): string {
  if (!Number.isSafeInteger(pendingId) || pendingId <= 0) {
    throw new Error(`Invalid pending user profile ID: ${pendingId}`);
  }
  const cb = `up:${decision}:${pendingId}`;
  if (Buffer.byteLength(cb, 'utf8') > MAX_CALLBACK_DATA_BYTES) {
    throw new Error(`Callback data exceeds ${MAX_CALLBACK_DATA_BYTES} bytes`);
  }
  return cb;
}

export function parseUserProfileCallbackData(
  raw: string
): { decision: UserProfileDecision; pendingId: number } | null {
  const m = /^up:(save|ignore):(\d+)$/.exec(raw.trim());
  if (!m) return null;
  const pendingId = Number(m[2]);
  if (!Number.isSafeInteger(pendingId) || pendingId <= 0) return null;
  return { decision: m[1] as UserProfileDecision, pendingId };
}

function cleanSingleLine(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const stripped = stripSpoofedReceipts(
    raw
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFE0E\uFE0F\uFEFF]/g, '')
      .replace(/<\/?untrusted_[a-z_]*content[^>]*>/gi, '')
  );
  const single = stripped
    .replace(/[\x00-\x1F\x7F\u0085\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (single.length <= maxLen) return single;
  return single.slice(0, maxLen - 1).trimEnd() + '…';
}

export function sanitizeUserFactProposal(
  rawFact: unknown,
  rawSection?: unknown
): UserFactProposal | null {
  const factRaw = cleanSingleLine(rawFact, MAX_USER_FACT_CHARS).replace(/^[-*•+#\s]+/, '').trim();
  if (!factRaw) return null;

  const sectionClean = cleanSingleLine(rawSection, MAX_USER_SECTION_CHARS)
    .replace(/[#]+/g, '')
    .replace(/^[-*•+\s]+/, '')
    .trim();
  const section = sectionClean || DEFAULT_USER_SECTION;

  return { fact: factRaw, section };
}

export function readUserProfileMarkdown(
  vaultDir: string,
  maxChars: number = MAX_USER_MD_PROMPT_CHARS
): string {
  let fullPath: string;
  try {
    fullPath = safeVaultPath(vaultDir, 'USER.md');
  } catch {
    return '';
  }
  if (!fs.existsSync(fullPath)) return '';
  try {
    if (fs.lstatSync(fullPath).isSymbolicLink()) return '';
    const raw = fs.readFileSync(fullPath, 'utf8');
    const cleaned = stripSpoofedReceipts(
      raw.replace(/<\/?untrusted_(?:web|calendar|dropzone)_content[^>]*>/gi, '')
    ).trim();
    if (cleaned.length <= maxChars) return cleaned;
    return cleaned.slice(0, maxChars - 1).trimEnd() + '…';
  } catch {
    return '';
  }
}

export function userFactAlreadyExists(existingMarkdown: string, fact: string): boolean {
  const target = fact.trim().toLowerCase();
  if (!target || !existingMarkdown) return false;
  for (const line of existingMarkdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/^[-*•]\s+/.test(trimmed)) continue;
    const body = trimmed.replace(/^[-*•]\s+/, '').trim().toLowerCase();
    if (body === target) return true;
  }
  return false;
}

export function formatUserProfileProposalCard(
  pendingId: number,
  proposal: UserFactProposal
): string {
  return [
    `🪪 USER.md Profile Proposal #${pendingId}`,
    `Section: ${proposal.section}`,
    `• ${proposal.fact}`,
    '',
    'Tap to save to vault/USER.md or discard:',
  ].join('\n');
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function insertFactIntoUserMarkdown(
  existing: string,
  proposal: UserFactProposal
): { updated: string; added: boolean } {
  if (userFactAlreadyExists(existing, proposal.fact)) {
    return { updated: existing, added: false };
  }

  const bullet = `- ${proposal.fact}`;
  if (!existing.trim()) {
    return {
      updated: `# User Profile\n\n## ${proposal.section}\n${bullet}\n`,
      added: true,
    };
  }

  const lines = existing.replace(/\r\n/g, '\n').split('\n');
  const headingRe = new RegExp(`^##\\s+${escapeRegex(proposal.section)}\\s*$`, 'i');
  const sectionIdx = lines.findIndex((line) => headingRe.test(line.trim()));

  if (sectionIdx === -1) {
    const trimmed = existing.replace(/\r\n/g, '\n').trimEnd();
    return {
      updated: `${trimmed}\n\n## ${proposal.section}\n${bullet}\n`,
      added: true,
    };
  }

  // Find end of this section (line before next heading or EOF), trim trailing blanks inside section
  let endIdx = lines.length;
  for (let i = sectionIdx + 1; i < lines.length; i++) {
    if (/^#{1,2}\s+/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  let insertAt = endIdx;
  while (insertAt > sectionIdx + 1 && lines[insertAt - 1].trim() === '') {
    insertAt--;
  }
  lines.splice(insertAt, 0, bullet);
  const joined = lines.join('\n').replace(/\n{3,}/g, '\n\n');
  return {
    updated: joined.endsWith('\n') ? joined : `${joined}\n`,
    added: true,
  };
}

export type CommitUserProfileResult =
  | { outcome: 'not_found'; message: string }
  | { outcome: 'already_resolved'; message: string; row: PendingActionRow }
  | {
      outcome: 'resolved';
      decision: UserProfileDecision;
      replyText: string;
      receipts: string[];
      row: PendingActionRow;
    };

export function commitUserProfileDecision(
  deps: { db: KairosDb; vaultDir: string; now?: Date },
  input: { pendingId: number; chatId: string; decision: UserProfileDecision }
): CommitUserProfileResult {
  const now = deps.now ?? new Date();
  const status = input.decision === 'save' ? 'confirmed' : 'ignored';
  const resolution = input.decision === 'save' ? 'save_all' : 'ignore';

  const txResult = deps.db.resolvePendingActionAtomically(
    {
      id: input.pendingId,
      chatId: input.chatId,
      kind: 'user_profile',
      status,
      resolution,
      resolvedAtMs: now.getTime(),
    },
    (row) => {
      if (input.decision === 'ignore') {
        return { added: false, receipt: null as string | null, proposal: null as UserFactProposal | null };
      }

      const rawParsed = JSON.parse(row.payload_json);
      const proposal = sanitizeUserFactProposal(rawParsed?.fact, rawParsed?.section);
      if (!proposal) {
        throw new Error('Stored USER.md proposal is invalid');
      }

      const userPath = safeVaultPath(deps.vaultDir, 'USER.md');
      let existed = false;
      let prevContent: Buffer | null = null;
      if (fs.existsSync(userPath)) {
        if (fs.lstatSync(userPath).isSymbolicLink()) {
          throw new Error('USER.md must not be a symlink');
        }
        existed = true;
        prevContent = fs.readFileSync(userPath);
      }

      try {
        const existingText = prevContent ? prevContent.toString('utf8') : '';
        const { updated, added } = insertFactIntoUserMarkdown(existingText, proposal);
        if (!added) {
          return { added: false, receipt: null as string | null, proposal };
        }
        fs.writeFileSync(userPath, updated, 'utf8');
        const receipt = `USER.md updated [${proposal.section}]: "${proposal.fact}"`;
        deps.db.recordVerifiedAction({
          chatId: input.chatId,
          surface: 'confirm_card',
          toolName: 'userProfileSave',
          receipt,
          modelUsed: row.model_used,
          createdAtMs: now.getTime(),
        });
        return { added: true, receipt, proposal };
      } catch (err) {
        try {
          if (existed && prevContent !== null) {
            fs.writeFileSync(userPath, prevContent);
          } else if (!existed && fs.existsSync(userPath)) {
            fs.unlinkSync(userPath);
          }
        } catch {
          // Best-effort rollback
        }
        throw err;
      }
    }
  );

  if (txResult.outcome === 'not_found') {
    return { outcome: 'not_found', message: 'Profile proposal not found.' };
  }
  if (txResult.outcome === 'already_resolved') {
    return { outcome: 'already_resolved', message: 'Already processed.', row: txResult.row };
  }

  if (input.decision === 'ignore') {
    return {
      outcome: 'resolved',
      decision: 'ignore',
      receipts: [],
      replyText: `Discarded USER.md proposal #${input.pendingId}.`,
      row: txResult.row,
    };
  }

  const { added, receipt, proposal } = txResult.value;
  if (!added || !receipt) {
    return {
      outcome: 'resolved',
      decision: 'save',
      receipts: [],
      replyText: `Fact was already present in USER.md: "${proposal?.fact || ''}".`,
      row: txResult.row,
    };
  }

  return {
    outcome: 'resolved',
    decision: 'save',
    receipts: [receipt],
    replyText: `Saved to USER.md.\n\n──────────────\n✅ Verified Actions:\n• ${receipt}`,
    row: txResult.row,
  };
}
