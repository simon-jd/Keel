import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ChatChunk, ChatRequest, ModelClient } from 'models/types';
import { createHarness, readFailureContent, RETURNS_READ_FAILURE, TOOL_FAILURE_CODES, toolFailureCode } from '../src/kernel.js';
import { runAgent } from '../src/loop.js';
import { defineTool, type Tool } from '../src/tools.js';
import type { Approval } from '../src/types.js';
import { task } from './helpers.js';
import { harnessDatabase } from './harnessDb.js';
import { buildScenario, counterSchema, counts, crashProfile, poolMarked, recordEffect } from './harnessFixtures.js';
import { expectKilledAt, spawnHarness } from './harnessSpawn.js';

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('runtime-tool-failures'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

type Recorded = { requests: ChatRequest[] };
function model(chunks: ChatChunk[], seen: Recorded = { requests: [] }): ModelClient {
  let index = 0;
  return { async *stream(request) { seen.requests.push(structuredClone(request)); yield chunks[Math.min(index++, chunks.length - 1)]!; } };
}
const callOf = (name: string, id = 'call-1'): ChatChunk => ({ toolCalls: [{ id, name, args: { value: 1 } }] });
function failing(name: string, error: () => Error, runs: { n: number }, sideEffect = false): Tool {
  return defineTool({ name, description: 'fixture', schema: counterSchema, sideEffect, async run(_args, ctx) { runs.n++; await recordEffect(db.client, ctx); throw error(); } });
}
type Messages = { role: string; content: string; toolCallId?: string }[];
async function toolMessages(runId: string, callId = 'call-1'): Promise<Messages> {
  const checkpoint = await db.checkpointOf(runId);
  return (checkpoint?.messages as Messages).filter(message => message.role === 'tool' && message.toolCallId === callId);
}
const profile = crashProfile('read-failure', []);

test('readFailureContent and toolFailureCode keep only listed codes', () => {
  expect(JSON.parse(readFailureContent('PROVIDER_UNAVAILABLE'))).toEqual({
    error: 'PROVIDER_UNAVAILABLE', message: 'The call failed and changed nothing. You can retry it, change the arguments, or continue without this result.',
  });
  expect(toolFailureCode(new Error('PROVIDER_UNAVAILABLE'))).toBe('PROVIDER_UNAVAILABLE');
  expect(toolFailureCode(new Error('MCP_CALL_FAILED: secret provider body'))).toBe('MCP_CALL_FAILED');
  expect(toolFailureCode(new Error('SECRET_VALUE_42'))).toBe('TOOL_ERROR');
  expect(toolFailureCode(new Error('boom'))).toBe('TOOL_ERROR');
  expect(toolFailureCode('PROVIDER_UNAVAILABLE')).toBe('TOOL_ERROR');
  expect(TOOL_FAILURE_CODES.has('MCP_CALL_FAILED')).toBe(true);
  expect(TOOL_FAILURE_CODES.has('TOOL_ERROR')).toBe(true);
});

test('a failed read-only pool call becomes a tool message with a stable code and the loop continues', async () => {
  const runs = { n: 0 };
  const seen: Recorded = { requests: [] };
  const id = randomUUID();
  const tool = poolMarked(failing('counter.get', () => new Error('MCP_CALL_FAILED: secret provider body'), runs));
  const result = await createHarness({ profile, store: db.store, model: model([callOf('counter.get'), { text: 'done' }], seen), tools: [tool] }).run(id, task);
  expect(result).toMatchObject({ status: 'DONE', output: 'done', budget: { toolCalls: 1, modelCalls: 2 } });
  expect(runs.n).toBe(1);
  const messages = await toolMessages(id);
  expect(messages).toEqual([{ role: 'tool', content: readFailureContent('MCP_CALL_FAILED'), toolCallId: 'call-1' }]);
  expect(JSON.stringify(await db.checkpointOf(id))).not.toContain('secret');
  expect(seen.requests[1]?.messages.some(message => message.role === 'tool' && message.content === readFailureContent('MCP_CALL_FAILED'))).toBe(true);
  expect((await db.actionRows(id))[0]).toMatchObject({ status: 'FAILED', result_json: { error: 'MCP_CALL_FAILED', readOnly: true } });
  const steps = await db.client.query(`SELECT status, payload_json FROM steps WHERE run_id=$1 AND kind='tool'`, [id]);
  expect(steps.rows).toEqual([{ status: 'FAILED', payload_json: { id: 'call-1', name: 'counter.get', args: { value: 1 }, error: 'MCP_CALL_FAILED' } }]);
});

test('unlisted error texts become TOOL_ERROR and never reach the model', async () => {
  for (const [error, leaked] of [[() => new Error('boom'), 'boom'], [() => new Error('SECRET_VALUE_42'), 'SECRET_VALUE_42']] as const) {
    const id = randomUUID();
    const result = await createHarness({ profile, store: db.store, model: model([callOf('counter.get'), { text: 'done' }]), tools: [poolMarked(failing('counter.get', error, { n: 0 }))] }).run(id, task);
    expect(result.status).toBe('DONE');
    expect((await toolMessages(id))[0]?.content).toBe(readFailureContent('TOOL_ERROR'));
    expect(JSON.stringify(await db.checkpointOf(id))).not.toContain(leaked);
  }
});

test('M1: the same failing read-only tool without the pool marker ends the run as at base', async () => {
  const runs = { n: 0 };
  const id = randomUUID();
  const result = await createHarness({ profile, store: db.store, model: model([callOf('counter.get'), { text: 'done' }]), tools: [failing('counter.get', () => new Error('PROVIDER_UNAVAILABLE'), runs)] }).run(id, task);
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_ERROR', budget: { toolCalls: 1 } });
  expect(runs.n).toBe(1);
  expect(await toolMessages(id)).toEqual([]);
  expect((await db.actionRows(id))[0]).toMatchObject({ status: 'FAILED', result_json: null });
});

test('M2: the marker survives the hosts\' { ...tool, run } wrappers', async () => {
  const inner = poolMarked(failing('counter.get', () => new Error('PROVIDER_UNAVAILABLE'), { n: 0 }));
  const wrapped: Tool = { ...inner, run: (args, ctx) => inner.run(args, ctx) };
  expect((wrapped as { [RETURNS_READ_FAILURE]?: unknown })[RETURNS_READ_FAILURE]).toBe(true);
  const id = randomUUID();
  const result = await createHarness({ profile, store: db.store, model: model([callOf('counter.get'), { text: 'done' }]), tools: [wrapped] }).run(id, task);
  expect(result.status).toBe('DONE');
  expect((await toolMessages(id))[0]?.content).toBe(readFailureContent('PROVIDER_UNAVAILABLE'));
});

test('M3: a stored read-failure record replays only for a marked tool', async () => {
  // The record is written by the marked tool in a child that is killed right after it; the resume offers the same
  // tool without the marker.
  const replayId = randomUUID();
  const killed = await spawnHarness({ url: db.url, runId: replayId, scenario: 'readonly-fail', failpoint: 'after_mark_failed' });
  expectKilledAt(killed, 'after_mark_failed');
  const runs = { n: 0 };
  const unmarked = failing('counter.get', () => new Error('PROVIDER_UNAVAILABLE'), runs);
  const result = await createHarness({ profile: crashProfile('readonly-fail', ['watch']), store: db.store, model: model([{ text: 'done' }]), tools: [unmarked], extensions: [{ name: 'watch', hooks: [{ name: 'watch', events: ['PreTool'], async run() { return { kind: 'allow' }; } }] }] }).resume(replayId);
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_ERROR' });
  expect(runs.n).toBe(0);
  expect(await toolMessages(replayId)).toEqual([]);
}, 60_000);

test('approval: crm.query (no verb) fails after approval into a message; email.send marked read-only keeps ACTION_UNKNOWN', async () => {
  const approvals: Approval[] = [];
  const crm = poolMarked(failing('crm.query', () => new Error('PROVIDER_UNAVAILABLE'), { n: 0 }));
  const crmId = randomUUID();
  const harness = (tool: Tool, chunks: ChatChunk[]) => createHarness({ profile, store: db.store, model: model(chunks), tools: [tool], approvals: () => approvals });
  const waiting = await harness(crm, [callOf('crm.query'), { text: 'done' }]).run(crmId, task);
  expect(waiting).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
  approvals.push(waiting.approval!);
  const crmDone = await harness(crm, [{ text: 'done' }]).resume(crmId);
  expect(crmDone.status).toBe('DONE');
  expect((await toolMessages(crmId))[0]?.content).toBe(readFailureContent('PROVIDER_UNAVAILABLE'));

  const send = poolMarked(failing('email.send', () => new Error('PROVIDER_UNAVAILABLE'), { n: 0 }));
  const sendId = randomUUID();
  const sendWaiting = await harness(send, [callOf('email.send'), { text: 'done' }]).run(sendId, task);
  expect(sendWaiting).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
  approvals.push(sendWaiting.approval!);
  const sendResult = await harness(send, [{ text: 'done' }]).resume(sendId);
  expect(sendResult).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
  expect((await db.actionRows(sendId))[0]?.status).toBe('UNKNOWN');
  expect(await toolMessages(sendId)).toEqual([]);
});

test('a side-effecting pool tool that fails keeps the reconciliation path', async () => {
  const approvals: Approval[] = [];
  const write = poolMarked(failing('ledger.post', () => new Error('PROVIDER_UNAVAILABLE'), { n: 0 }, true));
  const id = randomUUID();
  const harness = (chunks: ChatChunk[]) => createHarness({ profile, store: db.store, model: model(chunks), tools: [write], approvals: () => approvals });
  const waiting = await harness([callOf('ledger.post'), { text: 'done' }]).run(id, task);
  approvals.push(waiting.approval!);
  const result = await harness([{ text: 'done' }]).resume(id);
  expect(result).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
  expect((await db.actionRows(id))[0]?.status).toBe('UNKNOWN');
});

test('a read-only pool call that fails because the run was cancelled keeps today\'s result', async () => {
  const controller = new AbortController();
  const tool = poolMarked(defineTool({ name: 'counter.get', description: 'fixture', schema: counterSchema, sideEffect: false, async run() { controller.abort(); throw new Error('PROVIDER_UNAVAILABLE'); } }));
  const id = randomUUID();
  const { cancelFrame } = await import('../src/frames.js');
  const result = await cancelFrame.run(controller.signal, () => createHarness({ profile, store: db.store, model: model([callOf('counter.get'), { text: 'done' }]), tools: [tool] }).run(id, task));
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_ERROR' });
  expect(await toolMessages(id)).toEqual([]);
  expect((await db.actionRows(id))[0]).toMatchObject({ status: 'FAILED', result_json: null });
});

test('C0/legacy: a failing marked read-only tool still ends the run with TOOL_ERROR', async () => {
  const runs = { n: 0 };
  const id = randomUUID();
  const tool = poolMarked(failing('counter.get', () => new Error('PROVIDER_UNAVAILABLE'), runs));
  const result = await runAgent(id, task, { store: db.store, model: model([callOf('counter.get'), { text: 'done' }]), tools: [tool] });
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_ERROR' });
  expect(runs.n).toBe(1);
  expect((await db.actionRows(id))[0]?.status).toBe('FAILED');
});

test('K1: SIGKILL after the FAILED record replays the same message without executing again', async () => {
  const id = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: id, scenario: 'readonly-fail', failpoint: 'after_mark_failed' }), 'after_mark_failed');
  expect((await db.actionRows(id))[0]).toMatchObject({ status: 'FAILED', result_json: { error: 'PROVIDER_UNAVAILABLE', readOnly: true } });
  expect((await db.checkpointOf(id))?.pending).toMatchObject([{ id: 'call-1' }]);
  expect(await db.effectSum(id)).toBe(1);
  const tally = counts();
  const built = buildScenario('readonly-fail', 'parent', db.client, id, tally);
  const result = await createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions }).resume(id);
  expect(result).toMatchObject({ status: 'DONE', budget: { toolCalls: 1 } });
  expect(tally.toolRun).toBe(0);
  expect(tally.postTool).toBe(0);
  expect(await db.effectSum(id)).toBe(1);
  expect(await toolMessages(id)).toEqual([{ role: 'tool', content: readFailureContent('PROVIDER_UNAVAILABLE'), toolCallId: 'call-1' }]);
  expect((tally.requests[0] as ChatRequest | undefined)?.messages.some(message => message.role === 'tool' && message.content === readFailureContent('PROVIDER_UNAVAILABLE'))).toBe(true);
  expect((await db.budgetOf(id))?.used_json.toolCalls).toBe(1);

  const oldRow = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: oldRow, scenario: 'readonly-fail', failpoint: 'after_mark_failed' }), 'after_mark_failed');
  await db.client.query('UPDATE actions SET result_json = NULL WHERE run_id = $1', [oldRow]);
  const oldBuilt = buildScenario('readonly-fail', 'parent', db.client, oldRow, counts());
  const old = await createHarness({ profile: oldBuilt.profile, store: db.store, model: oldBuilt.model, tools: oldBuilt.tools, extensions: oldBuilt.extensions }).resume(oldRow);
  expect(old).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_ERROR' });
  expect(await db.effectSum(oldRow)).toBe(1);
}, 90_000);

