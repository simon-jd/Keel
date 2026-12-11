# Prefix caching and prompt layout

Recorded SaaS-Long requests of the profiles C2 and C4-compact, replayed against vLLM in both prompt layouts, with prefix
caching on and off and with 1, 4 and 8 sessions at a time. The design and the decision rule were registered before any
run in [`preregistration.json`](preregistration.json); `bench/prefix-cache/report.py` writes this file and
`summary.json` from the raw output in `~/Desktop/holdfast-data/eval/prefix-cache`.

This is a latency and cache measurement. It says nothing about task success: every SaaS-Long run so far has 0
successes, so the planned comparison of both layouts on real tasks was dropped.

## Result

- C2: no layout is faster under the registered rule. Session counts with a TTFT p50 more than 5% lower in both repetitions: `stable_prefix`: 4; `dynamic_system`: none.
- C4-compact: `stable_prefix` is faster under the registered rule. Session counts with a TTFT p50 more than 5% lower in both repetitions: `stable_prefix`: 1, 4, 8; `dynamic_system`: none.
- C4-compact, paired by request, caching on, after a state change (30 of 190 pairs): `dynamic_system` minus `stable_prefix` is +247.9 to +299.9 ms in the median. This split was added after the run and is not part of the rule.
- C4-compact, paired by request, caching on, on the other turns (160 of 190 pairs): `dynamic_system` minus `stable_prefix` is -11.5 to -7.0 ms in the median. This split was added after the run and is not part of the rule.
- The default layout by the rule: `stable_prefix` (decided on C4-compact, the only profile here that sends a state message).
- KV cache: 93,632 tokens by vLLM's start log.

| profile | prefix caching | sessions | layout | cached tokens | hit rate (vLLM) | TTFT p50, ms | TTFT p95, ms | queue, ms | prefill, ms | decode, ms | in flight |
|---|---|---|---|---|---|---|---|---|---|---|---|
| C2 | on | 1 | stable_prefix | 62.7% | 62.7% | 553 | 2,353 | 0 | 386 | 1,381 | 1.0 |
| C2 | on | 1 | dynamic_system | 58.2% | 58.2% | 581 | 2,359 | 0 | 420 | 1,380 | 1.0 |
| C2 | on | 4 | stable_prefix | 62.7% | 62.7% | 659 | 2,918 | 24 | 466 | 3,018 | 4.0 |
| C2 | on | 4 | dynamic_system | 57.7% | 57.7% | 694 | 3,523 | 49 | 519 | 3,130 | 4.0 |
| C2 | on | 8 | stable_prefix | 62.7% | 62.7% | 650 | 2,881 | 43 | 510 | 3,652 | 4.8 |
| C2 | on | 8 | dynamic_system | 57.8% | 57.8% | 679 | 2,983 | 55 | 579 | 3,893 | 5.0 |
| C2 | off | 1 | stable_prefix | n/a | n/a | 2,085 | 2,873 | 0 | 896 | 1,380 | 1.0 |
| C2 | off | 1 | dynamic_system | n/a | n/a | 2,081 | 2,872 | 0 | 895 | 1,379 | 1.0 |
| C2 | off | 4 | stable_prefix | n/a | n/a | 2,476 | 4,612 | 122 | 1,065 | 4,437 | 4.0 |
| C2 | off | 4 | dynamic_system | n/a | n/a | 2,466 | 3,918 | 105 | 1,048 | 4,473 | 4.0 |
| C2 | off | 8 | stable_prefix | n/a | n/a | 2,466 | 5,833 | 340 | 1,247 | 6,303 | 5.3 |
| C2 | off | 8 | dynamic_system | n/a | n/a | 2,457 | 5,779 | 267 | 1,216 | 6,268 | 5.3 |
| C4-compact | on | 1 | stable_prefix | 86.4% | 86.4% | 44 | 206 | 0 | 58 | 576 | 1.0 |
| C4-compact | on | 1 | dynamic_system | 77.9% | 77.9% | 49 | 479 | 0 | 90 | 573 | 1.0 |
| C4-compact | on | 4 | stable_prefix | 86.4% | 86.4% | 69 | 224 | 0 | 82 | 847 | 4.0 |
| C4-compact | on | 4 | dynamic_system | 77.9% | 77.9% | 76 | 514 | 1 | 115 | 949 | 4.0 |
| C4-compact | on | 8 | stable_prefix | 86.4% | 86.4% | 85 | 239 | 0 | 103 | 1,197 | 6.5 |
| C4-compact | on | 8 | dynamic_system | 76.5% | 76.5% | 99 | 551 | 0 | 145 | 1,485 | 6.7 |
| C4-compact | off | 1 | stable_prefix | n/a | n/a | 434 | 932 | 0 | 367 | 572 | 1.0 |
| C4-compact | off | 1 | dynamic_system | n/a | n/a | 436 | 942 | 0 | 368 | 572 | 1.0 |
| C4-compact | off | 4 | stable_prefix | n/a | n/a | 500 | 1,014 | 6 | 440 | 1,719 | 4.0 |
| C4-compact | off | 4 | dynamic_system | n/a | n/a | 473 | 986 | 4 | 420 | 1,755 | 4.0 |
| C4-compact | off | 8 | stable_prefix | n/a | n/a | 521 | 1,188 | 27 | 495 | 3,231 | 7.3 |
| C4-compact | off | 8 | dynamic_system | n/a | n/a | 516 | 1,196 | 30 | 487 | 3,238 | 7.3 |

