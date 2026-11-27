import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ModelClient } from 'models/types';
import { HOOK_EVENTS, runHooks, type Hook, type HookEvent, type SessionStartPayload } from '../src/hooks.js';
import { createHarness, type HarnessExtension, type SessionState } from '../src/kernel.js';
import { defineTool } from '../src/tools.js';
import { call, task } from './helpers.js';
import { harnessDatabase } from './harnessDb.js';
import { counterSchema, counts, crashProfile, recordEffect, type Counts } from './harnessFixtures.js';

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('runtime-hooks'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

function modelOf(chunks: { text?: string; toolCalls?: { id: string; name: string; args: unknown }[] }[], tally?: Counts): ModelClient {
  let index = 0;
  return { async *stream(request) { if (tally) { tally.model++; tally.requests.push(request); } yield chunks[Math.min(index++, chunks.length - 1)]!; } };
}
const external = (tally?: Counts) => defineTool({ name: 'counter.get', description: 'fixture', schema: counterSchema, sideEffect: false, async run(_args, ctx) { if (tally) tally.toolRun++; await recordEffect(db.client, ctx); return 'effect-value'; } });
const notes = (tally?: Counts) => defineTool({ name: 'notes.read', description: 'fixture', schema: counterSchema, sideEffect: false, async run(_args, ctx) { if (tally) tally.toolRun++; await recordEffect(db.client, ctx); return 'note'; } });

async function runWith(hook: Hook, toolName = 'counter.get', internal = false, chunks = internal ? [call({ value: 1 }, toolName)] : [call({ value: 1 }, toolName)], tally = counts()) {
  const tool = toolName === 'notes.read' ? notes(tally) : external(tally);
  const profile = crashProfile(`h-${hook.name}`, [hook.name]);
  const extension: HarnessExtension = internal ? { name: hook.name, hooks: [hook], internalTools: () => [tool] } : { name: hook.name, hooks: [hook] };
  const id = randomUUID();
  const result = await createHarness({ profile, store: db.store, model: modelOf(chunks, tally), tools: internal ? [] : [tool], extensions: [extension] }).run(id, task);
  return { id, result, tally, rows: await db.hookRows(id) };
}

test('PreTool hook timeout denies and records a hook event', async () => {
  const started = Date.now();
  const { id, result, tally, rows } = await runWith({ name: 'slow', events: ['PreTool'], run: () => new Promise(() => {}) });
  const elapsed = Date.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(2000);
  expect(elapsed).toBeLessThan(4000);
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect(tally.toolRun).toBe(0);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.payload).toMatchObject({ decision: 'deny', reason: 'timeout', error: 'timeout', event: 'PreTool' });
  expect(await db.actionRows(id)).toHaveLength(0);
  expect((await db.events(id)).filter(row => row.type === 'session_end')).toHaveLength(1);
}, 20_000);

test('PreModel hook timeout denies and records a hook event', async () => {
  const tally = counts();
  const started = Date.now();
  const id = randomUUID();
  const result = await createHarness({
    profile: crashProfile('premodel', ['slow']), store: db.store, model: modelOf([{ text: 'done' }], tally), tools: [],
    extensions: [{ name: 'slow', hooks: [{ name: 'slow', events: ['PreModel'], run: () => new Promise(() => {}) }] }],
  }).run(id, task);
  const elapsed = Date.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(2000);
  expect(elapsed).toBeLessThan(4000);
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'MODEL_ERROR' });
  expect(tally.model).toBe(0);
  expect((await db.client.query('SELECT 1 FROM steps WHERE run_id=$1', [id])).rowCount).toBe(0);
  const checkpoint = await db.checkpointOf(id);
  expect(checkpoint?.used).toEqual({ modelCalls: 0, toolCalls: 0 });
  expect(checkpoint?.nextSeq).toBe(0);
  expect((await db.hookRows(id, 'PreModel'))[0]?.payload).toMatchObject({ decision: 'deny', reason: 'timeout', error: 'timeout' });
}, 20_000);

