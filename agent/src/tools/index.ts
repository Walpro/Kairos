import type { FunctionDeclaration } from '@google/genai';

export interface ToolContext {
  chatId: string;
  timezone: string;
  now: Date;
  sourceKind?: string;
}

export interface ToolExecutionResult {
  result: string;
  receipt?: string;
}

export interface KairosTool {
  declaration: FunctionDeclaration;
  execute(args: Record<string, any>, ctx: ToolContext): Promise<ToolExecutionResult>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, KairosTool>();

  register(tool: KairosTool): void {
    const name = tool.declaration.name;
    if (!name) throw new Error('Tool declaration must have a name');
    if (this.tools.has(name)) {
      throw new Error(`Duplicate tool registration: ${name}`);
    }
    this.tools.set(name, tool);
  }

  registerAll(tools: KairosTool[]): void {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  replaceAll(tools: KairosTool[]): void {
    const next = new Map<string, KairosTool>();
    for (const tool of tools) {
      const name = tool.declaration.name;
      if (!name) throw new Error('Tool declaration must have a name');
      if (next.has(name)) {
        throw new Error(`Duplicate tool registration: ${name}`);
      }
      next.set(name, tool);
    }
    this.tools.clear();
    for (const [k, v] of next) {
      this.tools.set(k, v);
    }
  }

  getDeclarations(): FunctionDeclaration[] {
    return Array.from(this.tools.values()).map((t) => t.declaration);
  }

  async execute(
    name: string,
    args: Record<string, any>,
    ctx: ToolContext
  ): Promise<ToolExecutionResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { result: `Error: Unknown tool "${name}".` };
    }
    try {
      return await tool.execute(args || {}, ctx);
    } catch (err: any) {
      return { result: `Error: ${err?.message || String(err)}` };
    }
  }
}

export function formatLocalYmd(date: Date, timezone: string): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(date);
}

export function formatLocalDateTime(date: Date, timezone: string): string {
  return date.toLocaleString('en-GB', {
    timeZone: timezone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}
