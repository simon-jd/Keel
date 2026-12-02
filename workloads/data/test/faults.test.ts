import { describe, expect, it } from 'vitest';
import { EVENT } from '../idempotency.js';
import { latch } from './fixtures/scriptedBridge.js';
import { T, approvalIn, isUnknown, lastOf, operator, type Policy } from './fixtures/scriptedModel.js';
import { TASK, kit } from './kit.js';
import { approvalText, events, intents, runRow } from './support.js';

const k = kit();
const stopAfterUnknown = operator({ retryUnknown: false });

describe('lost replies, confirming reads and expiry', () => {
  it('T-LJ a rejection after commit is resolved by the confirming read: the job is recorded, no terminal', async () => {
    const h = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(h);
    k.bridge.faults.rejectAfterCommit = { code: 'STALE_PLAN' };
    expect((await h.s.resume(h.runId, approvalText(approvalId, intent.planHash))).status).toBe('DONE');
    const view = (await intents(k.url, h.runId))[0]!;
    expect(view.terminal).toBeUndefined();
    expect(view.job).toMatchObject({ via: 'lookup' });
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    expect(k.toolResults(h.model).at(-1)).toMatchObject({ ok: true });
  });

  it('T-UNK a failed confirming read after a rejection is unknown, never final; the next round finds the job', async () => {
    const h = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(h);
    k.bridge.faults.rejectAfterCommit = { code: 'STALE_PLAN', gets: 1 };
    expect((await h.s.resume(h.runId, approvalText(approvalId, intent.planHash))).status).toBe('DONE');
    const results = k.toolResults(h.model);
    expect(results.at(-2)).toMatchObject({ ok: false, error: { code: 'STALE_PLAN' }, holdfast: { outcome: 'unknown' } });
    expect(results.at(-1)).toMatchObject({ ok: true });
    const view = (await intents(k.url, h.runId))[0]!;
    expect(view.terminal).toBeUndefined();
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    expect(k.posts()).toBe(1);
  });

  it('T-EXP-LJ a job that landed before expiry is found after expiry, not judged expired', async () => {
    k.bridge.faults.ttl = 3;
    const policy: Policy = view => {
      const execute = lastOf(view, 'execute_refresh');
      if (execute && isUnknown(execute) && view.results.filter(r => r.name === T('execute_refresh')).length === 1) return { calls: [{ name: T('execute_refresh'), args: execute.args }], delayMs: 3500 };
      return operator()(view);
    };
    const h = await k.harness(policy);
    const { intent, approvalId } = await k.pausedAndApproved(h);
    k.bridge.faults.replyWindow = { gets: 2 };
    expect((await h.s.resume(h.runId, approvalText(approvalId, intent.planHash))).status).toBe('DONE');
    expect(Date.now()).toBeGreaterThan(Date.parse(intent.expiresAt));
    const view = (await intents(k.url, h.runId))[0]!;
    expect(view.terminal).toBeUndefined();
    expect(view.job?.jobId).toBe(k.bridge.jobsFor(intent.planId, approvalId)[0]!.job_id);
    expect(k.posts()).toBe(1);
  });

  it('approval in time but resume after expiry: the harness records EXPIRED without any POST', async () => {
    k.bridge.faults.ttl = 2;
    const h = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(h);
    await new Promise(resolve => setTimeout(resolve, 2300));
    expect((await h.s.resume(h.runId, approvalText(approvalId, intent.planHash))).status).toBe('DONE');
    expect((await intents(k.url, h.runId))[0]!.terminal).toEqual({ code: 'EXPIRED', source: 'harness' });
    expect(k.posts()).toBe(0);
    expect(k.bridge.received['POST /refresh-jobs'] ?? 0).toBe(0);
  });

  it('agent self-approval is refused by Bridge (403) and leaves no approval', async () => {
    const h = await k.harness();
    await h.s.start(h.runId, TASK);
    const [intent] = await intents(k.url, h.runId);
    const refused = await k.humanApprove(intent!.planId, intent!.planHash, k.bridge.agentToken);
    expect(refused.status).toBe(403);
    expect(refused.body.error?.code).toBe('FORBIDDEN');
    expect(k.bridge.approvals.size).toBe(0);
  });

  it('budget: twelve reads are admitted and the thirteenth tool call ends the run without calling Bridge', async () => {
    const policy: Policy = () => ({ calls: [{ name: T('get_release'), args: { request: { dataset_id: 'saas_seed_42', release_id: 'rel_demo_1' } } }] });
    const h = await k.harness(policy);
    const out = await h.s.start(h.runId, TASK);
    expect(out).toMatchObject({ status: 'BUDGET_EXCEEDED', errorCode: 'BUDGET_EXCEEDED' });
    expect(out.budget.toolCalls).toBe(12);
    expect(k.bridge.count('GET /releases')).toBe(12);
  });
});

