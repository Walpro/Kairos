import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import type { KairosDb, PendingActionRow } from './db';
import { LOCAL_FALLBACK_CHAT_ID } from './delivery';
import type { CalendarProvider } from './providers/calendar';
import { safeVaultPath } from './security';
import { ToolRegistry } from './tools';
import { createCheckinTools } from './tools/checkinTools';
import { createStateTools } from './tools/stateTools';
import { createVaultTools } from './tools/vaultTools';
import { readUserProfileMarkdown } from './userProfile';

export const MIN_MCP_TOKEN_LENGTH = 16;
export const MAX_MCP_BODY_BYTES = 256 * 1024; // 256 KiB
export const SUPPORTED_MCP_VERSIONS = ['2025-03-26', '2024-11-05'] as const;

export function isMcpTokenConfigured(token: string | undefined): boolean {
  return Boolean(token && token.trim().length >= MIN_MCP_TOKEN_LENGTH);
}

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function verifyMcpBearerAuth(
  authHeader: string | undefined,
  expectedToken: string | undefined
): boolean {
  if (!isMcpTokenConfigured(expectedToken) || !authHeader) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const providedHash = sha256(match[1]);
  const expectedHash = sha256(expectedToken!.trim());
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

const MAX_MCP_BATCH_SIZE = 20;

function isValidPortString(portStr: string): boolean {
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return false;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function extractHostWithoutPort(rawHost: string): string | null {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return null;

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const host = trimmed.slice(1, closeIdx);
    const tail = trimmed.slice(closeIdx + 1);
    if (tail && (!tail.startsWith(':') || !isValidPortString(tail.slice(1)))) return null;
    return host;
  }

  const parts = trimmed.split(':');
  if (parts.length > 2) return null;
  if (parts.length === 2 && !isValidPortString(parts[1])) return null;
  return parts[0];
}

export function isLocalOrTailscaleHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host.endsWith('.')) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;

  const ipv4Match =
    /^(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])\.(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])\.(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])\.(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/.exec(
      host
    );
  if (!ipv4Match) return false;
  const octets = host.split('.').map(Number);
  // Tailscale CGNAT range 100.64.0.0/10
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

export function isAllowedMcpHostOrOrigin(
  hostHeader: string | undefined,
  originHeader: string | undefined
): boolean {
  if (!hostHeader) return false;
  const hostname = extractHostWithoutPort(hostHeader);
  if (!hostname || !isLocalOrTailscaleHostname(hostname)) {
    return false;
  }

  if (originHeader) {
    try {
      const originUrl = new URL(originHeader);
      if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
        return false;
      }
      if (!isLocalOrTailscaleHostname(originUrl.hostname)) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

export interface KairosMcpDeps {
  authToken?: string;
  vaultDir: string;
  timezone: string;
  db: KairosDb;
  calendarProvider: CalendarProvider;
  nowFn?: () => Date;
  onUserProfileProposalCreated?: (row: PendingActionRow) => Promise<void>;
  resolveDefaultChatId?: () => string;
  getFallbackApprovalChatId?: () => string | null;
  fallbackHandler?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> | void;
}

export function createMcpToolRegistry(deps: Omit<KairosMcpDeps, 'authToken' | 'nowFn'>): ToolRegistry {
  const registry = new ToolRegistry();

  // Vault tools (includes readUserProfile & proposeUserFact; protected files stay blocked)
  registry.registerAll(
    createVaultTools(deps.vaultDir, {
      db: deps.db,
      getFallbackApprovalChatId: deps.getFallbackApprovalChatId,
    })
  );

  // State tools — guard scheduleReminder when no Telegram primary chat exists yet
  const stateTools = createStateTools(deps.db).map((tool) => {
    if (tool.declaration.name !== 'scheduleReminder') return tool;
    return {
      ...tool,
      execute: async (args: Record<string, any>, ctx: any) => {
        if (
          !ctx.chatId ||
          ctx.chatId === 'mcp' ||
          (ctx.chatId !== LOCAL_FALLBACK_CHAT_ID && !deps.db.getPrimaryChatId())
        ) {
          return {
            result:
              'Error: No primary Telegram chat registered yet. Send /start to Kairos on Telegram first so reminders have a target chat.',
          };
        }
        return tool.execute(args, ctx);
      },
    };
  });
  registry.registerAll(stateTools);
  registry.registerAll(createCheckinTools(deps.vaultDir, deps.calendarProvider));

  // Read-only calendar view (never exposes calendar write/delete tools over MCP)
  registry.register({
    declaration: {
      name: 'listCalendarEvents',
      description: 'Read upcoming calendar events from the configured Kairos calendar backend (read-only).',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          maxResults: {
            type: 'number',
            description: 'Maximum number of events to return (default 15).',
          },
          timeMinIso: {
            type: 'string',
            description: 'Optional ISO 8601 start bound.',
          },
          timeMaxIso: {
            type: 'string',
            description: 'Optional ISO 8601 end bound.',
          },
        },
      },
    },
    execute: async (args, ctx) => {
      const text = await deps.calendarProvider.listEvents({
        maxResults: typeof args.maxResults === 'number' ? args.maxResults : 15,
        timeMinIso: typeof args.timeMinIso === 'string' ? args.timeMinIso : undefined,
        timeMaxIso: typeof args.timeMaxIso === 'string' ? args.timeMaxIso : undefined,
        timezone: ctx.timezone,
        now: ctx.now,
      });
      return { result: text };
    },
  });

  // Trust audit ledger view
  registry.register({
    declaration: {
      name: 'listActionLedger',
      description: 'List recent verified actions recorded in Kairos SQLite action_ledger.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          limit: {
            type: 'number',
            description: 'Maximum number of ledger entries to return (1-100, default 20).',
          },
          surface: {
            type: 'string',
            description: 'Optional surface filter (telegram, pwa, confirm_card, mcp, cron).',
          },
        },
      },
    },
    execute: async (args) => {
      const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 20;
      const limit = Math.max(1, Math.min(100, Math.floor(rawLimit)));
      const surfaceFilter =
        typeof args.surface === 'string' && args.surface.trim()
          ? args.surface.trim().toLowerCase()
          : undefined;
      const rows = deps.db.listRecentVerifiedActions(limit, undefined, surfaceFilter);
      return { result: JSON.stringify(rows, null, 2) };
    },
  });

  return registry;
}

