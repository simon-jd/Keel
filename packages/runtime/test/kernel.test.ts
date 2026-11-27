import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import type { ChatRequest, ModelClient } from 'models/types';
import { actionKey } from '../src/actions.js';
import { createHarness, loadProfile, type HarnessExtension } from '../src/kernel.js';
import { profileIdentity } from '../src/profiles.js';
import { runAgent } from '../src/loop.js';
import { PostgresStore, type RunSession } from '../src/store.js';
import { defineTool } from '../src/tools.js';
import { call, scripted, task } from './helpers.js';
import { harnessDatabase } from './harnessDb.js';
import { buildScenario, counts, crashProfile, recordEffect, counterSchema, type Counts } from './harnessFixtures.js';
import { expectKilledAt, spawnHarness } from './harnessSpawn.js';

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('runtime-kernel'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

const answer = (text = 'done'): ModelClient => scripted([{ text }]);
function watching(tally: Counts, chunks: Parameters<typeof scripted>[0]): ModelClient {
  let index = 0;
  return { async *stream(request) { tally.model++; tally.requests.push(request); yield chunks[Math.min(index++, chunks.length - 1)]!; } };
}

test('internal tool calls do not consume the external tool budget', async () => {
  const tally = counts();
  const notes = defineTool({ name: 'notes.read', description: 'fixture', schema: counterSchema, sideEffect: false, async run(_args, ctx) { tally.toolRun++; await recordEffect(db.client, ctx); return 'note'; } });
  const profile = crashProfile('budget', ['watch'], { modelCalls: 8, toolCalls: 0 });
  const extension: HarnessExtension = { name: 'notes', hooks: [{ name: 'watch', events: ['PreTool'], async run() { tally.preTool++; return { kind: 'allow' }; } }], internalTools: () => [notes] };
  const external = defineTool({ name: 'counter.get', description: 'fixture', schema: counterSchema, sideEffect: false, async run() { tally.toolRun++; return 'no'; } });
  const id = randomUUID();
  const harness = createHarness({ profile, store: db.store, model: watching(tally, [call({ value: 1 }, 'notes.read'), { text: 'done' }]), tools: [external], extensions: [extension] });
  const result = await harness.run(id, task);
  expect(result.status).toBe('DONE');
  expect(result.budget.toolCalls).toBe(0);
  expect(tally.toolRun).toBe(1);
  expect(await db.hookRows(id, 'PreTool')).toHaveLength(1);
  expect(tally.requests[0]?.tools?.map(tool => tool.name)).toEqual(['counter.get', 'notes.read']);
  const withHook = counts();
  const third = randomUUID();
  const hooked = await createHarness({
    profile, store: db.store, model: watching(withHook, [call({ value: 1 }, 'counter.get')]), tools: [external],
    extensions: [{ name: 'watch', hooks: [{ name: 'watch', events: ['PreTool'], async run() { withHook.preTool++; return { kind: 'allow' }; } }] }],
  }).run(third, task);
  expect(hooked).toMatchObject({ status: 'BUDGET_EXCEEDED', errorCode: 'BUDGET_EXCEEDED' });
  expect(withHook.toolRun).toBe(0);
  expect(await db.hookRows(third, 'PreTool')).toHaveLength(1);
  expect((await db.events(third)).filter(row => row.type === 'session_end')).toHaveLength(1);
});

test('every run_event gets a strictly increasing seq', async () => {
  const profile = crashProfile('seq', ['all']);
  const extension: HarnessExtension = { name: 'all', hooks: [{ name: 'all', events: ['SessionStart', 'PreModel', 'PostModel', 'PreTool', 'PostTool', 'SessionEnd'], async run() { return { kind: 'allow' }; } }] };
  const tool = defineTool({ name: 'counter.get', description: 'fixture', schema: counterSchema, sideEffect: false, async run(_a, ctx) { await recordEffect(db.client, ctx); return 1; } });
  const id = randomUUID();
  let release = (): void => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let modelCalls = 0;
  const model: ModelClient = { async *stream() { modelCalls++; if (modelCalls === 1) { await gate; yield call({ value: 1 }, 'counter.get'); } else yield { text: 'done' }; } };
  const harness = createHarness({ profile, store: db.store, model, tools: [tool], extensions: [extension] });
  const running = harness.run(id, task);
  const started = Date.now();
  // Count only once the first run is parked inside the model call: its PreModel row is committed before the stream
  // starts, so any change to the count after this point can only come from the busy run.
  while (modelCalls === 0 || (await db.events(id)).every(row => row.type !== 'session_start')) {
    if (Date.now() - started > 10_000) throw new Error('session_start missing');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const before = (await db.events(id)).length;
  const busy = await harness.run(id, task);
  expect(busy).toMatchObject({ status: 'FAILED', errorCode: 'RUN_BUSY' });
  expect((await db.events(id)).length).toBe(before);
  release();
  expect((await running).status).toBe('DONE');
  const events = await db.events(id);
  expect(events.map(row => row.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(events.map(row => row.type === 'hook' ? row.payload.event : row.type)).toEqual(['SessionStart', 'session_start', 'PreModel', 'PostModel', 'PreTool', 'PostTool', 'PreModel', 'PostModel', 'SessionEnd', 'session_end']);
  const other = randomUUID();
  expect((await createHarness({ profile, store: db.store, model: answer(), tools: [tool], extensions: [extension] }).run(other, task)).status).toBe('DONE');
  expect((await db.events(other))[0]?.seq).toBe(1);
}, 60_000);

test('resume after SIGKILL between reserveAction and markAction keeps the UNKNOWN rule', async () => {
  const childA = randomUUID();
  const killedA = await spawnHarness({ url: db.url, runId: childA, scenario: 'unknown-effect', killOn: 'EFFECT_COMMITTED' });
  expectKilledAt(killedA);
  const checkpointA = await db.checkpointOf(childA);
  const pendingA = (checkpointA?.pending as { hooked?: string }[])[0];
  expect((await db.actionRows(childA))[0]?.status).toBe('PENDING');
  expect(pendingA?.hooked).toBe('reserved');
  expect(await db.hookRows(childA, 'PreTool')).toHaveLength(1);
  expect(await db.hookRows(childA, 'PostTool')).toHaveLength(0);
  expect(await db.effectSum(childA)).toBe(1);
  expect((await db.budgetOf(childA))?.used_json).toEqual(checkpointA?.used);
  expect(checkpointA?.used).toEqual({ modelCalls: 1, toolCalls: 1 });
  const parentA = counts();
  const builtA = buildScenario('unknown-effect', 'parent', db.client, childA, parentA);
  const resumeA = await createHarness({ profile: builtA.profile, store: db.store, model: builtA.model, tools: builtA.tools, extensions: builtA.extensions }).resume(childA);
  expect(parentA.seen).toContain('UNKNOWN');
  expect((await db.actionRows(childA))[0]).toMatchObject({ status: 'SUCCEEDED', result_json: { reconciled: true } });
  expect(resumeA.status).toBe('DONE');
  expect(parentA.toolRun).toBe(0);
  expect(parentA.preTool).toBe(0);
  expect(parentA.postTool).toBe(1);
  expect(await db.effectSum(childA)).toBe(1);

  const childB = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: childB, scenario: 'unknown-nolookup', killOn: 'EFFECT_COMMITTED' }));
  const parentB = counts();
  const builtB = buildScenario('unknown-nolookup', 'parent', db.client, childB, parentB);
  const harnessB = createHarness({ profile: builtB.profile, store: db.store, model: builtB.model, tools: builtB.tools, extensions: builtB.extensions });
  const resumeB = await harnessB.resume(childB);
  expect(resumeB).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
  expect((await db.actionRows(childB))[0]?.status).toBe('UNKNOWN');
  expect(parentB.toolRun).toBe(0);
  expect(parentB.postTool).toBe(0);
  expect(await db.effectSum(childB)).toBe(1);
  expect((await db.events(childB)).some(row => row.type === 'session_end')).toBe(false);
  const againB = await harnessB.resume(childB);
  expect(againB).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });

  const childC = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: childC, scenario: 'unknown-internal', killOn: 'EFFECT_COMMITTED' }));
  const beforeC = await db.checkpointOf(childC);
  expect((await db.actionRows(childC))[0]?.status).toBe('PENDING');
  expect(beforeC?.used).toMatchObject({ toolCalls: 0 });
  const parentC = counts();
  const builtC = buildScenario('unknown-internal', 'parent', db.client, childC, parentC);
  const resumeC = await createHarness({ profile: builtC.profile, store: db.store, model: builtC.model, tools: builtC.tools, extensions: builtC.extensions }).resume(childC);
  expect(resumeC.status).toBe('DONE');
  expect((await db.checkpointOf(childC))?.used).toMatchObject({ toolCalls: 0 });
  expect(parentC.toolRun).toBe(0);
  expect(parentC.postTool).toBe(1);
  expect(await db.effectSum(childC)).toBe(1);
}, 90_000);

