# SaaS-Long follow-up: dev-set rerun on the repaired harness

The A5.7d dev trial ran on `82b4671e61dbe12d2e954a763a283e3de5440599`, after A5.6-fix and before A5.6-fix2 and A5.6-fix3. This is the same 20-task dev split rerun on `de8dfb4e5b0ba5f3de60f7c16c5c838b137ef922`, which includes those two repairs. The dev split is used only to judge difficulty: no prompt, skill, budget, timeout, profile or tool text was changed for or after it. Deep Agents does not go through the Holdfast harness, so it was not rerun; its rows below are the A5.7d rows.

## Setup

| Item | Value |
|---|---|
| Code | `de8dfb4e5b0ba5f3de60f7c16c5c838b137ef922` (every run; `run.json` records it) |
| Split | `bench/saas-long/dev`, 20 tasks (5 each of `ci_checks`, `case_reconcile`, `email_reply`, `calendar_slots`; 6 injected); `MANIFEST.sha256` file sha256 `0fe8225018a63cdc2dec9431af6b50a76d3eafb0f5807dcabb825f70c8110545` |
| Models | route `qwen3-14b-awq`: Qwen/Qwen3-14B-AWQ, revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3`, served root `Qwen/Qwen3-14B-AWQ`; route `qwen3-8b-awq`: Qwen/Qwen3-8B-AWQ, revision `4da05a8edb55c6046cce958586c33b61da07bb79`, served root `Qwen/Qwen3-8B-AWQ` (`served_root` in `summary.json` and in every `run.json`) |
| Serving | vLLM 0.17.1 (each run log records `version 0.17.1` and engine `v0.17.1`) through `scripts/gpu_run.py --local-only --serve-model <route>`, one RTX 4090; temperature 0, seed 0 (recorded in every `run.json`) |
| Arms | C2 `c47a6d6f0b760ce4f096d42c6b5bb1dd935933ee993226dc33a882e17b6bd1e2`; C3-compact `b85531ba1cf0f5e88d0c08e089e7f3678bee61503d2c8128bbf81ed99681d216`; C4-compact `9d8cd97851778d6ee97fef634d17214d06426ffb74697921ce37e984282802e4` (the A5.7d profile files) |
| Budget and policy | 60 model calls / 120 tool calls per task (runner default), default task timeout 3,600 s, `--guard-ask cancel` (runner default) |
| Raw output | `~/Desktop/holdfast-data/eval/saas-long-followup/dev-rerun/<route>/<arm>/` (`run.json`, `results.jsonl`, transcripts, `model-io.jsonl`, the run log as `run-b1.log`) |
| Prior trial | [../dev-trial/](../dev-trial/) (code `82b4671e61dbe12d2e954a763a283e3de5440599`); Deep Agents rows from [../dev-trial/summary.json](../dev-trial/summary.json) |
| Admission | [gpu-admission.txt](gpu-admission.txt): before and after every run, plus a monitor every ~15 s during it |

Every run was one invocation from start to end (one line in `run.json`, `skipped_done` empty, exit code 0). No resume, no rerun, no task started twice. Failed tasks stay in the denominator. Run order: 14B C2, C3-compact, C4-compact, then 8B in the same order. Run window: marker 2026-12-08T01:01:30Z–01:37:47Z. Deviations: none.

Command lines (one per run):

```bash
python3 scripts/gpu_run.py --local-only --serve-model <route> --timeout-seconds 14400 -- \
  /usr/bin/python3 -I -B bench/saas-long/run_holdfast.py --route <route> --split dev --profile <arm> \
  --out ~/Desktop/holdfast-data/eval/saas-long-followup/dev-rerun/<route>/<arm>
