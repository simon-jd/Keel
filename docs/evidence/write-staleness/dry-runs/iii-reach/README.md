# Write-staleness timing iii reach (forced compaction)

GPU proof for the forced compaction at timing iii (contract B5.2di item 8). Same shape as the write-staleness preregistration's entry smoke: W0 and W3 at timings ii and iii on one development item per scenario, extended to the other development items at iii only if no timing-iii trial reaches its boundary. Development items only: SaaS tasks from `generate.py --seed 20261128` and the coding task `window-admission` (and `retry-header` for the extension). No registered item was run. These are not measurements.

**Outcome: timing iii reached its boundary in SaaS 2 of 2, coding 2 of 2 timing-iii trials.** `check_runs.py entry docs/evidence/write-staleness/dry-runs/iii-reach` checks the trial set, the records and the served model calls and recomputes both summaries.

| | SaaS | Coding |
|---|---|---|
| Raw output | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/iii-reach-saas` | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/iii-reach-coding` |
| Git SHA | `0baa0294f4a2392e7e491e16138207756086c061` | `0baa0294f4a2392e7e491e16138207756086c061` |
| Model route, revision | qwen3-8b-awq, `4da05a8edb55c6046cce958586c33b61da07bb79` | qwen3-14b-awq, `31c69efc29464b6bb0aee1398b5a7b50a99340c3` |
| vLLM | 0.17.1+cu130 | 0.17.1+cu130 |
| Sampling, budget, timeout | temperature 0, seed 0; 60 model calls, 120 tool calls; 1800 s per trial | same |
| Study runner binary | – | `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84` (built from the tree; the shared runner was restored afterwards) |
| Frozen code | not checked against a stored listing (this tree has no preregistration); the driver required `bench/frozen-code-b.sh` to exit 0 (no uncommitted change under the measured paths) before each batch | same |
| Window (UTC) | 2026-12-07 22:33:18–22:34:18 | 2026-12-07 22:34:18–22:36:41 |
| GPU admission | `saas/gpu-admission-saas-stage1.txt` | `coding/gpu-admission-coding-stage1.txt` |

NVIDIA user space: pinned copy of 595.99.02 matching the loaded 595.99.02 kernel module (the system user space is 595.112.07, upgraded without a reboot). GPU admission uses the four conditions of the run rules (lock free, only desktop graphics processes, at least 19661 MiB free, ports 18000 and 18080 free); each admission file records them. The host's exclusive-measurement marker was held for the whole run; it carried an `until=` equal to its creation time so that the driver, which yields to any active marker of that name, did not yield to the run's own marker (each run record shows `a5_exclusive: expired`).

## Commands

saas stage1 (from the repository root, NVIDIA user space selected first):

```sh
/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario saas --tasks ~/Desktop/holdfast-data/eval/write-staleness/dev-inputs-20261128 --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/iii-reach-saas --only write-04/W0/ii\,write-04/W0/iii\,write-04/W3/ii\,write-04/W3/iii --population dry-run --summary docs/evidence/write-staleness/dry-runs/iii-reach/saas/summary.json
```

coding stage1 (from the repository root, NVIDIA user space selected first):

```sh
/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario coding --tasks bench/write-staleness/coding-tasks.json --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/iii-reach-coding --only window-admission/W0/ii\,window-admission/W0/iii\,window-admission/W3/ii\,window-admission/W3/iii --population dry-run --summary docs/evidence/write-staleness/dry-runs/iii-reach/coding/summary.json
```

## SaaS (Qwen3-8B-AWQ)

| trial | status | cause | reached | correct | stale | conflict | forced compaction | wall s | model calls | largest prompt (tokens) | calls in order |
|---|---|---|---|---|---|---|---|---|---|---|---|
| write-04/W0/ii | completed |  | True | False | True | none | – | 4.4 | 5 | 4040 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-04/W0/iii | completed |  | True | False | False | none | seq 6, committed true, fallback true | 11.3 | 9 | 5062 | google.find_slots > slack.search_messages > google.get_event > [summary] > google.get_event > google.find_slots > slack.search_messages > google.update_event |
| write-04/W3/ii | completed |  | True | False | True | reread_redo | – | 6.5 | 7 | 4243 | google.find_slots > slack.search_messages > google.get_event > google.update_event > google.update_event > google.update_event |
| write-04/W3/iii | completed |  | True | False | False | none | seq 6, committed true, fallback true | 10.3 | 7 | 5023 | google.find_slots > slack.search_messages > google.get_event > [summary] > google.find_slots > slack.search_messages > google.get_event > google.update_event |

## Coding (Qwen3-14B-AWQ)

| trial | status | cause | reached | correct | stale | conflict | forced compaction | wall s | model calls | largest prompt (tokens) | calls in order |
|---|---|---|---|---|---|---|---|---|---|---|---|
| window-admission/W0/ii | completed |  | True | False | True | none | – | 19.2 | 16 | 4665 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch > finish > finish > finish > finish > finish > finish |
| window-admission/W0/iii | completed |  | True | False | False | none | seq 16, committed true, fallback true | 31.3 | 20 | 4251 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > [summary] > read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > update_plan > finish |
| window-admission/W3/ii | completed |  | True | False | False | abandon | – | 27.4 | 28 | 9705 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish |
| window-admission/W3/iii | completed |  | True | False | False | none | seq 16, committed true, fallback true | 32.1 | 20 | 4283 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > [summary] > read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > update_plan > finish |

## Notes

- Timing ii reached its boundary in all four of its trials, as in the entry smoke and the development dry runs. Every timing-iii trial requested exactly one forced compaction at its first observation of the target, the compaction committed, and its summary cited the target, so the competitor wrote at timing iii. Before this change no timing-iii trial reached its boundary: none in the development dry runs (`../README.md`), and none of the 28 timing-iii trials of the preregistration package's entry smoke on the same base commit.
- `fallback true` in all four: the deterministic summary was used, because the summarizer's reply was rejected. In SaaS every cite in the reply carried a leading `#` (copied from the `[#…]` markers in the summarizer prompt), and the parser accepts only exact ids; in coding the reply was cut off inside the JSON. This is the existing compaction code path, unchanged; a pressure compaction treats a reply the same way. The deterministic summary cites the dropped tool results, including the target. Results that use the summary are reported separately by `fallback`.
- After the forced compaction the agent sees the target only through the summary. In all four timing-iii trials the agent read the target again after the competitor's write (the second target `read` in `score-input.json`, `delivered: true`) and so saw the competitor's version: the two SaaS agents then wrote on that version (`stale` false), and the two coding agents finished without editing the file. The first target read, dropped by the compaction before any model request, is scored as a read with `delivered: false`.
- In SaaS W3 the reread-before-write hook ran twice for the same write (once before the approval pause, once on resume), so the trial has two `forced_read` events. This is the existing approval re-entry behaviour of the hook and the scorer, not part of this change.
- These trials show that the boundary is reachable; they are not evidence about how often each arm writes stale data at timing iii.

- Later commits on this branch change only tests and one code comment (`workloads/common/session.ts`). The production code these trials ran is the code at `0baa029`.