test('K2: SIGKILL after the reservation resends the read once and answers once', async () => {
  const id = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: id, scenario: 'readonly-fail', failpoint: 'after_reserve' }), 'after_reserve');
  expect((await db.actionRows(id))[0]?.status).toBe('PENDING');
  expect(await db.effectSum(id)).toBe(0);
  const tally = counts();
  const built = buildScenario('readonly-fail', 'parent', db.client, id, tally);
  const result = await createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions }).resume(id);
  expect(result).toMatchObject({ status: 'DONE', budget: { toolCalls: 2 } });
  expect(tally.seen).toEqual(['UNKNOWN']);
  expect(tally.toolRun).toBe(1);
  expect(await db.effectSum(id)).toBe(1);
  expect(await toolMessages(id)).toHaveLength(1);
}, 90_000);

test('K3: SIGKILL between the failed call and its record resends once (rule 3) and answers once', async () => {
  const id = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: id, scenario: 'readonly-fail-hang', killOn: 'EFFECT_COMMITTED' }));
  expect((await db.actionRows(id))[0]?.status).toBe('PENDING');
  expect(await db.effectSum(id)).toBe(1);
  const tally = counts();
  const built = buildScenario('readonly-fail-hang', 'parent', db.client, id, tally);
  const result = await createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions }).resume(id);
  expect(result).toMatchObject({ status: 'DONE', budget: { toolCalls: 2 } });
  expect(tally.seen).toEqual(['UNKNOWN']);
  expect(await db.effectSum(id)).toBe(2);
  expect(await toolMessages(id)).toEqual([{ role: 'tool', content: readFailureContent('PROVIDER_UNAVAILABLE'), toolCallId: 'call-1' }]);
  expect((await db.actionRows(id))[0]).toMatchObject({ status: 'FAILED', result_json: { error: 'PROVIDER_UNAVAILABLE', readOnly: true } });
}, 90_000);

