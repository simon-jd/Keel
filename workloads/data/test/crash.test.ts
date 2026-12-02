import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ChatRequest } from 'models/types';
import { EVENT } from '../idempotency.js';
import type { DataOutcome } from '../session.js';
import { latch } from './fixtures/scriptedBridge.js';
import { TASK, kit } from './kit.js';
import { approvalText, events, intents, runRow, sleep, sql } from './support.js';
import { evidenceDir, provenance, writeJson } from './evidence.js';

const k = kit();
type Counts = { refresh_plan_posts: number; refresh_job_posts: number; extra_job_rows: number; duplicate_runs: { create_refresh_plan: number }; orphan_plans: number };
/** Crash matrix rows (design v4 §8 table); written to docs/evidence/data-agent/crash-matrix.json by make data-agent-evidence. */
const rows: { id: string; test: string; result: 'passed'; counts?: Counts }[] = [];
/** A crash-matrix test; when it returns its run id, the row records what the scripted Bridge and the run's intents show. */
const kt = (name: string, fn: () => Promise<string | void>) => it(name, async () => {
  const runId = await fn();
  rows.push({ id: name.split(' ')[0]!, test: name, result: 'passed', ...(runId ? { counts: await counts(runId) } : {}) });
});
/** Same definitions as the real-stack fault report (scenarios.real.test.ts): creates beyond the run's intents, plans no intent names. */
async function counts(runId: string): Promise<Counts> {
  const views = await intents(k.url, runId);
  const named = new Set(views.map(v => v.planId));
  const groups = new Map<string, number>();
  for (const job of k.bridge.jobs.values()) groups.set(`${job.plan_id}\0${job.approval_id}`, (groups.get(`${job.plan_id}\0${job.approval_id}`) ?? 0) + 1);
  return {
    refresh_plan_posts: k.bridge.count('POST /refresh-plans'),
    refresh_job_posts: k.posts(),
    extra_job_rows: [...groups.values()].reduce((sum, n) => sum + n - 1, 0),
    duplicate_runs: { create_refresh_plan: Math.max(0, k.bridge.count('POST /refresh-plans') - views.length) },
    orphan_plans: [...k.bridge.plans.keys()].filter(id => !named.has(id)).length,
  };
}
afterAll(() => {
  if (process.env['HOLDFAST_WRITE_DATA_EVIDENCE'] !== '1' || !rows.length) return;
  const sum = (pick: (c: Counts) => number) => rows.reduce((total, row) => total + (row.counts ? pick(row.counts) : 0), 0);
  writeJson(join(evidenceDir(), 'crash-matrix.json'), {
    label: 'scripted Bridge: an in-process fake of the Consumer Bridge with LakeBridge 9d622de decision order (jobs.py:142-178, plans.py:189-254); the scripted ops MCP server is held to the real tools.py by T-DIFF (fidelity.json)',
    test: 'workloads/data/test/crash.test.ts', kill: 'SIGKILL of the harness process (HOLDFAST_FAILPOINT, or the parent on a signal: Bridge committed, or the child saved its result and holds at the waiting point for K3); Postgres and the scripted Bridge survive in the parent; the MCP child must be gone within 5 s',
    definitions: {
      refresh_plan_posts: 'POST /refresh-plans the scripted Bridge handled during the test', refresh_job_posts: 'POST /refresh-jobs the scripted Bridge handled during the test',
      extra_job_rows: 'job rows beyond one per (plan_id, approval_id); a duplicate side effect, must be 0',
      'duplicate_runs.create_refresh_plan': 'plan creates beyond the number of intents the run recorded (amendment C: a create re-run after a crash or cancel)',
      orphan_plans: 'Bridge plans that no intent of the run names (amendment C)',
    },
    totals: { extra_job_rows: sum(c => c.extra_job_rows), duplicate_runs: { create_refresh_plan: sum(c => c.duplicate_runs.create_refresh_plan) }, orphan_plans: sum(c => c.orphan_plans) },
    provenance: provenance({
      step: 'pnpm --filter data exec vitest run --reporter=verbose test/crash.test.ts',
      stack: {
        postgres: process.env['HOLDFAST_TEST_POSTGRES_URL'] ? 'HOLDFAST_TEST_POSTGRES_URL (a fresh database per file, Holdfast migrations)' : 'testcontainers pgvector/pgvector:0.8.1-pg17 (Holdfast migrations)',
        bridge: 'scripted Bridge in the test process (workloads/data/test/fixtures/scriptedBridge.ts)',
        mcp: 'scripted ops MCP server over stdio (workloads/data/test/fixtures/scriptedMcp.mjs), a child of each harness process',
        harness: 'one DataSession entry per child process (workloads/data/test/crashWorker.ts)', model: 'scripted (deterministic, decides from the request it receives)',
      },
    }),
    rows,
  });
});
const WORKER = fileURLToPath(new URL('./crashWorker.ts', import.meta.url));
const CWD = fileURLToPath(new URL('..', import.meta.url));
type Child = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; result?: DataOutcome; requests?: ChatRequest[]; mark: string };

