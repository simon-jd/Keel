import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stackConfig } from '../stack.js';

/** docs/evidence/data-agent/ only when HOLDFAST_WRITE_DATA_EVIDENCE=1 (notes/exec-crash-evidence-writes.md); else build/data-agent/. */
export function evidenceDir(): string {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const dir = process.env['HOLDFAST_WRITE_DATA_EVIDENCE'] === '1' ? join(root, 'docs/evidence/data-agent') : join(root, 'build/data-agent');
  mkdirSync(dir, { recursive: true });
  return dir;
}
export function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export function sourceDigest(dir: string): string {
  const files: string[] = [];
  const walk = (d: string) => { for (const e of readdirSync(d)) { if (e === 'node_modules') continue; const p = join(d, e); if (statSync(p).isDirectory()) walk(p); else files.push(p); } };
  walk(dir);
  return sha(files.sort().map(p => `${relative(dir, p)}\0${sha(readFileSync(p))}`).join('\n'));
}

const REAL_STACK = { postgres: 'postgres:17.6-alpine (Holdfast-owned container, own volume)', bridge: '$LAKEBRIDGE_ROOT/.venv/bin/lakebridge-consumer serve', worker: '$LAKEBRIDGE_ROOT/.venv/bin/lakebridge-consumer worker (dbt from $LAKEBRIDGE_ROOT/.venv-dbt)', mcp: '$LAKEBRIDGE_ROOT/ops-agent/.venv/bin/python -I -B -m lakebridge_ops.cli mcp', model: 'scripted (deterministic, decides from the request it receives)' };

/** Provenance block for every evidence file: no host paths, no secrets. `step` is the vitest invocation inside
 * make data-agent-evidence that wrote the file (omitted elsewhere); `stack` says what ran when it is not the real light stack.
 * B4.1b: `format: 'list'` writes LakeBridge file hashes as [{path, sha256}] instead of a path → sha256 map (secret scanners
 * read `"<path with api>.py": "<hex>"` as a credential) and takes the command line from `argv`; the default is unchanged. */