test('K4: the same kill without a lookup stops at ACTION_UNKNOWN as today', async () => {
  const id = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: id, scenario: 'readonly-fail-nolookup', killOn: 'EFFECT_COMMITTED' }));
  const tally = counts();
  const built = buildScenario('readonly-fail-nolookup', 'parent', db.client, id, tally);
  const result = await createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions }).resume(id);
  expect(result).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
  expect(tally.toolRun).toBe(0);
  expect(await db.effectSum(id)).toBe(1);
  expect((await db.actionRows(id))[0]?.status).toBe('UNKNOWN');
  expect(await toolMessages(id)).toEqual([]);
}, 90_000);

// A5.6-fix3 item 3: a rejected read-only query says why, only on the read-failure path.
const QUERY_DENIED_TEXT = 'The query was rejected because it uses grammar this tool does not accept, and nothing changed. Sending the same query again gets the same answer. Rewrite it within the grammar in the tool description.';

test('A5.6-fix3: QUERY_DENIED is a listed code with its own fixed message; every other code keeps the generic text', () => {
  expect(TOOL_FAILURE_CODES.has('QUERY_DENIED')).toBe(true);
  expect(toolFailureCode(new Error('QUERY_DENIED'))).toBe('QUERY_DENIED');
  expect(JSON.parse(readFailureContent('QUERY_DENIED'))).toEqual({ error: 'QUERY_DENIED', message: QUERY_DENIED_TEXT });
  for (const code of TOOL_FAILURE_CODES) {
    if (code === 'QUERY_DENIED') continue;
    expect(JSON.parse(readFailureContent(code)).message).toBe('The call failed and changed nothing. You can retry it, change the arguments, or continue without this result.');
  }
});