describe('finale', () => {
  it('T-FIN (a) the model stops after an unknown: the finale reads by key once and records the job', async () => {
    const h = await k.harness(stopAfterUnknown);
    const { intent, approvalId } = await k.pausedAndApproved(h);
    k.bridge.faults.replyWindow = { gets: 2 };
    const out = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    const job = k.bridge.jobsFor(intent.planId, approvalId)[0]!;
    expect(out).toMatchObject({ status: 'DONE', reconciled: [job.job_id] });
    expect(out.reason).toBeUndefined();
    expect((await intents(k.url, h.runId))[0]!.job).toMatchObject({ jobId: job.job_id, via: 'reconcile' });
  });

  it('T-FIN (b) a finale read that fails is unresolved{read_failed}; a later recover records the job', async () => {
    const h = await k.harness(stopAfterUnknown);
    const { intent, approvalId } = await k.pausedAndApproved(h);
    k.bridge.faults.replyWindow = { gets: Infinity };
    const out = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    expect(out).toMatchObject({ status: 'DONE', reason: 'SUBMISSION_UNRESOLVED' });
    expect((await intents(k.url, h.runId))[0]!.unresolved).toEqual({ cause: 'read_failed' });
    const again = await h.s.recover(h.runId);
    expect(again.reason).toBe('SUBMISSION_UNRESOLVED');
    expect((await events(k.url, h.runId)).filter(e => e.type === EVENT.unresolved)).toHaveLength(1);
    k.bridge.closeWindow();
    const job = k.bridge.jobsFor(intent.planId, approvalId)[0]!;
    const healed = await h.s.recover(h.runId);
    expect(healed).toMatchObject({ status: 'DONE', reconciled: [job.job_id] });
    expect((await intents(k.url, h.runId))[0]!).toMatchObject({ job: { via: 'reconcile' } });
    expect((await intents(k.url, h.runId))[0]!.unresolved).toBeUndefined();
  });

  it('T-FIN (c) a dropped POST and a stopped model: unresolved{not_found}, nothing reached Bridge', async () => {
    const h = await k.harness(stopAfterUnknown);
    const { intent, approvalId } = await k.pausedAndApproved(h);
    k.bridge.faults.dropPost = true;
    const out = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    expect(out).toMatchObject({ status: 'DONE', reason: 'SUBMISSION_UNRESOLVED' });
    expect((await intents(k.url, h.runId))[0]!.unresolved).toEqual({ cause: 'not_found' });
    expect(k.posts()).toBe(0);
    expect(k.bridge.jobs.size).toBe(0);
  });

  it('T-FIN (d) approved but never executed: APPROVED_NOT_SUBMITTED without any read, recorded once', async () => {
    const policy: Policy = view => (approvalIn(view.lastUser) ? { text: 'not executing' } : operator()(view));
    const h = await k.harness(policy);
    const { intent, approvalId } = await k.pausedAndApproved(h);
    const gets = k.byKey();
    const out = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    expect(out).toMatchObject({ status: 'DONE', reason: 'APPROVED_NOT_SUBMITTED' });
    expect(k.byKey()).toBe(gets);
    expect((await h.s.recover(h.runId)).reason).toBe('APPROVED_NOT_SUBMITTED');
    expect((await events(k.url, h.runId)).filter(e => e.type === EVENT.unsubmitted)).toHaveLength(1);
    expect((await intents(k.url, h.runId))[0]!.unresolved).toBeUndefined();
  });

  it('T-BUSY an entry that loses the run lock writes nothing and reads nothing', async () => {
    const a = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(a);
    const held = latch();
    k.bridge.faults.holdInTxn = { committed: held.signalCommitted, released: held.released };
    const running = a.s.resume(a.runId, approvalText(approvalId, intent.planHash));
    await held.committed;
    const b = await k.another(operator(), a.runId);
    const gets = k.byKey();
    const busy = await b.s.recover(a.runId);
    expect(busy).toMatchObject({ status: 'FAILED', errorCode: 'RUN_BUSY' });
    expect(busy.reason).toBeUndefined();
    expect(k.byKey()).toBe(gets);
    expect((await events(k.url, a.runId)).some(e => e.type === EVENT.unresolved)).toBe(false);
    held.release();
    expect((await running).status).toBe('DONE');
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    expect((await intents(k.url, a.runId))[0]!.unresolved).toBeUndefined();
  });
});

