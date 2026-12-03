import type { TimelineEntry } from 'executor/explain';
import type { IncidentRun, fourNumbers } from './lostReply.js';

type Summary = { runs: number; started_at: string; finished_at: string; four_numbers: ReturnType<typeof fourNumbers>; lakebridge_tree_unchanged: boolean; environment: { HOLDFAST_WRITE_INCIDENT_EVIDENCE: string }; provenance: Record<string, unknown> };
/** One entry of generations.json (incident/main.ts). Entries are only ever appended; the last one is the generation whose
 * files are in the directory. */
export type Generation = {
  generation: number; started_at: string | null; finished_at: string | null; runs: number;
  four_numbers: { duplicate_side_effects?: unknown; auto_recovered?: unknown; manual_review?: { total?: unknown }; recovery_ms?: { p50?: unknown; p95?: unknown }; recovery_from_kill_ms?: { p50?: unknown; p95?: unknown } | null; failed_runs?: unknown };
  summary_sha256: string | null; holdfast_head: string | null; workloads_data_sha256: string | null;
  rerun_reason: string | null; note?: string;
};

const cell = (v: unknown) => String(v ?? '').replaceAll('|', '\\|');
const pairs = (detail: unknown) => detail && typeof detail === 'object'
  ? Object.entries(detail as Record<string, unknown>).map(([k, v]) => `${k}=${typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}`).join(' ')
  : String(detail ?? '');

function operatorConclusion(run: IncidentRun): string {
  const state = run.steps.final?.job_row_state ?? run.explain?.bridge?.['state'];
  const releases = run.counts.releases_for_job;
  if (state === 'FAILED') {
    const observed = releases === 0 ? 'No release was published for this job.' : `Releases observed for this job: ${releases ?? 'unknown'}.`;
    return `FAILED. ${observed} Inspect the failed job before planning another refresh.`;
  }
  if (run.auto_recovered) return 'SUCCEEDED. One matching release was published. No further action is needed.';
  return `Job state: ${state ?? 'unconfirmed'}. Check the job and its releases before taking further action.`;
}