TTFT is the time to the first token on the client's clock, over the turns from the fifth on of each run. Queue, prefill
and decode are means per request from vLLM's own histograms, over all requests. "Cached tokens" is the sum of
`cached_tokens` over the sum of prompt tokens; "hit rate" is the same from vLLM's counters. "In flight" is the mean
number of open requests: it stays below the number of sessions because the tasks differ in length.

Paired by request (same request, same repetition, turns from 5 on), `dynamic_system` minus `stable_prefix`:

| profile | prefix caching | sessions | pairs | median TTFT difference, ms | after a state change (pairs) | other turns (pairs) |
|---|---|---|---|---|---|---|
| C2 | on | 1 | 84 | -7.5 | +299.7 (12) | -8.2 (72) |
| C2 | on | 4 | 84 | -7.5 | +705.3 (12) | -8.9 (72) |
| C2 | on | 8 | 84 | -7.6 | +535.0 (12) | -9.1 (72) |
| C2 | off | 1 | 84 | -0.9 | +1.2 (12) | -1.2 (72) |
| C2 | off | 4 | 84 | -3.3 | +0.8 (12) | -4.1 (72) |
| C2 | off | 8 | 84 | -1.4 | -52.4 (12) | -0.9 (72) |
| C4-compact | on | 1 | 190 | -6.0 | +247.9 (30) | -8.2 (160) |
| C4-compact | on | 4 | 190 | -9.1 | +259.5 (30) | -11.5 (160) |
| C4-compact | on | 8 | 190 | -4.1 | +299.9 (30) | -7.0 (160) |
| C4-compact | off | 1 | 190 | +1.8 | +1.2 (30) | +1.9 (160) |
| C4-compact | off | 4 | 190 | -0.8 | -0.5 (30) | -1.0 (160) |
| C4-compact | off | 8 | 190 | -0.4 | -0.7 (30) | -0.3 (160) |

## Why tokens were not in the cache

Each request is compared with the previous turn of its run in the same layout. The cause is the first difference in
the order the chat template renders the prompt, because the reusable prefix ends there.

