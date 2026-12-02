import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import type { ChatRequest, Message, ModelClient, ToolDef } from '../../models/src/types.js';
import type { Hook } from '../../runtime/src/hooks.js';
import { createHarness, type HarnessExtension, type SessionState } from '../../runtime/src/kernel.js';
import type { Profile } from '../../runtime/src/profiles.js';
import { defineTool, type Tool } from '../../runtime/src/tools.js';
import type { Task } from '../../runtime/src/types.js';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import { createPostgresArtifactStore } from '../src/artifacts.js';
import { modelWindow } from '../src/compact.js';
import { segments } from '../src/exchanges.js';
import { estimatePromptTokens } from '../src/tokens.js';
import { contextExtension } from '../src/tools.js';

// Kernel-level checks of a compaction that keeps fewer than six complete segments (contract items 1-2): the id the
// PreCompact hook sees is the id the kernel commits, for loop and step; and when even zero kept segments cannot fit,
// the run fails as today and the store holds exactly one record of that case.
const UNFIT = 'application/vnd.holdfast.compaction-unfit+json';
const LIMITS = modelWindow('local')!;
const ROOM = LIMITS.window - LIMITS.reserve;
const TAIL_SLACK = 32;
// About 6,286 tokens per turn at 3.5 characters per token: five such turns alone exceed window - reserve.
const PAD = 'p'.repeat(22_000);
const KEEP = 4;
const task: Task = { tenantId: 'tenant-a', input: 'do the task', model: 'local', capabilities: ['lookup'] };
// Larger than half of window - reserve: the item-free summary repeats the task, so even keeping zero segments cannot fit.
const HUGE_TASK = `Follow these instructions exactly. ${'Each account needs its own reconciliation note. '.repeat(1_100)}`;

type Stored = {
  messages: Message[];
  session?: { compactionId?: string };
  result?: { status: string; errorCode?: string };
};
type Seen = { pre: { compactionId?: string; mode?: string }[]; post: { compactionId?: string }[] };
type Compaction = { n: number; k: number; verbatim: boolean; tokens: number; compactionId: string };

const meter: ModelClient = { async *stream() { /* chars/3.5 meter */ } };
const described = (tools: readonly ToolDef[] | undefined): ToolDef[] => (tools ?? []).map(item => ({ name: item.name, description: item.description ?? '', parameters: item.parameters ?? {} }));

function profile(name: string, hooks: string[]): Profile {
  return { name, hooks, context: 'compact', offload: true, subagents: false, skills: false, toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 30, toolCalls: 30 } };
}

function accounting(costUsd = 0.01) {
  return {
    model: 'local', provider: 'openaiCompatible' as const, status: 'success' as const, costUsd, costStatus: 'known' as const,
    attempts: [{ attempt: 1, outcome: 'success' as const, costStatus: 'known' as const, costUsd }],
  };
}

const lookup: Tool = defineTool({
  name: 'lookup', description: 'Read a value', schema: z.object({}).strict(), sideEffect: false,
  async run() { return { ok: true }; },
});

/** A served model: a prompt above window - reserve is rejected as vLLM rejects it (400); otherwise `turns` long turns, then done. */
function served(turns: number): ModelClient & { requests: ChatRequest[]; rejected: number } {
  const model: ModelClient & { requests: ChatRequest[]; rejected: number } = {
    requests: [],
    rejected: 0,
    async *stream(request) {
      model.requests.push(structuredClone(request));
      const tools = request.tools ?? [];
      if (tools.length === 0) {
        yield { text: 'not-json', accounting: accounting() };
        return;
      }
      const prompt = (await estimatePromptTokens({ model: 'local', messages: request.messages, tools }, meter)).tokens;
      if (prompt > ROOM) {
        model.rejected += 1;
        throw Object.assign(new Error(`400: maximum input length is ${ROOM} tokens, the prompt has more`), { status: 400 });
      }
      const summarized = request.messages.some(message => message.content.includes('<holdfast-summary') || message.content.includes('<holdfast-notes v="1">'));
      const assistants = request.messages.filter(message => message.role === 'assistant').length;
      if (summarized || assistants >= turns) {
        yield { text: 'done', accounting: accounting() };
        return;
      }
      yield { text: PAD, toolCalls: [{ id: `c${assistants}`, name: 'lookup', args: {} }], accounting: accounting() };
    },
  };
  return model;
}