test('kill after_reserve with lookup absent runs PostTool once', async () => {
  const id = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: id, scenario: 'absent-reserve', failpoint: 'after_reserve' }), 'after_reserve');
  const checkpoint = await db.checkpointOf(id);
  expect((await db.actionRows(id))[0]?.status).toBe('PENDING');
  expect((checkpoint?.pending as { hooked?: string }[])[0]?.hooked).toBe('reserved');
  expect(await db.hookRows(id, 'PreTool')).toHaveLength(1);
  expect(await db.hookRows(id, 'PostTool')).toHaveLength(0);
  expect(await db.effectSum(id)).toBe(0);
  const tally = counts();
  const built = buildScenario('absent-reserve', 'parent', db.client, id, tally);
  const result = await createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions }).resume(id);
  expect(tally.toolRun).toBe(1);
  expect(tally.preTool).toBe(0);
  expect(tally.postTool).toBe(1);
  const post = await db.hookRows(id, 'PostTool');
  expect(post).toHaveLength(1);
  expect(await db.actionRows(id)).toHaveLength(1);
  expect((await db.actionRows(id))[0]?.status).toBe('SUCCEEDED');
  expect(await db.effectSum(id)).toBe(1);
  expect(result.status).toBe('DONE');
}, 90_000);

test('PostTool deny killed after markAction stays denied', async () => {
  const id = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: id, scenario: 'deny-mark', failpoint: 'after_mark' }), 'after_mark');
  const checkpoint = await db.checkpointOf(id);
  expect((await db.actionRows(id))[0]).toMatchObject({ status: 'SUCCEEDED', result_json: 'effect-value' });
  expect(await db.hookRows(id, 'PostTool')).toHaveLength(0);
  expect(JSON.stringify(checkpoint?.messages)).not.toContain('effect-value');
  expect((checkpoint?.pending as unknown[]).length).toBe(1);
  expect(checkpoint?.result).toBeUndefined();
  const tally = counts();
  const built = buildScenario('deny-mark', 'parent', db.client, id, tally);
  const harness = createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions });
  const result = await harness.resume(id);
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect(tally.postTool).toBe(1);
  expect(tally.model).toBe(0);
  expect(tally.toolRun).toBe(0);
  expect(await db.hookRows(id, 'PostTool')).toHaveLength(1);
  expect((await db.hookRows(id, 'PostTool'))[0]?.payload.decision).toBe('deny');
  expect(JSON.stringify((await db.checkpointOf(id))?.messages)).not.toContain('effect-value');
  expect(await db.effectSum(id)).toBe(1);
  const second = await harness.resume(id);
  expect(second).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect(tally.postTool).toBe(1);
}, 90_000);

