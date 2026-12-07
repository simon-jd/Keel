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

## C1 (A5.2b2)

| metric | count (of 450) | rate | Wilson 95% |
|---|---|---|---|
| success | 48 | 10.67% | 8.14-13.86% |
| JSON-format failure | 0 | 0.00% | 0.00-0.85% |

- Success by domain: airline 27 of 150, retail 21 of 150, telecom 0 of 150.
- Terminal rows: 445 completed with an evaluated reward (termination user_stop 166, max_steps 160,
  too_many_errors 119) and 5 failed. None of the failed rows is a JSON-format failure: in all five the last model
  call ended with `MODEL_FAILED` (job 92, airline task 42 seed 1, on its 67th model call; jobs 336 and 436, one
  telecom task with seeds 0 and 2, on their 85th; jobs 391 and 441, one telecom task with seeds 1 and 2, on their
  81st, as in C0). The rows do not record the provider's reason, so they are not classified any further.
- Files in `C1/`: `summary.json` (same fields as C0), `samples.json`, `prepare.txt` and `run-b1.txt` ...
  `run-b22.txt` (command logs, home directory shown as `~`, local span-file paths replaced by `<span file omitted>`),
  `gpu-admission.txt`.
- Raw output: `~/Desktop/holdfast-data/eval/tau2/C1` (`manifest.json`, `results.jsonl`, artifact stores `artifacts`
  and `artifacts-2`, driver logs). Source `2af46f8`, prepared 2026-12-04 12:35Z with profile C1 (SHA-256
  `faf1264b...`, the preregistered value), `BFCL_COUNT=0`. The manifest has the same 450 (domain, task id, seed)
  jobs, in the same order and with the same task hashes, as C0. Run in 22 batches from 2026-12-04 18:42Z to
  2026-12-05 17:31Z with `bench/eval-driver/run-until-done.sh ... --max-batches 1`.

### How the run was split

- As in C0, each `matrix-run` invocation stops at the per-batch request limit. A full batch finished 15-28 jobs in
  about 10-18 minutes (the last one had 12 left). 20 attempts were cut by the limit (`BATCH_REQUEST_LIMIT` earlier
  attempts) and their jobs resumed in the next batch. The product resume validator accepts the stream (471 rows), and the latest
  attempt of every job is terminal.
- In batch 17 the first artifact store reached its 64 MB capacity. The driver rotated to `artifacts-2` and resumed
  the cut job (one `ARTIFACT_CAPACITY` earlier attempt).
- Gaps between batches (2026-12-04 18:57-20:07Z, 20:19-22:03Z, 22:17Z-2026-12-05 00:21Z, 00:34-02:03Z,
  02:15-03:42Z, 03:56-08:00Z and 09:52-15:45Z) changed nothing: the model, source and manifest stayed the same, and
  each batch had its own admission checks. Other Holdfast work ran in the gaps, never during a batch (see below).
- No batch was interrupted: every batch log ends with the driver's `driver_batch_finished` event.

### Deviations

- NVIDIA user-space library. At 2026-12-04 14:37Z an automatic package upgrade moved the host's NVIDIA user-space
  libraries to 595.112.07 without a reboot, so the loaded kernel module stayed at 595.99.02 (the version in
  `env.json`) and `nvidia-smi` failed with a driver/library version mismatch. No Holdfast GPU work ran between the
  upgrade and the fix below. Every C1 batch and admission check therefore preloaded a pinned copy of the 595.99.02
  user-space libraries, which matches the kernel module; nothing else about the GPU, vLLM or the model changed. The
  copy was taken from the host's flatpak NVIDIA 595.99.02 runtime; byte equality with the distribution package used
  for C0 could not be checked after the upgrade (the old package files are gone). `summary.json` records this under
  `nvidia_userspace`. The second line of every `run-bN.txt` and item 13 of every admission record show the kernel
  module, the user-space version used and the hash prefix of the pinned `libcuda`. Before batch 1 one smoke test
  (2026-12-04 16:08Z) started the server through `scripts/gpu_run.py` and sent one short request; it wrote no rows.
- Before batch 6, the first admission check (2026-12-05 03:40:52Z) was DENIED because a process of the parallel
  Holdfast session was present at check time (item 10). It was a short file read. Batch 6 did not start on that
  record. From then on a process counts only if the same process is seen in three samples 3 s apart; batch 6 was
  admitted at 03:42:11Z. The GPU conditions were unchanged.
- An unrelated project on the same host asked for a quiet host twice while a batch was running (its marker appeared
  at 2026-12-05 02:03:29Z, 28 s into batch 5, and at 03:54:46Z, near the end of batch 6). Both batches ran to the
  end of their one-batch limit, and their post-batch records are DENIED for that reason only (item 5). No batch
  started while the marker was present; batch 7 started at 08:00Z after it was gone. The GPU process lists in both
  post-batch records show only desktop graphics processes, and no tau2 metric is a timing measure, so this does not
  change any count; the load averages in the records show the extra host load.
- Exclusivity: the monitor sampled the host every ~15 s during every batch and recorded no build, test or worker
  process from the parallel Holdfast session or queued worker tasks (22 monitors, maximum 0; see the end of
  `gpu-admission.txt`). The monitor does not see the commands of the session that started the batches. Those
  commands were checked from that session's log: during the batches they were file reads and edits only, with no
  build, test or GPU command. Container counts in the admission records cover both the rootful Docker daemon and the
  rootless daemon of the Holdfast runner (0 Holdfast test containers in every record).

## C1j (A5.2b3)

| metric | count (of 450) | rate | Wilson 95% |
|---|---|---|---|
| success | 49 | 10.89% | 8.34-14.10% |
| JSON-format failure | 0 | 0.00% | 0.00-0.85% |

