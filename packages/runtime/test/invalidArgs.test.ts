import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import type { ChatChunk, ChatRequest, ModelClient } from 'models/types';
import { argumentProblems, createHarness, NOT_EXECUTED_NOTE } from '../src/kernel.js';
import { runAgent } from '../src/loop.js';
import { defineTool, type Tool } from '../src/tools.js';
import { task } from './helpers.js';
import { harnessDatabase } from './harnessDb.js';
import { buildScenario, counterSchema, counts, crashProfile } from './harnessFixtures.js';
import { expectKilledAt, spawnHarness } from './harnessSpawn.js';

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('runtime-invalid-args'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

type Messages = { role: string; content: string; toolCallId?: string; toolCalls?: { id: string; args: unknown }[] }[];
function model(chunks: ChatChunk[], requests: ChatRequest[] = []): ModelClient {
  let index = 0;
  return { async *stream(request) { requests.push(structuredClone(request)); yield chunks[Math.min(index++, chunks.length - 1)]!; } };
}
function counter(runs = { n: 0 }, name = 'counter.get'): Tool {
  return defineTool({ name, description: 'fixture', schema: counterSchema, sideEffect: false, async run() { runs.n++; return 1; } });
}
/** The Slack search schema before A5.6-fix2, as an MCP tool reaches the kernel: an opaque validator plus the published JSON Schema. */
const searchParameters = {
  type: 'object',
  properties: { query: { type: 'string', minLength: 1, maxLength: 1000 }, cursor: { type: 'string', pattern: '^(0|[1-9][0-9]{0,4})$' } },
  required: ['query'], additionalProperties: false,
};
function poolLike(runs = { n: 0 }): Tool {
  const strict = z.object({ query: z.string().min(1).max(1000), cursor: z.string().regex(/^(0|[1-9][0-9]{0,4})$/).optional() }).strict();
  return {
    name: 'slack.search_messages', sideEffect: false,
    // Like McpClientPool's validator: one issue, no path, a message that says nothing about which argument.
    schema: z.any().superRefine((value, ctx) => { if (!strict.safeParse(value).success) ctx.addIssue('data must NOT have additional properties'); }),
    definition: { name: 'slack.search_messages', description: 'fixture', parameters: searchParameters },
    async run() { runs.n++; return { messages: [] }; },
  } as Tool;
}
const body = (content: string | undefined): { error: string; problems?: { argument: string; problem: string }[]; note?: string } => JSON.parse(content!);
const toolMessage = (messages: Messages, id: string): string | undefined => messages.find(message => message.role === 'tool' && message.toolCallId === id)?.content;
const checkpointMessages = async (runId: string): Promise<Messages> => (await db.checkpointOf(runId))?.messages as Messages;
const parsed = (schema: z.ZodType, args: unknown): unknown => { const result = schema.safeParse(args); expect(result.success).toBe(false); return result.error; };
const zodTool = (schema: z.ZodType) => ({ definition: { parameters: z.toJSONSchema(schema) as Record<string, unknown> } });

test('argumentProblems names the argument and the kind of rule, from zod issues, without values', () => {
  const schema = z.object({ query: z.string().min(1), cursor: z.string().regex(/^(0|[1-9][0-9]{0,4})$/).optional(), mode: z.enum(['a', 'b']).optional(), n: z.number().max(5).optional() }).strict();
  const tool = zodTool(schema);
  expect(argumentProblems(tool, { query: 'q', channel: 'C0SECRET' }, parsed(schema, { query: 'q', channel: 'C0SECRET' })))
    .toEqual([{ argument: 'channel', problem: 'not an argument of this tool' }]);
  expect(argumentProblems(tool, { query: 42 }, parsed(schema, { query: 42 }))).toEqual([{ argument: 'query', problem: 'expected string, got number' }]);
  expect(argumentProblems(tool, {}, parsed(schema, {}))).toEqual([{ argument: 'query', problem: 'required argument is missing' }]);
  const cursor = argumentProblems(tool, { query: 'q', cursor: '' }, parsed(schema, { query: 'q', cursor: '' }));
  expect(cursor).toHaveLength(1);
  expect(cursor[0]!.argument).toBe('cursor');
  expect(cursor[0]!.problem).toMatch(/^does not match the pattern .*\[1-9\]\[0-9\]\{0,4\}/);
  expect(argumentProblems(tool, { query: '' }, parsed(schema, { query: '' }))).toEqual([{ argument: 'query', problem: 'must have at least 1 character' }]);
  expect(argumentProblems(tool, { query: 'q', mode: 'zzz-secret' }, parsed(schema, { query: 'q', mode: 'zzz-secret' }))).toEqual([{ argument: 'mode', problem: 'must be one of "a", "b"' }]);
  expect(argumentProblems(tool, { query: 'q', n: 99 }, parsed(schema, { query: 'q', n: 99 }))).toEqual([{ argument: 'n', problem: 'must be at most 5' }]);
  expect(argumentProblems(tool, null, parsed(schema, null))).toEqual([{ argument: '(root)', problem: 'expected object, got null' }]);
});

test('argumentProblems falls back to the published JSON Schema when the issue has no location (MCP tools)', () => {
  const tool = poolLike();
  const problems = (args: unknown) => argumentProblems(tool, args, parsed(tool.schema, args));
  expect(problems({ query: 'q', channel: 'C0SECRET' })).toEqual([{ argument: 'channel', problem: 'not an argument of this tool' }]);
  expect(problems({ query: 'q', cursor: '' })).toEqual([{ argument: 'cursor', problem: 'does not match the pattern ^(0|[1-9][0-9]{0,4})$' }]);
  expect(problems({ query: 'q', channel: 'C1', cursor: '' })).toEqual([
    { argument: 'channel', problem: 'not an argument of this tool' }, { argument: 'cursor', problem: 'does not match the pattern ^(0|[1-9][0-9]{0,4})$' },
  ]);
  expect(problems({ cursor: '1' })).toEqual([{ argument: 'query', problem: 'required argument is missing' }]);
  expect(problems({ query: ['q'] })).toEqual([{ argument: 'query', problem: 'expected string, got array' }]);
  expect(problems('text')).toEqual([{ argument: '(root)', problem: 'expected object, got string' }]);
  // A rule the walker does not cover still yields a bounded, value-free entry.
  const opaque = { definition: { parameters: { type: 'object', format: 'custom' } } };
  expect(argumentProblems(opaque, { a: 1 }, new Error('anything'))).toEqual([{ argument: '(root)', problem: "the arguments do not match this tool's input schema" }]);
  expect(argumentProblems(opaque, { a: 1 }, undefined)).toEqual([{ argument: '(root)', problem: "the arguments do not match this tool's input schema" }]);
});

test('argumentProblems is bounded: at most five entries, argument names and problem texts clipped', () => {
  const tool = poolLike();
  const args: Record<string, unknown> = { query: 'q' };
  for (let i = 0; i < 9; i++) args[`extra_${i}`] = `value-${i}`;
  const many = argumentProblems(tool, args, parsed(tool.schema, args));
  expect(many).toHaveLength(5);
  expect(JSON.stringify(many)).not.toContain('value-');
  const long = { query: 'q', ['k'.repeat(500)]: 'v' };
  const [entry] = argumentProblems(tool, long, parsed(tool.schema, long));
  expect(entry!.argument.length).toBeLessThanOrEqual(80);
  expect(entry!.argument.endsWith('...')).toBe(true);
  const wide = { definition: { parameters: { type: 'object', properties: { p: { type: 'string', pattern: '^' + 'a'.repeat(300) + '$' } } } } };
  const [clipped] = argumentProblems(wide, { p: 'b' }, new Error('x'));
  expect(clipped!.problem.length).toBeLessThanOrEqual(120);
  expect(clipped!.problem.endsWith('...')).toBe(true);
});

test('argumentProblems from the published JSON Schema never echoes a value, for every rule the walker checks', () => {
  const parameters = {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['a', 'b'] },
      level: { type: 'integer', enum: [1, 2] },
      short: { type: 'string', minLength: 20 },
      long: { type: 'string', maxLength: 3 },
      low: { type: 'number', minimum: 100 },
      high: { type: 'integer', maximum: 5 },
      above: { type: 'number', exclusiveMinimum: 999999 },
      below: { type: 'number', exclusiveMaximum: 1 },
      few: { type: 'array', minItems: 3, items: { type: 'string' } },
      many: { type: 'array', maxItems: 1, items: { type: 'string', enum: ['ok'] } },
      nested: { type: 'object', properties: { inner: { type: 'string', pattern: '^[a-z]$' } }, additionalProperties: false },
    },
    additionalProperties: false,
  };
  const tool = { definition: { parameters } };
  const cases: [Record<string, unknown>, { argument: string; problem: string }[]][] = [
    [{ mode: 'zzz-secret' }, [{ argument: 'mode', problem: 'must be one of "a", "b"' }]],
    [{ level: 31337 }, [{ argument: 'level', problem: 'must be one of 1, 2' }]],
    [{ short: 'zzz-secret' }, [{ argument: 'short', problem: 'must have at least 20 characters' }]],
    [{ long: 'zzz-secret' }, [{ argument: 'long', problem: 'must have at most 3 characters' }]],
    [{ low: 73 }, [{ argument: 'low', problem: 'must be at least 100' }]],
    [{ high: 31337 }, [{ argument: 'high', problem: 'must be at most 5' }]],
    [{ above: 31337 }, [{ argument: 'above', problem: 'must be greater than 999999' }]],
    [{ below: 31337 }, [{ argument: 'below', problem: 'must be less than 1' }]],
    [{ few: ['zzz-secret'] }, [{ argument: 'few', problem: 'must have at least 3 items' }]],
    [{ many: ['zzz-secret', 'ok'] }, [{ argument: 'many', problem: 'must have at most 1 item' }, { argument: 'many.0', problem: 'must be one of "ok"' }]],
    [{ nested: { inner: 'zzz-secret', extra: 'zzz-secret' } }, [{ argument: 'nested.extra', problem: 'not an accepted property' }, { argument: 'nested.inner', problem: 'does not match the pattern ^[a-z]$' }]],
  ];
  for (const [args, expected] of cases) {
    const problems = argumentProblems(tool, args, new Error('opaque'));
    expect(problems).toEqual(expected);
    // The seeded values (and any digits of them) never reach the correction.
    expect(JSON.stringify(problems)).not.toMatch(/zzz-secret|31337|73/);
  }
});