test('SIGKILL after markAction does not re-execute', async () => {
  const id = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: id, scenario: 'allow-mark', failpoint: 'after_mark' }), 'after_mark');
  expect((await db.actionRows(id))[0]?.status).toBe('SUCCEEDED');
  expect(await db.hookRows(id, 'PostTool')).toHaveLength(0);
  expect(JSON.stringify((await db.checkpointOf(id))?.messages)).not.toContain('effect-value');
  const tally = counts();
  const built = buildScenario('allow-mark', 'parent', db.client, id, tally);
  const result = await createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions }).resume(id);
  expect(result.status).toBe('DONE');
  expect(tally.postTool).toBe(1);
  expect(tally.toolRun).toBe(0);
  expect(tally.model).toBe(1);
  const messages = JSON.stringify((await db.checkpointOf(id))?.messages);
  expect(messages.split('effect-value').length - 1).toBe(1);
  expect(await db.effectSum(id)).toBe(1);
}, 90_000);

test('PreTool modify survives SIGKILL at after_reserve', async () => {
  const id = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: id, scenario: 'modify-reserve', failpoint: 'after_reserve' }), 'after_reserve');
  const checkpoint = await db.checkpointOf(id);
  const pending = (checkpoint?.pending as { seq: number; args: { n?: number } }[])[0]!;
  expect(pending.args.n).toBe(1);
  const key = actionKey(id, pending.seq, 'counter.get', pending.args);
  expect((await db.actionRows(id))[0]?.action_key).toBe(key);
  expect((await db.hookRows(id, 'PreTool'))[0]?.payload.decision).toBe('modify');
  expect((await db.actionRows(id))[0]?.status).toBe('PENDING');
  const tally = counts();
  const built = buildScenario('modify-reserve', 'parent', db.client, id, tally);
  const result = await createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions }).resume(id);
  expect(tally.preTool).toBe(0);
  expect(tally.args[0]).toMatchObject({ n: 1 });
  expect(await db.actionRows(id)).toHaveLength(1);
  expect(await db.effectSum(id)).toBe(1);
  expect(result.status).toBe('DONE');
}, 90_000);

