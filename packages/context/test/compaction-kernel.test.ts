import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import type { ChatRequest, ModelClient } from '../../models/src/types.js';
import { createAgentApp } from '../../../services/api/src/routes/agent.js';
import type { Hook } from '../../runtime/src/hooks.js';
import { createHarness, type HarnessExtension } from '../../runtime/src/kernel.js';
import type { Profile } from '../../runtime/src/profiles.js';
import { PostgresStore, type RunSession } from '../../runtime/src/store.js';
import { defineTool, type Tool } from '../../runtime/src/tools.js';
import type { RunResult, Task } from '../../runtime/src/types.js';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import { createPostgresArtifactStore, type ArtifactStore } from '../src/artifacts.js';
import { COMPACTION_MEDIA_TYPE, SUMMARY_INSTRUCTIONS } from '../src/compact.js';
import { estimatePromptTokens } from '../src/tokens.js';
import { contextExtension } from '../src/tools.js';

const PAD = 'p'.repeat(12_000);
const SECRET = 'RAWBODY-SECRET';
const task: Task = { tenantId: 'tenant-a', input: 'do the task', model: 'local', capabilities: ['lookup'] };

type Stored = {
  used: { modelCalls: number; toolCalls: number };
  limits: { modelCalls: number; toolCalls: number };
  messages: { role: string; content: string }[];
  deliveries: { callId: string; accounting?: { costUsd?: number } }[];
  session?: { compactionId?: string; provenanceIndex: { freeText: string[]; freeIds: string[]; structured: string[]; structuredIds: string[] }; plan: string[]; progress: string };
  result?: { status: string; errorCode?: string; cost?: { status: string } };
  task?: { input?: string };
};

function profile(name: string, hooks: string[], budget: Profile['budget'], context: Profile['context'] = 'compact'): Profile {
  return { name, hooks, context, offload: true, subagents: false, skills: false, toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget };
}

function accounting(costUsd: number) {
  return {
    model: 'local', provider: 'openaiCompatible' as const, status: 'success' as const, costUsd, costStatus: 'known' as const,
    attempts: [{ attempt: 1, outcome: 'success' as const, costStatus: 'known' as const, costUsd }],
  };
}

function lookupTool(fat: boolean): Tool {
  let calls = 0;
  return defineTool({
    name: 'lookup', description: 'Read a value', schema: z.object({}).strict(), sideEffect: false,
    async run() {
      calls += 1;
      if (fat && calls === 1) return { text: `${'H'.repeat(4_000)}${SECRET}${'T'.repeat(4_000)}` };
      return { ok: true };
    },
  });
}

type Script = { summary?: 'throw' | 'text'; stopAt?: number; cost?: number; onSummary?: (request: ChatRequest, runId: string | undefined) => Promise<void> | void };

function scripted(script: Script = {}): ModelClient & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  const model: ModelClient & { requests: ChatRequest[] } = {
    requests,
    async *stream(request, opts) {
      requests.push(structuredClone(request));
      if ((request.tools ?? []).length === 0) {
        await script.onSummary?.(request, opts?.run_id);
        if (script.summary === 'throw') throw new Error('summarizer down');
        yield { text: 'not-json', accounting: accounting(script.cost ?? 0.01) };
        return;
      }
      const assistants = request.messages.filter(message => message.role === 'assistant').length;
      const summarized = request.messages.some(message => message.content.includes('<holdfast-summary') || message.content.includes('<holdfast-notes v="1">'));
      if (summarized || assistants >= (script.stopAt ?? 7)) {
        yield { text: 'done', accounting: accounting(script.cost ?? 0.01) };
        return;
      }
      yield { text: PAD, toolCalls: [{ id: `c${assistants}`, name: 'lookup', args: {} }], accounting: accounting(script.cost ?? 0.01) };
    },
  };
  return model;
}

class FaultStore extends PostgresStore {
  fault: 'off' | 'a-before' | 'a-inside' = 'off';
  override async withRun<T>(id: string, work: (session: RunSession) => Promise<T>): Promise<T | undefined> {
    return super.withRun(id, async session => {
      const fault = this.fault;
      if (fault === 'off') return work(session);
      const original = session.commitContext.bind(session);
      session.commitContext = async (checkpoint, events, budget, beforeCommit) => {
        if (fault === 'a-before') throw new Error('INJECTED');
        await original(checkpoint, events, budget, () => { beforeCommit?.(); throw new Error('INJECTED'); });
      };
      return work(session);
    });
  }
}