/** Run one DataSession entry in a child. The parent owns Postgres and the scripted Bridge, so their state survives. */
export function worker(opts: { action: 'start' | 'resume' | 'recover'; runId: string; input?: string; policy?: string; failpoint?: string; killOn?: Promise<void>; holdAfterResult?: boolean; env?: Record<string, string> }): Promise<Child> {
  const mark = randomUUID();
  const env: NodeJS.ProcessEnv = {
    ...process.env, CRASH_DB: k.url, CRASH_RUN: opts.runId, CRASH_ACTION: opts.action, CRASH_INPUT: opts.input ?? '', CRASH_POLICY: opts.policy ?? 'operator', CRASH_MARK: mark,
    CRASH_BRIDGE: JSON.stringify({ url: k.bridge.url, agentToken: k.bridge.agentToken, datasetId: k.bridge.datasetId }), ...(opts.env ?? {}),
  };
  if (opts.failpoint) env['HOLDFAST_FAILPOINT'] = opts.failpoint; else delete env['HOLDFAST_FAILPOINT'];
  if (opts.holdAfterResult) env['CRASH_HOLD'] = '1'; else delete env['CRASH_HOLD'];
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', WORKER], { cwd: CWD, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); if (opts.holdAfterResult && /(^|\n)HOLD\n/.test(stdout)) child.kill('SIGKILL'); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    void opts.killOn?.then(() => child.kill('SIGKILL'));
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const line = (prefix: string) => stdout.split('\n').find(l => l.startsWith(prefix + ' '))?.slice(prefix.length + 1);
      const result = line('RESULT'); const requests = line('REQUESTS');
      resolve({ code, signal, stdout, stderr, mark, ...(result ? { result: JSON.parse(result) as DataOutcome } : {}), ...(requests ? { requests: JSON.parse(requests) as ChatRequest[] } : {}) });
    });
  });
}

/** T-ORPHAN (scripted): no process may still carry the child's MCP mark 5 s after the kill. */
async function survivors(mark: string): Promise<number[]> {
  const deadline = Date.now() + 5000;
  let found: number[] = [];
  do {
    found = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try { if (readFileSync(`/proc/${entry}/environ`, 'latin1').split('\0').includes(`HOLDFAST_LB_MCP_MARK=${mark}`)) found.push(Number(entry)); } catch { /* gone or not ours */ }
    }
    if (!found.length) return [];
    await sleep(100);
  } while (Date.now() < deadline);
  for (const pid of found) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  return found;
}
async function expectKilled(child: Child, point?: string): Promise<void> {
  expect(child.signal, child.stderr).toBe('SIGKILL');
  expect(child.result).toBeUndefined();
  if (point) expect(child.stdout.trim().split('\n').at(-1)).toBe(`FAILPOINT ${point}`);
  expect(await survivors(child.mark)).toEqual([]);
}
function ok(child: Child): DataOutcome {
  expect(child.code, child.stderr).toBe(0);
  return child.result!;
}
const action = async (runId: string, tool: string) => (await sql<{ status: string }>(k.url, 'SELECT status FROM actions WHERE run_id=$1 AND tool=$2 ORDER BY updated_at', [runId, `lakebridge.${tool}`])).map(r => r.status);
async function approvedRun(ttl?: number) {
  if (ttl) k.bridge.faults.ttl = ttl;
  const h = await k.harness();
  const { intent, approvalId } = await k.pausedAndApproved(h);
  return { runId: h.runId, intent, approvalId, input: approvalText(approvalId, intent.planHash) };
}