- Success by domain: airline 27 of 150, retail 21 of 150, telecom 1 of 150.
- Terminal rows: 446 completed with an evaluated reward (termination user_stop 160, max_steps 164,
  too_many_errors 122) and 4 failed. None of the failed rows is a JSON-format failure: in all four the last model
  call ended with `MODEL_FAILED` (job 92, airline task 42 seed 1, on its 67th model call; job 341, the telecom task of
  C0/C1 jobs 391 and 441 with seed 0, on its 81st; jobs 386 and 436, one telecom task with seeds 1 and 2, on their
  85th). The rows do not record the provider's reason, so they are not classified any further.
- The tau2 user simulator calls the model through the same step route and arm profile as the agent (one client per
  job; the model boundary replaces upstream's generate call for every consumer, the simulator included). So in C1j
  the JSON repair also applies to the simulator's tool calls, and a row whose last exchange is a simulator turn ending
  in `INVALID_MODEL_RESPONSE`/`malformed_json` counts under preregistration.md 6.3. This is a property of the frozen,
  registered setup; the primary metric, the 6.3 rule, the population and the scoring are as registered. As
  descriptive numbers only (they take no part in any decision), `summary.json` reports under
  `json_format_failure_last_exchange_side` which side made the last exchange of each 6.3 member, read from the
  archived request's system prompt: C0 3 members (agent 3, simulator 0), C1 0, C1j 0.
- Files in `C1j/`: `summary.json` (same fields as C0 and C1, plus the side counts above), `samples.json`,
  `prepare.txt` and `run-b1.txt` ... `run-b22.txt` (command logs, home directory shown as `~`, local span-file paths
  replaced by `<span file omitted>`), `gpu-admission.txt`.
- Raw output: `~/Desktop/holdfast-data/eval/tau2/C1j` (`manifest.json`, `results.jsonl`, artifact stores `artifacts`
  and `artifacts-2`, driver logs). Source `6105a3a`, prepared 2026-12-05 20:52Z with profile C1j (SHA-256
  `86983a6a...`, the preregistered value), `BFCL_COUNT=0`. The manifest has the same 450 (domain, task id, seed)
  jobs, in the same order and with the same task hashes, as C0 and C1. Run in 22 batches from 2026-12-05 22:21Z to
  2026-12-06 10:53Z with `bench/eval-driver/run-until-done.sh ... --max-batches 1`.

### How the run was split

- As in C0 and C1, each `matrix-run` invocation stops at the per-batch request limit. A full batch finished 15-26 jobs
  in about 9-17 minutes (the last one had 19 left). 19 attempts were cut by the limit (`BATCH_REQUEST_LIMIT` earlier
  attempts) and their jobs resumed in the next batch. The product resume validator accepts the stream (471 rows), and
  the latest attempt of every job is terminal.
- In batch 17 the first artifact store reached its 64 MB capacity. The driver rotated to `artifacts-2` and resumed
  the cut job (one `ARTIFACT_CAPACITY` earlier attempt).
- Gaps between batches (2026-12-06 02:28-07:26Z and 07:38-10:09Z; the others were at most about 2 minutes) changed nothing:
  the model, source and manifest stayed the same, and each batch had its own admission checks. Other Holdfast work ran
  in the gaps, never during a batch (see below).

### Deviations

- NVIDIA user-space library: as for C1 (see the C1 deviations), every batch and admission check preloaded the pinned
  595.99.02 user-space libraries that match the loaded kernel module; `summary.json` records this under
  `nvidia_userspace`, and the second line of every `run-bN.txt` shows it.
- Batch 18 (started 2026-12-06 02:11:14Z) ended early. About 16 minutes in, a periodic resource check of the batch
  adapter (`docker image ls`, 10 s timeout) timed out; the adapter stopped the benchmark process with one job in
  flight and the batch command (`make matrix-run`) exited 2 after 25 terminal rows; the driver then stopped with exit
  5 at its one-batch limit (`C1j/summary.json` batch 18: `batch_exit` 2, `driver_exit` 5; `C1j/run-b18.txt`). The
  in-flight job (355) was written as an `ATTEMPT_INTERRUPTED` earlier attempt when batch 19 resumed the stream, and
  its next attempt completed (as in C0 batch 21). Nothing was rerun selectively: the resume path is the driver's
  ordinary one, and the earlier attempt stays in the stream.
- An unrelated project on the same host asked for a quiet host twice while a batch was running (its marker appeared at
  2026-12-06 02:14Z, about 3 minutes into batch 18, and at 07:37:31Z, near the end of batch 19). The post-batch
  records of both batches are DENIED for that reason only (item 5). No batch started while the marker was present;
  batches 19 and 20 were admitted at 07:25:49Z and 10:08:50Z, after it was gone. The GPU process lists in both post-batch
  records show only desktop graphics processes, and no tau2 metric is a timing measure, so this does not change any
  count.
- Exclusivity: the monitor sampled the host every ~15 s during every batch and recorded no build, test or worker
  process from other Holdfast work (22 monitors, maximum 0; see the end of `gpu-admission.txt`). Two kinds of
  process lines are reported there as what they were. In batches 1 and 16 the session that started the batches
  followed the block log with `tail -F` and a line filter (22 samples each); these are read-only and did no build,
  test or GPU work. In batch 20 the first sample listed the batch's own benchmark process (`local_batch.py` on the C1j
  manifest): it started inside the monitor's ~6 s confirmation window, after the monitor's snapshot of the batch's
  process tree. Container counts in the admission records cover both the rootful Docker daemon and the rootless
  daemon of the Holdfast runner.