test('argumentProblems lists unaccepted names before other problems, so the cap of five never hides them', () => {
  // zod reports the missing arguments before the unrecognized key.
  const schema = z.object({ a: z.string(), b: z.string(), c: z.string(), d: z.string(), e: z.string(), f: z.string() }).strict();
  const zodArgs = { g: 'zzz-secret' };
  const fromZod = argumentProblems(zodTool(schema), zodArgs, parsed(schema, zodArgs));
  expect(fromZod).toHaveLength(5);
  expect(fromZod[0]).toEqual({ argument: 'g', problem: 'not an argument of this tool' });
  expect(fromZod.slice(1).every(entry => entry.problem === 'required argument is missing')).toBe(true);
  // The schema walker finds six item problems before the nested unaccepted property.
  const parameters = {
    type: 'object', additionalProperties: false,
    properties: { list: { type: 'array', items: { type: 'string' } }, opts: { type: 'object', properties: {}, additionalProperties: false } },
  };
  const walkArgs = { list: [1, 2, 3, 4, 5, 6], opts: { channel: 'C1' } };
  const fromWalk = argumentProblems({ definition: { parameters } }, walkArgs, new Error('opaque'));
  expect(fromWalk).toHaveLength(5);
  expect(fromWalk[0]).toEqual({ argument: 'opts.channel', problem: 'not an accepted property' });
  expect(fromWalk.slice(1)).toEqual([0, 1, 2, 3].map(index => ({ argument: `list.${index}`, problem: 'expected string, got number' })));
});