describe('SIGKILL at every step (K1–K13), scripted Bridge', () => {
  kt('K1 killed after Bridge created the plan, before the intent: recover re-proposes; one duplicate run, one orphan plan', async () => {
    const runId = randomUUID();
    await expectKilled(await worker({ action: 'start', runId, input: TASK, failpoint: 'lb_after_create_rpc' }), 'lb_after_create_rpc');
    expect(k.bridge.plans.size).toBe(1);
    expect(await intents(k.url, runId)).toEqual([]);
    expect(await action(runId, 'create_refresh_plan')).toEqual(['PENDING']);
    const out = ok(await worker({ action: 'recover', runId }));
    expect(out).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    const views = await intents(k.url, runId);
    expect(k.bridge.plans.size).toBe(2);
    expect(k.bridge.count('POST /refresh-plans')).toBe(2);
    expect(views).toHaveLength(1);
    expect([...k.bridge.plans.keys()].filter(id => id !== views[0]!.planId)).toHaveLength(1);
    expect(out.budget.toolCalls).toBe(3);
    return runId;
  });

  kt('K2 killed after the intent commit: the stored plan is returned without a second create; no key reaches the model', async () => {
    const runId = randomUUID();
    await expectKilled(await worker({ action: 'start', runId, input: TASK, failpoint: 'lb_after_intent_commit' }), 'lb_after_intent_commit');
    const [before] = await intents(k.url, runId);
    expect(before).toBeDefined();
    expect((await runRow(k.url, runId))!.status).toBe('RUNNING');
    expect(await action(runId, 'create_refresh_plan')).toEqual(['PENDING']);
    expect(ok(await worker({ action: 'recover', runId }))).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    expect(k.bridge.count('POST /refresh-plans')).toBe(1);
    expect((await intents(k.url, runId)).map(v => v.intentId)).toEqual([before!.intentId]);
    const resumed = await worker({ action: 'resume', runId, input: 'continue' });
    ok(resumed);
    const last = JSON.stringify(resumed.requests!.at(-1));
    expect(last).toContain(before!.planId);
    expect(last).toContain(before!.planHash);
    expect(last).not.toContain(before!.intentId);
    return runId;
  });

  kt('K2b killed at PostTool after create succeeded: rederive lets the stored result through to the ask', async () => {
    const runId = randomUUID();
    await expectKilled(await worker({ action: 'start', runId, input: TASK, failpoint: 'lb_post_tool_create' }), 'lb_post_tool_create');
    expect(await action(runId, 'create_refresh_plan')).toEqual(['SUCCEEDED']);
    expect(await intents(k.url, runId)).toHaveLength(1);
    expect((await events(k.url, runId)).some(e => e.type === 'hook' && (e.payload as { event: string; decision: string }).event === 'PostTool' && (e.payload as { decision: string }).decision === 'ask')).toBe(false);
    const out = ok(await worker({ action: 'recover', runId }));
    expect(out).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    expect(out.approval).toBeUndefined();
    const [view] = await intents(k.url, runId);
    const ask = (await events(k.url, runId)).find(e => e.type === 'hook' && (e.payload as { event: string; decision: string }).event === 'PostTool' && (e.payload as { decision: string }).decision === 'ask');
    expect((ask!.payload as { reason: string }).reason).toContain(view!.planHash);
    expect(k.bridge.count('POST /refresh-plans')).toBe(1);
    return runId;
  });

  kt('K3 killed at the waiting point after the NEEDS_APPROVAL save: recover stays waiting; a real approval id the model was not given asks again with no Bridge traffic', async () => {
    const runId = randomUUID();
    const paused = await worker({ action: 'start', runId, input: TASK, holdAfterResult: true });
    expect(paused.signal, paused.stderr).toBe('SIGKILL');
    expect(paused.result).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    expect(await survivors(paused.mark)).toEqual([]);
    const [intent] = await intents(k.url, runId);
    expect(intent!.approval).toBeUndefined();
    const approval = await k.humanApprove(intent!.planId, intent!.planHash);
    expect(approval.status).toBe(201);
    expect(ok(await worker({ action: 'recover', runId }))).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    const asks = async () => (await events(k.url, runId)).filter(e => e.type === 'hook' && (e.payload as { event: string; decision: string }).event === 'PreTool' && (e.payload as { decision: string }).decision === 'ask').length;
    expect(await asks()).toBe(0);
    const out = ok(await worker({ action: 'resume', runId, input: 'continue', policy: 'leak', env: { CRASH_LEAK: approval.body.approval_id! } }));
    expect(out).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    expect(await asks()).toBe(1);
    expect(k.byKey()).toBe(0);
    expect(k.posts()).toBe(0);
    const views = await intents(k.url, runId);
    expect(views.map(v => v.intentId)).toEqual([intent!.intentId]);
    expect(views[0]!.approval).toBeUndefined();
    return runId;
  });

  kt('K4 killed after the resume commit: the same input again is not duplicated and submits once', async () => {
    const { runId, input } = await approvedRun();
    await expectKilled(await worker({ action: 'resume', runId, input, failpoint: 'lb_after_resume_commit' }), 'lb_after_resume_commit');
    expect((await events(k.url, runId)).filter(e => e.type === EVENT.approval)).toHaveLength(1);
    expect((await runRow(k.url, runId))!.budgetJson.queuedInput).toEqual([input]);
    expect(ok(await worker({ action: 'resume', runId, input })).status).toBe('DONE');
    expect((await events(k.url, runId)).filter(e => e.type === EVENT.approval)).toHaveLength(1);
    expect((await runRow(k.url, runId))!.budgetJson.messages.filter(m => m.role === 'user' && m.content === input)).toHaveLength(1);
    expect(k.posts()).toBe(1);
    return runId;
  });

  kt('K5 killed before the by-key read: recover submits once', async () => {
    const { runId, intent, approvalId, input } = await approvedRun();
    await expectKilled(await worker({ action: 'resume', runId, input, failpoint: 'lb_before_lookup' }), 'lb_before_lookup');
    expect(await action(runId, 'execute_refresh')).toEqual(['PENDING']);
    expect(k.byKey() + k.posts()).toBe(0);
    expect(ok(await worker({ action: 'recover', runId })).status).toBe('DONE');
    expect(k.posts()).toBe(1);
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    return runId;
  });

  kt('K6 killed after the submit record, before the POST: recover submits once', async () => {
    const { runId, intent, approvalId, input } = await approvedRun();
    await expectKilled(await worker({ action: 'resume', runId, input, failpoint: 'lb_before_submit' }), 'lb_before_submit');
    expect(k.byKey()).toBe(1);
    expect((await intents(k.url, runId))[0]!.submits).toBe(1);
    expect(k.posts()).toBe(0);
    expect(ok(await worker({ action: 'recover', runId })).status).toBe('DONE');
    expect(k.posts()).toBe(1);
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    return runId;
  });

  kt('K6 past expiry: the resubmit is Bridge\'s to judge; EXPIRED is a Bridge terminal, not a harness one', async () => {
    const { runId, intent, input } = await approvedRun(3);
    await expectKilled(await worker({ action: 'resume', runId, input, failpoint: 'lb_before_submit' }), 'lb_before_submit');
    await sleep(Math.max(0, Date.parse(intent.expiresAt) - Date.now() + 300));
    expect(ok(await worker({ action: 'recover', runId })).status).toBe('DONE');
    expect((await intents(k.url, runId))[0]!.terminal).toEqual({ code: 'EXPIRED', source: 'bridge' });
    expect(k.bridge.jobs.size).toBe(0);
    return runId;
  });

  kt('K7 killed while Bridge holds the committed reply: recover finds the job by key', async () => {
    const { runId, intent, approvalId, input } = await approvedRun();
    const held = latch();
    k.bridge.faults.holdReply = { route: 'POST /refresh-jobs', committed: held.signalCommitted, released: held.released };
    await expectKilled(await worker({ action: 'resume', runId, input, killOn: held.committed }));
    held.release();
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    expect((await intents(k.url, runId))[0]!.job).toBeUndefined();
    expect(ok(await worker({ action: 'recover', runId })).status).toBe('DONE');
    expect(k.posts()).toBe(1);
    expect((await intents(k.url, runId))[0]!.job).toMatchObject({ via: 'lookup' });
    return runId;
  });

  kt('K8 killed after the submit reply: recover finds the job by key', async () => {
    const { runId, intent, approvalId, input } = await approvedRun();
    await expectKilled(await worker({ action: 'resume', runId, input, failpoint: 'lb_after_submit_reply' }), 'lb_after_submit_reply');
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    expect((await intents(k.url, runId))[0]!.job).toBeUndefined();
    expect(ok(await worker({ action: 'recover', runId })).status).toBe('DONE');
    expect(k.posts()).toBe(1);
    expect((await intents(k.url, runId))[0]!.job).toMatchObject({ via: 'lookup' });
    return runId;
  });

  kt('K8e the same after expiry: the landed job is found, no terminal', async () => {
    const { runId, intent, approvalId, input } = await approvedRun(3);
    await expectKilled(await worker({ action: 'resume', runId, input, failpoint: 'lb_after_submit_reply' }), 'lb_after_submit_reply');
    await sleep(Math.max(0, Date.parse(intent.expiresAt) - Date.now() + 300));
    expect(ok(await worker({ action: 'recover', runId })).status).toBe('DONE');
    const view = (await intents(k.url, runId))[0]!;
    expect(view.terminal).toBeUndefined();
    expect(view.job?.jobId).toBe(k.bridge.jobsFor(intent.planId, approvalId)[0]!.job_id);
    return runId;
  });

  kt('K9 killed after the job commit: recover reads the job by id only', async () => {
    const { runId, input } = await approvedRun();
    await expectKilled(await worker({ action: 'resume', runId, input, failpoint: 'lb_after_job_commit' }), 'lb_after_job_commit');
    expect((await intents(k.url, runId))[0]!.job).toBeDefined();
    expect(await action(runId, 'execute_refresh')).toEqual(['PENDING']);
    const [posts, gets, byId] = [k.posts(), k.byKey(), k.bridge.received['GET /refresh-jobs/:id'] ?? 0];
    expect(ok(await worker({ action: 'recover', runId })).status).toBe('DONE');
    expect([k.posts(), k.byKey(), k.bridge.received['GET /refresh-jobs/:id']]).toEqual([posts, gets, byId + 1]);
    return runId;
  });

  kt('K10 killed after a terminal commit: recover returns the stored terminal, no second POST', async () => {
    const { runId, input } = await approvedRun();
    k.bridge.advance('c1');
    await expectKilled(await worker({ action: 'resume', runId, input, failpoint: 'lb_after_terminal_commit' }), 'lb_after_terminal_commit');
    expect((await intents(k.url, runId))[0]!.terminal).toEqual({ code: 'STALE_PLAN', source: 'bridge' });
    const out = ok(await worker({ action: 'recover', runId }));
    expect(out.status).toBe('DONE');
    expect(out.errorCode).not.toBe('ACTION_UNKNOWN');
    expect(k.posts()).toBe(1);
    return runId;
  });

  kt('K11 killed at PostTool after execute succeeded: no Bridge write on recover', async () => {
    const { runId, input } = await approvedRun();
    await expectKilled(await worker({ action: 'resume', runId, input, failpoint: 'lb_post_tool_execute' }), 'lb_post_tool_execute');
    expect(await action(runId, 'execute_refresh')).toEqual(['SUCCEEDED']);
    const posts = k.posts();
    expect(ok(await worker({ action: 'recover', runId })).status).toBe('DONE');
    expect(k.posts()).toBe(posts);
    return runId;
  });

  kt('K12 killed after superseding the old plan: the create re-run makes one new plan and no orphan', async () => {
    const h = await k.harness();
    await h.s.start(h.runId, TASK);
    await expectKilled(await worker({ action: 'resume', runId: h.runId, input: 'rebuild instead', policy: 'replan', failpoint: 'lb_after_supersede' }), 'lb_after_supersede');
    expect((await intents(k.url, h.runId))[0]!.terminal).toEqual({ code: 'SUPERSEDED', source: 'harness' });
    expect(k.bridge.plans.size).toBe(1);
    expect(ok(await worker({ action: 'recover', runId: h.runId, policy: 'replan' }))).toMatchObject({ status: 'NEEDS_APPROVAL' });
    const views = await intents(k.url, h.runId);
    expect(k.bridge.plans.size).toBe(2);
    expect(views.filter(v => !v.terminal)).toHaveLength(1);
    expect(new Set(views.map(v => v.planId))).toEqual(new Set(k.bridge.plans.keys()));
    return h.runId;
  });

  kt('K13 killed after the finale read: recover records the job once', async () => {
    const { runId, intent, approvalId, input } = await approvedRun();
    k.bridge.faults.replyWindow = { gets: 2 };
    await expectKilled(await worker({ action: 'resume', runId, input, policy: 'operator-noretry', failpoint: 'lb_after_finale_read' }), 'lb_after_finale_read');
    expect((await runRow(k.url, runId))!.status).toBe('DONE');
    expect((await intents(k.url, runId))[0]!.job).toBeUndefined();
    const job = k.bridge.jobsFor(intent.planId, approvalId)[0]!;
    expect(ok(await worker({ action: 'recover', runId, policy: 'operator-noretry' }))).toMatchObject({ status: 'DONE', reconciled: [job.job_id] });
    expect((await events(k.url, runId)).filter(e => e.type === EVENT.job)).toHaveLength(1);
    return runId;
  });
});

