// The lost-reply incident of spec-b task B4.1, end to end on the real light stack:
// the on-call human approves a refresh, Bridge commits the job, the reply never comes back (hold_proxy.py withholds it),
// the Holdfast control process and its stdio MCP child are SIGKILLed, a new control process recovers the session, and
// `explain --session-id` answers "did the refresh run, is anything left to do". Used by bench/incidents/lost-reply/run.sh
// (through main.ts) and by test/incident.real.test.ts.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgresStore } from 'runtime/store';
import type { TimelineEntry } from 'executor/explain';
import { EVENT, RECOVER_EVENT, foldIntents } from '../idempotency.js';
import type { DataOutcome } from '../session.js';
import type { Stack } from '../stack.js';
import { TENANT, approvalText, events, runRow } from '../test/support.js';
import { explainSession, type ExplainCliResult } from './explainCli.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DATA = fileURLToPath(new URL('../', import.meta.url));
export const HOLD_PROXY = join(ROOT, 'bench/incidents/lost-reply/hold_proxy.py');
/** The Holdfast control process: one DataSession entry (start, resume or recover) with the real ops MCP server as its stdio child. */
const CONTROL = join(DATA, 'test/crashWorker.ts');
/** The incident timeline explain must print, in this order (spec-b B4.1: intent, approval, submit, reply lost, restart,
 * the original job found by key, final state), plus Bridge's own answer from the by-key lookup. */
export const REQUIRED_TIMELINE = ['intent_generated', 'waiting_approval', 'approval_recorded', 'submit_sent', 'reply_lost', 'control_restarted', 'job_found_by_key', 'run_finished', 'job_by_key'] as const;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const iso = (ms: number) => new Date(ms).toISOString();

export type ProxyEvent = { seq: number; at: string; event: string; route?: string; status?: number; job_id?: string | null; job_state?: string | null; reason?: string };
type HoldProxy = { url: string; events(): ProxyEvent[]; stop(): Promise<void> };

/** hold_proxy.py in front of Bridge; resolves once it prints LISTENING. */
export async function startHoldProxy(o: { target: string; eventsFile: string; python: string }): Promise<HoldProxy> {
  const proc = spawn(o.python, ['-I', '-B', HOLD_PROXY, '--target', o.target, '--events', o.eventsFile], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1' } });
  const exited = new Promise<void>(resolve => proc.once('close', () => resolve()));
  async function stop() {
    proc.kill('SIGTERM');
    const timer = setTimeout(() => proc.kill('SIGKILL'), 10_000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('hold_proxy did not start')), 30_000);
      let out = '';
      proc.stdout.on('data', (d: Buffer) => { out += d.toString(); const m = out.match(/LISTENING (\d+)/); if (m) { clearTimeout(timer); resolve(Number(m[1])); } });
      proc.once('error', (e: NodeJS.ErrnoException) => { clearTimeout(timer); reject(new Error('hold_proxy could not start: ' + e.code)); });
      proc.once('close', code => { clearTimeout(timer); reject(new Error('hold_proxy exited ' + code)); });
    });
  } catch (error) {
    await stop();
    throw error;
  }
  const read = (): ProxyEvent[] => existsSync(o.eventsFile) ? readFileSync(o.eventsFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as ProxyEvent) : [];
  return {
    url: `http://127.0.0.1:${port}`,
    events: read,
    stop,
  };
}

type Control = { pid: number; mark: string; done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; result?: DataOutcome }> };
function control(o: { db: string; runId: string; action: 'start' | 'resume' | 'recover'; input?: string; bridge: { url: string; agentToken: string; datasetId: string }; lakebridgeRoot: string }): Control {
  const mark = randomUUID();
  const env: NodeJS.ProcessEnv = {
    ...process.env, CRASH_DB: o.db, CRASH_RUN: o.runId, CRASH_ACTION: o.action, CRASH_INPUT: o.input ?? '', CRASH_POLICY: 'real', CRASH_MARK: mark,
    CRASH_SERVER: 'real', LAKEBRIDGE_ROOT: o.lakebridgeRoot, CRASH_BRIDGE: JSON.stringify(o.bridge),
  };
  delete env['HOLDFAST_FAILPOINT']; delete env['CRASH_HOLD'];
  const proc = spawn(process.execPath, ['--import', 'tsx', CONTROL], { cwd: DATA, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const done = new Promise<Awaited<Control['done']>>(resolve => {
    let stdout = ''; let stderr = '';
    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    const timer = setTimeout(() => proc.kill('SIGKILL'), 300_000);
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      const line = stdout.split('\n').find(l => l.startsWith('RESULT '));
      resolve({ code, signal, stdout, stderr, ...(line ? { result: JSON.parse(line.slice(7)) as DataOutcome } : {}) });
    });
  });
  return { pid: proc.pid!, mark, done };
}