function complete(messages: Message[]): Message[][] {
  return segments(messages)
    .filter(segment => (segment.kind === 'user' || segment.kind === 'exchange') && segment.complete)
    .map(segment => messages.slice(segment.start, segment.end + 1));
}

/** The context extension, recording what each compaction kept and the last state it was asked to prepare. */
function observed(store: ReturnType<typeof createPostgresArtifactStore>, model: ModelClient) {
  const inner = contextExtension({ store, mode: 'compact', offload: true }, model);
  const record = { compactions: [] as Compaction[], last: undefined as SessionState | undefined };
  const extension: HarnessExtension = {
    ...inner,
    async prepareContext(state) {
      const { compactionSink: _sink, abortSignal: _signal, preCompact: _gate, ...plain } = state as SessionState & { compactionSink?: unknown; abortSignal?: unknown; preCompact?: unknown };
      record.last = structuredClone(plain) as SessionState;
      const before = complete(state.checkpoint.messages);
      const toolDefs = described((state as { toolDefs?: ToolDef[] }).toolDefs);
      const next = await inner.prepareContext!(state);
      if (next.compactionId !== undefined && next.compactionId !== state.compactionId) {
        const kept = complete(next.checkpoint.messages);
        const verbatim = JSON.stringify(kept) === JSON.stringify(kept.length === 0 ? [] : before.slice(-kept.length));
        const tokens = (await estimatePromptTokens({ model: 'local', messages: next.checkpoint.messages, tools: toolDefs }, meter)).tokens;
        record.compactions.push({ n: before.length, k: kept.length, verbatim, tokens, compactionId: next.compactionId });
      }
      return next;
    },
  };
  return { extension, record };
}

