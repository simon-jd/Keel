import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import { McpClientPool } from 'mcp-common/clientPool';
import { canonical } from 'runtime/actions';
import { PostgresStore, type RunSession } from 'runtime/store';
import { EVENT } from '../idempotency.js';
import { startDataSession, type DataSession } from '../session.js';
import { latch } from './fixtures/scriptedBridge.js';
import { T, approvalIn, isUnknown, lastOf, operator, scriptedModel, type Policy } from './fixtures/scriptedModel.js';
import { TASK, kit } from './kit.js';
import { MODEL, TENANT, approvalText, events, intents, runRow, scriptedServer, sql } from './support.js';

const k = kit();
const TOOL_CODES = ['INVALID_REQUEST', 'NOT_FOUND', 'FORBIDDEN', 'INCOMPATIBLE_SCHEMA', 'INVALID_KEYS', 'INCOMPLETE_DIFF', 'INTEGRITY_ERROR', 'STALE_PLAN', 'EXPIRED', 'APPROVAL_REQUIRED', 'CONFLICT', 'DEPENDENCY_UNAVAILABLE', 'RESOURCE_EXHAUSTED', 'UNAVAILABLE', 'SUBMISSION_UNKNOWN'];
const REJECT = ['NOT_FOUND', 'FORBIDDEN', 'INTEGRITY_ERROR', 'STALE_PLAN', 'EXPIRED', 'APPROVAL_REQUIRED', 'CONFLICT', 'INCOMPATIBLE_SCHEMA', 'INVALID_KEYS', 'INCOMPLETE_DIFF'];
const PRELOCK = ['NOT_FOUND', 'FORBIDDEN', 'INTEGRITY_ERROR'];

/** A DataSession over a store whose n-th withRun acquisition (1-based) is refused, to stop between two entries. */
async function refusing(policy: Policy, refuse: number[], mutateBefore?: (runId: string) => Promise<void>): Promise<DataSession> {
  const real = new PostgresStore(k.url);
  let calls = 0;
  const store = {
    connectionString: real.connectionString,
    async withRun<R>(runId: string, work: (session: RunSession) => Promise<R>): Promise<R | undefined> {
      calls++;
      if (refuse.includes(calls)) return undefined;
      if (calls === 1 && mutateBefore) await mutateBefore(runId);
      return real.withRun(runId, work);
    },
  } as PostgresStore;
  const pool = new McpClientPool();
  await pool.connect(scriptedServer(k.bridge));
  return startDataSession({ store, model: scriptedModel(policy), pool, tenantId: TENANT, modelName: MODEL });
}
async function waitingRow(runId: string) { return (await runRow(k.url, runId))!; }

describe('T-CODES: every tools.py code on POST', () => {
  it.each([...TOOL_CODES, 'UNLISTED_CODE'])('first attempt: %s', async code => {
    const h = await k.harness(operator({ retryUnknown: false }));
    const { intent, approvalId } = await k.pausedAndApproved(h);
    k.bridge.faults.postCode = { code };
    const out = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    const view = (await intents(k.url, h.runId))[0]!;
    if (code === 'UNLISTED_CODE') {
      expect(out).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
      expect(view.terminal).toBeUndefined();
      expect((await h.s.recover(h.runId)).status).toBe('DONE');
      const keys = k.bridge.requests.filter(r => r.route === 'POST /refresh-jobs').map(r => (r.body as { idempotency_key: string }).idempotency_key);
      expect(keys).toEqual([intent.intentId, intent.intentId]);
      expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    } else if (REJECT.includes(code)) {
      expect(out.status).toBe('DONE');
      expect(view.terminal).toEqual({ code, source: 'bridge' });
    } else {
      expect(out).toMatchObject({ status: 'DONE', reason: 'SUBMISSION_UNRESOLVED' });
      expect(view.terminal).toBeUndefined();
    }
  });

  it.each(TOOL_CODES)('attempt 2 after a lost first POST: %s', async code => {
    const policy: Policy = view => {
      const executes = view.results.filter(r => r.name === T('execute_refresh'));
      if (executes.length === 1 && isUnknown(executes[0])) return { calls: [{ name: T('execute_refresh'), args: executes[0]!.args }] };
      return operator({ retryUnknown: false })(view);
    };
    const h = await k.harness(policy);
    const { intent, approvalId } = await k.pausedAndApproved(h);
    k.bridge.faults.postQueue = [{ kind: 'drop' }, { kind: 'code', code }];
    const out = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    const view = (await intents(k.url, h.runId))[0]!;
    expect(view.submits).toBe(2);
    if (REJECT.includes(code) && !PRELOCK.includes(code)) expect(view.terminal).toEqual({ code, source: 'bridge' });
    else { expect(view.terminal).toBeUndefined(); expect(out.reason).toBe('SUBMISSION_UNRESOLVED'); }
  });
});