test('a throwing PreTool hook denies', async () => {
  const pre = await runWith({ name: 'boom', events: ['PreTool'], async run() { throw new Error('boom-stack'); } });
  expect(pre.result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect(JSON.stringify(pre.rows[0]?.payload)).not.toContain('boom-stack');
  expect(pre.rows[0]?.payload).not.toHaveProperty('stack');
  expect(pre.rows[0]?.payload).toMatchObject({ decision: 'deny', error: 'hook_error' });
});

test('a throwing PreModel hook denies', async () => {
  const id = randomUUID();
  const modelResult = await createHarness({
    profile: crashProfile('boom-model', ['boom']), store: db.store, model: modelOf([{ text: 'done' }]), tools: [],
    extensions: [{ name: 'boom', hooks: [{ name: 'boom', events: ['PreModel'], async run() { throw new Error('boom-stack'); } }] }],
  }).run(id, task);
  const row = (await db.hookRows(id, 'PreModel'))[0];
  expect(modelResult).toMatchObject({ status: 'FAILED', errorCode: 'MODEL_ERROR' });
  expect(JSON.stringify(row?.payload)).not.toContain('boom-stack');
  expect(row?.payload).not.toHaveProperty('stack');
  expect(row?.payload).toMatchObject({ decision: 'deny', error: 'hook_error' });
});

test('a throwing PreTool hook on an internal tool denies', async () => {
  let calls = 0;
  const first = await runWith({ name: 'boom', events: ['PreTool'], async run() { calls++; throw new Error('boom-stack'); } }, 'notes.read', true);
  expect(first.result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect(await db.hookRows(first.id, 'PreTool')).toHaveLength(1);
  expect(first.rows[0]?.payload).toMatchObject({ decision: 'deny', error: 'hook_error', event: 'PreTool' });
  expect(first.tally.toolRun).toBe(0);
  expect(await db.actionRows(first.id)).toHaveLength(0);
  expect((await db.events(first.id)).filter(row => row.type === 'session_end')).toHaveLength(1);
  const again = await createHarness({
    profile: crashProfile('h-boom', ['boom']), store: db.store, model: modelOf([call({ value: 1 }, 'notes.read')], first.tally), tools: [],
    extensions: [{ name: 'boom', hooks: [{ name: 'boom', events: ['PreTool'], async run() { calls++; throw new Error('boom-stack'); } }], internalTools: () => [notes(first.tally)] }],
  }).resume(first.id);
  expect(again).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect(calls).toBe(1);
});

test.each(['timeout', 'deny', 'undefined', 'bad_patch'] as const)('PreTool %s on an internal tool is saved with its result', async (kind) => {
  const tally = counts();
  const hook: Hook = {
    name: 'pre', events: ['PreTool'], ...(kind === 'timeout' ? { timeoutMs: 50 } : {}),
    async run() {
      if (kind === 'timeout') return new Promise(() => ({ kind: 'allow' as const }));
      if (kind === 'deny') return { kind: 'deny', reason: 'kept' };
      if (kind === 'undefined') return undefined as unknown as { kind: 'allow' };
      return { kind: 'modify', patch: { value: 'bad' } };
    },
  };
  const ran = await runWith(hook, 'notes.read', true, [call({ value: 1 }, 'notes.read')], tally);
  expect(ran.result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect(tally.toolRun).toBe(0);
  expect(ran.rows).toHaveLength(1);
  if (kind === 'timeout') expect(ran.rows[0]?.payload).toMatchObject({ decision: 'deny', reason: 'timeout', error: 'timeout' });
  if (kind === 'deny') expect(ran.rows[0]?.payload).toMatchObject({ decision: 'deny', reason: 'kept' });
  if (kind === 'deny') expect(ran.rows[0]?.payload.error).toBeUndefined();
  if (kind === 'undefined') expect(ran.rows[0]?.payload).toMatchObject({ decision: 'deny', error: 'hook_error' });
  if (kind === 'bad_patch') expect(ran.rows[0]?.payload).toMatchObject({ decision: 'deny', reason: 'bad_patch' });
  if (kind === 'bad_patch') expect(ran.rows[0]?.payload.error).toBeUndefined();
});

test('a throwing PostTool hook is recorded and does not block', async () => {
  const tally = counts();
  const ran = await runWith({ name: 'post', events: ['PostTool'], async run() { throw new Error('boom-stack'); } }, 'counter.get', false, [call({ value: 1 }, 'counter.get'), { text: 'done' }], tally);
  expect(ran.result.status).toBe('DONE');
  expect(ran.rows[0]?.payload).toMatchObject({ decision: 'allow', error: 'hook_error', event: 'PostTool' });
  expect(JSON.stringify((await db.checkpointOf(ran.id))?.messages)).toContain('effect-value');
  expect((await db.actionRows(ran.id))[0]?.status).toBe('SUCCEEDED');
  const modelId = randomUUID();
  const thrown = await createHarness({
    profile: crashProfile('post-model', ['post']), store: db.store, model: modelOf([{ text: 'answer' }]), tools: [],
    extensions: [{ name: 'post', hooks: [{ name: 'post', events: ['PostModel'], async run() { throw new Error('boom-stack'); } }] }],
  }).run(modelId, task);
  expect(thrown.status).toBe('DONE');
  expect((await db.hookRows(modelId, 'PostModel'))[0]?.payload).toMatchObject({ decision: 'allow', error: 'hook_error' });
  const timedId = randomUUID();
  const timed = await createHarness({
    profile: crashProfile('post-time', ['post']), store: db.store, model: modelOf([{ text: 'answer' }]), tools: [],
    extensions: [{ name: 'post', hooks: [{ name: 'post', events: ['PostModel'], timeoutMs: 50, run: () => new Promise(() => {}) }] }],
  }).run(timedId, task);
  expect(timed.status).toBe('DONE');
  expect((await db.hookRows(timedId, 'PostModel'))[0]?.payload).toMatchObject({ decision: 'allow', error: 'timeout' });
});

test('a PostTool hook timeout is recorded and does not block', async () => {
  const ran = await runWith({ name: 'post', events: ['PostTool'], timeoutMs: 50, run: () => new Promise(() => {}) }, 'counter.get', false, [call({ value: 1 }, 'counter.get'), { text: 'done' }]);
  expect(ran.result.status).toBe('DONE');
  expect(ran.rows[0]?.payload).toMatchObject({ decision: 'allow', error: 'timeout', event: 'PostTool' });
  expect(JSON.stringify((await db.checkpointOf(ran.id))?.messages)).toContain('effect-value');
  expect((await db.actionRows(ran.id))[0]?.status).toBe('SUCCEEDED');
});

test('first non-allow decision wins in configured order', async () => {
  let third = 0;
  let unlisted = 0;
  const hooks: Hook[] = [
    { name: 'third', events: ['PreTool'], async run() { third++; throw new Error('called'); } },
    { name: 'second', events: ['PreTool'], async run() { return { kind: 'allow' }; } },
    { name: 'first', events: ['PreTool'], async run() { return { kind: 'deny', reason: 'stop' }; } },
    { name: 'extra', events: ['PreTool'], async run() { unlisted++; return { kind: 'allow' }; } },
  ];
  const id = randomUUID();
  const profile = crashProfile('order', ['first', 'second', 'third']);
  const tool = external();
  await createHarness({
    profile, store: db.store, model: modelOf([call({ value: 1 }, 'counter.get')]), tools: [tool],
    extensions: hooks.map(hook => ({ name: hook.name, hooks: [hook] })),
  }).run(id, task);
  const rows = await db.hookRows(id, 'PreTool');
  expect(rows.map(row => row.payload.hook)).toEqual(['first']);
  expect(third).toBe(0);
  expect(unlisted).toBe(0);
  let postOnly = 0;
  const secondId = randomUUID();
  await createHarness({
    profile: crashProfile('order-post', ['allow-pre', 'post-only']), store: db.store, model: modelOf([call({ value: 1 }, 'counter.get'), { text: 'done' }]), tools: [external()],
    extensions: [
      { name: 'post-only', hooks: [{ name: 'post-only', events: ['PostTool'], async run() { postOnly++; return { kind: 'allow' }; } }] },
      { name: 'allow-pre', hooks: [{ name: 'allow-pre', events: ['PreTool', 'PostTool'], async run() { return { kind: 'allow' }; } }] },
    ],
  }).run(secondId, task);
  expect((await db.hookRows(secondId, 'PreTool')).map(row => row.payload.hook)).toEqual(['allow-pre']);
  expect((await db.hookRows(secondId, 'PostTool')).map(row => row.payload.hook)).toEqual(['allow-pre', 'post-only']);
  expect(postOnly).toBe(1);
});

test('a PostTool deny still wins', async () => {
  let later = 0;
  const tally = counts();
  const id = randomUUID();
  const tool = external(tally);
  const harness = createHarness({
    profile: crashProfile('post-deny', ['deny', 'later']), store: db.store, model: modelOf([call({ value: 1 }, 'counter.get'), { text: 'later' }], tally), tools: [tool],
    extensions: [
      { name: 'later', hooks: [{ name: 'later', events: ['PostTool'], async run() { later++; return { kind: 'allow' }; } }] },
      { name: 'deny', hooks: [{ name: 'deny', events: ['PostTool'], async run() { return { kind: 'deny', reason: 'no' }; } }] },
    ],
  });
  const result = await harness.run(id, task);
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect((await db.actionRows(id))[0]?.status).toBe('SUCCEEDED');
  expect(await db.effectSum(id)).toBe(1);
  expect(JSON.stringify((await db.checkpointOf(id))?.messages)).not.toContain('effect-value');
  expect(await db.hookRows(id, 'PostTool')).toHaveLength(1);
  expect((await db.hookRows(id, 'PostTool'))[0]?.payload.decision).toBe('deny');
  expect(later).toBe(0);
  const streams = tally.model;
  const runs = tally.toolRun;
  const again = await harness.resume(id);
  expect(again).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect(tally.toolRun).toBe(runs);
  expect(tally.model).toBe(streams);
});

test('a PostTool ask stays blocked across two resumes', async () => {
  let calls = 0;
  const tally = counts();
  const id = randomUUID();
  const harness = createHarness({
    profile: crashProfile('post-ask', ['ask']), store: db.store, model: modelOf([call({ value: 1 }, 'counter.get'), { text: 'later' }], tally), tools: [external(tally)],
    extensions: [{ name: 'ask', hooks: [{ name: 'ask', events: ['PostTool'], async run() { calls++; return { kind: 'ask', reason: 'wait' }; } }] }],
  });
  expect(await harness.run(id, task)).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
  expect(await harness.resume(id)).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
  expect(await harness.resume(id)).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
  expect(calls).toBe(1);
  expect(tally.model).toBe(1);
  expect(tally.toolRun).toBe(1);
  expect((await db.actionRows(id))[0]?.status).toBe('SUCCEEDED');
  expect(JSON.stringify((await db.checkpointOf(id))?.messages)).not.toContain('effect-value');
  expect((await db.hookRows(id, 'PostTool'))[0]?.payload).toMatchObject({ decision: 'ask', reason: 'wait' });
  expect((await db.events(id)).some(row => row.type === 'session_end')).toBe(false);
});

test('a PreTool ask stays blocked across two resumes', async () => {
  for (const toolName of ['counter.get', 'notes.read'] as const) {
    let calls = 0;
    const tally = counts();
    const internal = toolName === 'notes.read';
    const tool = internal ? notes(tally) : external(tally);
    const hook: Hook = { name: 'ask', events: ['PreTool'], async run() { calls++; return calls === 1 ? { kind: 'ask', reason: 'wait' } : { kind: 'allow' }; } };
    const id = randomUUID();
    const harness = createHarness({
      profile: crashProfile(`ask-${toolName}`, ['ask']), store: db.store, model: modelOf([call({ value: 1 }, toolName), { text: 'done' }], tally),
      tools: internal ? [] : [tool], extensions: [{ name: 'ask', hooks: [hook], ...(internal ? { internalTools: () => [tool] } : {}) }],
    });
    expect(await harness.run(id, task)).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    expect(await harness.resume(id)).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    expect(await harness.resume(id)).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    expect(calls).toBe(1);
    expect(await db.actionRows(id)).toHaveLength(0);
    expect(tally.toolRun).toBe(0);
    expect(tally.model).toBe(1);
    expect(await db.hookRows(id, 'PreTool')).toHaveLength(1);
    expect((await db.hookRows(id, 'PreTool'))[0]?.payload).toMatchObject({ decision: 'ask', reason: 'wait' });
    expect((await db.events(id)).some(row => row.type === 'session_end')).toBe(false);
  }
});

test('malformed PreTool decisions deny', async () => {
  const samples = [undefined, { kind: 'nope' }, { kind: 'deny' }];
  for (const sample of samples) {
    const tally = counts();
    const ran = await runWith({ name: 'bad', events: ['PreTool'], async run() { return sample as unknown as { kind: 'allow' }; } }, 'counter.get', false, [call({ value: 1 }, 'counter.get')], tally);
    expect(ran.result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
    expect(ran.rows[0]?.payload).toMatchObject({ decision: 'deny', error: 'hook_error' });
    expect(tally.toolRun).toBe(0);
  }
});

test('hook context seq is the step seq', async () => {
  const seen: { event: HookEvent; seq: number }[] = [];
  const hook: Hook = { name: 'all', events: ['SessionStart', 'PreModel', 'PostModel', 'PreTool', 'PostTool', 'SessionEnd'], async run(ctx) { seen.push({ event: ctx.event, seq: ctx.seq }); return { kind: 'allow' }; } };
  const id = randomUUID();
  const result = await createHarness({
    profile: crashProfile('seq', ['all']), store: db.store, model: modelOf([call({ value: 1 }, 'counter.get'), { text: 'done' }]), tools: [external()],
    extensions: [{ name: 'all', hooks: [hook] }],
  }).run(id, task);
  expect(result.status).toBe('DONE');
  expect(seen).toEqual([
    { event: 'SessionStart', seq: 0 }, { event: 'PreModel', seq: 0 }, { event: 'PostModel', seq: 0 },
    { event: 'PreTool', seq: 1 }, { event: 'PostTool', seq: 1 }, { event: 'PreModel', seq: 2 }, { event: 'PostModel', seq: 2 }, { event: 'SessionEnd', seq: 3 },
  ]);
  const events = await db.events(id);
  for (const row of events) {
    if (row.type === 'hook') expect(row.payload.seq).toBe(seen.find(item => item.event === row.payload.event && item.seq === row.payload.seq)?.seq);
    if (row.type === 'session_start') expect(row.payload.seq).toBe(0);
    if (row.type === 'session_end') expect(row.payload.seq).toBe(3);
  }
  expect((await db.checkpointOf(id))?.nextSeq).toBe(3);
});

test('a timed-out hook does not overwrite provenance recorded after the timeout', async () => {
  const finished: SessionState = {
    checkpoint: { version: 1, fingerprint: '', limits: { modelCalls: 1, toolCalls: 1 }, used: { modelCalls: 0, toolCalls: 0 }, messages: [], nextSeq: 0, corrections: 0, pending: [], deliveries: [] },
    plan: [], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] },
  };
  const wrote = await runHooks([{
    name: 'write', events: ['PostTool'],
    async run(ctx) {
      ctx.state.provenanceIndex.freeIds = ['fresh'];
      return { kind: 'allow' };
    },
  }], { runId: randomUUID(), tenantId: 'tenant-a', seq: 1, event: 'PostTool', state: finished }, { id: '1' });
  expect(wrote.decision).toEqual({ kind: 'allow' });
  expect(wrote.trail[0]?.error).toBeUndefined();
  expect(finished.provenanceIndex.freeIds).toEqual(['fresh']);

  const provenanceIndex = { freeText: [] as string[], freeIds: ['before'], structured: [] as string[], structuredIds: [] as string[] };
  const live: SessionState = {
    checkpoint: { version: 1, fingerprint: '', limits: { modelCalls: 1, toolCalls: 1 }, used: { modelCalls: 0, toolCalls: 0 }, messages: [], nextSeq: 0, corrections: 0, pending: [], deliveries: [] },
    plan: [], progress: '', activeTools: [], provenanceIndex,
  };
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = runHooks([{
    name: 'slow', events: ['PostTool'], timeoutMs: 20,
    async run() { await gate; return { kind: 'allow' }; },
  }], { runId: randomUUID(), tenantId: 'tenant-a', seq: 1, event: 'PostTool', state: live }, { id: '1' });
  await new Promise(resolve => setTimeout(resolve, 50));
  live.provenanceIndex.freeIds = ['kept'];
  release();
  const outcome = await pending;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(outcome.trail[0]?.error).toBe('timeout');
  expect(outcome.decision).toEqual({ kind: 'allow' });
  expect(live.provenanceIndex.freeIds).toEqual(['kept']);
});

test('runHooks fail-closed table', async () => {
  const failures = ['timeout', 'async', 'sync', 'bad'] as const;
  for (const event of HOOK_EVENTS) {
    for (const failure of failures) {
      let second = 0;
      const state: SessionState = {
        checkpoint: { version: 1, fingerprint: '', limits: { modelCalls: 1, toolCalls: 1 }, used: { modelCalls: 0, toolCalls: 0 }, messages: [], nextSeq: 0, corrections: 0, pending: [], deliveries: [] },
        plan: ['keep'], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] },
      };
      const payload: SessionStartPayload & { marker: boolean } = { task, marker: true };
      const first: Hook = {
        name: 'a', events: [event], ...(failure === 'timeout' ? { timeoutMs: 20 } : {}),
        run: () => {
          if (failure === 'timeout') return new Promise(() => ({ kind: 'allow' as const }));
          if (failure === 'async') return Promise.reject(new Error('async'));
          if (failure === 'sync') throw new Error('sync');
          return Promise.resolve(42 as unknown as { kind: 'allow' });
        },
      };
      const outcome = await runHooks([
        first,
        { name: 'b', events: [event], async run(ctx, body) { second++; ctx.state.plan.push('mutated'); (body as { marker: boolean }).marker = false; return { kind: 'allow' }; } },
      ], { runId: randomUUID(), tenantId: 'tenant-a', seq: 0, event, state }, payload);
      expect(state.plan).toEqual(['keep']);
      expect(payload.marker).toBe(true);
      if (event.startsWith('Post')) {
        expect(outcome.decision.kind).toBe('allow');
        expect(outcome.trail[0]?.error).toBe(failure === 'timeout' ? 'timeout' : 'hook_error');
        expect(second).toBe(1);
      } else {
        expect(outcome.decision).toEqual({ kind: 'deny', reason: failure === 'timeout' ? 'timeout' : 'hook_error' });
        expect(second).toBe(0);
      }
    }
  }
});
