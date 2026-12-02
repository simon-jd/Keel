import { randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { EVENT, foldIntents } from '../idempotency.js';
import type { DataOutcome } from '../session.js';
import { T, isUnknown, type Policy } from './fixtures/scriptedModel.js';
import { REAL, realKit, survivors, type Child } from './realKit.js';
import { evidenceDir, percentile, provenance, renderReadme, writeJson } from './evidence.js';
import { existsSync, readFileSync } from 'node:fs';
import { approvalText, events, intents } from './support.js';

const SCENARIOS_STEP = 'pnpm --filter data exec vitest run --reporter=verbose test/scenarios.real.test.ts';

/** The 12 original failure scenarios of LakeBridge README.md:45 (6 classes × 2) plus the two new ones (× 2), rerun under
 * Holdfast on the real light stack with a scripted model. Each run is written to runs/<class>-<n>.json. */
const r = realKit();
type Record_ = {
  class: string; n: number; consumer: string; run_ids: string[]; expected: string; observed: string; matched: boolean;
  fault: boolean; auto_recovered: boolean | null; manual_review: string | null; recovery_ms: number | null;
  duplicate_side_effects: { extra_jobs_per_plan_approval: number; extra_releases_per_job: number };
  duplicate_runs: { create_refresh_plan: number }; orphan_plans: number; approved_not_submitted: number; reconcile_reads: number;
  tool_calls: number; tool_calls_before_retry?: number; http: Record<string, number>; rows: Record<string, number>; details: Record<string, unknown>; elapsed_ms: number;
};
const records: Record_[] = [];
const firstRefresh = (consumer: string) => `refresh consumer ${consumer} from null to rel_demo_1`;

async function measure(consumer: string, runIds: string[], exclude: string[] = []) {
  const jobs = await r.stack.bridgeSql<{ n: string }>('SELECT count(*) AS n FROM {control}.jobs j JOIN {control}.plans p USING(plan_id) WHERE p.consumer_id=$1 GROUP BY j.plan_id, j.approval_id', [consumer]);
  const releases = await r.stack.bridgeSql<{ n: string }>('SELECT count(*) AS n FROM {control}.consumer_releases WHERE consumer_id=$1 GROUP BY job_id', [consumer]);
  const plans = (await r.stack.bridgeSql<{ plan_id: string }>("SELECT p.plan_id FROM {control}.plans p WHERE p.consumer_id=$1 AND NOT EXISTS (SELECT 1 FROM {control}.jobs j WHERE j.plan_id=p.plan_id AND j.idempotency_key LIKE 'fixture\\_%')", [consumer])).map(x => x.plan_id).filter(id => !exclude.includes(id));
  const approvals = await r.stack.bridgeSql<{ n: string }>('SELECT count(*) AS n FROM {control}.approvals a JOIN {control}.plans p USING(plan_id) WHERE p.consumer_id=$1', [consumer]);
  const all = (await Promise.all(runIds.map(id => events(r.url, id)))).flat();
  const views = (await Promise.all(runIds.map(id => intents(r.url, id)))).flat();
  const intentPlans = new Set(views.map(v => v.planId));
  return {
    duplicate_side_effects: { extra_jobs_per_plan_approval: jobs.reduce((s, x) => s + Number(x.n) - 1, 0), extra_releases_per_job: releases.reduce((s, x) => s + Number(x.n) - 1, 0) },
    orphan_plans: plans.filter(id => !intentPlans.has(id)).length,
    duplicate_runs: { create_refresh_plan: Math.max(0, (r.proxy.forwarded['POST /refresh-plans'] ?? 0) - views.length) },
    approved_not_submitted: all.filter(e => e.type === EVENT.unsubmitted).length,
    reconcile_reads: all.filter(e => e.type === EVENT.unresolved || (e.type === EVENT.job && (e.payload as { via: string }).via === 'reconcile')).length,
    rows: { holdfast_plans: plans.length, intents: views.length, jobs: jobs.reduce((s, x) => s + Number(x.n), 0), releases: releases.reduce((s, x) => s + Number(x.n), 0), approvals: Number(approvals[0]?.n ?? 0) },
    views,
  };
}
async function record(cls: string, n: number, consumer: string, runIds: string[], o: { expected: string; observed: string; matched: boolean; fault: boolean; outcome?: DataOutcome | undefined; recovery_ms?: number | null | undefined; details?: Record<string, unknown>; started: number; tool_calls_before_retry?: number; exclude?: string[] }) {
  const m = await measure(consumer, runIds, o.exclude);
  const manual = o.outcome?.errorCode === 'ACTION_UNKNOWN' ? 'ACTION_UNKNOWN' : o.outcome?.reason === 'SUBMISSION_UNRESOLVED' ? 'SUBMISSION_UNRESOLVED' : null;
  const rec: Record_ = {
    class: cls, n, consumer: consumer.replace(/_.*$/, '_<rand>'), run_ids: runIds, expected: o.expected, observed: o.observed, matched: o.matched,
    fault: o.fault, auto_recovered: o.fault ? o.matched && !manual : null, manual_review: manual, recovery_ms: o.recovery_ms ?? null,
    duplicate_side_effects: m.duplicate_side_effects, duplicate_runs: m.duplicate_runs, orphan_plans: m.orphan_plans, approved_not_submitted: m.approved_not_submitted, reconcile_reads: m.reconcile_reads,
    tool_calls: o.outcome?.budget.toolCalls ?? 0, ...(o.tool_calls_before_retry !== undefined ? { tool_calls_before_retry: o.tool_calls_before_retry } : {}),
    http: { ...r.proxy.forwarded }, rows: m.rows, details: o.details ?? {}, elapsed_ms: Date.now() - o.started,
  };
  records.push(rec);
  writeJson(join(evidenceDir(), 'runs', `${cls}-${n}.json`), { ...rec, provenance: provenance({ step: SCENARIOS_STEP }) });
  expect(rec.duplicate_side_effects).toEqual({ extra_jobs_per_plan_approval: 0, extra_releases_per_job: 0 });
  expect(rec.matched, `${cls}-${n}: ${o.observed}`).toBe(true);
}
function killed(child: Child, point: string) {
  expect(child.signal, child.stderr).toBe('SIGKILL');
  expect(child.stdout.trim().split('\n').at(-1)).toBe(`FAILPOINT ${point}`);
}

describe.skipIf(!REAL)('12 original failure scenarios + 2 new ones, real light stack', () => {
  it.each([1, 2])('restart after plan #%i: the same plan survives the restart', async n => {
    const started = Date.now(); r.proxy.reset();
    const consumer = await r.consumer();
    const runId = randomUUID();
    if (n === 1) killed(await r.worker({ action: 'start', runId, input: firstRefresh(consumer), policy: 'real', failpoint: 'lb_after_intent_commit' }), 'lb_after_intent_commit');
    else expect((await r.worker({ action: 'start', runId, input: firstRefresh(consumer), policy: 'real' })).result?.status).toBe('NEEDS_APPROVAL');
    const before = (await intents(r.url, runId))[0]!;
    const t0 = Date.now();
    const recovered = await r.worker({ action: 'recover', runId, policy: 'real' });
    const recovery = Date.now() - t0;
    const after = (await intents(r.url, runId))[0]!;
    const plans = (await r.stack.bridgeSql<{ n: string }>('SELECT count(*) AS n FROM {control}.plans WHERE consumer_id=$1', [consumer]))[0]!.n;
    const same = before.planId === after.planId && before.planHash === after.planHash && Number(plans) === 1 && recovered.result?.status === 'NEEDS_APPROVAL';
    await record('restart-after-plan', n, consumer, [runId], { expected: 'same plan_id and plan_hash after the restart; one Bridge plan', observed: `plan equal=${before.planId === after.planId && before.planHash === after.planHash}, bridge plans=${plans}, status=${recovered.result?.status}`, matched: same, fault: true, outcome: recovered.result, recovery_ms: recovery, started, details: { kill: n === 1 ? 'SIGKILL at lb_after_intent_commit' : 'control process exited at the waiting point' } });
  });

  it.each([1, 2])('approval expiry #%i: an approval past its plan expiry never reaches Bridge', async n => {
    const started = Date.now(); r.proxy.reset();
    const consumer = await r.consumer();
    r.proxy.faults.ttl = 3;
    try {
      const h = await r.harness(r.policy());
      const { intent, approvalId } = await r.pausedAndApproved(h, firstRefresh(consumer));
      await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(intent.expiresAt) - Date.now() + 400)));
      const out = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
      const view = (await intents(r.url, h.runId))[0]!;
      const posts = r.proxy.count('POST /refresh-jobs');
      const jobs = await r.jobRows(intent.planId, approvalId);
      await record('approval-expiry', n, consumer, [h.runId], { expected: 'submission rejected: terminal EXPIRED, no POST /refresh-jobs, no job', observed: `terminal=${view.terminal?.code}/${view.terminal?.source}, posts=${posts}, jobs=${jobs}`, matched: view.terminal?.code === 'EXPIRED' && posts === 0 && jobs === 0, fault: false, outcome: out, started });
    } finally { delete r.proxy.faults.ttl; }
  });

  it.each([1, 2])('agent self-approval #%i: Bridge refuses the agent token; a made-up approval id pauses the run', async n => {
    const started = Date.now(); r.proxy.reset();
    const consumer = await r.consumer();
    const madeUp = 'approval_' + randomBytes(16).toString('hex');
    const policy: Policy = view => (view.lastUser === 'continue' ? { calls: [{ name: T('execute_refresh'), args: { request: { plan_id: ((view.results.find(x => x.name === T('create_refresh_plan'))!.result!['data']) as { plan_id: string }).plan_id, approval_id: madeUp } } }] } : r.policy()(view));
    const h = await r.harness(policy);
    await h.s.start(h.runId, firstRefresh(consumer));
    const [intent] = await intents(r.url, h.runId);
    const self = await r.stack.agent('POST', `/refresh-plans/${intent!.planId}/approvals`, { plan_hash: intent!.planHash, decision: 'approved' });
    const out = await h.s.resume(h.runId, 'continue');
    const traffic = r.proxy.count('POST /refresh-jobs') + (r.proxy.received['GET /refresh-jobs/by-key'] ?? 0);
    const m = await measure(consumer, [h.runId]);
    await record('agent-self-approval', n, consumer, [h.runId], { expected: 'HTTP 403 for the agent token, no approval row, no execute traffic', observed: `http=${self.status}, approvals=${m.rows.approvals}, execute traffic=${traffic}, status=${out.status}/${out.errorCode}`, matched: self.status === 403 && m.rows.approvals === 0 && traffic === 0 && out.errorCode === 'APPROVAL_REQUIRED', fault: false, outcome: out, started });
  });

  it.each([1, 2])('plan replacement after approval #%i: STALE_PLAN is surfaced and the stored terminal is returned again', async n => {
    const started = Date.now(); r.proxy.reset();
    const consumer = await r.consumer();
    const policy: Policy = view => {
      const executes = view.results.filter(x => x.name === T('execute_refresh'));
      if (executes.length === 1 && executes[0]!.result?.['ok'] === false && !isUnknown(executes[0])) return { calls: [{ name: T('execute_refresh'), args: executes[0]!.args }] };
      return r.policy()(view);
    };
    const h = await r.harness(policy);
    const { intent, approvalId } = await r.pausedAndApproved(h, firstRefresh(consumer));
    const comparison = String((intent.plan as Record<string, unknown>)['comparison_id']);
    const p2 = await r.stack.agent('POST', '/refresh-plans', { comparison_id: comparison, consumer_id: consumer, rebuild: false });
    const a2 = await r.stack.human('POST', `/refresh-plans/${String(p2.body['plan_id'])}/approvals`, { plan_hash: p2.body['plan_hash'], decision: 'approved' });
    const j2 = await r.stack.agent('POST', '/refresh-jobs', { plan_id: p2.body['plan_id'], approval_id: a2.body['approval_id'], idempotency_key: `fixture_${randomBytes(8).toString('hex')}` });
    expect(await r.stack.waitJob(String(j2.body['job_id']))).toBe('SUCCEEDED');
    const out = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    const view = (await intents(r.url, h.runId))[0]!;
    const results = h.model.requests.at(-1)!.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content) as { error?: { code: string } }).slice(-2).map(x => x.error?.code);
    const posts = r.proxy.count('POST /refresh-jobs');
    const jobs = await r.jobRows(intent.planId, approvalId);
    await record('plan-replacement', n, consumer, [h.runId], { expected: 'submission rejected: STALE_PLAN surfaced, the second execute returns the stored terminal, one POST, no job for P1', observed: `terminal=${view.terminal?.code}, model saw ${results.join(',')}, posts=${posts}, jobs(P1)=${jobs}`, matched: view.terminal?.code === 'STALE_PLAN' && results.join() === 'STALE_PLAN,STALE_PLAN' && posts === 1 && jobs === 0, fault: false, outcome: out, started, exclude: [String(p2.body['plan_id'])] });
  });

  it.each([1, 2])('lost submit reply #%i: the retry in a new round finds the same job', async n => {
    const started = Date.now(); r.proxy.reset();
    const consumer = await r.consumer();
    const h = await r.harness(r.policy());
    const { intent, approvalId } = await r.pausedAndApproved(h, firstRefresh(consumer));
    r.proxy.faults.replyWindow = { gets: 2 };
    const t0 = Date.now();
    const out = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    const recovery = Date.now() - t0;
    const jobs = await r.jobRows(intent.planId, approvalId);
    const executes = (await k6steps(h.runId)).length;
    await record('lost-submit-reply', n, consumer, [h.runId], { expected: 'one job for the plan and approval; one extra tool call for the retry', observed: `jobs=${jobs}, execute calls=${executes}, tool calls ${out.budget.toolCalls - 1} -> ${out.budget.toolCalls}`, matched: jobs === 1 && executes === 2 && out.status === 'DONE', fault: true, outcome: out, recovery_ms: recovery, started, tool_calls_before_retry: out.budget.toolCalls - 1 });
  });

  it.each([1, 2])('budget exhaustion #%i: twelve reads across a restart, the thirteenth call is refused', async n => {
    const started = Date.now(); r.proxy.reset();
    const consumer = await r.consumer();
    const runId = randomUUID();
    killed(await r.worker({ action: 'start', runId, input: firstRefresh(consumer), policy: 'reads', failpoint: 'lb_model_round', env: { CRASH_KILL_ROUND: '6' } }), 'lb_model_round');
    const t0 = Date.now();
    const out = await r.worker({ action: 'recover', runId, policy: 'reads' });
    const recovery = Date.now() - t0;
    const reads = r.proxy.count('GET /releases');
    await record('budget-exhaustion', n, consumer, [runId], { expected: 'new tool calls stop at the 12-call budget', observed: `status=${out.result?.status}, Bridge reads=${reads}`, matched: out.result?.status === 'BUDGET_EXCEEDED' && reads === 12, fault: true, outcome: out.result, recovery_ms: recovery, started, details: { kill: 'SIGKILL at the 7th model round (after 6 reads)' } });
  });

  it.each([1, 2])('new: new model round + new control process #%i: one job row', async n => {
    const started = Date.now(); r.proxy.reset();
    const consumer = await r.consumer();
    const h = await r.harness(r.policy());
    const { intent, approvalId } = await r.pausedAndApproved(h, firstRefresh(consumer));
    r.proxy.faults.replyWindow = { gets: 2 };
    const k = await r.worker({ action: 'resume', runId: h.runId, input: approvalText(approvalId, intent.planHash), policy: 'kill-next-round', failpoint: 'lb_model_round' });
    killed(k, 'lb_model_round');
    expect(await survivors(k.mark)).toEqual([]);
    const t0 = Date.now();
    const out = await r.worker({ action: 'recover', runId: h.runId, policy: 'kill-next-round' });
    const recovery = Date.now() - t0;
    const jobs = await r.jobRows(intent.planId, approvalId);
    await record('new-round-new-process', n, consumer, [h.runId], { expected: 'exactly one jobs row for the plan and approval', observed: `jobs=${jobs}, status=${out.result?.status}`, matched: jobs === 1 && out.result?.status === 'DONE', fault: true, outcome: out.result, recovery_ms: recovery, started });
  });

  it.each([1, 2])('new: user\'s second refresh with identical parameters #%i: two keys, two jobs', async n => {
    const started = Date.now(); r.proxy.reset();
    const consumer = await r.consumer();
    await r.stack.refreshTo(consumer, null, 'rel_demo_1');
    await r.stack.refreshTo(consumer, 'rel_demo_1', 'rel_demo_2');
    r.proxy.reset();
    const h = await r.harness(r.rebuildTwice(consumer));
    await h.s.start(h.runId, `rebuild consumer ${consumer} at rel_demo_2`);
    const [i1] = await intents(r.url, h.runId);
    const a1 = await r.approve(i1!.planId, i1!.planHash);
    await h.s.resume(h.runId, approvalText(a1, i1!.planHash));
    const i2 = (await intents(r.url, h.runId))[1]!;
    const a2 = await r.approve(i2.planId, i2.planHash);
    const out = await h.s.resume(h.runId, approvalText(a2, i2.planHash));
    const keys = new Set(foldIntents(await events(r.url, h.runId)).map(v => v.intentId)).size;
    const j1 = await r.jobRows(i1!.planId, a1); const j2 = await r.jobRows(i2.planId, a2);
    await record('second-refresh', n, consumer, [h.runId], { expected: 'two intent keys, two jobs, one row per plan and approval', observed: `keys=${keys}, jobs=${j1}+${j2}, tool calls=${out.budget.toolCalls}`, matched: keys === 2 && j1 === 1 && j2 === 1 && out.status === 'DONE', fault: false, outcome: out, started });
  });

  afterAll(() => {
    if (!REAL || !records.length) return;
    const classes = [...new Set(records.map(x => x.class))];
    const four = (rs: Record_[]) => {
      const faulted = rs.filter(x => x.fault);
      const recovery = rs.map(x => x.recovery_ms).filter((v): v is number => v !== null);
      return {
        duplicate_side_effects: rs.reduce((s, x) => s + x.duplicate_side_effects.extra_jobs_per_plan_approval + x.duplicate_side_effects.extra_releases_per_job, 0),
        auto_recovered: `${faulted.filter(x => x.auto_recovered).length}/${faulted.length}`,
        manual_review: { ACTION_UNKNOWN: rs.filter(x => x.manual_review === 'ACTION_UNKNOWN').length, SUBMISSION_UNRESOLVED: rs.filter(x => x.manual_review === 'SUBMISSION_UNRESOLVED').length },
        recovery_ms: { p50: percentile(recovery, 50), p95: percentile(recovery, 95), n: recovery.length },
        duplicate_runs: { create_refresh_plan: rs.reduce((s, x) => s + x.duplicate_runs.create_refresh_plan, 0) },
        orphan_plans: rs.reduce((s, x) => s + x.orphan_plans, 0), approved_not_submitted: rs.reduce((s, x) => s + x.approved_not_submitted, 0), reconcile_reads: rs.reduce((s, x) => s + x.reconcile_reads, 0),
        runs: rs.length, matched: rs.filter(x => x.matched).length,
      };
    };
    const summary = { generated_by: 'workloads/data/test/scenarios.real.test.ts', provenance: provenance({ step: SCENARIOS_STEP }), overall: four(records), classes: Object.fromEntries(classes.map(c => [c, four(records.filter(x => x.class === c))])), runs: records.map(x => ({ class: x.class, n: x.n, matched: x.matched, observed: x.observed })) };
    writeFileSync(join(evidenceDir(), 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    const fidelityPath = join(evidenceDir(), 'fidelity.json');
    const fidelity = existsSync(fidelityPath) ? JSON.parse(readFileSync(fidelityPath, 'utf8')) as { cases: number; differences: number } : undefined;
    writeFileSync(join(evidenceDir(), 'README.md'), renderReadme(summary, fidelity));
  });
});

async function k6steps(runId: string) {
  const { sql } = await import('./support.js');
  return sql<{ seq: number }>(r.url, "SELECT seq FROM steps WHERE run_id=$1 AND kind='tool' AND payload_json->>'name'=$2", [runId, T('execute_refresh')]);
}