/** Pids of live processes whose environment carries the MCP child's mark. */
function marked(mark: string): number[] {
  const found: number[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try { if (readFileSync(`/proc/${entry}/environ`, 'latin1').split('\0').includes(`HOLDFAST_LB_MCP_MARK=${mark}`)) found.push(Number(entry)); } catch { /* gone */ }
  }
  return found;
}
async function survivors(mark: string, ms = 5000): Promise<number[]> {
  const deadline = Date.now() + ms;
  let found = marked(mark);
  while (found.length && Date.now() < deadline) { await sleep(100); found = marked(mark); }
  for (const pid of found) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  return found;
}

/** Event names of the timeline, without the mcp plane (tool calls), and the required names missing or out of order. */
export function timelineCheck(timeline: TimelineEntry[]): { names: string[]; missing: string[] } {
  const names = timeline.filter(e => e.plane !== 'mcp').map(e => e.event);
  const missing: string[] = [];
  let at = -1;
  for (const name of REQUIRED_TIMELINE) {
    const next = names.indexOf(name, at + 1);
    if (next < 0) missing.push(name); else at = next;
  }
  return { names, missing };
}

export type IncidentRun = {
  n: number; completed: boolean; error?: string;
  ids: { run_id: string; consumer: string; plan_id?: string; approval_id?: string; intent_id?: string; job_id?: string; consumer_release_id?: string | null };
  steps: Record<string, unknown> & { final?: { job_state: string; job_row_state?: string; consumer_release_matches: boolean } };
  counts: {
    jobs_for_plan_approval?: number; jobs_for_intent?: number; releases_for_job?: number; releases_for_consumer?: number; consumer_generation?: number;
    proxy_routes: Record<string, number>; proxy_held: number; refresh_job_posts_reaching_bridge?: number; restart_records?: number;
  };
  explain_before_restart?: { exit_code: number | null; body: unknown };
  explain?: { exit_code: number | null; outcome?: string; reason?: string; missing: string[]; bridge?: Record<string, unknown> };
  explain_output?: unknown;
  recovery_ms: number | null; recovery_from_kill_ms: number | null; recover_wall_ms: number | null;
  auto_recovered: boolean; manual_review: string | null;
  duplicate_side_effects: { extra_jobs_per_plan_approval: number | null; extra_releases_per_job: number | null };
};

/** One incident on a fresh consumer and run. Every step is recorded; a failed step ends the run with completed=false and
 * the run stays in the denominator. */
