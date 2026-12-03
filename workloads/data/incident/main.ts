// bench/incidents/lost-reply/run.sh → here (cwd workloads/data, under the stack prefix lock).
// usage: node --import tsx incident/main.ts [--runs N] [--reason <why this generation replaces the one in the directory>]
// Writes docs/evidence/incidents/lost-reply/ only when HOLDFAST_WRITE_INCIDENT_EVIDENCE=1, else build/incidents/lost-reply/
// (notes/exec-crash-evidence-writes.md). Exit 0 only when every run auto-recovered with no duplicate side effect.
// Every generation written to docs is appended to generations.json there (append-only, never pruned): a regeneration
// replaces summary.json, runs/ and explain/, so the ledger keeps the numbers of every earlier generation and why it was redone.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStack, stackConfig } from '../stack.js';
import { database } from '../test/support.js';
import { provenance } from '../test/evidence.js';
import { fourNumbers, runIncident, REQUIRED_TIMELINE, type IncidentRun } from './lostReply.js';
import { renderIncidentReadme, type Generation } from './readme.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function args(argv: string[]): { runs: number; reason: string | null } {
  let runs = 5, reason: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--runs' && /^\d+$/.test(argv[i + 1] ?? '') && Number(argv[i + 1]) >= 1 && Number(argv[i + 1]) <= 50) { runs = Number(argv[++i]); continue; }
    if (argv[i] === '--reason' && /^[^\n]{1,600}$/.test(argv[i + 1]?.trim() ?? '')) { reason = argv[++i]!.trim(); continue; }
    throw new Error(`usage: main.ts [--runs 1..50] [--reason <one line>] (got ${argv[i]})`);
  }
  return { runs, reason };
}
function readGenerations(out: string): Generation[] {
  const path = join(out, 'generations.json');
  if (!existsSync(out)) return [];
  if (!existsSync(path) && !readdirSync(out).length) return [];
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed) || parsed.some((g, i) => !g || typeof g !== 'object' || (g as Generation).generation !== i + 1)) throw new Error(`${path}: not a generations ledger`);
  const prior = parsed as Generation[];
  const digest = createHash('sha256').update(readFileSync(join(out, 'summary.json'))).digest('hex');
  if (prior.at(-1)?.summary_sha256 !== digest) throw new Error('visible summary differs from the last generation');
  return prior;
}
/** Files outside workloads/data that produce the evidence; workloads/data itself is covered by provenance's digest. */
const PRODUCERS = ['packages/executor/src/explain.ts', 'packages/executor/src/explainHost.ts', 'packages/executor/src/cli/explain.ts', 'packages/executor/src/cli/serveExplain.ts', 'bench/incidents/lost-reply/hold_proxy.py', 'bench/incidents/lost-reply/run.sh', 'bench/incidents/lost-reply/publish.py'];
const json = (path: string, value: unknown) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(value, null, 2) + '\n'); };

