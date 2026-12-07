import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ChatChunk, ChatRequest, ModelClient } from 'models/types';
import { createHarness, type HarnessExtension } from '../src/kernel.js';
import { defineTool, type Tool } from '../src/tools.js';
import { task } from './helpers.js';
import { harnessDatabase } from './harnessDb.js';
import { counterSchema, crashProfile } from './harnessFixtures.js';

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('runtime-unknown-tools'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

function model(chunks: ChatChunk[], requests: ChatRequest[] = []): ModelClient {
  let index = 0;
  return { async *stream(request) { requests.push(structuredClone(request)); yield chunks[Math.min(index++, chunks.length - 1)]!; } };
}
function tool(name: string, runs = { n: 0 }): Tool {
  return defineTool({ name, description: 'fixture', schema: counterSchema, sideEffect: false, async run() { runs.n++; return 1; } });
}
type Messages = { role: string; content: string; toolCallId?: string }[];
async function messages(runId: string): Promise<Messages> {
  return (await db.checkpointOf(runId))?.messages as Messages;
}
const hinting: HarnessExtension = { name: 'hints', unknownToolHint: name => name === 'release-notes' ? `"${name}" is a skill, not a tool.` : undefined };

test('an unknown name the extension recognises gets its hint; the valid sibling keeps the bare code and does not run', async () => {
  const runs = { n: 0 };
  const id = randomUUID();
  const result = await createHarness({
    profile: crashProfile('unknown-hint', []), store: db.store, tools: [tool('counter.get', runs)], extensions: [hinting],
    model: model([{ toolCalls: [{ id: 'bad', name: 'release-notes', args: {} }, { id: 'good', name: 'counter.get', args: { value: 1 } }] }, { text: 'done' }]),
  }).run(id, task);
  expect(result.status).toBe('DONE');
  expect(runs.n).toBe(0);
  const stored = await messages(id);
  expect(JSON.parse(stored.find(message => message.toolCallId === 'bad')!.content)).toEqual({ error: 'UNKNOWN_TOOL', message: '"release-notes" is a skill, not a tool.' });
  expect(stored.find(message => message.toolCallId === 'good')!.content).toBe('{"error":"UNKNOWN_TOOL"}');
  expect(stored.find(message => message.role === 'assistant')).toMatchObject({ toolCalls: [{ id: 'bad', args: {} }, { id: 'good', args: {} }] });
});

test('an unrecognised name lists the offered tools, bounded, without echoing the name', async () => {
  const tools = Array.from({ length: 60 }, (_, i) => tool(`tool.n${String(i).padStart(2, '0')}`));
  const id = randomUUID();
  await createHarness({
    profile: crashProfile('unknown-list', []), store: db.store, tools, extensions: [hinting],
    model: model([{ toolCalls: [{ id: 'bad', name: 'mystery_tool_xyz', args: {} }] }, { text: 'done' }]),
  }).run(id, task);
  const body = JSON.parse((await messages(id)).find(message => message.toolCallId === 'bad')!.content) as { error: string; message: string };
  expect(body.error).toBe('UNKNOWN_TOOL');
  expect(body.message).toContain('This tool name is not offered in this session. Call one of these tools: tool.n00, tool.n01');
  expect(body.message).toContain('tool.n39, and 20 more.');
  expect(body.message).not.toContain('tool.n40');
  expect(body.message).not.toContain('mystery_tool_xyz');
  expect(body.message).not.toContain('search_tools');
  expect(body.message.length).toBeLessThanOrEqual(2000);
});

test('with search_tools offered the generic text points to it', async () => {
  const id = randomUUID();
  await createHarness({
    profile: crashProfile('unknown-search', []), store: db.store, tools: [tool('counter.get')],
    extensions: [{ name: 'search', internalTools: () => [tool('search_tools')] }],
    model: model([{ toolCalls: [{ id: 'bad', name: 'calendar.find', args: {} }] }, { text: 'done' }]),
  }).run(id, task);
  const body = JSON.parse((await messages(id)).find(message => message.toolCallId === 'bad')!.content) as { message: string };
  expect(body.message).toBe('This tool name is not offered in this session. Call one of these tools: counter.get, search_tools, or call search_tools to find a tool that is not listed.');
});

test('the correction limit is unchanged: three unknown turns end FAILED UNKNOWN_TOOL after the third model call', async () => {
  const id = randomUUID();
  const result = await createHarness({
    profile: crashProfile('unknown-limit', []), store: db.store, tools: [tool('counter.get')], extensions: [hinting],
    model: model([{ toolCalls: [{ id: 'bad', name: 'release-notes', args: {} }] }]),
  }).run(id, task);
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'UNKNOWN_TOOL', budget: { modelCalls: 3 } });
});

test('a parser unknown_tool call gets the hint; a malformed_json sibling keeps the bare code; a throwing hook is ignored', async () => {
  const id = randomUUID();
  const throwing: HarnessExtension = { name: 'broken', unknownToolHint: () => { throw new Error('boom'); } };
  await createHarness({
    profile: crashProfile('unknown-parser', []), store: db.store, tools: [tool('counter.get')], extensions: [throwing, hinting],
    model: model([{ invalidToolCalls: [{ id: 'parsed', name: 'release-notes', error: 'unknown_tool', args: {} }, { id: 'broken', name: 'counter.get', error: 'malformed_json', args: {} }] }, { text: 'done' }]),
  }).run(id, task);
  const stored = await messages(id);
  expect(JSON.parse(stored.find(message => message.toolCallId === 'parsed')!.content)).toEqual({ error: 'UNKNOWN_TOOL', message: '"release-notes" is a skill, not a tool.' });
  expect(stored.find(message => message.toolCallId === 'broken')!.content).toBe('{"error":"UNKNOWN_TOOL"}');
});

test('invalid arguments of a known tool keep INVALID_TOOL_ARGS and name the argument, not the unknown-tool text (A5.6-fix2)', async () => {
  const id = randomUUID();
  await createHarness({
    profile: crashProfile('invalid-args', []), store: db.store, tools: [tool('counter.get')], extensions: [hinting],
    model: model([{ toolCalls: [{ id: 'bad', name: 'counter.get', args: { value: 'x' } }] }, { text: 'done' }]),
  }).run(id, task);
  expect((await messages(id)).find(message => message.toolCallId === 'bad')!.content).toBe('{"error":"INVALID_TOOL_ARGS","problems":[{"argument":"value","problem":"expected number, got string"}]}');
});