describe('new model round and new control process', () => {
  kt('T6 lost reply, SIGKILL at the next model round, restarted control process: exactly one job row', async () => {
    const { runId, intent, approvalId, input } = await approvedRun();
    k.bridge.faults.replyWindow = { gets: 2 };
    await expectKilled(await worker({ action: 'resume', runId, input, policy: 'kill-next-round', failpoint: 'lb_model_round' }), 'lb_model_round');
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    expect((await intents(k.url, runId))[0]!.job).toBeUndefined();
    expect((await runRow(k.url, runId))!.status).toBe('RUNNING');
    const recovered = await worker({ action: 'recover', runId, policy: 'kill-next-round' });
    expect(ok(recovered).status).toBe('DONE');
    const steps = await k.toolSteps(runId, 'execute_refresh');
    expect(steps).toHaveLength(2);
    expect(steps[1]!.seq).not.toBe(steps[0]!.seq);
    const jobs = k.bridge.jobsFor(intent.planId, approvalId);
    expect(jobs).toHaveLength(1);
    expect(k.posts()).toBe(1);
    const view = (await intents(k.url, runId))[0]!;
    expect(view.job?.jobId).toBe(jobs[0]!.job_id);
    expect(view.terminal).toBeUndefined();
    expect(view.unresolved).toBeUndefined();
    expect(JSON.stringify(recovered.requests!.at(-1))).toContain(jobs[0]!.job_id);
    return runId;
  });

  kt('T-RACE a POST validated before expiry and held in Bridge\'s transaction is found by the resubmit after expiry', async () => {
    const { runId, intent, approvalId, input } = await approvedRun(3);
    const held = latch();
    k.bridge.faults.holdInTxn = { committed: held.signalCommitted, released: held.released };
    await expectKilled(await worker({ action: 'resume', runId, input, killOn: held.committed }));
    await sleep(Math.max(0, Date.parse(intent.expiresAt) - Date.now() + 300));
    expect(ok(await worker({ action: 'recover', runId })).status).toBe('DONE');
    const view = (await intents(k.url, runId))[0]!;
    expect(view.terminal).toBeUndefined();
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    expect(view.job?.jobId).toBe(k.bridge.jobsFor(intent.planId, approvalId)[0]!.job_id);
    held.release();
    return runId;
  });

  kt('budget across a restart: twelve reads in total, the thirteenth call is refused', async () => {
    const runId = randomUUID();
    await expectKilled(await worker({ action: 'start', runId, input: TASK, policy: 'reads', failpoint: 'lb_model_round', env: { CRASH_KILL_ROUND: '6' } }), 'lb_model_round');
    expect(k.bridge.count('GET /releases')).toBe(6);
    const out = ok(await worker({ action: 'recover', runId, policy: 'reads' }));
    expect(out).toMatchObject({ status: 'BUDGET_EXCEEDED', errorCode: 'BUDGET_EXCEEDED' });
    expect(k.bridge.count('GET /releases')).toBe(12);
    return runId;
  });
});