function gate(seen: Seen): HarnessExtension {
  const hook: Hook = {
    name: 'gate', events: ['PreCompact', 'PostCompact'],
    async run(ctx, payload) {
      if (ctx.event === 'PreCompact') seen.pre.push(payload as Seen['pre'][number]);
      else seen.post.push(payload as Seen['post'][number]);
      return { kind: 'allow' };
    },
  };
  return { name: 'gate', hooks: [hook] };
}

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('context-compaction-kernel-tail'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

async function compactionRows(runId: string) {
  return (await db.events(runId)).filter(row => row.type === 'PreCompact' || row.type === 'PostCompact');
}

async function unfitRows(runId: string) {
  return (await db.client.query<{ sha256: string; content: Buffer }>(
    'SELECT a.sha256, a.content FROM run_artifacts r JOIN artifacts a ON a.sha256 = r.sha256 WHERE r.run_id = $1 AND a.media_type = $2 ORDER BY a.sha256',
    [runId, UNFIT],
  )).rows;
}

function expectSameId(seen: Seen, rows: Awaited<ReturnType<typeof compactionRows>>, body: Stored, compaction: Compaction | undefined): void {
  expect(rows.map(row => row.type)).toEqual(['PreCompact', 'PostCompact']);
  expect(seen.pre).toHaveLength(1);
  expect(seen.post).toHaveLength(1);
  expect(seen.pre[0]?.mode).toBe('compact');
  const id = body.session?.compactionId;
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  expect(seen.pre[0]?.compactionId).toBe(id);
  expect(seen.post[0]?.compactionId).toBe(id);
  expect(rows[0]?.payload).toMatchObject({ compactionId: id, mode: 'compact' });
  expect(rows[1]?.payload).toMatchObject({ compactionId: id, mode: 'compact' });
  expect(compaction?.compactionId).toBe(id);
}

test('loop: a compaction keeping fewer than six segments commits the id the PreCompact hook saw', async () => {
  const runId = randomUUID();
  const model = served(5);
  const { extension, record } = observed(createPostgresArtifactStore(db.url), model);
  const seen: Seen = { pre: [], post: [] };
  const result = await createHarness({
    profile: profile('tail-loop', ['gate']), store: db.store, model, tools: [lookup], extensions: [extension, gate(seen)],
  }).run(runId, task);
  expect(model.rejected).toBe(0);
  expect(result.status).toBe('DONE');
  const body = await db.checkpointOf(runId) as Stored;
  expect(record.compactions).toHaveLength(1);
  const compaction = record.compactions[0];
  // Five complete segments, the fifth turn takes the request over window - reserve; five turns alone exceed it, so four is the largest that can fit.
  expect(compaction?.n).toBe(5);
  expect(compaction?.k).toBe(KEEP);
  expect(compaction?.verbatim).toBe(true);
  expect(compaction?.tokens).toBeLessThanOrEqual(ROOM - TAIL_SLACK);
  expectSameId(seen, await compactionRows(runId), body, compaction);
  expect(await unfitRows(runId)).toHaveLength(0);
});

test('step: with seven complete segments the compaction keeps four and commits the id the PreCompact hook saw', async () => {
  const sessionId = randomUUID();
  const model = served(0);
  const { extension, record } = observed(createPostgresArtifactStore(db.url), model);
  const seen: Seen = { pre: [], post: [] };
  const harness = createHarness({ profile: profile('tail-step', ['gate']), store: db.store, model, tools: [], extensions: [extension, gate(seen)] });
  // Two short exchanges and five long ones: keeping six frees almost nothing, six do not fit, five do not fit.
  const messages: Message[] = [{ role: 'user', content: 'do the task' }];
  for (let n = 0; n < 2; n += 1) {
    messages.push({ role: 'assistant', content: `short ${n}`, toolCalls: [{ id: `a${n}`, name: 'lookup', args: {} }] });
    messages.push({ role: 'tool', content: 'ok', toolCallId: `a${n}` });
  }
  for (let n = 0; n < 5; n += 1) {
    messages.push({ role: 'assistant', content: PAD, toolCalls: [{ id: `s${n}`, name: 'lookup', args: {} }] });
    messages.push({ role: 'tool', content: 'ok', toolCallId: `s${n}` });
  }
  const response = await harness.step(sessionId, { model: 'local', messages, tools: [] });
  expect(model.rejected).toBe(0);
  expect(response.action.content).toBe('done');
  const body = await db.checkpointOf(sessionId) as Stored;
  expect(record.compactions).toHaveLength(1);
  const compaction = record.compactions[0];
  expect(compaction?.n).toBe(7);
  expect(compaction?.k).toBe(KEEP);
  expect(compaction?.verbatim).toBe(true);
  expect(compaction?.tokens).toBeLessThanOrEqual(ROOM - TAIL_SLACK);
  expectSameId(seen, await compactionRows(sessionId), body, compaction);
  expect(await unfitRows(sessionId)).toHaveLength(0);
});

test('when even zero kept segments cannot fit, the run fails as today and one record of the case is stored', async () => {
  const runId = randomUUID();
  const model = served(10);
  const artifacts = createPostgresArtifactStore(db.url);
  const { extension, record } = observed(artifacts, model);
  const result = await createHarness({
    profile: profile('tail-unfit', []), store: db.store, model, tools: [lookup], extensions: [extension],
  }).run(runId, { ...task, input: HUGE_TASK });
  expect(HUGE_TASK.length / 3.5).toBeGreaterThan(ROOM / 2);
  // As today: the oversized request reaches the model, which rejects it, and the run ends MODEL_ERROR.
  expect(result.status).toBe('FAILED');
  expect(result.errorCode).toBe('MODEL_ERROR');
  expect(model.rejected).toBe(1);
  expect(record.compactions).toHaveLength(0);
  expect(await compactionRows(runId)).toHaveLength(0);
  expect((await db.checkpointOf(runId) as Stored).session?.compactionId).toBeUndefined();
  const rows = await unfitRows(runId);
  expect(rows).toHaveLength(1);
  const body = JSON.parse(rows[0]!.content.toString('utf8')) as { kind?: string; mode?: string; completeSegments?: number; compactionId?: unknown; window?: number; reserve?: number };
  expect(body).toMatchObject({ kind: 'compaction_unfit', mode: 'compact', completeSegments: 3, compactionId: null, window: LIMITS.window, reserve: LIMITS.reserve });
  // Preparing the same state again, twice, with the Postgres store: the record is content-addressed, still one row.
  const state = record.last!;
  expect(complete(state.checkpoint.messages)).toHaveLength(3);
  const again = contextExtension({ store: artifacts, mode: 'compact', offload: true }, served(10));
  for (let n = 0; n < 2; n += 1) {
    const next = await again.prepareContext!(structuredClone(state));
    expect(next.compactionId).toBeUndefined();
    expect(next.checkpoint.messages).toEqual(state.checkpoint.messages);
  }
  const after = await unfitRows(runId);
  expect(after).toHaveLength(1);
  expect(after[0]!.sha256).toBe(rows[0]!.sha256);
});