describe('cancel and recover', () => {
  async function abortedDuring(route: string, mode: 'holdReply' | 'holdInTxn') {
    const h = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(h);
    const held = latch();
    if (mode === 'holdReply') k.bridge.faults.holdReply = { route, committed: held.signalCommitted, released: held.released };
    else k.bridge.faults.holdInTxn = { committed: held.signalCommitted, released: held.released };
    const controller = new AbortController();
    const running = h.s.resume(h.runId, approvalText(approvalId, intent.planHash), controller.signal);
    await held.committed;
    const gets = k.byKey();
    controller.abort();
    const paused = await running;
    expect(paused).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
    expect(paused.reason).toBeUndefined();
    expect(paused.reconciled).toBeUndefined();
    const types = (await events(k.url, h.runId)).map(e => e.type);
    expect(types).not.toContain(EVENT.unsubmitted);
    expect(types).not.toContain(EVENT.unresolved);
    expect((await intents(k.url, h.runId))[0]!.job).toBeUndefined();
    expect(k.byKey()).toBe(gets);
    return { h, intent, approvalId, held };
  }

  it('T-CXR (a) cancel while Bridge holds a committed reply; recover re-enters execute and finds the job', async () => {
    const { h, intent, approvalId, held } = await abortedDuring('POST /refresh-jobs', 'holdReply');
    held.release();
    const out = await h.s.recover(h.runId);
    expect(out.status).toBe('DONE');
    expect(k.posts()).toBe(1);
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    expect((await intents(k.url, h.runId))[0]!.job).toMatchObject({ via: 'lookup' });
  });

  it('T-CXR (a, held in transaction) recover resubmits the same key, waits on the row lock and gets the same job', async () => {
    const { h, intent, approvalId } = await abortedDuring('', 'holdInTxn');
    const out = await h.s.recover(h.runId);
    expect(out.status).toBe('DONE');
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    const keys = k.bridge.requests.filter(r => r.route === 'POST /refresh-jobs').map(r => (r.body as { idempotency_key: string }).idempotency_key);
    expect(keys).toEqual([intent.intentId, intent.intentId]);
    expect((await intents(k.url, h.runId))[0]!.terminal).toBeUndefined();
  });

  it('T-CXR (a, lookup held) cancel during the by-key read leaves no unsubmitted record; recover submits once', async () => {
    const { h, intent, approvalId, held } = await abortedDuring('GET /refresh-jobs/by-key', 'holdReply');
    held.release();
    const out = await h.s.recover(h.runId);
    expect(out.status).toBe('DONE');
    expect(k.posts()).toBe(1);
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    expect((await events(k.url, h.runId)).some(e => e.type === EVENT.unsubmitted)).toBe(false);
  });

  it('T-CXR (b) cancel during create; recover re-proposes (duplicate run, orphan plan) and waits on the new plan', async () => {
    const h = await k.harness();
    const held = latch();
    k.bridge.faults.holdReply = { route: 'POST /refresh-plans', committed: held.signalCommitted, released: held.released };
    const controller = new AbortController();
    const running = h.s.start(h.runId, TASK, controller.signal);
    await held.committed;
    controller.abort();
    expect(await running).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
    held.release();
    const out = await h.s.recover(h.runId);
    expect(out).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    expect(k.bridge.plans.size).toBe(2);
    const views = await intents(k.url, h.runId);
    expect(views).toHaveLength(1);
    const orphan = [...k.bridge.plans.keys()].filter(id => id !== views[0]!.planId);
    expect(orphan).toHaveLength(1);
    expect((await runRow(k.url, h.runId))!.status).toBe('NEEDS_APPROVAL');
  });
});

