import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fourNumbers, REQUIRED_TIMELINE, runIncident } from '../incident/lostReply.js';
import { REAL, realKit } from './realKit.js';
import { writeJson } from './evidence.js';

/** B4.1b: the lost-reply incident once on the real light stack (the same code bench/incidents/lost-reply/run.sh runs).
 * Writes only under build/incidents/; the committed evidence comes from run.sh with HOLDFAST_WRITE_INCIDENT_EVIDENCE=1. */
const r = realKit();
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe.skipIf(!REAL)('B4.1b lost-reply incident, real light stack', () => {
  it('hold_proxy keeps the reply after Bridge wrote the job; SIGKILL of Holdfast and its MCP child; recover finds the job by key; explain prints the whole timeline; one job row, one consumer release', async () => {
    const work = join(ROOT, 'build/incidents/test');
    mkdirSync(work, { recursive: true });
    const python = process.env['HOLD_PROXY_PYTHON'] || join(ROOT, '.tools/bench-venv/bin/python');
    const run = await runIncident({ stack: r.stack, db: r.url, n: 1, workDir: r.stack.runDir, python });
    writeJson(join(work, 'run-1.json'), run);
    expect(run.error).toBeUndefined();
    expect(run.completed).toBe(true);
    // The reply was withheld after Bridge committed exactly one job bound to the intent key, and the processes really died.
    expect(run.steps['reply_held']).toMatchObject({ status: 202, jobs_in_bridge: 1, job_bound_to_intent: true });
    expect(run.steps['killed']).toMatchObject({ holdfast_signal: 'SIGKILL', holdfast_result_printed: false, mcp_children_killed: 1, survivors: 0 });
    expect(run.steps['after_kill']).toMatchObject({ reply_discarded: 'client_gone', run_status: 'RUNNING', submits: 1, job_recorded: false });
    expect(run.explain_before_restart).toMatchObject({ exit_code: 3, body: { code: 'explain_unsettled' } });
    // Recovery found the original job by key without a second submit.
    expect(run.steps['recovered']).toMatchObject({ status: 'DONE', exit: 0 });
    expect(run.steps['final']).toMatchObject({ job_state: 'SUCCEEDED', consumer_release_matches: true, harness_job: { via: 'lookup', same_job: true }, harness_terminal: null, submits: 1, job_records: 1 });
    expect(run.counts).toMatchObject({ jobs_for_plan_approval: 1, jobs_for_intent: 1, releases_for_job: 1, releases_for_consumer: 1, consumer_generation: 1, proxy_held: 1, refresh_job_posts_reaching_bridge: 1, restart_records: 1 });
    // explain: every required entry in order, receipt, Bridge's by-key answer agrees with the record.
    expect(run.explain).toMatchObject({ exit_code: 0, outcome: 'receipt', missing: [] });
    expect(run.explain!.bridge).toMatchObject({ found: true, jobId: run.ids.job_id, state: 'SUCCEEDED', consumerRelease: run.ids.consumer_release_id, agrees: true });
    expect(REQUIRED_TIMELINE.length).toBe(9);
    expect(run.duplicate_side_effects).toEqual({ extra_jobs_per_plan_approval: 0, extra_releases_per_job: 0 });
    expect(run.auto_recovered).toBe(true);
    expect(run.recovery_ms).toBeGreaterThan(0);
    expect(run.recovery_from_kill_ms).toBeGreaterThan(run.recovery_ms!);
    // The proxy observed the discard before recovery and bound it to this submit.
    const timeline = (run.explain_output as { timeline: { event: string; detail: Record<string, unknown> }[] }).timeline;
    expect(timeline.filter(e => e.event === 'reply_lost').map(e => e.detail)).toEqual([expect.objectContaining({ attempt: 1, jobId: run.ids.job_id, confirmedBy: 'proxy_discard' })]);
    expect(timeline.some(e => e.event === 'submit_unanswered')).toBe(false);
    expect(JSON.stringify(run.explain_output)).not.toContain('idempotency_key');
  }, 600_000);

  // Run the operator entry point with a separate stack and scratch output. Each wrapper alters
  // only the named attempt in that stack. Python otherwise runs the real proxy.
  function failedBatch(count: number, injection: string) {
    const work = join(ROOT, 'build/incidents/test');
    mkdirSync(work, { recursive: true });
    const dir = mkdtempSync(join(work, 'cli-'));
    const python = join(dir, 'proxy-python');
    try {
      writeFileSync(python, `#!/bin/sh\nfor arg in "$@"; do\n  ${injection}\ndone\nexec python3 "$@"\n`, { mode: 0o700 });
      const result = spawnSync(join(ROOT, 'bench/incidents/lost-reply/run.sh'), ['--runs', String(count)], {
        cwd: ROOT, encoding: 'utf8', timeout: 540_000,
        env: { ...process.env, LAKEBRIDGE_DOCKER_PREFIX: r.stack.config.prefix + '-cli', HOLD_PROXY_PYTHON: python, HOLDFAST_WRITE_INCIDENT_EVIDENCE: '0' },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toContain('four numbers:');
      const out = join(ROOT, 'build/incidents/lost-reply');
      const read = (file: string) => JSON.parse(readFileSync(join(out, file), 'utf8'));
      return { read, report: readFileSync(join(out, 'README.md'), 'utf8') };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it('keeps both attempts when the second proxy cannot start', () => {
    const { read } = failedBatch(2, 'case "$arg" in */proxy-2.jsonl) exit 69;; */publish.py) exit 82;; esac');
    expect(read('runs/run-1.json')).toMatchObject({ n: 1, completed: true, auto_recovered: true });
    expect(read('runs/run-2.json')).toMatchObject({ n: 2, completed: false, error: 'hold_proxy exited 69', auto_recovered: false,
      duplicate_side_effects: { extra_jobs_per_plan_approval: null, extra_releases_per_job: null } });
    expect(read('explain/run-1.json').outcome).toBe('receipt');
    expect(read('explain/run-2.json')).toBeNull();
    expect(read('summary.json')).toMatchObject({ runs: 2, four_numbers: { failed_runs: 1, auto_recovered: '1/2', duplicate_side_effects_incomplete_runs: 1 } });
  }, 600_000);

  it('reports a FAILED worker job and zero releases even when its submission has a receipt', () => {
    // The worker reads this disposable per-stack copy of its dbt project.
    const { read, report } = failedBatch(1, 'case "$arg" in */proxy-1.jsonl) echo "select * from missing_incident_relation" > "${arg%/*}/dbt-project/models/tenant_daily_usage.sql" || exit 81;; esac');
    expect(read('explain/run-1.json').outcome).toBe('receipt');
    expect(read('runs/run-1.json')).toMatchObject({ completed: true, auto_recovered: false, counts: { releases_for_job: 0, releases_for_consumer: 0 },
      steps: { final: { job_state: 'FAILED', job_row_state: 'FAILED', consumer_release_matches: false } } });
    expect(read('summary.json').four_numbers).toMatchObject({ auto_recovered: '0/1', failed_runs: 1, incomplete_runs: 0 });
    expect(report).toContain('FAILED');
    expect(report).toContain('No release was published');
    expect(report).toContain('Inspect the failed job');
    expect(report).not.toMatch(/until it SUCCEEDED|nothing is left to do/);
  }, 600_000);

  it('retains two observed jobs when the incident stops at the held reply', async () => {
    const stack = r.stack;
    // The inspection fixture adds one distinct row to the genuine held-job observation.
    const withDuplicate = { ...stack, async bridgeSql<T>(query: string, args?: unknown[]) {
      const rows = await stack.bridgeSql<T>(query, args);
      if (!query.startsWith('SELECT job_id,state,idempotency_key')) return rows;
      return [...rows, { ...rows[0], job_id: 'duplicate_job' } as T];
    } };
    const run = await runIncident({ stack: withDuplicate, db: r.url, n: 2, workDir: stack.runDir, python: join(ROOT, '.tools/bench-venv/bin/python') });
    expect(run.completed).toBe(false);
    expect(run.steps['reply_held']).toMatchObject({ jobs_in_bridge: 2 });
    expect(run.duplicate_side_effects).toEqual({ extra_jobs_per_plan_approval: 1, extra_releases_per_job: null });
    expect(fourNumbers([run])).toMatchObject({ duplicate_side_effects: 1, duplicate_side_effects_incomplete_runs: 1, failed_runs: 1, auto_recovered: '0/1' });
  }, 600_000);
});