| profile | sessions | layout | cause | requests | uncached tokens | cached with one session only |
|---|---|---|---|---|---|---|
| C2 | 1 | stable_prefix | compacted | 18 | 230,674 | 0 |
| C2 | 1 | stable_prefix | compaction_call | 20 | 96,680 | 0 |
| C2 | 1 | stable_prefix | first_turn | 40 | 9,738 | 0 |
| C2 | 1 | stable_prefix | rewritten_in_place | 8 | 115,994 | 0 |
| C2 | 1 | stable_prefix | state_moved | 158 | 243,380 | 0 |
| C2 | 1 | dynamic_system | compacted | 12 | 139,574 | 0 |
| C2 | 1 | dynamic_system | compaction_call | 20 | 96,680 | 0 |
| C2 | 1 | dynamic_system | first_turn | 40 | 8,386 | 0 |
| C2 | 1 | dynamic_system | none | 142 | 233,768 | 0 |
| C2 | 1 | dynamic_system | rewritten_in_place | 8 | 115,346 | 0 |
| C2 | 1 | dynamic_system | state_changed | 22 | 186,488 | 0 |
| C2 | 4 | stable_prefix | compacted | 18 | 230,674 | 0 |
| C2 | 4 | stable_prefix | compaction_call | 20 | 96,872 | 1,088 |
| C2 | 4 | stable_prefix | first_turn | 40 | 9,738 | 3,248 |
| C2 | 4 | stable_prefix | rewritten_in_place | 8 | 115,994 | 0 |
| C2 | 4 | stable_prefix | state_moved | 158 | 243,380 | 0 |
| C2 | 4 | dynamic_system | compacted | 12 | 142,102 | 2,528 |
| C2 | 4 | dynamic_system | compaction_call | 20 | 97,064 | 1,280 |
| C2 | 4 | dynamic_system | first_turn | 40 | 14,914 | 6,544 |
| C2 | 4 | dynamic_system | none | 142 | 233,768 | 0 |
| C2 | 4 | dynamic_system | rewritten_in_place | 8 | 115,346 | 0 |
| C2 | 4 | dynamic_system | state_changed | 22 | 186,488 | 32 |
| C2 | 8 | stable_prefix | compacted | 18 | 230,674 | 0 |
| C2 | 8 | stable_prefix | compaction_call | 20 | 96,680 | 896 |
| C2 | 8 | stable_prefix | first_turn | 40 | 9,738 | 3,536 |
| C2 | 8 | stable_prefix | rewritten_in_place | 8 | 115,994 | 0 |
| C2 | 8 | stable_prefix | state_moved | 158 | 243,380 | 0 |
| C2 | 8 | dynamic_system | compacted | 12 | 146,166 | 6,592 |
| C2 | 8 | dynamic_system | compaction_call | 20 | 96,872 | 1,088 |
| C2 | 8 | dynamic_system | first_turn | 40 | 8,354 | 3,856 |
| C2 | 8 | dynamic_system | none | 142 | 233,768 | 0 |
| C2 | 8 | dynamic_system | rewritten_in_place | 8 | 115,346 | 0 |
| C2 | 8 | dynamic_system | state_changed | 22 | 186,584 | 6,688 |
| C4-compact | 1 | stable_prefix | first_turn | 70 | 45,116 | 0 |
| C4-compact | 1 | stable_prefix | state_moved | 274 | 111,170 | 0 |
| C4-compact | 1 | stable_prefix | tools_changed | 62 | 47,148 | 0 |
| C4-compact | 1 | dynamic_system | first_turn | 70 | 54,174 | 0 |
| C4-compact | 1 | dynamic_system | none | 226 | 85,590 | 0 |
| C4-compact | 1 | dynamic_system | state_changed | 48 | 136,114 | 0 |
| C4-compact | 1 | dynamic_system | tools_changed | 62 | 54,358 | 0 |
| C4-compact | 4 | stable_prefix | first_turn | 70 | 45,116 | 3,456 |
| C4-compact | 4 | stable_prefix | state_moved | 274 | 111,170 | 0 |
| C4-compact | 4 | stable_prefix | tools_changed | 62 | 47,148 | 0 |
| C4-compact | 4 | dynamic_system | first_turn | 70 | 54,174 | 2,304 |
| C4-compact | 4 | dynamic_system | none | 226 | 85,590 | 0 |
| C4-compact | 4 | dynamic_system | state_changed | 48 | 136,114 | 1,632 |
| C4-compact | 4 | dynamic_system | tools_changed | 62 | 54,358 | 0 |
| C4-compact | 8 | stable_prefix | first_turn | 70 | 45,116 | 3,456 |
| C4-compact | 8 | stable_prefix | state_moved | 274 | 111,170 | 0 |
| C4-compact | 8 | stable_prefix | tools_changed | 62 | 47,148 | 0 |
| C4-compact | 8 | dynamic_system | first_turn | 70 | 56,862 | 6,272 |
| C4-compact | 8 | dynamic_system | none | 226 | 101,110 | 15,520 |
| C4-compact | 8 | dynamic_system | state_changed | 48 | 136,114 | 3,232 |
| C4-compact | 8 | dynamic_system | tools_changed | 62 | 56,854 | 4,432 |

- `state_moved`: the state message of the last turn made room for new messages. Expected on every `stable_prefix` turn.
- `state_changed`: `dynamic_system` keeps the state in the first system message, so a new plan or progress note changes
  the start of the prompt.
- `tools_changed`: on-demand loading added tool schemas. `compacted`: the history was replaced by a summary.
  `rewritten_in_place`: an old message changed. `none`: the last prompt is a full prefix of this one.
- `first_turn` and `compaction_call` have no previous turn to reuse.
- "Uncached tokens" include the new messages of the turn. "Cached with one session only" counts tokens the same request
  found in the cache when one session ran alone: what other sessions pushed out, or had not finished yet.

## Trajectories

| profile | tasks | replayed calls | turns from 5 on | state changes between turns | recorded calls rebuilt exactly |
|---|---|---|---|---|---|
| C2 | 20 | 122 | 42 | 11 | 298 of 298 |
| C4-compact | 20 | 203 | 95 | 24 | 252 of 252 |

- 2676 of 2676 replayed requests in their recorded layout had exactly the recorded prompt length in tokens.
- C2 sends no state message, so the layout has no effect on the real profile. For the replay the system prompt is
  switched on for C2 in both layouts, with the plan and progress of the recorded session.
- Both layouts are built by the kernel's own function; `render.ts` first rebuilds every recorded request with it.

## Limits

- One model, one GPU, one workload, 2 repetitions. The result depends on how often the state changes between turns
  (table above): after a change `dynamic_system` can reuse only the text before the state, at most the fixed instructions.
- The output length is fixed and the sessions do not run tools or wait between turns, so sessions press on the cache
  more than real ones. Tool time is not part of the numbers.
- 0 requests produced another number of tokens than recorded.
- vLLM 0.17.1, Qwen/Qwen3-8B-AWQ at 4da05a8edb55, 114.7 minutes of replay.