function throwingArtifacts(inner: ArtifactStore): ArtifactStore {
  return {
    async put(tenantId, runId, body, mediaType) {
      if (mediaType === COMPACTION_MEDIA_TYPE) throw new Error('INJECTED');
      return inner.put(tenantId, runId, body, mediaType);
    },
    read: (tenantId, runId, sha256, range) => inner.read(tenantId, runId, sha256, range),
  };
}

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('context-compaction-kernel'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

function stored(runId: string): Promise<Stored> {
  return db.checkpointOf(runId) as Promise<Stored>;
}

async function compactionRows(runId: string) {
  return (await db.events(runId)).filter(row => row.type === 'PreCompact' || row.type === 'PostCompact');
}

function extension(mode: 'compact' | 'reset', model: ModelClient, artifacts: ArtifactStore): HarnessExtension {
  return contextExtension({ store: artifacts, mode, offload: true }, model);
}

test('two loop runs keep their own summary cost', async () => {
  const runA = randomUUID();
  const runB = randomUUID();
  let arrived = 0;
  let release: () => void = () => {};
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const modelFor = (runId: string, cost: number) => scripted({
    cost,
    onSummary: async (_request, seen) => {
      expect(seen).toBe(runId);
      arrived += 1;
      if (arrived === 2) release();
      await barrier;
    },
  });
  const modelA = modelFor(runA, 0.001);
  const modelB = modelFor(runB, 0.002);
  const artifacts = createPostgresArtifactStore(db.url);
  const harness = (model: ModelClient) => createHarness({
    profile: profile('compact-race', [], { modelCalls: 30, toolCalls: 30 }),
    store: db.store, model, tools: [lookupTool(false)], extensions: [extension('compact', model, artifacts)],
  });
  const [left, right] = await Promise.all([
    harness(modelA).run(runA, task),
    harness(modelB).run(runB, task),
  ]);
  expect(left.status).toBe('DONE');
  expect(right.status).toBe('DONE');
  for (const [runId, model, cost] of [[runA, modelA, 0.001], [runB, modelB, 0.002]] as const) {
    const body = await stored(runId);
    const summaryRequests = model.requests.filter(request => (request.tools ?? []).length === 0);
    expect(summaryRequests).toHaveLength(1);
    expect(body.used.modelCalls).toBe(model.requests.length);
    const compactDelivery = body.deliveries.find(item => item.callId.includes(':compact:'));
    expect(compactDelivery?.callId.startsWith(`${runId}:compact:`)).toBe(true);
    expect(compactDelivery?.accounting?.costUsd).toBe(cost);
    expect(body.deliveries.some(item => item.accounting?.costUsd === (cost === 0.001 ? 0.002 : 0.001))).toBe(false);
  }
});

test('a denied PreCompact costs no summary call', async () => {
  const runId = randomUUID();
  const seen: { event: string; decision: string }[] = [];
  const hook: Hook = {
    name: 'gate', events: ['PreCompact'],
    async run(ctx) { seen.push({ event: ctx.event, decision: 'deny' }); return { kind: 'deny', reason: 'hold' }; },
  };
  const model = scripted();
  const artifacts = createPostgresArtifactStore(db.url);
  const gate: HarnessExtension = { name: 'gate', hooks: [hook] };
  const result = await createHarness({
    profile: profile('compact-deny', ['gate'], { modelCalls: 30, toolCalls: 30 }),
    store: db.store, model, tools: [lookupTool(true)], extensions: [extension('compact', model, artifacts), gate],
  }).run(runId, task);
  expect(result.status).toBe('DONE');
  expect(model.requests.filter(request => (request.tools ?? []).length === 0)).toHaveLength(0);
  const body = await stored(runId);
  expect(body.session?.compactionId).toBeUndefined();
  expect(body.used.modelCalls).toBe(model.requests.length);
  expect(await compactionRows(runId)).toHaveLength(0);
  const hooks = await db.hookRows(runId, 'PreCompact');
  expect(hooks).toHaveLength(1);
  expect(hooks[0]?.payload).toMatchObject({ event: 'PreCompact', decision: 'deny' });
  const blob = body.messages.map(message => message.content).join('\n');
  expect(blob).toContain('[artifact ');
  expect(blob).not.toContain(SECRET);
  expect(seen).toEqual([{ event: 'PreCompact', decision: 'deny' }]);
});

test('an allowed PreCompact matches the committed compaction id', async () => {
  const runId = randomUUID();
  let seen: { compactionId?: string; mode?: string } | undefined;
  const hook: Hook = {
    name: 'gate', events: ['PreCompact', 'PostCompact'],
    async run(ctx, payload) {
      if (ctx.event === 'PreCompact') seen = payload as { compactionId: string; mode: string };
      return { kind: 'allow' };
    },
  };
  const model = scripted();
  const artifacts = createPostgresArtifactStore(db.url);
  const result = await createHarness({
    profile: profile('compact-allow', ['gate'], { modelCalls: 30, toolCalls: 30 }),
    store: db.store, model, tools: [lookupTool(false)],
    extensions: [extension('compact', model, artifacts), { name: 'gate', hooks: [hook] }],
  }).run(runId, task);
  expect(result.status).toBe('DONE');
  const body = await stored(runId);
  expect(seen?.mode).toBe('compact');
  expect(body.session?.compactionId).toBe(seen?.compactionId);
  expect(body.session?.compactionId).toMatch(/^[0-9a-f]{64}$/);
  const rows = await compactionRows(runId);
  expect(rows.map(row => row.type)).toEqual(['PreCompact', 'PostCompact']);
  expect(rows[0]?.payload).toMatchObject({ compactionId: seen?.compactionId, mode: 'compact' });
});

test('a throwing PostCompact hook leaves the committed pair', async () => {
  const runId = randomUUID();
  const hook: Hook = {
    name: 'gate', events: ['PreCompact', 'PostCompact'],
    async run(ctx) {
      if (ctx.event === 'PostCompact') throw new Error('observer down');
      return { kind: 'allow' };
    },
  };
  const model = scripted();
  const artifacts = createPostgresArtifactStore(db.url);
  const result = await createHarness({
    profile: profile('compact-post', ['gate'], { modelCalls: 30, toolCalls: 30 }),
    store: db.store, model, tools: [lookupTool(false)],
    extensions: [extension('compact', model, artifacts), { name: 'gate', hooks: [hook] }],
  }).run(runId, task);
  expect(result.status).toBe('DONE');
  const rows = await compactionRows(runId);
  expect(rows.map(row => row.type)).toEqual(['PreCompact', 'PostCompact']);
  expect((await stored(runId)).session?.compactionId).toMatch(/^[0-9a-f]{64}$/);
});

test('known accounting includes the summary delivery', async () => {
  const runId = randomUUID();
  const model = scripted({ cost: 0.01 });
  const artifacts = createPostgresArtifactStore(db.url);
  const result = await createHarness({
    profile: profile('compact-cost', [], { modelCalls: 30, toolCalls: 30 }),
    store: db.store, model, tools: [lookupTool(false)], extensions: [extension('compact', model, artifacts)],
  }).run(runId, task);
  expect(result.status).toBe('DONE');
  expect(result.cost?.status).toBe('known');
  const body = await stored(runId);
  expect(body.deliveries.some(item => item.callId.includes(':compact:'))).toBe(true);
  expect(body.deliveries).toHaveLength(body.used.modelCalls);
  expect(body.deliveries.every(item => item.accounting?.costUsd === 0.01)).toBe(true);
});

test('a throwing summarizer commits the deterministic summary', async () => {
  const runId = randomUUID();
  const model = scripted({ summary: 'throw' });
  const artifacts = createPostgresArtifactStore(db.url);
  const result = await createHarness({
    profile: profile('compact-fallback', [], { modelCalls: 30, toolCalls: 30 }),
    store: db.store, model, tools: [lookupTool(false)], extensions: [extension('compact', model, artifacts)],
  }).run(runId, task);
  expect(result.status).toBe('DONE');
  expect(result.errorCode).toBeUndefined();
  const rows = await compactionRows(runId);
  expect(rows[1]?.payload).toMatchObject({ fallback: true, modelCall: true, mode: 'compact' });
});

test('the compaction turn that reaches the model-call limit does not make a main call', async () => {
  const runId = randomUUID();
  const model = scripted();
  const artifacts = createPostgresArtifactStore(db.url);
  const limit = 8;
  const result = await createHarness({
    profile: profile('compact-budget', [], { modelCalls: limit, toolCalls: 16 }),
    store: db.store, model, tools: [lookupTool(false)], extensions: [extension('compact', model, artifacts)],
  }).run(runId, task);
  expect(result.status).toBe('BUDGET_EXCEEDED');
  expect(result.budget.modelCalls).toBe(limit);
  expect(model.requests.filter(request => (request.tools ?? []).length === 0)).toHaveLength(1);
  expect((model.requests.at(-1)?.tools ?? []).length).toBe(0);
});

test('step over the threshold returns 429 after one summary request', async () => {
  const requests: ChatRequest[] = [];
  const model: ModelClient = {
    async *stream(request) {
      requests.push(structuredClone(request));
      yield { text: (request.tools ?? []).length === 0 ? 'not-json' : 'ok', accounting: accounting(0.01) };
    },
  };
  const token = 'c'.repeat(32);
  const app = createAgentApp({ model, token, maxRequests: 4, store: db.store });
  const sessionId = randomUUID();
  const firstMessages = [{ role: 'user', content: 'go' }];
  const first = await app.fetch(new Request('http://localhost/v1/agent/step', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: 'local', profile: 'C2', session_id: sessionId, messages: firstMessages, tools: [] }),
  }));
  expect(first.status).toBe(200);
  await db.client.query(`UPDATE runs SET budget_json = jsonb_set(budget_json, '{used,modelCalls}', '999') WHERE id = $1`, [sessionId]);
  await db.client.query(`UPDATE run_budgets SET used_json = jsonb_set(used_json, '{modelCalls}', '999') WHERE run_id = $1`, [sessionId]);
  const pad = 'q'.repeat(10_000);
  const messages = [...firstMessages];
  for (let n = 0; n < 8; n += 1) {
    messages.push({ role: 'assistant', content: pad, toolCalls: [{ id: `b${n}`, name: 'lookup', args: {} }] } as never);
    messages.push({ role: 'tool', content: 'ok', toolCallId: `b${n}` } as never);
  }
  const second = await app.fetch(new Request('http://localhost/v1/agent/step', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: 'local', profile: 'C2', session_id: sessionId, messages, tools: [] }),
  }));
  const body = await second.json() as { error?: string };
  expect(second.status).toBe(429);
  expect(body.error).toBe('BUDGET_EXCEEDED');
  expect(requests.filter(request => (request.tools ?? []).length === 0)).toHaveLength(1);
});