export async function runIncident(o: { stack: Stack; db: string; n: number; workDir: string; python: string; log?: (line: string) => void; onStart?: (run: IncidentRun) => void }): Promise<IncidentRun> {
  const log = o.log ?? (() => {});
  const { stack } = o;
  const runId = randomUUID();
  const consumer = `inc${o.n}_${randomUUID().slice(0, 8)}`;
  const run: IncidentRun = {
    n: o.n, completed: false, ids: { run_id: runId, consumer: consumer.replace(/_.*$/, '_<rand>') }, steps: {},
    counts: { proxy_routes: {}, proxy_held: 0 }, recovery_ms: null, recovery_from_kill_ms: null, recover_wall_ms: null, auto_recovered: false, manual_review: null,
    duplicate_side_effects: { extra_jobs_per_plan_approval: null, extra_releases_per_job: null },
  };
  const step = (name: string, value: unknown) => { run.steps[name] = value; log(`[incident ${o.n}] ${name} ${JSON.stringify(value)}`); };
  o.onStart?.(run);
  let proxy: HoldProxy | undefined;
  /** The resumed control process from its spawn until the incident has killed it on purpose. A failed step in between leaves
   * it set, and finally SIGKILLs it (unless it already exited) and any MCP child carrying its mark. */
  let live: { control: Control; exited: boolean } | undefined;
  try {
    proxy = await startHoldProxy({ target: stack.url, eventsFile: join(o.workDir, `proxy-${o.n}.jsonl`), python: o.python });
    const bridge = { url: proxy.url, agentToken: stack.agentToken, datasetId: stack.datasetId };
    const entry = (action: 'start' | 'resume' | 'recover', input?: string) => control({ db: o.db, runId, action, ...(input !== undefined ? { input } : {}), bridge, lakebridgeRoot: stack.config.root });
    await stack.register(consumer);
    // 1. The data agent proposes the refresh and stops for a human (WAITING_APPROVAL with plan_id and plan_hash).
    const first = await (entry('start', `refresh consumer ${consumer} from null to rel_demo_1`)).done;
    step('paused', { status: first.result?.status, errorCode: first.result?.errorCode });
    if (first.result?.status !== 'NEEDS_APPROVAL') throw new Error(`start did not pause: ${first.result?.status ?? first.stderr.slice(-300)}`);
    const intent = foldIntents(await events(o.db, runId))[0];
    if (!intent) throw new Error('no intent recorded');
    run.ids.plan_id = intent.planId; run.ids.intent_id = intent.intentId;
    // 2. The on-call human approves the plan in Bridge with their own token.
    const approval = await stack.human('POST', `/refresh-plans/${intent.planId}/approvals`, { plan_hash: intent.planHash, decision: 'approved' });
    if (approval.status !== 201) throw new Error(`approval refused: ${approval.status}`);
    const approvalId = String(approval.body['approval_id']);
    run.ids.approval_id = approvalId;
    step('approved', { at: new Date().toISOString(), http: approval.status });
    // 3. The resume runs execute_refresh; Bridge commits the job and hold_proxy withholds the reply.
    const resumed = entry('resume', approvalText(approvalId, intent.planHash));
    live = { control: resumed, exited: false };
    const watched = live;
    let exitedEarly: Awaited<Control['done']> | undefined;
    void resumed.done.then(r => { exitedEarly = r; watched.exited = true; });
    let held: ProxyEvent | undefined;
    for (let i = 0; i < 2400 && !held && !exitedEarly; i++) { held = proxy.events().find(e => e.event === 'held'); if (!held) await sleep(50); }
    if (!held) throw new Error(`no reply was held (control process ${exitedEarly ? `exited ${exitedEarly.code}/${exitedEarly.signal}` : 'still running'})`);
    const jobsAtHold = await stack.bridgeSql<{ job_id: string; state: string; idempotency_key: string }>('SELECT job_id,state,idempotency_key FROM {control}.jobs WHERE plan_id=$1 AND approval_id=$2', [intent.planId, approvalId]);
    run.duplicate_side_effects.extra_jobs_per_plan_approval = Math.max(0, jobsAtHold.length - 1);
    step('reply_held', { at: held.at, route: held.route, status: held.status, job_state: held.job_state, jobs_in_bridge: jobsAtHold.length, job_bound_to_intent: jobsAtHold.length === 1 && jobsAtHold[0]!.idempotency_key === intent.intentId && jobsAtHold[0]!.job_id === held.job_id });
    if (jobsAtHold.length !== 1 || jobsAtHold[0]!.job_id !== held.job_id || jobsAtHold[0]!.idempotency_key !== intent.intentId) throw new Error('the held reply does not match one committed job');
    run.ids.job_id = jobsAtHold[0]!.job_id;
    // 4. SIGKILL the Holdfast control process and its stdio MCP child.
    const mcp = marked(resumed.mark);
    const killedAt = Date.now();
    try { process.kill(resumed.pid, 'SIGKILL'); } catch { /* already gone */ }
    for (const pid of mcp) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    const killed = await resumed.done;
    live = undefined;
    const left = await survivors(resumed.mark);
    step('killed', { at: iso(killedAt), holdfast_signal: killed.signal, holdfast_result_printed: killed.result !== undefined, mcp_children_killed: mcp.length, survivors: left.length });
    if (killed.signal !== 'SIGKILL' || killed.result !== undefined || left.length) throw new Error('the control process was not killed mid-submit');
    let discarded: ProxyEvent | undefined;
    for (let i = 0; i < 100 && !discarded; i++) { discarded = proxy.events().find(e => e.event === 'discarded'); if (!discarded) await sleep(100); }
    const row = await runRow(o.db, runId);
    const between = foldIntents(await events(o.db, runId))[0]!;
    step('after_kill', { reply_discarded: discarded?.reason ?? null, run_status: row?.status, submits: between.submits, job_recorded: !!between.job });
    // Only the proxy witnessed what happened to the reply. A later by-key lookup proves delivery of the request alone.
    if (held.route !== 'POST /refresh-jobs' || held.status !== 202 || discarded?.reason !== 'client_gone' || discarded.seq <= held.seq ||
        between.intentId !== intent.intentId || between.submits !== 1 || between.job) throw new Error('missing proxy discard for the outstanding submit');
    const recorded = await new PostgresStore(o.db).withRun(runId, session =>
      session.appendEvent('lakebridge_proxy_discard', { intentId: intent.intentId, attempt: between.submits, jobId: held.job_id, reason: discarded.reason }));
    if (recorded === undefined) throw new Error('could not record the observed proxy discard before restart');
    // 5. Before the restart, explain refuses to settle the session (the submit has no recorded outcome).
    const before = await explainSession({ databaseUrl: o.db, tenant: TENANT, runId, bridge: { url: stack.url, token: stack.agentToken } });
    run.explain_before_restart = { exit_code: before.exitCode, body: before.json };
    step('explain_before_restart', { exit_code: before.exitCode, code: (before.json as { code?: string } | null)?.code });
    // 6. A new control process recovers the session: by-key lookup, the original job, no second submit.
    const t0 = Date.now();
    const recovered = await (entry('recover')).done;
    run.recover_wall_ms = Date.now() - t0;
    step('recovered', { spawned_at: iso(t0), status: recovered.result?.status, errorCode: recovered.result?.errorCode, reason: recovered.result?.reason, tool_calls: recovered.result?.budget?.toolCalls, exit: recovered.code });
    if (recovered.result?.errorCode === 'ACTION_UNKNOWN') run.manual_review = 'ACTION_UNKNOWN';
    else if (recovered.result?.reason === 'SUBMISSION_UNRESOLVED') run.manual_review = 'SUBMISSION_UNRESOLVED';
    if (recovered.code !== 0) throw new Error(`recover failed: ${recovered.stderr.slice(-300)}`);
    const finalState = await stack.waitJob(run.ids.job_id);
    // 7. explain --session-id, through the read endpoint, with Bridge's by-key lookup.
    const after: ExplainCliResult = await explainSession({ databaseUrl: o.db, tenant: TENANT, runId, bridge: { url: stack.url, token: stack.agentToken } });
    const out = after.json as { timeline?: TimelineEntry[]; outcome?: string; reason?: string } | null;
    const timeline = out?.timeline ?? [];
    const check = timelineCheck(timeline);
    const bridgeEntry = timeline.find(e => e.event === 'job_by_key')?.detail as Record<string, unknown> | undefined;
    run.explain = { exit_code: after.exitCode, ...(out?.outcome ? { outcome: out.outcome } : {}), ...(out?.reason ? { reason: out.reason } : {}), missing: check.missing, ...(bridgeEntry ? { bridge: bridgeEntry } : {}) };
    run.explain_output = after.json;
    if (out?.outcome === 'manual') run.manual_review = out.reason ?? 'manual';
    const found = timeline.find(e => e.event === 'job_found_by_key');
    run.recovery_ms = found ? Date.parse(found.at) - t0 : null;
    run.recovery_from_kill_ms = found ? Date.parse(found.at) - killedAt : null;
    // 8. Bridge's rows: exactly one job for this plan and approval, one consumer release for it.
    const n = async (text: string, values: unknown[]) => Number((await stack.bridgeSql<{ n: string }>(text, values))[0]!.n);
    const jobs = await n('SELECT count(*) AS n FROM {control}.jobs WHERE plan_id=$1 AND approval_id=$2', [intent.planId, approvalId]);
    run.counts.jobs_for_plan_approval = jobs;
    run.duplicate_side_effects.extra_jobs_per_plan_approval = Math.max(jobs - 1, run.duplicate_side_effects.extra_jobs_per_plan_approval);
    const byKey = await n('SELECT count(*) AS n FROM {control}.jobs WHERE idempotency_key=$1', [intent.intentId]);
    run.counts.jobs_for_intent = byKey;
    const releasesForJob = await n('SELECT count(*) AS n FROM {control}.consumer_releases WHERE job_id=$1', [run.ids.job_id]);
    run.counts.releases_for_job = releasesForJob;
    run.duplicate_side_effects.extra_releases_per_job = Math.max(0, releasesForJob - 1);
    const releasesForConsumer = await n('SELECT count(*) AS n FROM {control}.consumer_releases WHERE consumer_id=$1', [consumer]);
    run.counts.releases_for_consumer = releasesForConsumer;
    const consumerRow = (await stack.bridgeSql<{ generation: string; consumer_release_id: string | null }>('SELECT generation,consumer_release_id FROM {control}.consumers WHERE consumer_id=$1', [consumer]))[0];
    const jobRow = (await stack.bridgeSql<{ state: string; output_consumer_release: string | null }>('SELECT state,output_consumer_release FROM {control}.jobs WHERE job_id=$1', [run.ids.job_id]))[0];
    run.ids.consumer_release_id = jobRow?.output_consumer_release ?? null;
    const proxyEvents = proxy.events();
    for (const e of proxyEvents) if (e.event === 'forwarded' || e.event === 'held') run.counts.proxy_routes[e.route!] = (run.counts.proxy_routes[e.route!] ?? 0) + 1;
    const view = foldIntents(await events(o.db, runId))[0]!;
    run.counts = {
      ...run.counts,
      consumer_generation: Number(consumerRow?.generation ?? -1), proxy_held: proxyEvents.filter(e => e.event === 'held').length,
      refresh_job_posts_reaching_bridge: run.counts.proxy_routes['POST /refresh-jobs'] ?? 0,
      restart_records: (await events(o.db, runId)).filter(e => e.type === RECOVER_EVENT).length,
    };
    const releaseMatches = !!run.ids.consumer_release_id && consumerRow?.consumer_release_id === run.ids.consumer_release_id;
    step('final', {
      job_state: finalState, job_row_state: jobRow?.state, consumer_release_matches: releaseMatches,
      harness_job: view.job ? { via: view.job.via, same_job: view.job.jobId === run.ids.job_id } : null, harness_terminal: view.terminal ?? null, submits: view.submits,
      job_records: (await events(o.db, runId)).filter(e => e.type === EVENT.job).length,
    });
    run.auto_recovered = !run.manual_review && recovered.result?.status === 'DONE' && after.exitCode === 0 && out?.outcome === 'receipt' && check.missing.length === 0 &&
      jobs === 1 && byKey === 1 && releasesForJob === 1 && releasesForConsumer === 1 && view.job?.via === 'lookup' && view.job.jobId === run.ids.job_id && finalState === 'SUCCEEDED' && jobRow?.state === finalState && releaseMatches &&
      bridgeEntry?.['state'] === finalState && bridgeEntry['consumerRelease'] === run.ids.consumer_release_id && bridgeEntry['agrees'] === true;
    run.completed = true;
  } catch (error) {
    run.error = error instanceof Error ? error.message : String(error);
    log(`[incident ${o.n}] FAILED ${run.error}`);
  } finally {
    if (live) {
      const { control: c, exited } = live;
      if (!exited) { try { process.kill(c.pid, 'SIGKILL'); } catch { /* already gone */ } }
      const children = marked(c.mark);
      for (const pid of children) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
      await Promise.race([c.done, sleep(10_000)]);
      step('cleanup', { control_killed: !exited, mcp_children_killed: children.length, survivors: (await survivors(c.mark)).length });
    }
    await proxy?.stop();
  }
  return run;
}