test('an unrecognized argument gets problems, the valid sibling gets the note and does not run; args {} stay stored', async () => {
  const runs = { n: 0 };
  const requests: ChatRequest[] = [];
  const id = randomUUID();
  const result = await createHarness({
    profile: crashProfile('invalid-unknown-arg', []), store: db.store, tools: [counter(runs)],
    model: model([{ toolCalls: [{ id: 'bad', name: 'counter.get', args: { value: 1, channel: 'C0SECRET' } }, { id: 'good', name: 'counter.get', args: { value: 2 } }] },
      { toolCalls: [{ id: 'fixed', name: 'counter.get', args: { value: 1 } }] }, { text: 'done' }], requests),
  }).run(id, task);
  expect(result).toMatchObject({ status: 'DONE', budget: { modelCalls: 3, toolCalls: 1 } });
  expect(runs.n).toBe(1);
  const stored = await checkpointMessages(id);
  expect(body(toolMessage(stored, 'bad'))).toEqual({ error: 'INVALID_TOOL_ARGS', problems: [{ argument: 'channel', problem: 'not an argument of this tool' }] });
  expect(body(toolMessage(stored, 'good'))).toEqual({ error: 'INVALID_TOOL_ARGS', note: NOT_EXECUTED_NOTE });
  expect(NOT_EXECUTED_NOTE).toBe('not executed: another call in the same turn had invalid arguments; call it again');
  expect(stored.find(message => message.role === 'assistant')).toMatchObject({ toolCalls: [{ id: 'bad', args: {} }, { id: 'good', args: {} }] });
  // What the model is sent on the next call is exactly the stored correction; no argument value is echoed.
  const seen = requests[1]!.messages as Messages;
  expect(toolMessage(seen, 'bad')).toBe(toolMessage(stored, 'bad'));
  expect(toolMessage(seen, 'good')).toBe(toolMessage(stored, 'good'));
  expect(JSON.stringify(requests[1]!.messages)).not.toContain('C0SECRET');
  expect(JSON.stringify(stored)).not.toContain('C0SECRET');
});