test('PreTool modify re-runs once after SIGKILL during the PreTool hook', async () => {
  const id = randomUUID();
  expectKilledAt(await spawnHarness({ url: db.url, runId: id, scenario: 'modify-pretool', killOn: 'PRETOOL_RUNNING' }));
  const checkpoint = await db.checkpointOf(id);
  const pending = (checkpoint?.pending as { args: { n?: number }; hooked?: string }[])[0]!;
  expect(await db.hookRows(id, 'PreTool')).toHaveLength(0);
  expect(await db.actionRows(id)).toHaveLength(0);
  expect(pending.args.n).toBeUndefined();
  expect(pending.hooked).toBeUndefined();
  expect(checkpoint?.used).toMatchObject({ toolCalls: 0 });
  expect(checkpoint?.result).toBeUndefined();
  const tally = counts();
  const built = buildScenario('modify-pretool', 'parent', db.client, id, tally);
  const result = await createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions }).resume(id);
  expect(tally.preTool).toBe(1);
  expect(result.status).toBe('DONE');
  expect(await db.hookRows(id, 'PreTool')).toHaveLength(1);
  expect(await db.actionRows(id)).toHaveLength(1);
  expect(tally.args[0]).toMatchObject({ n: 1 });
  expect(await db.effectSum(id)).toBe(1);
}, 90_000);

test('resume after SIGKILL before the first model call makes one model call', async () => {
  const id = randomUUID();
  const killed = await spawnHarness({ url: db.url, runId: id, scenario: 'before-model', failpoint: 'after_create' });
  expectKilledAt(killed, 'after_create');
  const row = await db.runRow(id);
  const profile = crashProfile('before-model', ['session']);
  expect(row).toMatchObject({ mode: 'loop', profile: 'before-model', profile_sha256: profileIdentity(profile).profileSha256 });
  expect(await db.hookRows(id, 'SessionStart')).toHaveLength(1);
  expect((await db.events(id)).filter(event => event.type === 'session_start')).toHaveLength(1);
  expect((await db.client.query('SELECT 1 FROM steps WHERE run_id=$1', [id])).rowCount).toBe(0);
  expect((await db.checkpointOf(id))?.used).toEqual({ modelCalls: 0, toolCalls: 0 });
  const budget = await db.budgetOf(id);
  expect(budget?.used_json).toEqual({ modelCalls: 0, toolCalls: 0 });
  expect(budget?.reserved_json).toEqual({ modelCalls: 0, toolCalls: 0 });
  expect((await db.checkpointOf(id))?.result).toBeUndefined();
  const tally = counts();
  const built = buildScenario('before-model', 'parent', db.client, id, tally);
  const result = await createHarness({ profile: built.profile, store: db.store, model: built.model, tools: built.tools, extensions: built.extensions }).resume(id);
  expect(tally.sessionStart).toBe(0);
  expect(tally.model).toBe(1);
  expect(result.status).toBe('DONE');
  expect(await db.hookRows(id, 'SessionStart')).toHaveLength(1);
  expect((await db.events(id)).filter(event => event.type === 'session_start')).toHaveLength(1);
}, 90_000);

