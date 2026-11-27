import type { ChatChunk, ChatRequest, ModelClient, ToolCall } from '../../../models/src/types.js';
import type { Hook, HookDecision } from '../../../runtime/src/hooks.js';

export const JSON_REPAIR_HOOK = 'json-repair';

type SchemaParser = { safeParse(value: unknown): { success: true; data: unknown } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } };
export type RepairTool = { name: string; parameters?: Record<string, unknown>; schema?: SchemaParser };
export type InvalidCall = { id: string; name: string; error: 'malformed_json' | 'unknown_tool'; args?: unknown };
export type ModelTurn = {
  text: string;
  toolCalls: ToolCall[];
  invalidToolCalls: InvalidCall[];
  toolCallOrder?: string[];
  accounting: ChatChunk['accounting'] | null;
  usage: ChatChunk['usage'] | null;
};

/** PostModel hook. A deny reason is the validation error; the step loop rewrites once. */
export function jsonRepairHook(): Hook {
  return {
    name: JSON_REPAIR_HOOK,
    events: ['PostModel'],
    async run(_ctx, payload): Promise<HookDecision> {
      const issue = issueFromPayload(payload);
      if (!issue) return { kind: 'allow' };
      return { kind: 'deny', reason: issue.slice(0, 500) };
    },
  };
}

export function toolCallIssue(turn: Pick<ModelTurn, 'toolCalls' | 'invalidToolCalls'>, tools: readonly RepairTool[]): string | undefined {
  for (const call of turn.invalidToolCalls) {
    if (call.error === 'malformed_json') return `malformed JSON in tool call ${call.id} (${call.name})`;
  }
  for (const call of turn.toolCalls) {
    const tool = tools.find(item => item.name === call.name);
    if (!tool) continue;
    if (tool.schema) {
      const parsed = tool.schema.safeParse(call.args);
      if (!parsed.success) return `${call.name}: ${parsed.error.issues.map(issue => `${issue.path.length ? issue.path.join('.') : 'value'}: ${issue.message}`).join('; ')}`;
    } else if (tool.parameters && Object.keys(tool.parameters).length > 0) {
      const issue = jsonSchemaIssue(call.args, tool.parameters);
      if (issue) return `${call.name}: ${issue}`;
    }
  }
  return undefined;
}

export async function collectTurn(model: ModelClient, request: ChatRequest, opts: { signal: AbortSignal; run_id?: string; call_id?: string }): Promise<ModelTurn> {
  const turn: ModelTurn = { text: '', toolCalls: [], invalidToolCalls: [], accounting: null, usage: null };
  let hasContent = false;
  const streamed = { signal: opts.signal, ...(opts.run_id !== undefined ? { run_id: opts.run_id } : {}), ...(opts.call_id !== undefined ? { call_id: opts.call_id } : {}) };
  for await (const chunk of model.stream(request, streamed)) {
    if (chunk.text !== undefined || chunk.toolCalls?.length || chunk.invalidToolCalls?.length) hasContent = true;
    turn.text += chunk.text ?? '';
    turn.toolCalls.push(...(chunk.toolCalls ?? []));
    turn.invalidToolCalls.push(...(chunk.invalidToolCalls ?? []));
    if (chunk.accounting) turn.accounting = chunk.accounting;
    if (chunk.usage) turn.usage = chunk.usage;
    if (chunk.toolCallOrder && chunk.toolCallOrder.length > 0) turn.toolCallOrder = [...chunk.toolCallOrder];
  }
  if (!hasContent) throw Object.assign(new Error('INVALID_MODEL_RESPONSE'), { code: 'INVALID_MODEL_RESPONSE', accounting: turn.accounting, invalidToolCalls: turn.invalidToolCalls });
  return turn;
}

/** The one rewrite request. Undefined when the turn has nothing to repair. */
export function repairRequest(request: ChatRequest, first: Pick<ModelTurn, 'text' | 'toolCalls' | 'invalidToolCalls'>, tools: readonly RepairTool[]): ChatRequest | undefined {
  const issue = toolCallIssue(first, tools);
  if (!issue) return undefined;
  return {
    ...request,
    messages: [
      ...request.messages,
      { role: 'assistant', content: first.text, ...(first.toolCalls.length > 0 ? { toolCalls: first.toolCalls } : {}) },
      { role: 'user', content: `Tool call JSON failed validation (${issue}). Rewrite the tool call once with arguments that parse as JSON and match the schema.` },
    ],
  };
}

/** Ask the model to rewrite a bad tool call once. A second failure is that later turn, unmodified. */
export async function repairOnce(model: ModelClient, request: ChatRequest, first: Pick<ModelTurn, 'text' | 'toolCalls' | 'invalidToolCalls'> & Partial<Pick<ModelTurn, 'accounting' | 'usage'>>, opts: { signal: AbortSignal; run_id?: string; call_id?: string }, tools: readonly RepairTool[]): Promise<{ turn: ModelTurn; attempts: number }> {
  const retry = repairRequest(request, first, tools);
  if (!retry) {
    const turn: ModelTurn = { text: first.text, toolCalls: first.toolCalls, invalidToolCalls: first.invalidToolCalls, accounting: first.accounting ?? null, usage: first.usage ?? null };
    if ('toolCallOrder' in first && Array.isArray(first.toolCallOrder)) turn.toolCallOrder = first.toolCallOrder.filter((id): id is string => typeof id === 'string');
    return { turn, attempts: 1 };
  }
  return { turn: await collectTurn(model, retry, opts), attempts: 2 };
}

function issueFromPayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return 'malformed JSON in tool call';
  const body = payload as { response?: { toolCalls?: ToolCall[]; invalidToolCalls?: InvalidCall[] }; tools?: RepairTool[] };
  const response = body.response;
  if (!response) return undefined;
  return toolCallIssue({ toolCalls: response.toolCalls ?? [], invalidToolCalls: response.invalidToolCalls ?? [] }, body.tools ?? []);
}

function jsonSchemaIssue(value: unknown, schema: Record<string, unknown>, path = ''): string | undefined {
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return `${path || 'value'} is not an allowed value`;
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return `${path || 'value'} must be an object`;
    const record = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === 'string') : [];
    for (const key of required) if (!Object.hasOwn(record, key)) return `${path}${key} is required`;
    const properties = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties) ? schema.properties as Record<string, Record<string, unknown>> : {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) if (!Object.hasOwn(properties, key)) return `${path}${key} is not allowed`;
    }
    for (const [key, property] of Object.entries(properties)) {
      if (!Object.hasOwn(record, key) || !property || typeof property !== 'object') continue;
      const issue = jsonSchemaIssue(record[key], property, `${path}${key}.`);
      if (issue) return issue;
    }
    return undefined;
  }
  if (schema.type === 'string') return typeof value === 'string' ? undefined : `${path || 'value'} must be a string`;
  if (schema.type === 'integer') return typeof value === 'number' && Number.isInteger(value) ? undefined : `${path || 'value'} must be an integer`;
  if (schema.type === 'number') return typeof value === 'number' && Number.isFinite(value) ? undefined : `${path || 'value'} must be a number`;
  if (schema.type === 'boolean') return typeof value === 'boolean' ? undefined : `${path || 'value'} must be a boolean`;
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return `${path || 'value'} must be an array`;
    const items = schema.items;
    if (items && typeof items === 'object' && !Array.isArray(items)) {
      for (let index = 0; index < value.length; index += 1) {
        const issue = jsonSchemaIssue(value[index], items as Record<string, unknown>, `${path}${index}.`);
        if (issue) return issue;
      }
    }
    return undefined;
  }
  return undefined;
}