/** Nearest-rank percentile. */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

/** spec-a 0.10's four numbers over the incident runs (failed runs stay in the denominator). */
export function fourNumbers(runs: IncidentRun[]) {
  const recovery = runs.map(r => r.recovery_ms).filter((v): v is number => typeof v === 'number');
  const fromKill = runs.map(r => r.recovery_from_kill_ms).filter((v): v is number => typeof v === 'number');
  const manual: Record<string, number> = {};
  for (const r of runs) if (r.manual_review) manual[r.manual_review] = (manual[r.manual_review] ?? 0) + 1;
  return {
    duplicate_side_effects: runs.reduce((s, r) => s + (r.duplicate_side_effects.extra_jobs_per_plan_approval ?? 0) + (r.duplicate_side_effects.extra_releases_per_job ?? 0), 0),
    duplicate_side_effects_incomplete_runs: runs.filter(r => r.counts.jobs_for_plan_approval === undefined || r.counts.releases_for_job === undefined).length,
    auto_recovered: `${runs.filter(r => r.auto_recovered).length}/${runs.length}`,
    manual_review: { total: Object.values(manual).reduce((s, v) => s + v, 0), by_reason: manual },
    recovery_ms: { p50: percentile(recovery, 50), p95: percentile(recovery, 95), n: recovery.length },
    recovery_from_kill_ms: { p50: percentile(fromKill, 50), p95: percentile(fromKill, 95), n: fromKill.length },
    failed_runs: runs.filter(r => !r.auto_recovered).length,
    incomplete_runs: runs.filter(r => !r.completed).length,
  };
}