const MCP_RESOURCES = [
  {
    uri: 'kairos://vault/USER.md',
    name: 'USER.md',
    description: 'Durable user profile facts and preferences.',
    mimeType: 'text/markdown',
  },
  {
    uri: 'kairos://vault/SOUL.md',
    name: 'SOUL.md',
    description: 'Kairos persona and operating principles.',
    mimeType: 'text/markdown',
  },
  {
    uri: 'kairos://vault/Inbox.md',
    name: 'Inbox.md',
    description: 'Open and completed tasks captured into Inbox.',
    mimeType: 'text/markdown',
  },
  {
    uri: 'kairos://ledger/recent',
    name: 'Recent Action Ledger',
    description: 'Last 20 verified mutating actions recorded in SQLite.',
    mimeType: 'application/json',
  },
];

function safeReadVaultFileForMcp(vaultDir: string, relFile: string): string {
  const fullPath = safeVaultPath(vaultDir, relFile);
  if (!fs.existsSync(fullPath)) return '';
  if (fs.lstatSync(fullPath).isSymbolicLink()) {
    throw new Error(`Refusing to read symlinked file: ${relFile}`);
  }
  return fs.readFileSync(fullPath, 'utf8');
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

function writeJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function readJsonBodyWithLimit(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const clHeader = req.headers['content-length'];
    if (clHeader) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > maxBytes) {
        req.resume();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export function createKairosMcpServer(deps: KairosMcpDeps): http.Server {
  const nowFn = deps.nowFn ?? (() => new Date());
  const registry = createMcpToolRegistry(deps);

  async function handleRpcMessage(msg: JsonRpcRequest): Promise<Record<string, any> | null> {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: msg?.id ?? null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const isNotification = msg.id === undefined;
    const id = msg.id ?? null;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    const now = nowFn();

    if (msg.method === 'notifications/initialized' || isNotification) {
      return null;
    }

    switch (msg.method) {
      case 'initialize': {
        const requestedVersion =
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion =
          requestedVersion === '2024-11-05' ? '2024-11-05' : SUPPORTED_MCP_VERSIONS[0];
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'kairos-personal-mcp', version: '2.0.0' },
          },
        };
      }

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: MCP_RESOURCES } };

      case 'resources/read': {
        const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
        try {
          if (uri === 'kairos://vault/USER.md') {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  { uri, mimeType: 'text/markdown', text: readUserProfileMarkdown(deps.vaultDir, 32_000) },
                ],
              },
            };
          }
          if (uri === 'kairos://vault/SOUL.md') {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  { uri, mimeType: 'text/markdown', text: safeReadVaultFileForMcp(deps.vaultDir, 'SOUL.md') },
                ],
              },
            };
          }
          if (uri === 'kairos://vault/Inbox.md') {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  { uri, mimeType: 'text/markdown', text: safeReadVaultFileForMcp(deps.vaultDir, 'Inbox.md') },
                ],
              },
            };
          }
          if (uri === 'kairos://ledger/recent') {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: 'application/json',
                    text: JSON.stringify(deps.db.listRecentVerifiedActions(20), null, 2),
                  },
                ],
              },
            };
          }
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32002, message: `Resource not found: ${uri}` },
          };
        } catch (err: any) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: err?.message || String(err) },
          };
        }
      }

      case 'tools/list': {
        const tools = registry.getDeclarations().map((d) => ({
          name: d.name,
          description: d.description || '',
          inputSchema: d.parametersJsonSchema || { type: 'object', properties: {} },
        }));
        return { jsonrpc: '2.0', id, result: { tools } };
      }

      case 'tools/call': {
        const toolName = typeof params.name === 'string' ? params.name.trim() : '';
        const known = registry.getDeclarations().some((d) => d.name === toolName);
        if (!known) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown tool: ${toolName}` },
          };
        }
        const toolArgs =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, any>)
            : {};
        const targetChatId = deps.resolveDefaultChatId
          ? deps.resolveDefaultChatId()
          : deps.db.getPrimaryChatId() || 'mcp';
        const execResult = await registry.execute(toolName, toolArgs, {
          chatId: targetChatId,
          timezone: deps.timezone,
          now,
          sourceKind: 'mcp',
        });
        if (execResult.receipt) {
          deps.db.recordVerifiedAction({
            chatId: targetChatId,
            surface: 'mcp',
            toolName,
            receipt: execResult.receipt,
            modelUsed: 'mcp-client',
            createdAtMs: now.getTime(),
          });
        }
        if (toolName === 'proposeUserFact' && deps.onUserProfileProposalCreated && targetChatId !== 'mcp') {
          const undelivered = deps.db.listUndeliveredPendingActions(targetChatId, 'user_profile');
          for (const row of undelivered) {
            await deps.onUserProfileProposalCreated(row).catch((err) => {
              console.warn('[MCP] Failed delivering USER.md proposal card:', err?.message || err);
            });
          }
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: execResult.result }],
            isError: execResult.result.startsWith('Error:'),
          },
        };
      }

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        };
    }
  }

  return http.createServer(async (req, res) => {
    const reqPath = (req.url || '').split('?')[0];
    if (reqPath !== '/mcp') {
      if (deps.fallbackHandler) {
        try {
          await deps.fallbackHandler(req, res);
        } catch {
          if (!res.headersSent) {
            writeJson(res, 500, { error: 'Internal server error' });
          } else {
            res.end();
          }
        }
        return;
      }
      writeJson(res, 404, { error: 'Not found' });
      return;
    }

    if (!isAllowedMcpHostOrOrigin(req.headers.host, req.headers.origin)) {
      writeJson(res, 403, { error: 'Forbidden host or origin' });
      return;
    }

    if (!verifyMcpBearerAuth(req.headers.authorization, deps.authToken)) {
      writeJson(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      return;
    }

    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
      return;
    }

    const mediaType = String(req.headers['content-type'] || '')
      .toLowerCase()
      .split(';')[0]
      .trim();
    if (mediaType !== 'application/json') {
      writeJson(res, 415, { error: 'Content-Type must be application/json' });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readJsonBodyWithLimit(req, MAX_MCP_BODY_BYTES);
    } catch (err: any) {
      if (err?.message === 'PAYLOAD_TOO_LARGE') {
        writeJson(
          res,
          413,
          { error: `Payload exceeds ${MAX_MCP_BODY_BYTES} bytes` },
          { Connection: 'close' }
        );
      } else {
        writeJson(res, 400, { error: 'Failed reading request body' });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }
      if (parsed.length > MAX_MCP_BATCH_SIZE) {
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32600,
            message: `Batch size exceeds maximum of ${MAX_MCP_BATCH_SIZE}`,
          },
        });
        return;
      }
      const responses: Record<string, any>[] = [];
      for (const item of parsed) {
        const out = await handleRpcMessage(item as JsonRpcRequest);
        if (out !== null) responses.push(out);
      }
      if (responses.length === 0) {
        res.writeHead(202, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end();
        return;
      }
      writeJson(res, 200, responses);
      return;
    }

    const single = await handleRpcMessage(parsed as JsonRpcRequest);
    if (single === null) {
      res.writeHead(202, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end();
      return;
    }
    writeJson(res, 200, single);
  });
}
