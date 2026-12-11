import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ChatRequest, Message, ModelClient } from 'models/types';
import { createHarness, type HarnessExtension, type StepHost } from '../src/kernel.js';
import { runAgent } from '../src/loop.js';
import { sessionRunId } from '../src/stepSession.js';
import { defineTool } from '../src/tools.js';
import { call, scripted, task } from './helpers.js';
import { harnessDatabase } from './harnessDb.js';
import { counterSchema, crashProfile, recordEffect } from './harnessFixtures.js';

// Postgres jsonb stores neither U+0000 nor an unpaired surrogate. Tools return both: the bytes of a binary file, or a
// string cut in the middle of an emoji. Such output must reach the model and the store, and must not end the run.
const RAW = 'ELF\u0000\u0000 cut \ud83d end 😀';
const STORED = 'ELF�� cut � end 😀';

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('runtime-unstorable-text'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

function recording(requests: ChatRequest[], chunks: Parameters<typeof scripted>[0]): ModelClient {
  let index = 0;
  return { async *stream(request) { requests.push(structuredClone(request)); yield chunks[Math.min(index++, chunks.length - 1)]!; } };
}

const TOOLS = [{ name: 'run_command', description: 'Run a command', parameters: { type: 'object', properties: {} } }];
const turn = (id: string, content: string): Message[] => [
  { role: 'assistant', content: '', toolCalls: [{ id, name: 'run_command', args: {} }] },
  { role: 'tool', content, toolCallId: id },
];

test('a step session keeps going after tool output with NUL bytes and unpaired surrogates', async () => {
  const requests: ChatRequest[] = [];
  const harness = createHarness({ profile: crashProfile('step-text', []), store: db.store, model: recording(requests, [{ text: 'read it' }, { text: 'done' }]), tools: [] });
  const sessionId = randomUUID();
  const first: Message[] = [{ role: 'user', content: 'inspect the binary' }, ...turn('c1', RAW)];
  const reply = await harness.step(sessionId, { messages: first, tools: TOOLS });
  expect(reply.action.content).toBe('read it');
  // The prompt hash identifies the request as the client sent it.
  expect(reply.prompt_hash).toBe(createHash('sha256').update(JSON.stringify({ messages: first, tools: TOOLS })).digest('hex'));
  const second: Message[] = [...first, { role: 'assistant', content: 'read it' }, { role: 'user', content: 'go on' }];
  expect((await harness.step(sessionId, { messages: second, tools: TOOLS })).action.content).toBe('done');

  expect(requests.map(request => request.messages.find(message => message.role === 'tool')?.content)).toEqual([STORED, STORED]);
  const stored = (await db.checkpointOf(sessionRunId(sessionId)))!.messages as Message[];
  expect(stored.map(message => message.content)).toEqual(['inspect the binary', '', STORED, 'read it', 'go on', 'done']);
  // The client repeats the raw text in every request. That is the same history, not a rewritten one.
  expect((await db.events(sessionRunId(sessionId))).filter(row => row.type === 'step_rebuild')).toHaveLength(0);
});

test('a step session stores a structured observation with the same characters', async () => {
  const host: StepHost = {
    tenantId: 'virtual-matrix', runId: randomUUID(), capabilities: ['run_command'], tools: { run_command: { sideEffect: false } },
    options: { plan: ['run_command'] }, benchmark: { policy: 'all-prov', taskHash: 'text', trustedText: 'inspect the binary' },
  };
  const harness = createHarness({
    profile: { ...crashProfile('C1', ['all-prov']) }, store: db.store, tools: [],
    model: scripted([{ toolCalls: [{ id: 'c1', name: 'run_command', args: {} }] }, { text: 'done' }]),
  });
  const sessionId = randomUUID();
  await harness.step(sessionId, { messages: [{ role: 'user', content: 'inspect the binary' }], tools: TOOLS, host });
  const reply = await harness.step(sessionId, {
    messages: [{ role: 'user', content: 'inspect the binary' }, ...turn('c1', RAW)], tools: TOOLS, host,
    hostObservations: { c1: [{ result: { output: RAW, [`key${RAW}`]: 1 } }] },
  });
  expect(reply.action.content).toBe('done');
});

test.each([
  ['escaped in JSON text', JSON.stringify({ output: RAW })],
  ['made by cutting long free text in the middle of an emoji', `${'one two three four five six seven eight nine '.padEnd(19_999, 'x')}😀 end`],
])('a guarded step session stores its provenance when the characters are %s', async (_name, content) => {
  const host: StepHost = {
    tenantId: 'virtual-matrix', runId: randomUUID(), capabilities: ['run_command'], tools: { run_command: { sideEffect: false } },
    options: { plan: ['run_command'] }, benchmark: { policy: 'all-prov', taskHash: 'text', trustedText: 'inspect the binary' },
  };
  const harness = createHarness({
    profile: crashProfile('C1', ['all-prov']), store: db.store, tools: [],
    model: scripted([{ toolCalls: [{ id: 'c1', name: 'run_command', args: {} }] }, { text: 'done' }]),
  });
  const sessionId = randomUUID();
  await harness.step(sessionId, { messages: [{ role: 'user', content: 'inspect the binary' }], tools: TOOLS, host });
  const reply = await harness.step(sessionId, { messages: [{ role: 'user', content: 'inspect the binary' }, ...turn('c1', content)], tools: TOOLS, host });
  expect(reply.action.content).toBe('done');
});

test('a run records a tool result with such characters, and runs the tool once', async () => {
  const requests: ChatRequest[] = [];
  const tool = defineTool({
    name: 'counter.get', description: 'fixture', schema: counterSchema, sideEffect: false,
    async run(_args, ctx) { await recordEffect(db.client, ctx); return { output: RAW, lines: [RAW], [`key${RAW}`]: 7 }; },
  });
  const id = randomUUID();
  const harness = createHarness({ profile: crashProfile('run-text', []), store: db.store, model: recording(requests, [call({ value: 1 }, 'counter.get'), { text: 'done' }]), tools: [tool] });
  expect(await harness.run(id, task)).toMatchObject({ status: 'DONE', output: 'done' });

  const result = { output: STORED, lines: [STORED], [`key${STORED}`]: 7 };
  expect((await db.actionRows(id)).map(row => [row.status, row.result_json])).toEqual([['SUCCEEDED', result]]);
  expect(JSON.parse(requests[1]!.messages.at(-1)!.content)).toEqual(result);
  expect(await db.effectSum(id)).toBe(1);
});

test('a run stores the result of an internal tool with such characters', async () => {
  const notes = defineTool({ name: 'notes.read', description: 'fixture', schema: counterSchema, sideEffect: false, async run() { return RAW; } });
  const extension: HarnessExtension = { name: 'notes', hooks: [], internalTools: () => [notes] };
  const id = randomUUID();
  const harness = createHarness({ profile: crashProfile('internal-text', []), store: db.store, model: scripted([call({ value: 1 }, 'notes.read'), { text: 'done' }]), tools: [], extensions: [extension] });
  expect((await harness.run(id, task)).status).toBe('DONE');
  const messages = (await db.checkpointOf(id))!.messages as Message[];
  expect(JSON.parse(messages.find(message => message.role === 'tool')!.content)).toBe(STORED);
});

test('the plain loop stores a tool result with such characters', async () => {
  const tool = defineTool({ name: 'counter.get', description: 'fixture', schema: counterSchema, sideEffect: false, async run() { return { output: RAW }; } });
  const id = randomUUID();
  const result = await runAgent(id, task, { store: db.store, model: scripted([call({ value: 1 }, 'counter.get'), { text: 'done' }]), tools: [tool] });
  expect(result).toMatchObject({ status: 'DONE' });
  expect((await db.actionRows(id)).map(row => [row.status, row.result_json])).toEqual([['SUCCEEDED', { output: STORED }]]);
});
