import { createBm25 } from 'rag/bm25';
import type { HarnessExtension, SessionState } from 'runtime/kernel';
import { defineTool } from 'runtime/tools';
import { z } from 'zod';

type Transcript = SessionState['checkpoint']['messages'];

const SEARCH_LIMIT = 5;
const SEARCH_TOOL = 'search_tools';

export interface SearchableTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const querySchema = z.object({
  query: z.string().min(1).max(2000),
}).strict();

function cloneParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(parameters)) as Record<string, unknown>;
}

function cloneTool(tool: SearchableTool): SearchableTool {
  return { name: tool.name, description: tool.description, parameters: cloneParameters(tool.parameters) };
}

/** BM25 over tool name and description. At most five matches, highest score first, id ascending on a tie. */
export function searchTools(tools: readonly SearchableTool[], query: string): SearchableTool[] {
  if (tools.length === 0 || query.length === 0) return [];
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  const hits = createBm25(tools.map(tool => ({ id: tool.name, text: `${tool.name}\n${tool.description}` }))).search(query, SEARCH_LIMIT);
  return hits.flatMap(hit => {
    const tool = byName.get(hit.id);
    return tool ? [cloneTool(tool)] : [];
  });
}

function answered(messages: Transcript): Set<string> {
  return new Set(messages.filter(message => message.role === 'tool' && message.toolCallId).map(message => message.toolCallId!));
}

function queriesOf(messages: Transcript): string[] {
  const done = answered(messages);
  const queries: string[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const call of message.toolCalls ?? []) {
      if (call.name !== SEARCH_TOOL || !done.has(call.id)) continue;
      const parsed = querySchema.safeParse(call.args);
      if (parsed.success) queries.push(parsed.data.query);
    }
  }
  return queries;
}

function activatedNames(state: SessionState, catalog: readonly SearchableTool[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    names.push(name);
  };
  for (const name of state.activeTools) add(name);
  for (const query of queriesOf(state.checkpoint.messages)) {
    for (const hit of searchTools(catalog, query)) add(hit.name);
  }
  return names;
}

/**
 * Stable system-prompt text for an on-demand session: the task tools exist, are not loaded, and
 * search_tools loads them. It names no tool and shows no schema. An empty catalog gets no text.
 */
function catalogPrompt(count: number): string {
  if (count === 0) return '';
  const tools = count === 1 ? '1 task tool that is' : `${count} task tools that are`;
  return `This session has ${tools} not loaded yet. Call ${SEARCH_TOOL} with a short query; it searches tool names and descriptions and loads up to ${SEARCH_LIMIT} matching tools, with their schemas, for the rest of this session. Load a task tool with ${SEARCH_TOOL} before you call it.`;
}

export function toolSearchExtension(tools: readonly SearchableTool[]): HarnessExtension {
  const catalog = tools.map(cloneTool);
  if (new Set(catalog.map(tool => tool.name)).size !== catalog.length) throw new Error('INVALID_TOOL');
  const prompt = catalogPrompt(catalog.length);
  const search = defineTool({
    name: SEARCH_TOOL,
    description: 'Searches tool names and descriptions and activates the top 5 matches for this session.',
    schema: querySchema,
    sideEffect: false,
    async run(args) {
      return { tools: searchTools(catalog, args.query) };
    },
  });
  return {
    name: 'tool-search',
    systemPromptSection: () => prompt,
    internalTools: () => [search],
    async prepareContext(state) {
      return { ...state, activeTools: activatedNames(state, catalog) };
    },
  };
}