const EMPTY_INDEX = { freeText: [], freeIds: [], structured: [], structuredIds: [] };

function stepHistory(): { role: 'user' | 'assistant' | 'tool'; content: string; toolCalls?: { id: string; name: string; args: Record<string, never> }[]; toolCallId?: string }[] {
  const messages: { role: 'user' | 'assistant' | 'tool'; content: string; toolCalls?: { id: string; name: string; args: Record<string, never> }[]; toolCallId?: string }[] = [{ role: 'user', content: 'do the task' }];
  for (let n = 0; n < 8; n += 1) {
    messages.push({ role: 'assistant', content: PAD, toolCalls: [{ id: `s${n}`, name: 'lookup', args: {} }] });
    messages.push({ role: 'tool', content: n === 0 ? `${'H'.repeat(4_000)}${SECRET}${'T'.repeat(4_000)}` : 'ok', toolCallId: `s${n}` });
  }
  return messages;
}

async function stepFault(mode: 'compact', fault: 'a-inside' | 'b' | 'a-before'): Promise<void> {
  const sessionId = randomUUID();
  const model = scripted({ summary: 'text' });
  const artifacts = fault === 'b' ? throwingArtifacts(createPostgresArtifactStore(db.url)) : createPostgresArtifactStore(db.url);
  const store = new FaultStore(db.url);
  store.fault = fault === 'b' ? 'off' : fault;
  const harness = createHarness({
    profile: profile(`step-${fault}`, [], { modelCalls: 20, toolCalls: 20 }, mode),
    store, model, tools: [], extensions: [extension(mode, model, artifacts)],
  });
  await expect(harness.step(sessionId, { model: 'local', messages: stepHistory(), tools: [] })).rejects.toMatchObject({ code: 'MODEL_ERROR' });
  const body = await stored(sessionId);
  expect(body.session?.compactionId).toBeUndefined();
  expect(body.session?.provenanceIndex).toEqual(EMPTY_INDEX);
  expect(body.used.modelCalls).toBe(1);
  const blob = body.messages.map(message => message.content).join('\n');
  expect(blob).toContain('[artifact ');
  expect(blob).not.toContain(SECRET);
  const delivery = body.deliveries.find(item => item.callId.startsWith(`${sessionId}:compact:`));
  expect(delivery?.callId).toMatch(new RegExp(`^${sessionId}:compact:[0-9a-f]{16}$`));
  expect(await compactionRows(sessionId)).toHaveLength(0);
}