async function main(): Promise<number> {
  const { runs, reason } = args(process.argv.slice(2));
  const write = process.env['HOLDFAST_WRITE_INCIDENT_EVIDENCE'] === '1';
  const out = join(ROOT, write ? 'docs/evidence/incidents/lost-reply' : 'build/incidents/lost-reply');
  const prior = write ? readGenerations(out) : [];
  if (prior.length && !reason) throw new Error(`docs/evidence/incidents/lost-reply already holds generation ${prior.length}: say why it is replaced with --reason "<one line>"`);
  const config = stackConfig();
  const python = join(ROOT, '.tools/bench-venv/bin/python');
  const proxyPython = process.env['HOLD_PROXY_PYTHON'] || python;
  const stampDir = mkdtempSync(join(tmpdir(), 'hf-incident-stamp-'));
  const stamp = join(stampDir, 'stamp');
  writeFileSync(stamp, '');
  const past = new Date(Date.now() - 2000);
  utimesSync(stamp, past, past);
  const log = (line: string) => process.stdout.write(line + '\n');
  const started = new Date().toISOString();
  const staging = join(ROOT, 'build/incidents');
  mkdirSync(staging, { recursive: true });
  const stage = mkdtempSync(join(staging, 'generation-'));
  function writeRun(r: IncidentRun) {
    const { explain_output: explainOutput, explain_before_restart: beforeRestart, ...rest } = r;
    json(join(stage, 'runs', `run-${r.n}.json`), rest);
    json(join(stage, 'explain', `run-${r.n}.json`), explainOutput ?? null);
    json(join(stage, 'explain', `run-${r.n}-before-restart.json`), beforeRestart ?? null);
  }
  const db = await database();
  const results: IncidentRun[] = [];
  let lakebridgeWritten = '';
  let stackDir = '';
  try {
    const stack = await startStack(config);
    stackDir = stack.runDir;
    try {
      for (let n = 1; n <= runs; n++) {
        const run = await runIncident({ stack, db: db.url, n, workDir: stack.runDir, python: proxyPython, log, onStart: writeRun });
        writeRun(run);
        results.push(run);
      }
    } finally {
      await stack.stop();
    }
  } finally {
    await db.close();
    lakebridgeWritten = spawnSync('find', [config.root, '-newer', stamp, '-not', '-path', '*/.venv*', '-print'], { encoding: 'utf8' }).stdout.trim();
    rmSync(stampDir, { recursive: true, force: true });
  }
  const four = fourNumbers(results);
  const summary = {
    incident: 'lost-reply: withhold the reply to an approved refresh after Bridge commits the job, kill the Holdfast control process and its MCP child, then recover the session in a new process',
    started_at: started, finished_at: new Date().toISOString(), runs: results.length,
    four_numbers: four,
    definitions: {
      duplicate_side_effects: 'refresh-job rows beyond one per (plan_id, approval_id) plus consumer releases beyond one per job, summed over observations. An early failure retains observed extras. If duplicate_side_effects_incomplete_runs is positive the sum is a lower bound; null components were not measured',
      auto_recovered: 'runs where the restarted control process finished DONE without manual review, the harness recorded the original job found by key, Bridge has exactly one job for the plan and approval and for the intent, exactly one consumer release for that job and for the consumer, the job SUCCEEDED with matching release IDs in the job, consumer and lookup, and explain answered receipt with every required timeline entry and Bridge agreeing',
      manual_review: 'runs whose explain outcome was manual (by reason) or whose recovery paused on ACTION_UNKNOWN or ended SUBMISSION_UNRESOLVED',
      recovery_ms: 'from spawning the restarted control process to the harness record of the job found by key (run_events.created_at of lakebridge_job, as explain prints it); nearest-rank percentiles',
      recovery_from_kill_ms: 'from the SIGKILL of the control process to the same job record: recovery_ms plus the explain call before the restart and the spawn; the start point docs/evidence/cross-plane-faults uses (observed death); nearest-rank percentiles',
      reply_lost: 'the incident records the proxy discarding the withheld response after the submitting client disconnected. A restart alone records submit_unanswered, even when recovery finds the job by key',
      failed_runs: 'all attempts that did not meet the automatic recovery checks, including incomplete observations',
      incomplete_runs: 'attempts where collection stopped before all checks finished; the run records the error',
      required_timeline: REQUIRED_TIMELINE,
    },
    ...(write ? { generations: 'generations.json (every generation of this directory, the last one is these files)' } : {}),
    lakebridge_tree_unchanged: lakebridgeWritten === '',
    runs_index: results.map(r => ({ n: r.n, completed: r.completed, auto_recovered: r.auto_recovered, ...(r.error ? { error: r.error } : {}), file: `runs/run-${r.n}.json`, explain: `explain/run-${r.n}.json` })),
    producer_files: PRODUCERS.map(path => ({ path, sha256: createHash('sha256').update(readFileSync(join(ROOT, path))).digest('hex') })),
    environment: { HOLDFAST_WRITE_INCIDENT_EVIDENCE: write ? '1' : '0' },
    provenance: provenance({
      format: 'list',
      argv: ['bench/incidents/lost-reply/run.sh', ...process.argv.slice(2)],
      stack: {
        postgres_bridge: 'postgres:17.6-alpine (Holdfast-owned container, own volume, LakeBridge control ledger)',
        postgres_holdfast: 'testcontainers pgvector/pgvector:0.8.1-pg17 with Holdfast migrations 0001-0007',
        bridge: '$LAKEBRIDGE_ROOT/.venv/bin/lakebridge-consumer serve', worker: '$LAKEBRIDGE_ROOT/.venv/bin/lakebridge-consumer worker (dbt from $LAKEBRIDGE_ROOT/.venv-dbt)',
        mcp: '$LAKEBRIDGE_ROOT/ops-agent/.venv/bin/python -I -B -m lakebridge_ops.cli mcp, stdio child of each Holdfast control process, LB_BRIDGE_URL = hold_proxy',
        proxy: 'bench/incidents/lost-reply/hold_proxy.py (withholds the first POST /refresh-jobs reply after Bridge answered)',
        holdfast: 'one DataSession entry per control process (workloads/data/test/crashWorker.ts): start, resume, recover',
        explain: 'packages/executor/src/cli/serveExplain.ts (read-only database session, tenant and run scope, Bridge by-key lookup with the submitting principal) + packages/executor/src/cli/explain.ts --session-id',
        model: 'scripted (deterministic, decides from the request it receives)',
      },
    }),
  };
  json(join(stage, 'summary.json'), summary);
  const generations = [...prior];
  if (write) {
    const holdfast = summary.provenance['holdfast'] as { head?: string; workloads_data_sha256?: string };
    generations.push({
      generation: prior.length + 1, started_at: summary.started_at, finished_at: summary.finished_at, runs: results.length, four_numbers: four,
      summary_sha256: createHash('sha256').update(readFileSync(join(stage, 'summary.json'))).digest('hex'),
      holdfast_head: holdfast.head ?? null, workloads_data_sha256: holdfast.workloads_data_sha256 ?? null, rerun_reason: prior.length ? reason : null,
    });
    json(join(stage, 'generations.json'), generations);
  }
  writeFileSync(join(stage, 'README.md'), renderIncidentReadme(summary, results, generations));
  // On failure the previous directory is still visible and stage retains this attempt.
  // On exchange the previous directory survives at stage, outside the published tree.
  log(`publication staging directory: ${stage.replace(ROOT, '')}`);
  execFileSync(python, ['-I', '-B', join(ROOT, 'bench/incidents/lost-reply/publish.py'), stage, out, write ? 'record' : 'scratch'], { stdio: 'inherit' });
  log(`evidence: ${write ? 'docs/evidence/incidents/lost-reply' : 'build/incidents/lost-reply'} (stack run dir ${stackDir.replace(config.data, '$LAKEBRIDGE_DATA')})`);
  log(`four numbers: ${JSON.stringify(four)}`);
  const ok = four.duplicate_side_effects === 0 && results.every(r => r.auto_recovered) && lakebridgeWritten === '';
  return ok ? 0 : 1;
}

main().then(code => process.exit(code), error => { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exit(1); });