test('a missing internal tool with a PENDING row does not throw', async () => {
  const notes = defineTool({ name: 'ledger.write', description: 'fixture', schema: counterSchema, sideEffect: true, async run(_a, ctx) { await recordEffect(db.client, ctx); return 1; } });
  const extension: HarnessExtension = { name: 'ledger', internalTools: () => [notes] };
  const profile = crashProfile('missing', []);
  class ReserveStore extends PostgresStore {
    override async withRun<T>(id: string, work: (session: RunSession) => Promise<T>): Promise<T | undefined> {
      return super.withRun(id, async session => {
        const reserve = session.reserveAction.bind(session);
        session.reserveAction = async (checkpoint, key, tool, argsHash, step, extras) => { await reserve(checkpoint, key, tool, argsHash, step, extras); throw new Error('after commit'); };
        return work(session);
      });
    }
  }
  const pendingId = randomUUID();
  const pending = await createHarness({ profile, store: new ReserveStore(db.url), model: scripted([call({ value: 1 }, 'ledger.write')]), tools: [], extensions: [extension] }).run(pendingId, task);
  expect(pending).toMatchObject({ status: 'FAILED', errorCode: 'STORE_ERROR' });
  expect((await db.actionRows(pendingId))[0]?.status).toBe('PENDING');
  const resumed = await createHarness({ profile, store: db.store, model: answer('nope'), tools: [], extensions: [] }).resume(pendingId);
  expect(resumed).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
  expect((await db.actionRows(pendingId))[0]?.status).toBe('UNKNOWN');

  class SaveStore extends PostgresStore {
    override async withRun<T>(id: string, work: (session: RunSession) => Promise<T>): Promise<T | undefined> {
      return super.withRun(id, async session => {
        const save = session.save.bind(session);
        session.save = async (checkpoint, status, step, extras) => {
          await save(checkpoint, status, step, extras);
          if (step?.kind === 'model' && step.status === 'SUCCEEDED') throw new Error('after assistant');
        };
        return work(session);
      });
    }
  }
  const savedId = randomUUID();
  const saved = await createHarness({ profile, store: new SaveStore(db.url), model: scripted([call({ value: 1 }, 'ledger.write')]), tools: [], extensions: [extension] }).run(savedId, task);
  expect(saved).toMatchObject({ status: 'FAILED', errorCode: 'STORE_ERROR' });
  expect(await db.actionRows(savedId)).toHaveLength(0);
  const missing = await createHarness({ profile, store: db.store, model: answer('nope'), tools: [], extensions: [] }).resume(savedId);
  expect(missing).toMatchObject({ status: 'FAILED', errorCode: 'UNKNOWN_TOOL' });
});

test('side-effect external tool needs approval before reserve', async () => {
  const tally = counts();
  const tool = defineTool({ name: 'ledger.write', description: 'fixture', schema: counterSchema, sideEffect: true, async run() { tally.toolRun++; return 1; } });
  const id = randomUUID();
  const profile = crashProfile('approval', ['watch']);
  const result = await createHarness({
    profile, store: db.store, model: scripted([call({ value: 1 }, 'ledger.write')]), tools: [tool],
    extensions: [{ name: 'watch', hooks: [{ name: 'watch', events: ['PreTool'], async run() { tally.preTool++; return { kind: 'allow' }; } }] }],
  }).run(id, task);
  expect(result).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
  expect(result.approval?.tool).toBe('ledger.write');
  expect(await db.actionRows(id)).toHaveLength(0);
  expect(tally.toolRun).toBe(0);
  expect(await db.hookRows(id, 'PreTool')).toHaveLength(1);
  const pending = (await db.checkpointOf(id))?.pending as { hooked?: string }[];
  expect(pending[0]?.hooked).toBeUndefined();
});