test('loop compact faults keep the pre-image identity and count the summary', async () => {
  const cases = ['a-before', 'a-inside', 'b'] as const;
  for (const fault of cases) {
    const runId = randomUUID();
    const model = scripted();
    const artifacts = fault === 'b' ? throwingArtifacts(createPostgresArtifactStore(db.url)) : createPostgresArtifactStore(db.url);
    const store = new FaultStore(db.url);
    store.fault = fault === 'b' ? 'off' : fault;
    const result: RunResult = await createHarness({
      profile: profile(`fault-${fault}`, [], { modelCalls: 30, toolCalls: 30 }),
      store, model, tools: [lookupTool(true)], extensions: [extension('compact', model, artifacts)],
    }).run(runId, task);
    expect(result.status).toBe('FAILED');
    expect(result.errorCode).toBe('MODEL_ERROR');
    const body = await stored(runId);
    expect(body.session?.compactionId).toBeUndefined();
    expect(body.session?.provenanceIndex).toEqual(EMPTY_INDEX);
    const main = model.requests.filter(request => (request.tools ?? []).length > 0).length;
    expect(model.requests.filter(request => (request.tools ?? []).length === 0)).toHaveLength(1);
    expect(body.used.modelCalls).toBe(main + 1);
    const blob = body.messages.map(message => message.content).join('\n');
    expect(blob).toContain('[artifact ');
    expect(blob).not.toContain(SECRET);
    expect(body.deliveries.some(item => item.callId.startsWith(`${runId}:compact:`))).toBe(true);
    expect(await compactionRows(runId)).toHaveLength(0);
  }
});