describe('resume mirrors the route branch for branch (sessions.ts:536-631)', () => {
  it('a run id that is not a UUID → RUN_INPUT_MISMATCH from resume and recover, as for a missing run; nothing written', async () => {
    const h = await k.harness();
    const count = () => sql<{ runs: string; events: string }>(k.url, 'SELECT (SELECT count(*) FROM runs)::text AS runs, (SELECT count(*) FROM run_events)::text AS events');
    const before = await count();
    for (const id of ['not-a-uuid', `${h.runId}0`, '', randomUUID()]) {
      expect(await h.s.resume(id, 'continue')).toMatchObject({ status: 'FAILED', errorCode: 'RUN_INPUT_MISMATCH' });
      expect(await h.s.recover(id)).toMatchObject({ status: 'FAILED', errorCode: 'RUN_INPUT_MISMATCH' });
    }
    expect(await count()).toEqual(before);
    expect(h.model.requests).toHaveLength(0);
    expect(k.bridge.count('POST /refresh-plans') + k.posts() + k.byKey()).toBe(0);
  });

  it('R-B1 a run that is not waiting → CONFLICT, nothing written', async () => {
    const h = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(h);
    await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    const before = await events(k.url, h.runId);
    const out = await h.s.resume(h.runId, 'again');
    expect(out.reason).toBe('CONFLICT');
    expect(await events(k.url, h.runId)).toEqual(before);
  });

  it('R-B2 the run lock is held → RUN_BUSY, nothing written', async () => {
    const h = await k.harness();
    await h.s.start(h.runId, TASK);
    const holder = new Client({ connectionString: k.url });
    await holder.connect();
    try {
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [h.runId]);
      const before = await waitingRow(h.runId);
      const out = await h.s.resume(h.runId, 'continue');
      expect(out).toMatchObject({ errorCode: 'RUN_BUSY', reason: 'RUN_BUSY' });
      expect(canonical((await waitingRow(h.runId)).budgetJson)).toBe(canonical(before.budgetJson));
    } finally { await holder.end(); }
  });

  it('R-B3 the row changed after the read → RUN_BUSY', async () => {
    const h = await k.harness();
    await h.s.start(h.runId, TASK);
    const s = await refusing(operator(), [], async runId => { await sql(k.url, "UPDATE runs SET budget_json = jsonb_set(budget_json, '{corrections}', to_jsonb(7)) WHERE id=$1", [runId]); });
    try {
      const out = await s.resume(h.runId, 'continue');
      expect(out).toMatchObject({ errorCode: 'RUN_BUSY', reason: 'RUN_BUSY' });
    } finally { await s.close(); }
  });

  it('R-B4 a missing waiting_approval event is re-published before the edit', async () => {
    const h = await k.harness();
    await h.s.start(h.runId, TASK);
    await sql(k.url, "DELETE FROM run_events WHERE run_id=$1 AND type='waiting_approval'", [h.runId]);
    const s = await refusing(operator(), [2]);
    try {
      await s.resume(h.runId, 'continue');
      expect((await events(k.url, h.runId)).filter(e => e.type === 'waiting_approval')).toHaveLength(1);
    } finally { await s.close(); }
  });

  it('R-B5/R-B6/R-B7/R-B8/R-D3c committed edit: create\'s tool result moved, input queued once, approval recorded, no route approvals', async () => {
    const h = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(h);
    const input = approvalText(approvalId, intent.planHash);
    const s = await refusing(operator(), [2, 4]);
    try {
      const first = await s.resume(h.runId, input);
      expect(first.errorCode).toBe('RUN_BUSY');
      const row = await waitingRow(h.runId);
      const cp = row.budgetJson as typeof row.budgetJson & { approvals?: unknown; guardApprovals?: unknown };
      expect(row.status).toBe('NEEDS_APPROVAL');
      expect(cp.result).toBeUndefined();
      expect(cp.pending).toEqual([]);
      expect(cp.queuedInput).toEqual([input]);
      expect(cp.approvals).toBeUndefined();
      expect(cp.guardApprovals).toBeUndefined();
      const createResult = cp.messages.filter(m => m.role === 'tool').at(-1)!;
      expect(JSON.parse(createResult.content)).toMatchObject({ ok: true, data: { plan_id: intent.planId } });
      expect((await intents(k.url, h.runId))[0]!.approval).toEqual({ approvalId, planHash: intent.planHash });
      const second = await s.resume(h.runId, input);
      expect(second.errorCode).toBe('RUN_BUSY');
      expect((await waitingRow(h.runId)).budgetJson.queuedInput).toEqual([input]);
      expect((await events(k.url, h.runId)).filter(e => e.type === EVENT.approval)).toHaveLength(1);
    } finally { await s.close(); }
    expect((await h.s.resume(h.runId, input)).status).toBe('DONE');
    const messages = (await waitingRow(h.runId)).budgetJson.messages.filter(m => m.role === 'user' && m.content === input);
    expect(messages).toHaveLength(1);
    expect(k.posts()).toBe(1);
  });

  it('R-B6 an execute ask that never ran keeps its call without the ask mark', async () => {
    let leaked = '';
    const policy: Policy = view => {
      const create = lastOf(view, 'create_refresh_plan');
      if (create && view.lastUser === 'continue') return { calls: [{ name: T('execute_refresh'), args: { request: { plan_id: (create.result!['data'] as { plan_id: string }).plan_id, approval_id: leaked } } }] };
      return operator()(view);
    };
    const h = await k.harness(policy);
    const { intent, approvalId } = await k.pausedAndApproved(h);
    leaked = approvalId;
    await h.s.resume(h.runId, 'continue');
    expect((await waitingRow(h.runId)).budgetJson.pending.map(c => c.hooked)).toEqual(['ask']);
    const s = await refusing(policy, [2]);
    try {
      await s.resume(h.runId, approvalText(approvalId, intent.planHash));
      const pending = (await waitingRow(h.runId)).budgetJson.pending;
      expect(pending).toHaveLength(1);
      expect(pending[0]!.name).toBe(T('execute_refresh'));
      expect(pending[0]!.hooked).toBeUndefined();
    } finally { await s.close(); }
    expect((await h.s.resume(h.runId, approvalText(approvalId, intent.planHash))).status).toBe('DONE');
    expect(k.posts()).toBe(1);
  });

  it('R-D1 free text adds no data event; R-D2 malformed approval text changes nothing and does not enter the kernel', async () => {
    const h = await k.harness();
    await h.s.start(h.runId, TASK);
    const before = await events(k.url, h.runId);
    const row = await waitingRow(h.runId);
    const calls = h.model.requests.length;
    const bad = await h.s.resume(h.runId, 'approval_id=approval_1');
    expect(bad).toMatchObject({ status: 'NEEDS_APPROVAL', reason: 'INVALID_APPROVAL_INPUT' });
    expect(await events(k.url, h.runId)).toEqual(before);
    expect(canonical((await waitingRow(h.runId)).budgetJson)).toBe(canonical(row.budgetJson));
    expect(h.model.requests.length).toBe(calls);
    await h.s.resume(h.runId, 'please wait');
    expect((await events(k.url, h.runId)).filter(e => e.type.startsWith('lakebridge_') && e.type !== EVENT.intent)).toEqual([]);
  });

  it('R-D3a approval text with no open intent → NO_OPEN_INTENT', async () => {
    const h = await k.harness();
    const held = latch();
    k.bridge.faults.holdReply = { route: 'POST /refresh-plans', committed: held.signalCommitted, released: held.released };
    const controller = new AbortController();
    const running = h.s.start(h.runId, TASK, controller.signal);
    await held.committed;
    controller.abort();
    await running;
    held.release();
    const out = await h.s.resume(h.runId, approvalText('approval_x', 'a'.repeat(64)));
    expect(out).toMatchObject({ status: 'NEEDS_APPROVAL', reason: 'NO_OPEN_INTENT' });
    expect(await intents(k.url, h.runId)).toEqual([]);
  });

  it('R-D3b an approved open intent and a different id or hash → APPROVAL_ALREADY_RECORDED, never a terminal', async () => {
    const h = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(h);
    const held = latch();
    k.bridge.faults.holdReply = { route: 'POST /refresh-jobs', committed: held.signalCommitted, released: held.released };
    const controller = new AbortController();
    const running = h.s.resume(h.runId, approvalText(approvalId, intent.planHash), controller.signal);
    await held.committed;
    controller.abort();
    expect((await running).errorCode).toBe('ACTION_UNKNOWN');
    held.release();
    const other = await h.s.resume(h.runId, approvalText('approval_' + 'e'.repeat(32), 'c'.repeat(64)));
    expect(other.reason).toBe('APPROVAL_ALREADY_RECORDED');
    const otherId = await h.s.resume(h.runId, approvalText('approval_' + 'e'.repeat(32), intent.planHash));
    expect(otherId.reason).toBe('APPROVAL_ALREADY_RECORDED');
    expect((await intents(k.url, h.runId))[0]!.terminal).toBeUndefined();
    const same = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    expect(same.status).toBe('DONE');
    expect((await events(k.url, h.runId)).filter(e => e.type === EVENT.approval)).toHaveLength(1);
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
  });

  it('two concurrent resumes: one enters, Bridge sees one submit', async () => {
    const h = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(h);
    const b = await k.another(operator(), h.runId);
    const input = approvalText(approvalId, intent.planHash);
    const outs = await Promise.all([h.s.resume(h.runId, input), b.s.resume(h.runId, input)]);
    expect(outs.filter(o => o.status === 'DONE')).toHaveLength(1);
    expect(outs.filter(o => o.status !== 'DONE').every(o => o.reason === 'RUN_BUSY' || o.reason === 'CONFLICT')).toBe(true);
    expect(k.posts()).toBe(1);
    expect(approvalIn(input)).toBeDefined();
  });
});