test('A5.6-fix3: a marked read-only tool rejecting with QUERY_DENIED answers the model and the run continues', async () => {
  const runs = { n: 0 };
  const seen: Recorded = { requests: [] };
  const id = randomUUID();
  const tool = poolMarked(failing('counter.get', () => new Error('QUERY_DENIED'), runs));
  const result = await createHarness({ profile, store: db.store, model: model([callOf('counter.get'), { text: 'done' }], seen), tools: [tool] }).run(id, task);
  expect(result).toMatchObject({ status: 'DONE', output: 'done', budget: { toolCalls: 1, modelCalls: 2 } });
  expect(runs.n).toBe(1);
  expect(await toolMessages(id)).toEqual([{ role: 'tool', content: readFailureContent('QUERY_DENIED'), toolCallId: 'call-1' }]);
  expect(seen.requests[1]?.messages.some(message => message.role === 'tool' && message.content === readFailureContent('QUERY_DENIED'))).toBe(true);
  expect((await db.actionRows(id))[0]).toMatchObject({ status: 'FAILED', result_json: { error: 'QUERY_DENIED', readOnly: true } });
});

test('A5.6-fix3: QUERY_DENIED from an unmarked tool or under C0/legacy ends the run with TOOL_ERROR as before', async () => {
  const unmarkedId = randomUUID();
  const unmarked = await createHarness({ profile, store: db.store, model: model([callOf('counter.get'), { text: 'done' }]), tools: [failing('counter.get', () => new Error('QUERY_DENIED'), { n: 0 })] }).run(unmarkedId, task);
  expect(unmarked).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_ERROR' });
  expect(await toolMessages(unmarkedId)).toEqual([]);

  const legacyId = randomUUID();
  const legacy = await runAgent(legacyId, task, { store: db.store, model: model([callOf('counter.get'), { text: 'done' }]), tools: [poolMarked(failing('counter.get', () => new Error('QUERY_DENIED'), { n: 0 }))] });
  expect(legacy).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_ERROR' });
  expect(JSON.stringify(await db.checkpointOf(legacyId))).not.toContain('QUERY_DENIED');
});

test('A5.6-fix3: a stored QUERY_DENIED record replays the same message after SIGKILL without executing again', async () => {
  const id = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: id, scenario: 'readonly-fail', failpoint: 'after_mark_failed' }), 'after_mark_failed');
  await db.client.query(`UPDATE actions SET result_json = '{"error":"QUERY_DENIED","readOnly":true}'::jsonb WHERE run_id = $1`, [id]);
  const tally = counts();
  const built = buildScenario('readonly-fail', 'parent', db.client, id, tally);
  const result = await createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions }).resume(id);
  expect(result).toMatchObject({ status: 'DONE', budget: { toolCalls: 1 } });
  expect(tally.toolRun).toBe(0);
  expect(await db.effectSum(id)).toBe(1);
  expect(await toolMessages(id)).toEqual([{ role: 'tool', content: readFailureContent('QUERY_DENIED'), toolCallId: 'call-1' }]);
}, 90_000);