test('stable_prefix is stable across two kernel turns', async () => {
  let sectionCalls = 0;
  let planCalls = 0;
  const requests: ChatRequest[] = [];
  const model: ModelClient = { async *stream(request) { requests.push(request); yield requests.length === 1 ? call({ value: 1 }, 'counter.get') : { text: 'done' }; } };
  const tool = defineTool({ name: 'counter.get', description: 'fixture', schema: counterSchema, sideEffect: false, async run() { return 1; } });
  const profile = crashProfile('prefix', [], { modelCalls: 8, toolCalls: 16 }, { systemPrompt: true });
  const extension: HarnessExtension = {
    name: 'prompt',
    systemPromptSection: () => { sectionCalls++; return `section-${sectionCalls}`; },
    prepareContext: async state => { planCalls++; return { ...state, plan: [`plan-${planCalls}`] }; },
  };
  const id = randomUUID();
  const result = await createHarness({ profile, store: db.store, model, tools: [tool], extensions: [extension] }).run(id, task);
  expect(result.status).toBe('DONE');
  const checkpoint = await db.checkpointOf(id);
  expect(requests[0]?.messages[0]?.content).toBe('section-1');
  expect(requests[1]?.messages[0]?.content).toBe(requests[0]?.messages[0]?.content);
  expect(checkpoint?.stableSystem).toBe('section-1');
  expect(JSON.stringify(requests[0]?.tools)).toBe(JSON.stringify(requests[1]?.tools));
  for (const request of requests) {
    const states = request.messages.filter(message => message.content.startsWith('<holdfast-state v="1">'));
    expect(states).toHaveLength(1);
    expect(request.messages.at(-1)).toBe(states[0]);
  }
  expect(requests[1]?.messages.at(-1)?.content).toContain('plan-2');
  expect(JSON.stringify(checkpoint?.messages)).not.toContain('<holdfast-state');
  expect(checkpoint?.session).toMatchObject({ plan: ['plan-2'] });
});

test('every model request carries temperature seed and maxTokens', async () => {
  const seen: ChatRequest[] = [];
  let turn = 0;
  const model: ModelClient = { async *stream(request) { seen.push(request); turn++; yield turn % 2 === 1 ? call({ value: 1 }) : { text: 'done' }; } };
  const tool = defineTool({ name: 'counter.read', description: 'fixture', schema: z.object({ value: z.number() }), sideEffect: false, async run() { return 1; } });
  const id = randomUUID();
  expect((await runAgent(id, task, { store: db.store, model, tools: [tool] })).status).toBe('DONE');
  const harnessId = randomUUID();
  const profile = crashProfile('sample', []);
  expect((await createHarness({ profile, store: db.store, model, tools: [tool] }).run(harnessId, task)).status).toBe('DONE');
  const customId = randomUUID();
  expect((await createHarness({ profile, store: db.store, model, tools: [tool], sampling: { temperature: 0.5, seed: 1, maxTokens: 128 } }).run(customId, task)).status).toBe('DONE');
  expect(seen.slice(0, 4).every(request => request.temperature === 0 && request.seed === 0 && request.maxTokens === 4096)).toBe(true);
  expect(seen.slice(4).every(request => request.temperature === 0.5 && request.seed === 1 && request.maxTokens === 128)).toBe(true);
  const streams = seen.length;
  for (const sampling of [{ temperature: 3, seed: 0, maxTokens: 4096 }, { temperature: 0, seed: -1, maxTokens: 4096 }, { temperature: 0, seed: 0, maxTokens: 0 }]) {
    const bad = randomUUID();
    const result = await createHarness({ profile, store: db.store, model, tools: [tool], sampling }).run(bad, task);
    expect(result).toMatchObject({ status: 'FAILED', errorCode: 'INVALID_INPUT' });
    expect(await db.runRow(bad)).toBeUndefined();
  }
  expect(seen.length).toBe(streams);
});

