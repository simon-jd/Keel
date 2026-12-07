import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import type { Message, ModelClient, ToolDef } from '../../models/src/types.js';
import type { SessionState } from '../../runtime/src/kernel.js';
import type { Checkpoint } from '../../runtime/src/types.js';
import type { ArtifactStore } from '../src/artifacts.js';
import { COMPACTION_MEDIA_TYPE, SUMMARY_PREFIX, compactionPlan, modelWindow } from '../src/compact.js';
import { attachEvidenceRows, type EvidenceRow } from '../src/evidence.js';
import { estimatePromptTokens } from '../src/tokens.js';
import { contextExtension } from '../src/tools.js';

function session(messages: Message[], extra: Partial<SessionState> = {}): SessionState {
  const checkpoint = {
    version: 1 as const,
    fingerprint: 'fp',
    limits: { modelCalls: 20, toolCalls: 20 },
    used: { modelCalls: 0, toolCalls: 0 },
    messages,
    nextSeq: 1,
    corrections: 0,
    pending: [],
    deliveries: [],
    task: { tenantId: 'tenant-a', input: 'do the task', model: 'local', capabilities: [] as string[] },
    artifactIds: { tenantId: 'tenant-a', runId: 'run-1' },
  } as Checkpoint & { task: { tenantId: string; input: string; model: string; capabilities: string[] }; artifactIds: { tenantId: string; runId: string } };
  return {
    checkpoint,
    plan: [],
    progress: '',
    activeTools: [],
    provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] },
    ...extra,
  };
}

function user(content: string): Message { return { role: 'user', content }; }
function assistant(content: string, calls?: { id: string; name: string; args: unknown }[]): Message {
  return { role: 'assistant', content, ...(calls ? { toolCalls: calls } : {}) };
}
function tool(id: string, content: string): Message { return { role: 'tool', content, toolCallId: id }; }

function exchange(n: number, content: string, result = 'ok'): Message[] {
  return [assistant(content, [{ id: `c${n}`, name: 'lookup', args: { n } }]), tool(`c${n}`, result)];
}

function memoryStore(): ArtifactStore & { puts: { type: string; body: string }[] } {
  const puts: { type: string; body: string }[] = [];
  return {
    puts,
    async put(_tenant, _run, body, type) {
      puts.push({ type, body: Buffer.from(body).toString('utf8') });
      return { sha256: 'ab'.repeat(32), bytes: body.byteLength, tokens: 1 };
    },
    async read() { return ''; },
  };
}

type Prepared = SessionState & {
  compactionSink?: { meta?: { compactionId?: string; modelCall?: boolean; fallback?: boolean } };
  toolDefs?: ToolDef[];
  preCompact?: (p: { compactionId: string; mode: string }) => Promise<boolean>;
};

function prepare(messages: Message[]): Prepared {
  const state = session(messages) as Prepared;
  state.toolDefs = [];
  state.compactionSink = {};
  return state;
}

function scripted(text: string): ModelClient {
  return { async *stream() { yield { text }; } };
}

test('C1 absent and false leave the pressure path unchanged, and a false callback is invoked once below 0.70', async () => {
  const short = [user('do the task'), ...exchange(1, 'observe', 'short result')];
  const store = memoryStore();
  const absent = prepare(short.map(message => ({ ...message })));
  const absentNext = await contextExtension({ store, mode: 'compact', offload: false }, scripted('not-json')).prepareContext!(absent);
  expect(absentNext.checkpoint.messages).toEqual(short);
  expect(absent.compactionSink?.meta).toBeUndefined();

  const seen: { compactionId: string; seq: number }[] = [];
  const armed = prepare(short.map(message => ({ ...message })));
  const plan = compactionPlan(armed, 'compact', 0);
  const denied = await contextExtension({
    store, mode: 'compact', offload: false,
    requestCompaction: async (p) => { seen.push({ compactionId: p.compactionId, seq: p.seq }); return false; },
  }, scripted('not-json')).prepareContext!(armed);
  expect(denied.checkpoint.messages).toEqual(short);
  expect(armed.compactionSink?.meta).toBeUndefined();
  expect(seen).toEqual([{ compactionId: plan!.compactionId, seq: armed.checkpoint.nextSeq }]);

  const heavy: Message[] = [user('do the task')];
  for (let n = 1; n <= 8; n += 1) heavy.push(...exchange(n, `turn ${n} ${'m'.repeat(10000)}`, `result ${n}`));
  const plain = prepare(structuredClone(heavy));
  const gated = prepare(structuredClone(heavy));
  let calls = 0;
  const model = scripted('not-json');
  const without = await contextExtension({ store, mode: 'compact', offload: false }, model).prepareContext!(plain);
  const withFalse = await contextExtension({
    store, mode: 'compact', offload: false,
    requestCompaction: async () => { calls += 1; return false; },
  }, model).prepareContext!(gated);
  expect(calls).toBeGreaterThan(0);
  expect(withFalse.compactionId).toBe(without.compactionId);
  expect(withFalse.checkpoint.messages).toEqual(without.checkpoint.messages);
});

