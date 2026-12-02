import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { McpClientPool } from 'mcp-common/clientPool';
import { EVENT, openIntent } from '../idempotency.js';
import { presentLakebridgeTools } from '../tools.js';
import type { DataSession } from '../session.js';
import { ScriptedBridge } from './fixtures/scriptedBridge.js';
import { T, approvalIn, isUnknown, lastOf, operator, scriptedModel, type Policy, type ScriptedModel } from './fixtures/scriptedModel.js';
import { TENANT, approvalText, database, events, intents, runRow, scriptedServer, session, sql } from './support.js';

let db: Awaited<ReturnType<typeof database>>;
let bridge: ScriptedBridge;
const open: DataSession[] = [];
beforeAll(async () => { db = await database(); });
afterAll(async () => { await db?.close(); });
beforeEach(async () => { bridge = new ScriptedBridge(); await bridge.start(); bridge.register('c1'); });
afterEach(async () => { await Promise.all(open.splice(0).map(s => s.close().catch(() => {}))); await bridge.stop(); });

const TASK = 'refresh consumer c1 from rel_demo_1 to rel_demo_2';
async function harness(policy: Policy = operator()): Promise<{ s: DataSession; model: ScriptedModel; runId: string }> {
  const model = scriptedModel(policy);
  const s = await session(db.url, scriptedServer(bridge), model);
  open.push(s);
  return { s, model, runId: randomUUID() };
}
async function humanApprove(planId: string, planHash: string): Promise<{ status: number; body: { approval_id?: string; error?: { code: string } } }> {
  const res = await fetch(`${bridge.url}/refresh-plans/${planId}/approvals`, { method: 'POST', headers: { Authorization: `Bearer ${bridge.humanToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ plan_hash: planHash, decision: 'approved' }) });
  return { status: res.status, body: await res.json() as { approval_id?: string } };
}
/** start → paused after create; the human approves the plan through Bridge's approval route. */
async function pausedAndApproved(h: { s: DataSession; runId: string }) {
  const paused = await h.s.start(h.runId, TASK);
  expect(paused).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
  const [intent] = await intents(db.url, h.runId);
  const approval = await humanApprove(intent!.planId, intent!.planHash);
  expect(approval.status).toBe(201);
  return { intent: intent!, approvalId: approval.body.approval_id! };
}
const byKey = () => bridge.received['GET /refresh-jobs/by-key'] ?? 0;
const posts = () => bridge.count('POST /refresh-jobs');
async function toolSteps(runId: string, name: string) {
  return sql<{ seq: number }>(db.url, "SELECT seq FROM steps WHERE run_id=$1 AND kind='tool' AND payload_json->>'name'=$2 ORDER BY seq", [runId, T(name)]);
}

describe('spec tests on the scripted stack', () => {
  it('T1 tools/list returns the seven tools and the model sees the seven lakebridge.* names', async () => {
    const pool = new McpClientPool();
    await pool.connect(scriptedServer(bridge));
    try {
      const listed = await pool.rpc('lakebridge', 'tools/list', {}, z.object({ tools: z.array(z.object({ name: z.string() }).passthrough()) }).passthrough(), AbortSignal.timeout(10_000));
      expect(listed.tools.map(t => t.name).sort()).toEqual(['compare_releases', 'create_refresh_plan', 'execute_refresh', 'get_refresh_job', 'get_release', 'get_run', 'search_runbook']);
    } finally { await pool.close(); }
    const h = await harness();
    await h.s.start(h.runId, TASK);
    expect(h.model.requests[0]!.tools!.map(t => t.name).sort()).toEqual(['compare_releases', 'create_refresh_plan', 'execute_refresh', 'get_refresh_job', 'get_release', 'get_run', 'search_runbook'].map(T));
  });

  it('T2 the intent is persisted before WAITING_APPROVAL and the pause event carries plan_id and plan_hash', async () => {
    const h = await harness();
    const paused = await h.s.start(h.runId, TASK);
    expect(paused.status).toBe('NEEDS_APPROVAL');
    expect(paused.approval).toBeUndefined();
    const all = await events(db.url, h.runId);
    const intent = all.find(e => e.type === EVENT.intent)!;
    const plan = intent.payload as { planId: string; planHash: string };
    const ask = all.find(e => e.type === 'hook' && (e.payload as { event: string; decision: string }).event === 'PostTool' && (e.payload as { decision: string }).decision === 'ask')!;
    const waiting = all.find(e => e.type === 'waiting_approval')!;
    expect(intent.seq).toBeLessThan(ask.seq);
    expect(ask.seq).toBeLessThanOrEqual(waiting.seq);
    expect((ask.payload as { reason: string }).reason).toContain(`plan_id=${plan.planId}`);
    expect((ask.payload as { reason: string }).reason).toContain(`plan_hash=${plan.planHash}`);
    expect((await runRow(db.url, h.runId))!.status).toBe('NEEDS_APPROVAL');
  });

  it('T3 the model schema has no idempotency_key, strict validation rejects it, and the harness fills the stored key', async () => {
    const pool = new McpClientPool();
    await pool.connect(scriptedServer(bridge));
    try {
      const tools = presentLakebridgeTools(pool, await pool.tools(), { connectionString: db.url, tenantId: TENANT, now: () => new Date() });
      const execute = tools.find(t => t.name === T('execute_refresh'))!;
      expect(execute.schema.safeParse({ request: { plan_id: 'plan_1', approval_id: 'approval_1' } }).success).toBe(true);
      expect(execute.schema.safeParse({ request: { plan_id: 'plan_1', approval_id: 'approval_1', idempotency_key: 'ops_x' } }).success).toBe(false);
      const job = tools.find(t => t.name === T('get_refresh_job'))!;
      expect(job.schema.safeParse({ request: { idempotency_key: 'ops_x' } }).success).toBe(false);
    } finally { await pool.close(); }
    const h = await harness();
    const { intent, approvalId } = await pausedAndApproved(h);
    const done = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    expect(done.status).toBe('DONE');
    for (const req of h.model.requests) expect(JSON.stringify(req.tools)).not.toContain('idempotency_key');
    expect(JSON.stringify(h.model.requests)).not.toContain(intent.intentId);
    expect(JSON.stringify(h.model.requests.map(r => r.messages))).not.toContain('idempotency_key');
    expect(JSON.stringify(h.model.requests.at(-1)!.messages)).toContain('job_');
    const submits = bridge.requests.filter(r => r.route === 'POST /refresh-jobs');
    expect(submits.map(r => (r.body as { idempotency_key: string }).idempotency_key)).toEqual([intent.intentId]);
    for (const r of bridge.requests.filter(r => r.route === 'GET /refresh-jobs/by-key')) expect(r.path).toBe(`/refresh-jobs/by-key/${intent.intentId}`);
  });

  it('T4 a resume with the approval runs execute once', async () => {
    const h = await harness();
    const { intent, approvalId } = await pausedAndApproved(h);
    const done = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    expect(done).toMatchObject({ status: 'DONE' });
    expect(posts()).toBe(1);
    expect(bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    expect((await intents(db.url, h.runId))[0]!.job).toMatchObject({ via: 'submit' });
  });

  it('T5 an approval for a different plan_hash stops before Bridge; another plan\'s id with this hash is refused by Bridge', async () => {
    const h = await harness();
    await h.s.start(h.runId, TASK);
    const [a] = await intents(db.url, h.runId);
    const other = await harness();
    await other.s.start(other.runId, TASK);
    const [b] = await intents(db.url, other.runId);
    const approvalB = (await humanApprove(b!.planId, b!.planHash)).body.approval_id!;
    const calls = h.model.requests.length;
    const gets = byKey();
    const stopped = await h.s.resume(h.runId, approvalText(approvalB, b!.planHash));
    expect(stopped).toMatchObject({ status: 'FAILED', reason: 'PLAN_HASH_MISMATCH' });
    expect((await intents(db.url, h.runId))[0]!.terminal).toEqual({ code: 'PLAN_HASH_MISMATCH', source: 'harness' });
    expect(byKey()).toBe(gets);
    expect(posts()).toBe(0);
    expect(h.model.requests.length).toBe(calls);

    const v = await harness();
    await v.s.start(v.runId, TASK);
    const [c] = await intents(db.url, v.runId);
    const out = await v.s.resume(v.runId, approvalText(approvalB, c!.planHash));
    expect(out.status).toBe('DONE');
    expect((await intents(db.url, v.runId))[0]!.terminal).toEqual({ code: 'APPROVAL_REQUIRED', source: 'bridge' });
    expect(bridge.jobsFor(c!.planId, approvalB)).toHaveLength(0);
    expect(a).toBeDefined();
  });

  it('T6 lost reply and a new model round: one job row for the plan and approval', async () => {
    const h = await harness();
    const { intent, approvalId } = await pausedAndApproved(h);
    bridge.faults.replyWindow = { gets: 2 };
    const done = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    expect(done.status).toBe('DONE');
    const steps = await toolSteps(h.runId, 'execute_refresh');
    expect(steps).toHaveLength(2);
    expect(steps[1]!.seq).not.toBe(steps[0]!.seq);
    expect(posts()).toBe(1);
    const rows = bridge.jobsFor(intent.planId, approvalId);
    expect(rows).toHaveLength(1);
    const view = (await intents(db.url, h.runId))[0]!;
    expect(view.job).toMatchObject({ jobId: rows[0]!.job_id, via: 'lookup' });
    expect(view.terminal).toBeUndefined();
    expect(view.unresolved).toBeUndefined();
    const last = h.model.requests.at(-1)!;
    expect(JSON.stringify(last.messages)).toContain(rows[0]!.job_id);
  });

  it('T7 two user-initiated refreshes with identical arguments get two keys and two jobs', async () => {
    let approvals: string[] = [];
    const policy: Policy = view => {
      const compare = lastOf(view, 'compare_releases');
      if (!compare) return { calls: [{ name: T('compare_releases'), args: { request: { consumer_id: 'c1', from_release: 'rel_demo_1', to_release: 'rel_demo_2' } } }] };
      const creates = view.results.filter(r => r.name === T('create_refresh_plan'));
      const executes = view.results.filter(r => r.name === T('execute_refresh'));
      const createArgs = { request: { comparison_id: (compare.result!['data'] as { comparison_id: string }).comparison_id, consumer_id: 'c1', rebuild: false } };
      if (creates.length === 0) return { calls: [{ name: T('create_refresh_plan'), args: createArgs }] };
      if (executes.length < creates.length) {
        const approval = approvalIn(view.lastUser);
        if (!approval) return { text: 'waiting' };
        return { calls: [{ name: T('execute_refresh'), args: { request: { plan_id: (creates.at(-1)!.result!['data'] as { plan_id: string }).plan_id, approval_id: approval.approvalId } } }] };
      }
      if (creates.length === 1) return { calls: [{ name: T('create_refresh_plan'), args: createArgs }] };
      return { text: 'both refreshes submitted' };
    };
    const h = await harness(policy);
    await h.s.start(h.runId, TASK);
    const [i1] = await intents(db.url, h.runId);
    const a1 = (await humanApprove(i1!.planId, i1!.planHash)).body.approval_id!;
    const second = await h.s.resume(h.runId, approvalText(a1, i1!.planHash));
    expect(second.status).toBe('NEEDS_APPROVAL');
    const both = await intents(db.url, h.runId);
    expect(both).toHaveLength(2);
    const i2 = both[1]!;
    const a2 = (await humanApprove(i2.planId, i2.planHash)).body.approval_id!;
    approvals = [a1, a2];
    expect((await h.s.resume(h.runId, approvalText(a2, i2.planHash))).status).toBe('DONE');
    const createCalls = h.model.requests.flatMap(r => r.messages).flatMap(m => m.toolCalls ?? []).filter(c => c.name === T('create_refresh_plan'));
    expect(new Set(createCalls.map(c => JSON.stringify(c.args))).size).toBe(1);
    const final = await intents(db.url, h.runId);
    expect(new Set(final.map(v => v.intentId)).size).toBe(2);
    expect(final.map(v => v.terminal)).toEqual([undefined, undefined]);
    expect(bridge.jobs.size).toBe(2);
    expect(bridge.jobsFor(i1!.planId, approvals[0]!)).toHaveLength(1);
    expect(bridge.jobsFor(i2.planId, approvals[1]!)).toHaveLength(1);
  });

  it('T8 STALE_PLAN is surfaced, recorded as final and not retried', async () => {
    const policy: Policy = view => {
      const executes = view.results.filter(r => r.name === T('execute_refresh'));
      if (executes.length === 1 && executes[0]!.result?.['ok'] === false && !isUnknown(executes[0])) return { calls: [{ name: T('execute_refresh'), args: executes[0]!.args }] };
      return operator()(view);
    };
    const h = await harness(policy);
    const { intent, approvalId } = await pausedAndApproved(h);
    bridge.advance('c1');
    const done = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    expect(done.status).toBe('DONE');
    expect(posts()).toBe(1);
    const view = (await intents(db.url, h.runId))[0]!;
    expect(view.terminal).toEqual({ code: 'STALE_PLAN', source: 'bridge' });
    const results = h.model.requests.at(-1)!.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content) as { error?: { code: string }; holdfast?: { final?: boolean } });
    expect(results.slice(-2).map(r => r.error?.code)).toEqual(['STALE_PLAN', 'STALE_PLAN']);
    expect(results.slice(-2).every(r => r.holdfast?.final === true)).toBe(true);
    expect(bridge.jobsFor(intent.planId, approvalId)).toHaveLength(0);
  });
});

describe('approved open intent and approval mismatch', () => {
  const replan: (variant: 'landed' | 'dropped') => Policy = () => view => {
    const executes = view.results.filter(r => r.name === T('execute_refresh'));
    const creates = view.results.filter(r => r.name === T('create_refresh_plan'));
    if (executes.length === 1 && isUnknown(executes[0]) && creates.length === 1) return { calls: [{ name: T('create_refresh_plan'), args: creates[0]!.args }] };
    if (creates.length === 2 && executes.length === 1) return { calls: [{ name: T('execute_refresh'), args: executes[0]!.args }] };
    return operator({ retryUnknown: false })(view);
  };
  for (const variant of ['landed', 'dropped'] as const) {
    it(`T-OI (${variant}) a re-plan while an approved intent is open returns OPEN_INTENT and creates nothing`, async () => {
      const h = await harness(replan(variant));
      const { intent, approvalId } = await pausedAndApproved(h);
      if (variant === 'landed') bridge.faults.replyWindow = { gets: 2 };
      else bridge.faults.dropPost = true;
      const creates = bridge.count('POST /refresh-plans');
      const done = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
      expect(done.status).toBe('DONE');
      expect(bridge.count('POST /refresh-plans')).toBe(creates);
      const results = h.model.requests.at(-1)!.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content) as { error?: { code: string } });
      expect(results.some(r => r.error?.code === 'OPEN_INTENT')).toBe(true);
      const views = await intents(db.url, h.runId);
      expect(views).toHaveLength(1);
      expect(views[0]!.terminal).toBeUndefined();
      expect(bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
      expect(views[0]!.job?.jobId).toBe(bridge.jobsFor(intent.planId, approvalId)[0]!.job_id);
      const keys = bridge.requests.filter(r => r.route === 'POST /refresh-jobs').map(r => (r.body as { idempotency_key: string }).idempotency_key);
      expect(new Set(keys)).toEqual(new Set([intent.intentId]));
      if (variant === 'dropped') {
        expect(keys).toHaveLength(2);
        expect(views[0]!.submits).toBe(2);
      } else expect(views[0]!.submits).toBe(1);
      expect(openIntent(views)).toBeUndefined();
    });
  }

  it('T-AM an execute with another approval_id is refused in-band without Bridge traffic', async () => {
    const policy: Policy = view => {
      const executes = view.results.filter(r => r.name === T('execute_refresh'));
      const plan = (lastOf(view, 'create_refresh_plan')?.result?.['data'] as { plan_id?: string } | undefined)?.plan_id;
      const approval = view.users.map(approvalIn).filter(Boolean).at(-1);
      if (plan && approval && executes.length === 0) return { calls: [{ name: T('execute_refresh'), args: { request: { plan_id: plan, approval_id: 'approval_' + 'f'.repeat(32) } } }] };
      if (plan && approval && executes.length === 1) return { calls: [{ name: T('execute_refresh'), args: { request: { plan_id: plan, approval_id: approval.approvalId } } }] };
      return operator()(view);
    };
    const h = await harness(policy);
    const { intent, approvalId } = await pausedAndApproved(h);
    const gets = byKey();
    let firstResult: unknown;
    const done = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    expect(done.status).toBe('DONE');
    const results = h.model.requests.at(-1)!.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content) as { error?: { code: string } });
    firstResult = results.find(r => r.error?.code === 'APPROVAL_MISMATCH');
    expect(firstResult).toBeDefined();
    expect(posts()).toBe(1);
    expect(byKey() - gets).toBe(2);
    expect((await intents(db.url, h.runId))[0]!.terminal).toBeUndefined();
  });
});