test('a wrong type, a missing required argument and an empty cursor (MCP-style tool) each name the argument', async () => {
  const cases: { args: unknown; tool: Tool; problems: { argument: string; problem: string }[] }[] = [
    { args: { value: 'secret-value-7' }, tool: counter(), problems: [{ argument: 'value', problem: 'expected number, got string' }] },
    { args: { n: 1 }, tool: counter(), problems: [{ argument: 'value', problem: 'required argument is missing' }] },
    { args: { query: 'release notes', cursor: '' }, tool: poolLike(), problems: [{ argument: 'cursor', problem: 'does not match the pattern ^(0|[1-9][0-9]{0,4})$' }] },
    { args: { query: 'release notes', channel: 'C0SECRET' }, tool: poolLike(), problems: [{ argument: 'channel', problem: 'not an argument of this tool' }] },
  ];
  for (const item of cases) {
    const id = randomUUID();
    await createHarness({
      profile: crashProfile('invalid-cases', []), store: db.store, tools: [item.tool],
      model: model([{ toolCalls: [{ id: 'bad', name: item.tool.name, args: item.args }] }, { text: 'done' }]),
    }).run(id, task);
    const stored = await checkpointMessages(id);
    expect(body(toolMessage(stored, 'bad'))).toEqual({ error: 'INVALID_TOOL_ARGS', problems: item.problems });
    expect(JSON.stringify(stored)).not.toContain('secret-value-7');
    expect(JSON.stringify(stored)).not.toContain('C0SECRET');
  }
});

test('the note needs an invalid-argument sibling: with a malformed_json sibling it is added, with only an unknown tool it is not', async () => {
  const malformed = randomUUID();
  await createHarness({
    profile: crashProfile('invalid-malformed', []), store: db.store, tools: [counter()],
    model: model([{ toolCalls: [{ id: 'good', name: 'counter.get', args: { value: 1 } }], invalidToolCalls: [{ id: 'broken', name: 'counter.get', error: 'malformed_json' }] }, { text: 'done' }]),
  }).run(malformed, task);
  const first = await checkpointMessages(malformed);
  expect(toolMessage(first, 'broken')).toBe('{"error":"INVALID_TOOL_ARGS"}');
  expect(body(toolMessage(first, 'good'))).toEqual({ error: 'INVALID_TOOL_ARGS', note: NOT_EXECUTED_NOTE });
  const unknown = randomUUID();
  await createHarness({
    profile: crashProfile('invalid-unknown-only', []), store: db.store, tools: [counter()],
    model: model([{ toolCalls: [{ id: 'mystery', name: 'no.such_tool', args: {} }, { id: 'good', name: 'counter.get', args: { value: 1 } }] }, { text: 'done' }]),
  }).run(unknown, task);
  const second = await checkpointMessages(unknown);
  expect(body(toolMessage(second, 'mystery')).error).toBe('UNKNOWN_TOOL');
  expect(toolMessage(second, 'good')).toBe('{"error":"UNKNOWN_TOOL"}');
  // An unknown name and invalid arguments in one turn: the turn code stays UNKNOWN_TOOL; the invalid call names its problem.
  const mixed = randomUUID();
  await createHarness({
    profile: crashProfile('invalid-mixed', []), store: db.store, tools: [counter()],
    model: model([{ toolCalls: [{ id: 'mystery', name: 'no.such_tool', args: {} }, { id: 'bad', name: 'counter.get', args: { value: 'x' } }, { id: 'good', name: 'counter.get', args: { value: 1 } }] }, { text: 'done' }]),
  }).run(mixed, task);
  const third = await checkpointMessages(mixed);
  expect(body(toolMessage(third, 'bad'))).toEqual({ error: 'UNKNOWN_TOOL', problems: [{ argument: 'value', problem: 'expected number, got string' }] });
  expect(body(toolMessage(third, 'good'))).toEqual({ error: 'UNKNOWN_TOOL', note: NOT_EXECUTED_NOTE });
});