test('C1b a tokenize failure before the callback rejects and persists no request', async () => {
  let tokens = 0;
  const model: ModelClient = {
    async tokenize() {
      tokens += 1;
      if (tokens > 1) throw new Error('tokenize down');
      return 10;
    },
    async *stream() { yield { text: 'not-json' }; },
  };
  let requested = 0;
  const state = prepare([user('do the task'), ...exchange(1, 'observe', 'short')]);
  await expect(contextExtension({
    store: memoryStore(), mode: 'compact', offload: false,
    requestCompaction: async () => { requested += 1; return true; },
  }, model).prepareContext!(state)).rejects.toThrow('tokenize down');
  expect(requested).toBe(0);
});

test('C2 a true callback below 0.70 compacts keep 0, cites the evidence, and fits the window', async () => {
  const content = 'case status is New and the subject is the fixture';
  const evidenceId = 'e1'.padEnd(64, 'a');
  const messages = [user('do the task'), ...exchange(1, 'read the case', content)];
  const state = prepare(messages);
  const row: EvidenceRow = {
    evidenceId, resourceUri: 'sfdc://Case/500000000000001AAA', version: 'v1', capturedSeq: 1,
    provenance: 'structured', stale: false, toolCallId: 'c1',
    contentHash: createHash('sha256').update(content).digest('hex'), capturedAt: 1,
  };
  attachEvidenceRows(state, [row]);
  const plan = compactionPlan(state, 'compact', 0);
  const store = memoryStore();
  let requested = 0;
  const model = scripted('not-json');
  const next = await contextExtension({
    store, mode: 'compact', offload: false,
    requestCompaction: async (p) => { requested += 1; expect(p.compactionId).toBe(plan!.compactionId); return true; },
  }, model).prepareContext!(state);
  expect(requested).toBe(1);
  expect(state.compactionSink?.meta).toMatchObject({ compactionId: plan!.compactionId, modelCall: true });
  expect(next.checkpoint.messages.map(message => message.role)).toEqual(['user', 'user']);
  expect(next.checkpoint.messages[0]?.content).toBe('do the task');
  expect(next.checkpoint.messages[1]?.content.startsWith(SUMMARY_PREFIX)).toBe(true);
  expect(next.checkpoint.messages[1]?.content).toContain(evidenceId);
  expect(next.checkpoint.messages.some(message => message.role === 'tool' || message.role === 'assistant')).toBe(false);
  expect(store.puts.filter(put => put.type === COMPACTION_MEDIA_TYPE)).toHaveLength(1);
  expect(store.puts.some(put => put.body.includes(evidenceId))).toBe(true);
  const window = modelWindow('local')!;
  const estimate = await estimatePromptTokens({ model: 'local', messages: next.checkpoint.messages, tools: [] }, model);
  expect(estimate.tokens).toBeLessThanOrEqual(window.window - window.reserve);
});

test('C3 a denied PreCompact gate skips the commit after a true callback', async () => {
  const messages = [user('do the task'), ...exchange(1, 'observe', 'short result')];
  const state = prepare(messages);
  let requested = 0;
  let gates = 0;
  state.preCompact = async () => { gates += 1; return false; };
  const next = await contextExtension({
    store: memoryStore(), mode: 'compact', offload: false,
    requestCompaction: async () => { requested += 1; return true; },
  }, scripted('not-json')).prepareContext!(state);
  expect(requested).toBe(1);
  expect(gates).toBe(1);
  expect(state.compactionSink?.meta).toBeUndefined();
  expect(next.checkpoint.messages).toEqual(messages);
  expect(next.compactionId).toBeUndefined();
});

test('C4 a throwing summarizer still cites through the deterministic fallback', async () => {
  const content = 'observed body for the fallback cite';
  const evidenceId = 'e4'.padEnd(64, 'b');
  const messages = [user('do the task'), ...exchange(1, 'read', content)];
  const state = prepare(messages);
  attachEvidenceRows(state, [{
    evidenceId, resourceUri: 'sfdc://Case/500000000000001AAA', version: 'v1', capturedSeq: 1,
    provenance: 'structured', stale: false, toolCallId: 'c1',
    contentHash: createHash('sha256').update(content).digest('hex'), capturedAt: 1,
  }]);
  const model: ModelClient = { async *stream() { throw new Error('summarizer down'); } };
  const next = await contextExtension({
    store: memoryStore(), mode: 'compact', offload: false,
    requestCompaction: async () => true,
  }, model).prepareContext!(state);
  expect(state.compactionSink?.meta).toMatchObject({ modelCall: true, fallback: true });
  expect(next.checkpoint.messages.some(message => message.content.includes(evidenceId))).toBe(true);
  expect(next.checkpoint.messages.some(message => message.content.includes('fallback="true"'))).toBe(true);
});

test('C5 modes none and reset never call the callback', async () => {
  const messages = [user('do the task'), ...exchange(1, 'observe', 'x'.repeat(200))];
  const store = memoryStore();
  let calls = 0;
  const requestCompaction = async () => { calls += 1; return true; };
  const model = scripted('not-json');
  await contextExtension({ store, mode: 'none', offload: false, requestCompaction }, model).prepareContext!(prepare(messages.map(message => ({ ...message }))));
  await contextExtension({ store, mode: 'reset', offload: false, requestCompaction }, model).prepareContext!(prepare(messages.map(message => ({ ...message }))));
  expect(calls).toBe(0);
});