test('loadProfile returns the file sha256', async () => {
  for (const name of ['C0', 'C1'] as const) {
    const bytes = await readFile(new URL(`../../../harness/profiles/${name}.json`, import.meta.url));
    const loaded = await loadProfile(name);
    expect(loaded.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(Object.isFrozen(loaded)).toBe(true);
    expect(Object.isFrozen(loaded.budget)).toBe(true);
    expect(Object.isFrozen(loaded.hooks)).toBe(true);
  }
  const c0 = await loadProfile('C0');
  const id = randomUUID();
  const result = await createHarness({ profile: c0, store: db.store, model: answer(), tools: [] }).run(id, task);
  expect(result.status).toBe('DONE');
  expect((await db.runRow(id))?.profile_sha256).toBe(c0.sha256);
  expect((await db.events(id)).find(row => row.type === 'session_start')?.payload.profileSha256).toBe(c0.sha256);
  await expect(loadProfile('../C0')).rejects.toThrow('INVALID_INPUT');
  await expect(loadProfile('missing-profile')).rejects.toThrow('INVALID_INPUT');
});

test('a changed profile is refused on resume', async () => {
  const profile = crashProfile('change', []);
  const id = randomUUID();
  const harness = createHarness({ profile, store: db.store, model: answer(), tools: [] });
  expect((await harness.run(id, task)).status).toBe('DONE');
  let streams = 0;
  const counting: ModelClient = { async *stream() { streams++; yield { text: 'x' }; } };
  const changed = await createHarness({ profile: { ...profile, toolLoading: 'on_demand' }, store: db.store, model: counting, tools: [] }).resume(id);
  expect(changed).toMatchObject({ status: 'FAILED', errorCode: 'RUN_INPUT_MISMATCH' });
  expect(streams).toBe(0);
  const c0 = await loadProfile('C0');
  const storedId = randomUUID();
  expect((await createHarness({ profile: c0, store: db.store, model: answer(), tools: [] }).run(storedId, task)).status).toBe('DONE');
  const before = await db.runRow(storedId);
  const snapshot = JSON.stringify(await db.checkpointOf(storedId));
  const spread = await createHarness({ profile: { ...c0, toolLoading: 'on_demand' }, store: db.store, model: counting, tools: [] }).resume(storedId);
  expect(spread).toMatchObject({ status: 'FAILED', errorCode: 'INVALID_INPUT' });
  expect(streams).toBe(0);
  expect(await db.runRow(storedId)).toEqual(before);
  expect(JSON.stringify(await db.checkpointOf(storedId))).toBe(snapshot);
  expect((await createHarness({ profile: c0, store: db.store, model: counting, tools: [] }).resume(storedId)).status).toBe('DONE');
  expect(streams).toBe(0);
  const badId = randomUUID();
  const invalid = await createHarness({ profile: { ...profile, name: '' }, store: db.store, model: counting, tools: [] }).run(badId, task);
  expect(invalid).toMatchObject({ status: 'FAILED', errorCode: 'INVALID_INPUT' });
  expect(await db.runRow(badId)).toBeUndefined();
  expect(streams).toBe(0);
});

test('on_demand omits external tools from the model request', async () => {
  const requests: ChatRequest[] = [];
  let runs = 0;
  const model: ModelClient = { async *stream(request) { requests.push(request); yield requests.length === 1 ? call({ value: 1 }, 'counter.get') : { text: 'done' }; } };
  const external = defineTool({ name: 'counter.get', description: 'fixture', schema: counterSchema, sideEffect: false, async run() { runs++; return 1; } });
  const internal = defineTool({ name: 'notes.read', description: 'fixture', schema: counterSchema, sideEffect: false, async run() { return 1; } });
  const profile = crashProfile('demand', [], { modelCalls: 8, toolCalls: 16 }, { toolLoading: 'on_demand' });
  const id = randomUUID();
  const result = await createHarness({ profile, store: db.store, model, tools: [external], extensions: [{ name: 'notes', internalTools: () => [internal] }] }).run(id, task);
  expect(requests[0]?.tools?.map(tool => tool.name)).toEqual(['notes.read']);
  expect(runs).toBe(0);
  expect(result.status).toBe('DONE');
  expect(JSON.stringify((await db.checkpointOf(id))?.messages)).toContain('UNKNOWN_TOOL');
});

test('step returns the model action for one request', async () => {
  const harness = createHarness({ profile: crashProfile('step', []), store: db.store, model: answer('done'), tools: [] });
  const id = randomUUID();
  const response = await harness.step(id, { messages: [{ role: 'user', content: 'hello' }] });
  expect(response.action).toEqual({ role: 'assistant', content: 'done', toolCalls: [] });
  expect(response.run_id).toBe(id);
  expect(response.decisions).toEqual([]);
});