test('the third consecutive rejected turn still fails with INVALID_TOOL_ARGS after three model calls; a valid turn resets the count', async () => {
  const runs = { n: 0 };
  const id = randomUUID();
  const bad: ChatChunk = { toolCalls: [{ id: 'bad', name: 'counter.get', args: { value: 1, channel: 'C1' } }] };
  const failed = await createHarness({ profile: crashProfile('invalid-limit', []), store: db.store, tools: [counter(runs)], model: model([bad]) }).run(id, task);
  expect(failed).toMatchObject({ status: 'FAILED', errorCode: 'INVALID_TOOL_ARGS', budget: { modelCalls: 3, toolCalls: 0 } });
  expect(runs.n).toBe(0);
  const reset = randomUUID();
  const good: ChatChunk = { toolCalls: [{ id: 'good', name: 'counter.get', args: { value: 1 } }] };
  const done = await createHarness({ profile: crashProfile('invalid-reset', []), store: db.store, tools: [counter(runs)], model: model([bad, bad, good, bad, bad, { text: 'done' }]) }).run(reset, task);
  expect(done).toMatchObject({ status: 'DONE', budget: { modelCalls: 6, toolCalls: 1 } });
});

test('C0/legacy: an invalid call keeps the bare code for every call of the turn, byte for byte', async () => {
  const runs = { n: 0 };
  const requests: ChatRequest[] = [];
  const id = randomUUID();
  const result = await runAgent(id, task, {
    store: db.store, tools: [counter(runs)],
    model: model([{ toolCalls: [{ id: 'bad', name: 'counter.get', args: { value: 1, channel: 'C0SECRET' } }, { id: 'good', name: 'counter.get', args: { value: 2 } }] }], requests),
  });
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'INVALID_TOOL_ARGS', budget: { modelCalls: 3, toolCalls: 0 } });
  expect(runs.n).toBe(0);
  const seen = requests[1]!.messages as Messages;
  expect(toolMessage(seen, 'bad')).toBe('{"error":"INVALID_TOOL_ARGS"}');
  expect(toolMessage(seen, 'good')).toBe('{"error":"INVALID_TOOL_ARGS"}');
  expect(JSON.stringify(requests)).not.toContain('problems');
});

test('SIGKILL after the rejected turn is saved, before the next model call: resume replays the same correction and keeps the count', async () => {
  const id = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: id, scenario: 'invalid-args', killOn: 'PREMODEL_RUNNING' }));
  const saved = await db.checkpointOf(id) as { messages: Messages; corrections: number };
  expect(saved.corrections).toBe(1);
  const correction = saved.messages.filter(message => message.role === 'tool');
  expect(correction.map(message => [message.toolCallId, JSON.parse(message.content)])).toEqual([
    ['bad-1', { error: 'INVALID_TOOL_ARGS', problems: [{ argument: 'channel', problem: 'not an argument of this tool' }, { argument: 'value', problem: 'expected number, got string' }] }],
    ['good-1', { error: 'INVALID_TOOL_ARGS', note: NOT_EXECUTED_NOTE }],
  ]);
  const tally = counts();
  const built = buildScenario('invalid-args', 'parent', db.client, id, tally);
  const result = await createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions }).resume(id);
  // Two more rejected turns make three in a row: the count survived the crash.
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'INVALID_TOOL_ARGS' });
  expect(tally.model).toBe(2);
  expect(tally.toolRun).toBe(0);
  const replayed = (tally.requests[0] as ChatRequest).messages as Messages;
  for (const message of correction) expect(toolMessage(replayed, message.toolCallId!)).toBe(message.content);
  expect(JSON.stringify(tally.requests)).not.toContain('secret-value-7');
  expect(JSON.stringify(tally.requests)).not.toContain('C0SECRET');
  expect(await db.effectSum(id)).toBe(0);
});
