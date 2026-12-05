# Coding-ablation driver and pinned checker

This directory runs Forge repair tasks through the coding loop with the four harness profiles of spec-b section 0.8 and checks the published numbers.

| Profile | File | Content |
|---|---|---|
| E0 | `profiles/E0.json` | Kernel and coding tools. No evidence refresh (`refreshEvidence: false`), context `none`. |
| E1 | `profiles/E1.json` | E0 plus evidence refresh and the stale view (`evidence-stale-view` hook). |
| E2 | `profiles/E2.json` | E1 plus compaction (context `compact`). |
| E3 | `profiles/E3.json` | E2 plus a reviewer subagent (`subagents: true` and the `reviewer` block). |

The root loop has 60 model calls and 120 tool calls in every profile. The E profiles are not session-API profiles, so they are not in `harness/profiles/`. The episode host loads them directly. It validates the runtime fields with the runtime's strict profile schema after it removes E3's `reviewer` block. Every record uses the sha256 of the file bytes.

E3's reviewer (`workloads/coding/reviewer.ts`, prompt and tools from `workloads/coding/agents/reviewer.md`) runs when a `finish` intent is pinned and before any verification is charged. It reads the candidate diff and may use the read-only tools `list_files`, `read_file`, `search_code` and `get_diff`. Its report is returned to the coder as the result of that `finish` call. In that case `finish` performs only a read-only diff observation. The coder's next `finish` on the same diff is admitted and verified. A changed diff is reviewed again. In every profile, a `finish` on a workspace that has not changed since its last completed verification returns `CANDIDATE_UNCHANGED` with that verification instead of charging another verify (`workloads/coding/README.md`). E3.json sets the per-invocation budget (`modelCalls`, `toolCalls`) and the limit on invocations per episode (`maxInvocations`, 3). After that many reviews, a further changed diff is admitted and verified without a review; the reviewer journal records it as `admit` with reason `invocation_limit`, and each row reports the number of distinct diffs admitted that way as `reviewer_unreviewed_admits` (repeated `finish` calls on the same diff count once; summed per profile in the summary). Reviewer calls are counted separately and are included in the episode total.

## Running

```
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- \
  /usr/bin/python3 -IB bench/coding/run_forge_tasks.py --split heldout --profile E0 --partition 1 \
  --out ~/Desktop/holdfast-data/eval/coding-ablation/p1/E0
```

- `--split dev` runs only the dry-run tasks `window-admission` and `retry-header` with `--partition all`. The 8 dev tasks registered for the write-staleness study and every held-out task are refused. `--split heldout --partition 1|2` runs the registered partition: the first or last 10 held-out tasks in `runner/configs/forge-fixtures.json` order.
- `--profile` takes one profile or a comma-separated list. `--only` narrows the run to the named tasks.
- Every episode of every profile has the same timeout, 1,800 s (`EPISODE_TIMEOUT_S`), recorded as `episode_timeout_s` in `run.json`. An episode starts only while the batch still has a full episode window left (timeout plus the host's SIGTERM grace and cleanup). Otherwise the batch ends with a `batch_limit` deviation, so the batch limit never shortens an episode. A timeout row always means the registered timeout. `--batch-seconds` shorter than one window is refused.
- Each invocation is one batch of at most 3,500 s. The same `--out` resumes. An episode with a terminal row is never started again. An episode started by a crashed invocation is closed as an `ERROR` row (`closed_unfinished`) after its workspace is released. Every restart is recorded as a deviation.
- Admission runs before each batch: the FleetRelay `HOST-MEASURING` marker and the `A5-EXCLUSIVE` and `A5-PENDING` markers must be absent, `uptime` and the container count are recorded, `bench/frozen-code-b.sh` must exit 0 and, for held-out runs, its output must equal `docs/evidence/coding-ablation/frozen-code.txt`, the Forge manifest must match its pinned sha256, `study_runner.py recover` must exit 0, `pool.lock` is taken, no study marker may be present, the shared runner must be running with a free slot besides slot-001, and the unreleased lease set must equal the set recorded before the first batch in the same `--out`. Held-out runs also require the deployed runner binary sha256 `eb9c79a8…2527` and a lease set of only slot-001 (phase-b5.md section 4.1; a redeployment of the shared runner changes `MEASUREMENT_DEPLOYED_SHA256` in `check_runs.py` before a measurement starts), and compare the lease set with a baseline shared by all registered output directories. A dry run uses only its own `--out` baseline. Every admission is appended to `admissions.jsonl`, including refused ones.
- The shared runner is replaced by a tree-built `-trimpath -buildvcs=false` binary with a byte-equal config copy (mode `plain`), and is restored after the batch through `bench/write-staleness/study_runner.py`. See phase-b5.md section 4.1 in the run directory.

Each episode gets a fresh workspace. The host runs `createCodingLoop` in evaluation mode at temperature 0 and seed 0, and runs `verify` with the target command after `finish`. The workspace is released after verification and before the terminal row is written.

Raw output stays outside git under `~/Desktop/holdfast-data/eval/coding-ablation/<dir>/`: `run.json`, `attempts.jsonl`, `rows.jsonl`, `admissions.jsonl`, and `episodes/<task>/<profile>/` with the episode spec, transcripts, verification record and host result. The trusted tests and the task text are read only into that directory.

## Checker

`/usr/bin/python3 -IB bench/coding/check_runs.py` uses only the standard library.

- `runs --partition 1|2|all --root . [--population dry-run]` recomputes every row from the raw episode files and checks the population: exactly the registered episode ids (a dry run: all 8 dry-run episodes), one terminal row each, at least one start each, and every prepared or started id inside the population with a terminal row in the raw directory that started it. An episode started in two raw directories is rejected: the driver resumes only in the same `--out`, so a second directory would be a rerun. Each row binds to its own session: `episode-spec.json`, `host-result.json` and the `runId` of the verification receipt. A `closed_unfinished` row needs its deviation record. An `ERROR` or timeout row is a failure in k/n, Wilson and McNemar whatever its verification says (the summary also reports `errors_with_passed_verdict`). It checks identity: one git SHA per package (per partition across all its raw directories), the runner binary and plain config copy against the files in the raw directory, one episode timeout, profile hashes, route and revision, sampling, budgets, reviewer budget, runner binary, image and shared config, a clean frozen code listing, and in registered mode `frozen_code_sha256` equal to the sha256 of `frozen-code.txt`, the episode timeout and Forge manifest sha256 equal to `preregistration.json`, the deployed binary `eb9c79a8…2527` and a lease set of only slot-001. It recomputes k/n per profile with Wilson 95% intervals and exact two-sided McNemar tests for all six profile pairs, then compares them with the published summary. `all` needs both partitions.
- `prereg <dir>` validates `preregistration.json` (including `forge_manifest_sha256` and `episode_timeout_s`) and `frozen.sha256`.
- Summaries publish each invocation's `argv` as the driver recorded it: paths in the checkout are repository-relative and other paths under the home directory start with `~/`.
- `summarize --partition P --population X --out <file> <raw dir>...` writes a summary.