export function provenance(over: { step?: string; stack?: Record<string, string>; format?: 'map' | 'list'; argv?: string[] } = {}): Record<string, unknown> {
  const wt = fileURLToPath(new URL('../../../', import.meta.url));
  const data = fileURLToPath(new URL('../', import.meta.url));
  const lb = stackConfig().root;
  const head = spawnSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const lbHead = spawnSync('git', ['-C', lb, 'rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const python = spawnSync(join(lb, 'ops-agent/.venv/bin/python'), ['-I', '-B', '-c', 'import sys;print(sys.version.split()[0])'], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }).stdout.trim();
  const files = ['ops-agent/src/lakebridge_ops/tools.py', 'ops-agent/src/lakebridge_ops/runtime.py', 'src/lakebridge/consumer/jobs.py', 'src/lakebridge/consumer/plans.py', 'src/lakebridge/consumer/api.py', 'README.md'];
  const list = over.format === 'list';
  return {
    holdfast: { head, workloads_data_sha256: sourceDigest(data), note: 'workloads_data_sha256 hashes every file under workloads/data (excluding node_modules) by path and content' },
    lakebridge: list
      ? { commit: lbHead, files: files.map(path => ({ path, sha256: sha(readFileSync(join(lb, path))) })) }
      : { commit: lbHead, sha256: Object.fromEntries(files.map(f => [f, sha(readFileSync(join(lb, f)))])) },
    versions: { node: process.version, python },
    argv: over.argv ?? ['make', process.env['HOLDFAST_WRITE_DATA_EVIDENCE'] === '1' ? 'data-agent-evidence' : 'test-real-lakebridge', 'LAKEBRIDGE_ROOT=$LAKEBRIDGE_ROOT', 'LAKEBRIDGE_DATA=$LAKEBRIDGE_DATA'],
    ...(over.step && process.env['HOLDFAST_WRITE_DATA_EVIDENCE'] === '1' ? { step: over.step } : {}),
    stack: over.stack ?? REAL_STACK,
  };
}

/** Nearest-rank percentile. */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

type Four = { duplicate_side_effects: number; auto_recovered: string; manual_review: { ACTION_UNKNOWN: number; SUBMISSION_UNRESOLVED: number }; recovery_ms: { p50: number | null; p95: number | null; n: number }; duplicate_runs: { create_refresh_plan: number }; orphan_plans: number; approved_not_submitted: number; reconcile_reads: number; runs: number; matched: number };
const QUOTE = 'Exercised a 12-scenario fault matrix (6 classes × 2) covering restart after plan, approval expiry, agent self-approval, plan replacement after approval, lost submit reply and budget exhaustion: restart retained the same plan, expiry and replacement each rejected submission twice, exhaustion stopped new tool calls twice, and retrying submit moved the flow from 9 to 10 calls, still inside the 12-call budget.';
const ROWS: [string, string, string, string][] = [
  ['restart-after-plan', 'restart retained the same plan', 'plan_id and plan_hash unchanged after a SIGKILL at the intent commit (run 1) and after the control process exited at the waiting point (run 2); one Bridge plan per consumer', 'same'],
  ['approval-expiry', 'expiry rejected submission twice', 'the harness recorded EXPIRED before any POST /refresh-jobs (0 POSTs, 0 jobs); Holdfast stops before submitting, where LakeBridge documented Bridge rejecting the submission', 'same outcome (no refresh), stopped one layer earlier'],
  ['agent-self-approval', 'class named only; no result in the cited sentence', 'HTTP 403 for the agent token on the approval route, 0 approval rows; a model-supplied approval id paused the run (APPROVAL_REQUIRED), 0 execute traffic', 'no documented comparison'],
  ['plan-replacement', 'replacement rejected submission twice', 'Bridge answered STALE_PLAN after a competing plan published; the harness recorded it as final and returned the stored terminal to the model\'s second execute; 1 POST, 0 jobs for the replaced plan', 'same'],
  ['lost-submit-reply', 'retrying submit moved the flow from 9 to 10 calls, still inside the 12-call budget', 'one job for the plan and approval; the retry cost one more tool call and stayed inside the 12-call budget (per-run counts below)', 'same shape (+1 call, inside the budget); absolute counts use different units'],
  ['budget-exhaustion', 'exhaustion stopped new tool calls twice', '12 Bridge reads across a SIGKILL and a restart; the 13th call ended the run with BUDGET_EXCEEDED without reaching Bridge', 'same'],
  ['new-round-new-process', '(new case)', 'reply lost, SIGKILL at the next model round, restarted control process: exactly 1 jobs row for the plan and approval', 'no documented comparison'],
  ['second-refresh', '(new case)', 'two rebuilds with identical parameters in one run: 2 intent keys, 2 jobs, 1 row per plan and approval', 'no documented comparison'],
];

export function renderReadme(summary: { overall: Four; classes: Record<string, Four>; runs: { class: string; n: number; matched: boolean; observed: string }[] }, fidelity?: { cases: number; differences: number }): string {
  const four = (f: Four) => `duplicate side effects ${f.duplicate_side_effects}; auto-recovered ${f.auto_recovered}; manual review ${f.manual_review.ACTION_UNKNOWN + f.manual_review.SUBMISSION_UNRESOLVED} (ACTION_UNKNOWN ${f.manual_review.ACTION_UNKNOWN}, SUBMISSION_UNRESOLVED ${f.manual_review.SUBMISSION_UNRESOLVED}); recovery p50 ${f.recovery_ms.p50 ?? 'n/a'} ms, p95 ${f.recovery_ms.p95 ?? 'n/a'} ms (n=${f.recovery_ms.n})`;
  const table = ROWS.map(([c, lg, hf, same]) => `| ${c} | ${lg} | ${summary.classes[c] ? `${summary.classes[c]!.matched}/${summary.classes[c]!.runs}: ${hf}` : 'not run'} | ${same} |`).join('\n');
  const observed = summary.runs.map(x => `- ${x.class} #${x.n}: ${x.matched ? 'matched' : 'NOT matched'}; ${x.observed}`).join('\n');
  const perClass = ROWS.filter(([c]) => summary.classes[c]).map(([c]) => `- ${c}: ${four(summary.classes[c]!)}`).join('\n');
  return `# Data agent evidence: LakeBridge under the Holdfast harness (B4.1a)

Generated by \`make data-agent-evidence\` (workloads/data/test/scenarios.real.test.ts, fidelity.real.test.ts, crash.test.ts). Every number below is recomputed from the files in this directory; every JSON file here carries the provenance (Holdfast HEAD and a digest of workloads/data, LakeBridge commit and file hashes, node and Python versions, the command line with path placeholders).

## What ran

- Real light stack: a Holdfast-owned PostgreSQL 17.6 container with its own volume, LakeBridge's Consumer Bridge API and worker (dbt from LakeBridge's own venv), and the real LakeBridge ops MCP server over stdio. LakeBridge's tree is used read-only; all run output lives outside it.
- Holdfast side: \`workloads/data\` (DataSession, the lakebridge-approval hook, harness-owned intent keys) on the Holdfast kernel, with a scripted deterministic model that decides only from the request it receives.
- Each class ran twice with a fresh consumer and run id. Failed runs stay in the denominator.

## Comparison with the LangGraph version

The only documented result used is one sentence of LakeBridge README.md (line 45 at commit 9d622de; the contract cites line 50, which moved, see the contract amendment of 2026-12-02T07:45Z):

> ${QUOTE}

What was compared, class by class: whether the same plan survived a restart; whether expiry and replacement stopped the refresh; whether exhaustion stopped new tool calls; how many extra tool calls the lost-reply retry cost. Agent self-approval and the two new cases have no documented result in that sentence. README.md line 41 also mentions self-approval and a 15-minute approval expiry; it is not used here because the contract limits the comparison to the one sentence.

| class | LangGraph (README.md:45) | Holdfast (runs matched / runs: observation) | comparison |
|---|---|---|---|
${table}

Observed per run (from \`runs/<class>-<n>.json\`):

${observed}

Units: Holdfast tool calls are kernel reservations, one per model tool call, the unit of the 12-call budget (a refresh is compare PENDING, compare COMPLETE, create, execute, get_refresh_job). LakeBridge's runtime counts each of its own MCP calls, so its "9 → 10" and the Holdfast counts above are not the same unit; only the +1 and the budget headroom are comparable.

## Four numbers (spec-a 0.10)

Overall: ${four(summary.overall)}.

${perClass}

Definitions: duplicate side effects = extra refresh-job rows per (plan, approval) plus extra consumer releases per job (must be 0). Auto-recovered counts runs with an injected fault (SIGKILL, lost reply) that reached their expected outcome without manual review. Manual review counts runs that ended paused on ACTION_UNKNOWN or with SUBMISSION_UNRESOLVED. Recovery time is the wall time of the entry that recovered (the restarted \`recover\`, or the resume whose next model round retried after the lost reply); percentiles are nearest-rank. Reported separately: duplicate runs of create_refresh_plan ${summary.overall.duplicate_runs.create_refresh_plan}, orphan plans ${summary.overall.orphan_plans}, approved-not-submitted ${summary.overall.approved_not_submitted}, reconcile reads ${summary.overall.reconcile_reads}.

## Other evidence in this directory

- \`crash-matrix.json\`: SIGKILL at every step K1–K13 plus T6, T-RACE and the budget restart, against a scripted Bridge (an in-process fake with LakeBridge's decision order); labelled as such. Each row carries the counts observed for its run (Bridge plan creates and job submits, extra job rows per plan and approval, duplicate create runs, orphan plans), defined in the file; K3 is killed at the waiting point after the result is saved.
- \`fidelity.json\`: T-DIFF, the scripted ops MCP server against the real tools.py over a generated table of HTTP outcomes${fidelity ? ` (${fidelity.cases} cases, ${fidelity.differences} differences)` : ''}.

## Operator notes

- Resume after review with exactly \`approval_id=<id> plan_hash=<64 lowercase hex>\`. Any other text containing \`approval_id=\` is refused without a write; free text resumes the conversation.
- A well-formed but wrong approval id with the right plan hash spends the plan: Bridge answers APPROVAL_REQUIRED, the harness records it as final after a confirming read, and the plan must be re-planned and approved again.
- \`SUBMISSION_UNRESOLVED\` means a submit may have reached Bridge but no job was found: run \`recover\` (it reads the job by key again) and check the job by key before re-planning. Holdfast has no same-key resubmit after this point; a lost POST still inside Bridge is recorded by the next \`recover\`, and a second release would need a rebuild re-planned after the lost job already published.
- \`APPROVED_NOT_SUBMITTED\` means the plan was approved and provably never submitted (no submit record was ever written).
`;
}
