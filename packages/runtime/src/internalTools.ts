import { withSpan } from 'tracing/span';
import { canonical } from './actions.js';
import type { SessionState } from './kernel.js';
import type { HarnessExtension } from './kernel.js';
import { storableText } from './storableText.js';
import type { Tool, ToolContext } from './tools.js';

const nameOk = /^[a-zA-Z][\w.-]{0,127}$/;
export function internalToolsFor(extensions: readonly HarnessExtension[], state: SessionState): Tool[] {
  const tools: Tool[] = [];
  for (const extension of extensions) {
    const produced = extension.internalTools?.(structuredClone(state)) ?? [];
    for (const tool of produced) {
      const schema = tool?.schema as { parse?: unknown } | undefined;
      if (!tool || !nameOk.test(tool.name) || tool.definition?.name !== tool.name || typeof tool.run !== 'function' || typeof tool.sideEffect !== 'boolean' || typeof schema?.parse !== 'function') throw new Error('INVALID_INPUT');
      if (tools.some(existing => existing.name === tool.name)) throw new Error('INVALID_INPUT');
      tools.push(tool);
    }
  }
  return tools;
}
export async function runInternalTool(tool: Tool, args: unknown, ctx: ToolContext): Promise<unknown> {
  const value = await withSpan(tool.traceKind ?? 'tool', { 'holdfast.run_id': ctx.runId }, async () => await tool.run(structuredClone(args), ctx) ?? null);
  canonical(value);
  return storableText(value);
}
