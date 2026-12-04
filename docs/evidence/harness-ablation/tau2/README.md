# tau2-bench arms (A5.2b1-A5.2b3)

Population (preregistration.md section 3): airline, retail and telecom, 50 tasks each, seeds 0, 1 and 2, so 450 jobs
per arm, paired by (domain, task id, seed). Qwen3-8B-AWQ (revision 4da05a8e) on vLLM 0.17.1, temperature 0, through
the registered local route. Failed episodes stay in the denominator. JSON-format failures follow preregistration.md
6.3.

## C0 (A5.2b1)

| metric | count (of 450) | rate | Wilson 95% |
|---|---|---|---|
| success | 41 | 9.11% | 6.79-12.13% |
| JSON-format failure | 3 | 0.67% | 0.23-1.94% |

- Success by domain: airline 21 of 150, retail 18 of 150, telecom 2 of 150.
- Terminal rows: 445 completed with an evaluated reward (termination user_stop 175, max_steps 153,
  too_many_errors 117) and 5 failed. Three of the failed rows are the JSON-format failures (jobs 317, 367, 417: the
  last model response was rejected as `INVALID_MODEL_RESPONSE` with a `malformed_json` tool call). The other two (jobs
  391 and 441, the same telecom task with seeds 1 and 2) ended with `MODEL_FAILED` on their 81st model call. The rows
  do not record the provider's reason, so they are not classified any further.
- Files in `C0/`: `summary.json` (raw-output path and raw-file SHA-256s, manifest hash, git SHA, profile SHA-256,
  model and vLLM versions, commands, batch table, attempts, Wilson intervals, failure breakdown), `samples.json`,
  `prepare.txt` and `run-b1.txt` ... `run-b23.txt` (command logs, home directory shown as `~`, local span-file paths replaced by
  `<span file omitted>`), `gpu-admission.txt`.
- Raw output: `~/Desktop/holdfast-data/eval/tau2/C0` (`manifest.json`, `results.jsonl`, artifact stores `artifacts`
  and `artifacts-2`, driver logs). Source `b32985f`, prepared 2026-12-03 18:57Z, run in 23 batches from
  2026-12-03 19:17Z to 2026-12-04 07:52Z with `bench/eval-driver/run-until-done.sh ... --max-batches 1`.

### How the run was split

- Each `matrix-run` invocation stops after about 1,000 model requests (the Makefile's per-batch request limit), so a full
  batch finished 7-30 jobs in about 8-21 minutes (the last one had 2 jobs left). The job that was running when the limit hit was written as an
  incomplete attempt (`BATCH_REQUEST_LIMIT`, 19 of them) and resumed as a new attempt in the next batch. The product
  resume validator accepts the stream (471 rows), and the latest attempt of every job is terminal.
- In batch 17 the first artifact store reached its 64 MB capacity. The driver rotated to `artifacts-2` and resumed
  the cut job (one `ARTIFACT_CAPACITY` earlier attempt).
- Gaps between batches (2026-12-03 20:07-22:43Z, 2026-12-04 00:12-03:00Z and 05:18-07:32Z) changed nothing: the model,
  source and manifest stayed the same, and each batch had its own admission checks.

### Deviations

- Batch 21 (started 2026-12-04 05:16:10Z) was killed at 05:18:38Z when the operator session running it ended.
  It had written 4 terminal rows. The job in flight was resumed in batch 22 (one `ATTEMPT_INTERRUPTED` earlier
  attempt). There is no post-batch admission record for batch 21. Before batch 22 we checked that no vLLM process was
  left, that the GPU lock and ports 18000/18080 were free, and that every line of `results.jsonl` parsed.
- After batch 4, the post-batch admission (2026-12-03 20:07:30Z) and the next pre-batch admission (20:07:32Z) were
  DENIED because the GPU lock was still held. No vLLM or `gpu_run.py` process was left, GPU memory showed only desktop
  processes, and the lock was free at 20:08:12Z. The most likely cause is an exiting vLLM child still holding the
  inherited lock descriptor for a few seconds. No batch started on a DENIED record. From batch 5 on, the post-batch
  check first waits up to 120 s for the lock and logs the wait. Every logged wait was 0 s.
- From batch 22 on, `snapd-desktop-integration` (a GNOME desktop-session component running since 2026-11-07,
  12 MiB) appeared in the GPU process list. It was added to the list of desktop graphics processes in the admission
  script. The other admission conditions were unchanged.
- Exclusivity: a monitor sampled the host every ~15 s during every batch and recorded no build, test or worker
  process from other Holdfast work (23 monitors, maximum 0; see the end of `gpu-admission.txt`). The host was
  shared with unrelated projects throughout (1-minute load averages are in the admission records).
- Container counts in the admission records cover the host's rootful Docker daemon only. The preregistration asks for
  every daemon; the rootless daemon that serves the Holdfast runner was not counted. That daemon only runs runner and
  pool workloads, and no other Holdfast build, test or worker process ran during any batch (see the monitor above), so
  the omission does not affect any count. Admission records for the later tau2 profiles count both daemons.