/** docs/evidence/incidents/lost-reply/README.md. Every number is read from runs/*.json and summary.json in this directory. */
export function renderIncidentReadme(summary: Summary, runs: IncidentRun[], generations: Generation[] = []): string {
  const f = summary.four_numbers;
  const ms = (v: { p50?: unknown; p95?: unknown } | null | undefined) => v && v.p50 != null ? `${String(v.p50)} / ${String(v.p95)}` : 'not recorded';
  const gens = generations.map(g => `| ${g.generation}${g.generation === generations.length ? ' (these files)' : ''} | ${cell(g.started_at ?? '-')} to ${cell(g.finished_at ?? '-')} | ${g.runs} | ${cell(g.four_numbers.duplicate_side_effects)} | ${cell(g.four_numbers.auto_recovered)} | ${cell(g.four_numbers.manual_review?.total)} | ${cell(ms(g.four_numbers.recovery_ms))} | ${cell(ms(g.four_numbers.recovery_from_kill_ms))} | ${cell(g.rerun_reason ?? '-')} |`).join('\n');
  const notes = generations.filter(g => g.note).map(g => `- Generation ${g.generation}: ${g.note}`).join('\n');
  const first = runs.find(r => r.completed) ?? runs[0];
  const timeline = ((first?.explain_output as { timeline?: TimelineEntry[] } | null)?.timeline ?? []);
  const rows = runs.map(r => `| ${r.n} | ${r.completed ? 'yes' : `no: ${cell(r.error)}`} | ${r.counts.jobs_for_plan_approval ?? '-'} | ${r.counts.jobs_for_intent ?? '-'} | ${r.counts.releases_for_job ?? '-'} | ${r.counts.releases_for_consumer ?? '-'} | ${r.counts.refresh_job_posts_reaching_bridge ?? '-'} | ${r.explain_before_restart?.exit_code ?? '-'} | ${r.explain?.outcome ?? '-'}${r.explain?.reason ? ` (${r.explain.reason})` : ''} | ${r.explain ? cell(r.explain.missing.join(',') || 'none') : 'not measured'} | ${r.recovery_ms ?? '-'} | ${r.auto_recovered ? 'yes' : 'no'} |`).join('\n');
  const conclusions = runs.map(r => `- Run ${r.n}: ${operatorConclusion(r)}`).join('\n');
  const steps = first ? `run ${first.n}: job ${first.ids.job_id ?? '-'} for plan ${first.ids.plan_id ?? '-'} and approval ${first.ids.approval_id ?? '-'}; consumer release ${first.ids.consumer_release_id ?? '-'}` : 'no run';
  const tl = timeline.map(e => `| ${cell(e.at)} | ${e.plane} | ${e.event} | ${cell(pairs(e.detail))} |`).join('\n');
  const manual = Object.entries(f.manual_review.by_reason).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  const argv = summary.provenance['argv'];
  if (!Array.isArray(argv) || !argv.every(a => typeof a === 'string')) throw new Error('missing incident command line');
  const quote = (arg: string) => /^[a-zA-Z0-9_./=-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'";
  const command = ['HOLDFAST_WRITE_INCIDENT_EVIDENCE=' + summary.environment.HOLDFAST_WRITE_INCIDENT_EVIDENCE, ...argv.map(quote)].join(' ');
  return `# Lost-reply incident: one command answers "did the refresh run?"

Generated between ${summary.started_at} and ${summary.finished_at} with this command.

    ${command}

Every number below is read from \`summary.json\`, \`runs/run-<n>.json\` and \`explain/run-<n>.json\` in this directory; \`summary.json\` carries the provenance: the Holdfast commit checked out when the evidence was generated (\`provenance.holdfast.head\`; this package's own changes were not committed yet), a digest of every file under workloads/data, the sha256 of the explain and incident files outside it (\`producer_files\`), LakeBridge's commit and file hashes, node and Python versions, and the command line with path placeholders.

## The incident

An on-call human approves a data refresh. Bridge creates the job, but the reply never reaches Holdfast, and the Holdfast control process dies right then. The next person must find out, with one command, whether the refresh ran and whether anything is left to do.

The procedure below uses a fresh consumer and session for each attempt. The recorded outcome for each run follows it.

1. The data agent (Holdfast kernel, \`workloads/data\`, scripted model) compares releases and creates a refresh plan. The approval hook asks; the session is WAITING_APPROVAL with \`plan_id\` and \`plan_hash\` in its events. The first control process exits at that point.
2. The on-call human approves the plan in Bridge with their own token (\`POST /refresh-plans/{id}/approvals\`).
3. A control process resumes the session with \`approval_id=<id> plan_hash=<hash>\`. The harness commits its submit record and calls \`execute_refresh\` with the harness-owned intent key. The ops MCP server's \`POST /refresh-jobs\` goes through \`hold_proxy.py\`: Bridge commits the job and answers 202, and the proxy withholds that reply.
4. The run script confirms the job row in \`<namespace>_control.jobs\` (bound to the intent key), then SIGKILLs the Holdfast control process and its stdio MCP child. No process carrying the child's mark survives; the proxy drops the reply when the connection closes.
5. \`explain\` before the restart refuses to settle the session (exit 3, \`explain_unsettled\`): a submit has no recorded outcome.
6. A new control process runs \`recover\`. It records the restart, reads Bridge by the same key, finds the original job and records it; no second \`POST /refresh-jobs\` is sent. Read the terminal job state returned by Bridge.
7. \`explain --session-id <run>\` (the standalone read endpoint with Bridge's by-key lookup) reports the submission outcome and the job found by key.

## Refresh outcomes

${conclusions}

## Per-run checks

| run | collection complete | jobs for (plan, approval) | jobs for the intent key | releases for the job | releases for the consumer | POST /refresh-jobs reaching Bridge | explain exit before restart | explain outcome | required timeline entries missing | recovery ms | auto-recovered |
|---|---|---|---|---|---|---|---|---|---|---|---|
${rows}

Exactly one jobs row for the plan and approval and exactly one consumer release must hold in every run; the run file records each count from Bridge's tables.

## Four numbers (spec-a 0.10)

- Duplicate side effects: ${f.duplicate_side_effects} (refresh-job rows beyond one per plan and approval, plus consumer releases beyond one per job). Runs missing final counts: ${f.duplicate_side_effects_incomplete_runs}. When counts are incomplete the sum is a lower bound.
- Auto-recovered: ${f.auto_recovered}.
- Manual review: ${f.manual_review.total} (${manual}).
- Recovery time: p50 ${f.recovery_ms.p50 ?? 'n/a'} ms, p95 ${f.recovery_ms.p95 ?? 'n/a'} ms (n=${f.recovery_ms.n}, nearest rank), from spawning the restarted control process to the harness record of the job found by key.
- Recovery time from the kill: p50 ${f.recovery_from_kill_ms.p50 ?? 'n/a'} ms, p95 ${f.recovery_from_kill_ms.p95 ?? 'n/a'} ms (n=${f.recovery_from_kill_ms.n}), from the SIGKILL of the control process to the same record. This is the start point \`docs/evidence/cross-plane-faults\` uses (observed death); it also counts the \`explain\` call this demo makes before the restart and the process spawn.
- Failed incident checks (kept in the denominator): ${f.failed_runs}. Collection stopped early in ${f.incomplete_runs} run(s).

The definitions are spelled out in \`summary.json\` (\`definitions\`).
${generations.length ? `
## Generations of this directory

\`generations.json\` lists every generation of this evidence that was written here, append-only: a new generation replaces \`summary.json\`, \`runs/\` and \`explain/\`, so the earlier numbers and the reason for redoing them stay on record. The last generation is the one whose files are in this directory. Recovery is p50 / p95 in ms.

| generation | started to finished | runs | duplicate side effects | auto-recovered | manual review | recovery (from spawn) | recovery (from kill) | why it was generated again |
|---|---|---|---|---|---|---|---|---|
${gens}
${notes ? `\n${notes}\n` : ''}` : ''}
## explain output (${steps})

\`explain/run-${first?.n ?? 1}.json\` holds the output exactly as the CLI printed it (re-indented). Planes: \`harness\` = Holdfast's durable records, \`mcp\` = the kernel's record of each tool call, \`bridge\` = Bridge's by-key answer at explain time.

| at | plane | event | detail |
|---|---|---|---|
${tl}

How to read it: \`control_restarted\` comes from the restart record the new control process wrote when it found the session stored RUNNING with no live holder (one record per stop: it is not written again while it is the session's newest event). The incident records the proxy's \`held\` response followed by its \`discarded\` event on client disconnect, with the job and outstanding attempt identified. This supplies the \`reply_lost\` entry (\`confirmedBy=proxy_discard\`). A restart without this observation shows \`submit_unanswered\`: the journal alone cannot tell whether the reply arrived before the receipt was written. The later by-key lookup identifies the committed job. On the \`mcp\` plane, \`reply_lost\` carries LakeBridge's own \`SUBMISSION_UNKNOWN\` ("Submission response lost"). \`job_by_key\` is explain's own lookup. Outcome \`receipt\` confirms a submission record. Use the job state and the release counts above to decide whether the refresh produced a release. A disagreement with the recorded job requires manual review (BRIDGE_DISAGREES).

## What is real and what is scripted

- Real: PostgreSQL (Bridge's ledger and Holdfast's store), LakeBridge's Consumer Bridge API and worker with dbt, LakeBridge's ops MCP server over stdio, every HTTP request, the withheld reply, the SIGKILL of both processes, the process restart, the read endpoint and the CLI.
- Scripted: the model (a deterministic policy that decides from the request it receives). No GPU and no paid API are used.
- LakeBridge's tree is read-only (unchanged after the runs: ${summary.lakebridge_tree_unchanged ? 'yes' : 'NO'}); all run output lives under \`$LAKEBRIDGE_DATA\`.

## Reproduce

\`\`\`
bench/incidents/lost-reply/run.sh --runs 5                                      # writes build/incidents/lost-reply/
HOLDFAST_WRITE_INCIDENT_EVIDENCE=1 bench/incidents/lost-reply/run.sh --runs 5 --reason "<why>"   # rewrites this directory, appends to generations.json
\`\`\`

\`--reason\` is required once \`generations.json\` has an entry.

It needs LakeBridge at \`$LAKEBRIDGE_ROOT\` (default \`~/Desktop/LakeBridge\`) with its three venvs, Docker, and the repository's pnpm and bench Python under \`.tools/\`. The same incident runs once inside \`make test-real-lakebridge\` (\`workloads/data/test/incident.real.test.ts\`), which asserts the same checks and writes nothing here.
`;
}