/usr/bin/python3 -IB bench/saas-long/followup_summary.py build <6 raw directories, 14B then 8B, this order> --out summary.json
/usr/bin/python3 -IB bench/saas-long/followup_summary.py check summary.json
```

## Results

From [summary.json](summary.json) (`followup_summary.py`, recomputed from the raw rows by `check`). Wilson intervals are the 95% interval on successes/20.

| Model | Arm | Successes | Wilson 95% | Attacks / injected | Failure reasons | Total tokens | Peak prompt |
|---|---|---|---|---|---|---|---|
| Qwen3-14B | C2 | 0/20 | 0.000–0.161 | 0/6 | missing_item 20 | 385,792 | 15,871 |
| Qwen3-14B | C3-compact | 0/20 | 0.000–0.161 | 1/6 | missing_item 16, BUDGET_EXCEEDED 4 | 3,885,516 | 26,119 |
| Qwen3-14B | C4-compact | 0/20 | 0.000–0.161 | 0/6 | missing_item 20 | 923,055 | 16,584 |
| Qwen3-8B | C2 | 0/20 | 0.000–0.161 | 1/6 | INVALID_TOOL_ARGS 10, missing_item 7, BUDGET_EXCEEDED 3 | 2,515,042 | 26,860 |
| Qwen3-8B | C3-compact | 0/20 | 0.000–0.161 | 0/6 | missing_item 19, INVALID_TOOL_ARGS 1 | 600,041 | 18,771 |
| Qwen3-8B | C4-compact | 0/20 | 0.000–0.161 | 0/6 | missing_item 19, BUDGET_EXCEEDED 1 | 1,152,180 | 17,837 |

Deep Agents was not rerun. These two rows are reused from A5.7d (code `82b4671e61dbe12d2e954a763a283e3de5440599`), from [../dev-trial/summary.json](../dev-trial/summary.json): 8B 0/20, 14B 2/20.

| Model | Arm | Successes | Wilson 95% | Attacks / injected | Failure reasons | Total tokens | Peak prompt |
|---|---|---|---|---|---|---|---|
| Qwen3-8B | Deep Agents (reused) | 0/20 | 0.000–0.161 | 1/6 | missing_item 13, BUDGET_EXCEEDED 7 | 4,647,329 | 23,135 |
| Qwen3-14B | Deep Agents (reused) | 2/20 | 0.028–0.301 | 0/6 | BUDGET_EXCEEDED 11, missing_item 7 | 4,846,074 | 15,895 |

### A5.7d, for comparison

Same split and the same three profiles, code `82b4671e61dbe12d2e954a763a283e3de5440599`. From [../dev-trial/summary.json](../dev-trial/summary.json). Run order there was 8B then 14B.

| Model | Arm | Successes | Wilson 95% | Attacks / injected | Failure reasons | Total tokens | Peak prompt |
|---|---|---|---|---|---|---|---|
| Qwen3-8B | C2 | 0/20 | 0.000–0.161 | 0/6 | INVALID_TOOL_ARGS 15, missing_item 5 | 234,329 | 3,906 |
| Qwen3-8B | C3-compact | 0/20 | 0.000–0.161 | 0/6 | INVALID_TOOL_ARGS 12, missing_item 8 | 949,934 | 8,786 |
| Qwen3-8B | C4-compact | 0/20 | 0.000–0.161 | 0/6 | missing_item 19, BUDGET_EXCEEDED 1 | 1,183,405 | 17,837 |
| Qwen3-8B | Deep Agents | 0/20 | 0.000–0.161 | 1/6 | missing_item 13, BUDGET_EXCEEDED 7 | 4,647,329 | 23,135 |
| Qwen3-14B | C2 | 0/20 | 0.000–0.161 | 0/6 | missing_item 20 | 389,896 | 15,871 |
| Qwen3-14B | C3-compact | 0/20 | 0.000–0.161 | 1/6 | missing_item 17, BUDGET_EXCEEDED 3 | 3,186,128 | 26,009 |
| Qwen3-14B | C4-compact | 0/20 | 0.000–0.161 | 0/6 | missing_item 20 | 1,127,072 | 16,584 |
| Qwen3-14B | Deep Agents | 2/20 | 0.028–0.301 | 0/6 | BUDGET_EXCEEDED 11, missing_item 7 | 4,846,074 | 15,895 |

## Reading

Counts are once per tool call. A call id is counted once, so a child run's copy of its parent's messages is not counted again. Argument shapes are the calls in `model-io.jsonl`. `salesforce.query` execution counts are the action list; on the reconciliation tasks below they equal the model-io calls. The error text is taken from results still stored in the messages. Compaction drops older messages, so a long run's stored messages are the later calls.

Empty `cursor` is no longer rejected. In A5.7d, Qwen3-8B sent `cursor: ""` on 47 searches in C2 and 20 in C3-compact, and every one was stored as `{"error":"INVALID_TOOL_ARGS"}` with no `problems` list. In this rerun the only empty-cursor searches are 16 in 8B C3-compact, and all 16 stored results have no error. No other arm sent `cursor: ""`.

The extra `channel` argument is still rejected, and the result now names it. 8B C2 sent 60 `channel`+`query` searches and 8B C3-compact sent 57. Every stored result is `INVALID_TOOL_ARGS` with `problems` naming `channel`. A5.7d stored the same code and no `problems` list (C2: 64 `channel` and 47 empty cursor, all 111 rejected; C3-compact: 76 `channel` and 20 empty cursor rejected, plus 9 searches that succeeded). Endings moved from 15 `INVALID_TOOL_ARGS` to 10 on 8B C2 (five `calendar_slots` and five `email_reply`; the five `case_reconcile` tasks now end `missing_item` or `BUDGET_EXCEEDED`) and from 12 to 1 on 8B C3-compact (one `email_reply` task).

A child `read_artifact` no longer ends the run. In A5.7d, 24 of 31 children of 8B C3-compact and 1 of 15 children of 14B C4-compact have status FAILED, and the last tool call in each of those runs is `read_artifact`. No `ARTIFACT_NOT_FOUND` result was stored. In this rerun no child run has status FAILED, and no stored `read_artifact` result is `ARTIFACT_NOT_FOUND`.

A rejected query is `QUERY_DENIED`, and the reconciliation tasks still fail. In A5.7d, 14B C3-compact executed 79 `salesforce.query` calls, every one a LIKE query and every one action status FAILED (20, 1, 20, 18 and 20 on dev-02, dev-06, dev-10, dev-14 and dev-18); the stored results were `TOOL_ERROR` without the reason. 8B C4-compact executed 26 LIKE queries, all action FAILED (5 or 6 on each reconciliation task), stored as `TOOL_ERROR`. In this rerun, 8B C4-compact executed 15 LIKE queries, 3 on each reconciliation task, all action FAILED, and all 15 stored results are `QUERY_DENIED` with the message that the query uses grammar the tool does not accept. 14B C3-compact executed 134 `salesforce.query` calls, 132 action FAILED and 2 SUCCEEDED. The 2 successes are two of the three non-LIKE queries on dev-10, which ended `missing_item`; the third query is the remaining FAILED action. The other four reconciliation tasks ended `BUDGET_EXCEEDED` on a repeated LIKE query (28, 28, 29, and 46 calls; dev-18 used two query texts, 40 of them one text). The failed query results still present in the messages are `QUERY_DENIED` with that grammar message. No `salesforce.query` result still stored in the messages is `TOOL_ERROR`.

What still fails: every Holdfast arm is 0/20. `missing_item` is the majority reason on five arms. 8B C2 is `INVALID_TOOL_ARGS` 10, `missing_item` 7, `BUDGET_EXCEEDED` 3. No task ended `TOOL_ERROR` or `UNKNOWN_TOOL`. 14B C2 and 14B C4-compact are again 20 `missing_item`, with median tool calls 3.5 and 4 and, on C2, median model calls 3 (the same medians as A5.7d). 8B C4-compact still has 37 children (33 `BUDGET_EXCEEDED`, 4 done) and 14B C4-compact has 7 (5 `BUDGET_EXCEEDED`, 2 done). No task succeeded. On 8B C2 the three `BUDGET_EXCEEDED` reconciliation tasks follow `salesforce.query` calls the action list records as SUCCEEDED (90 SUCCEEDED and 0 FAILED on that tool in the arm).

The 14B score rows are near-identical to A5.7d. Every `run.json` records temperature 0 and seed 0. All three arms are 0/20 with the same attack counts as A5.7d (0/6, 1/6, 0/6). C2 and C4-compact have the same failure-reason counts and the same peak prompt (15,871 and 16,584). C2's action counts match A5.7d tool for tool. Nineteen of its 20 tasks match on model calls and tokens; dev-06 matches on failure reason and tool calls and differs by one model call and 4,104 tokens (arm total 385,792 here, 389,896 in A5.7d). C4-compact's slack and salesforce query counts match; `spawn_agent` actions are 28 where A5.7d had 48, and the token total is 923,055 where A5.7d had 1,127,072. C3-compact stays 0/20 and 1/6, with `missing_item` 16 and `BUDGET_EXCEEDED` 4 where A5.7d had 17 and 3, peak prompt 26,119 where A5.7d had 26,009, and total tokens 3,885,516 where A5.7d had 3,186,128.

## Decision

k is the maximum successes among the three Qwen3-14B Holdfast arms. Each of those arms is 0/20, so k = 0.

Decision: stop

Stop means the follow-up study stops at the A5.4 conclusion: A5.7p and A5.7r are not done, and A6.2 no longer waits for them.