describe('model mistakes come back in-band', () => {
  it('T-1R create and a made-up execute in one response: pause after create, NO_INTENT later, then one submit', async () => {
    const policy: Policy = view => {
      const compare = lastOf(view, 'compare_releases');
      const create = lastOf(view, 'create_refresh_plan');
      const executes = view.results.filter(r => r.name === T('execute_refresh'));
      if (compare && !create) return { calls: [
        { name: T('create_refresh_plan'), args: { request: { comparison_id: (compare.result!['data'] as { comparison_id: string }).comparison_id, consumer_id: 'c1', rebuild: false } } },
        { name: T('execute_refresh'), args: { request: { plan_id: 'plan_madeup', approval_id: 'approval_madeup' } } },
      ] };
      if (create && executes.length === 1) {
        const approval = view.users.map(approvalIn).filter(Boolean).at(-1)!;
        return { calls: [{ name: T('execute_refresh'), args: { request: { plan_id: (create.result!['data'] as { plan_id: string }).plan_id, approval_id: approval.approvalId } } }] };
      }
      if (executes.length === 2) return { text: 'done' };
      return operator()(view);
    };
    const h = await k.harness(policy);
    const { intent, approvalId } = await k.pausedAndApproved(h);
    expect(k.posts() + k.byKey()).toBe(0);
    expect((await h.s.resume(h.runId, approvalText(approvalId, intent.planHash))).status).toBe('DONE');
    const executes = h.model.requests.at(-1)!.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content) as { error?: { code: string }; ok?: boolean });
    expect(executes.some(r => r.error?.code === 'NO_INTENT')).toBe(true);
    expect(k.posts()).toBe(1);
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
  });

  it('T-RP a free-text resume that re-plans supersedes the unapproved plan; its old approval is then a hash mismatch', async () => {
    const policy: Policy = view => {
      const creates = view.results.filter(r => r.name === T('create_refresh_plan'));
      if (view.lastUser === 'rebuild instead' && creates.length === 1) return { calls: [{ name: T('create_refresh_plan'), args: { request: { ...(creates[0]!.args['request'] as object), rebuild: true } } }] };
      if (creates.length === 2) return { text: 'waiting for approval' };
      return operator()(view);
    };
    const h = await k.harness(policy);
    await h.s.start(h.runId, TASK);
    const [first] = await intents(k.url, h.runId);
    const replanned = await h.s.resume(h.runId, 'rebuild instead');
    expect(replanned).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    const views = await intents(k.url, h.runId);
    expect(views).toHaveLength(2);
    expect(views[0]!.terminal).toEqual({ code: 'SUPERSEDED', source: 'harness' });
    const oldApproval = (await k.humanApprove(first!.planId, first!.planHash)).body.approval_id!;
    const out = await h.s.resume(h.runId, approvalText(oldApproval, first!.planHash));
    expect(out).toMatchObject({ status: 'FAILED', reason: 'PLAN_HASH_MISMATCH' });
    expect((await intents(k.url, h.runId))[1]!.terminal).toEqual({ code: 'PLAN_HASH_MISMATCH', source: 'harness' });
    expect(k.posts()).toBe(0);
  });

  it('T-MS / K3 a real approval id supplied by the model without an approval resume asks again; recover stays waiting', async () => {
    let leaked = '';
    const policy: Policy = view => {
      const create = lastOf(view, 'create_refresh_plan');
      if (create && view.lastUser === 'continue') return { calls: [{ name: T('execute_refresh'), args: { request: { plan_id: (create.result!['data'] as { plan_id: string }).plan_id, approval_id: leaked } } }] };
      return operator()(view);
    };
    const h = await k.harness(policy);
    const { approvalId } = await k.pausedAndApproved(h);
    leaked = approvalId;
    expect((await h.s.recover(h.runId))).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    const out = await h.s.resume(h.runId, 'continue');
    expect(out).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    expect(k.byKey()).toBe(0);
    expect(k.posts()).toBe(0);
    const view = (await intents(k.url, h.runId))[0]!;
    expect(view.approval).toBeUndefined();
  });
});