test('loop reset fault inside the commit keeps the offloaded transcript', async () => {
  const runId = randomUUID();
  const model = scripted();
  const store = new FaultStore(db.url);
  store.fault = 'a-inside';
  const artifacts = createPostgresArtifactStore(db.url);
  const result = await createHarness({
    profile: profile('fault-reset', [], { modelCalls: 30, toolCalls: 30 }, 'reset'),
    store, model, tools: [lookupTool(true)], extensions: [extension('reset', model, artifacts)],
  }).run(runId, task);
  expect(result.status).toBe('FAILED');
  expect(result.errorCode).toBe('MODEL_ERROR');
  const body = await stored(runId);
  expect(body.session?.compactionId).toBeUndefined();
  expect(body.session?.provenanceIndex).toEqual(EMPTY_INDEX);
  expect(model.requests.filter(request => (request.tools ?? []).length === 0)).toHaveLength(0);
  expect(body.used.modelCalls).toBe(model.requests.length);
  const blob = body.messages.map(message => message.content).join('\n');
  expect(blob).toContain('[artifact ');
  expect(blob).not.toContain(SECRET);
  expect(body.messages.some(message => message.content.includes('<holdfast-notes'))).toBe(false);
  expect(await compactionRows(runId)).toHaveLength(0);
});

test('step compact faults reject MODEL_ERROR without compaction rows', async () => {
  await stepFault('compact', 'a-inside');
  await stepFault('compact', 'b');
});

test('a summary request too large for the window commits the deterministic summary without a model call', async () => {
  const runId = randomUUID();
  const chars: ModelClient = { async *stream() { /* chars/3.5 meter */ } };
  const model = Object.assign(scripted(), {
    tokenizeCalls: 0,
    async tokenize(messages: ChatRequest['messages'], tools: NonNullable<ChatRequest['tools']>) {
      model.tokenizeCalls += 1;
      if (messages[0]?.role === 'system' && messages[0].content === SUMMARY_INSTRUCTIONS) return 40_000;
      return Math.ceil((await estimatePromptTokens({ model: 'local', messages, tools }, chars)).tokens);
    },
  });
  const artifacts = createPostgresArtifactStore(db.url);
  const result = await createHarness({
    profile: profile('compact-oversized-summary', [], { modelCalls: 30, toolCalls: 30 }),
    store: db.store, model, tools: [lookupTool(false)], extensions: [extension('compact', model, artifacts)],
  }).run(runId, task);
  expect(result.status).toBe('DONE');
  const rows = await compactionRows(runId);
  expect(rows.map(row => row.type)).toEqual(['PreCompact', 'PostCompact']);
  expect(rows[1]?.payload).toMatchObject({ fallback: true, modelCall: false, mode: 'compact' });
  expect(model.requests.filter(request => (request.tools ?? []).length === 0)).toHaveLength(0);
  expect(model.tokenizeCalls).toBeGreaterThan(0);
  const saved = await stored(runId);
  expect(saved.used.modelCalls).toBe(model.requests.length);
  expect(saved.messages.filter(message => message.content.includes('<holdfast-summary') && message.content.includes('fallback="true"'))).toHaveLength(1);
});
