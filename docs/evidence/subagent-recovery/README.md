# Sub-agent crash recovery

`faults.json` is written by `packages/agents/test/spawn.crash.test.ts`. The command, git SHA, machine (`platform/arch/cpu model`, no hostname) and node version are recorded with the cases. A failed case stays in the denominator.

`make test` runs the same nine cases and the same assertions on every run, including `duplicateSideEffects === 0` and the 8/9 ratio. It writes that run's report to `build/subagent-recovery/faults.json` and leaves this directory unchanged. This file and the Section 0.10 block below change only when the test runs with `HOLDFAST_WRITE_SUBAGENT_EVIDENCE=1`, which is how they were produced.

The run recorded here is `HOLDFAST_WRITE_SUBAGENT_EVIDENCE=1 pnpm --filter agents exec vitest run test/spawn.crash.test.ts` at git SHA `b8829479e53f96842d924fe77e8939ed7f7f0ba8` on `linux/x64/13th Gen Intel(R) Core(TM) i9-13900K`, node `v20.20.2`. Each case is a worker killed with SIGKILL at one failpoint, then resumed in a second worker.

## Cases

- `after_intent`: killed after the parent decides to spawn, before any child row or grant. Resume creates one child and posts once.
- `after_reserve`: killed after the child row, the grant, and `subagent_start` are committed, before the child runs. Resume reattaches by `spawn_key` and does not reserve again.
- `child_before_baseline`: killed inside `fixture_write` before the effect baseline is committed. Resume treats the action as absent and posts once.
- `child_before_post`: killed after the baseline commits and before the POST. Resume sees `count == n` and posts once.
- `after_child_effect`: killed after the POST and before the action is marked succeeded. Resume sees `count == n + 1` and does not post again.
- `before_settle`: killed after the child is terminal and before the parent is charged. Resume settles the same child without taking a slot.
- `after_settle`: killed after `subagent_settled` commits and before `spawn_agent` returns. Resume returns the stored result.
- `after_parent_mark`: killed after the parent's spawn action is marked succeeded and before the parent checkpoint is saved. The settled charge is already in `run_budgets`. Resume admits no further model call and ends `BUDGET_EXCEEDED`. No fixture POST.
- `ambiguous_effect`: same kill as `after_child_effect`, then one foreign POST makes the count `n + 2`. Lookup is undefined, so the child and the parent end `NEEDS_APPROVAL` / `ACTION_UNKNOWN` and the grant stays reserved. This case is a manual review.

## Section 0.10

From `faults.json` for that run:

- `duplicateSideEffects`: 0. Sum of `max(0, ownPosts - 1)` over the cases with a fixture intent. `after_parent_mark` is excluded. `ambiguous_effect` counts one own POST.
- `automaticRecoveryRatio`: 8/9 (0.8888888888888888). 8 cases reached the expected terminal status with one fixture POST where a POST was required. `ambiguous_effect` is not auto-recovered.
- `manualReviewsByReason`: `{"child:ACTION_UNKNOWN":1}`.
- `recoveryMs.p50`: 404. `recoveryMs.p95`: 492. Nearest-rank over the nine resume durations.

## Mutation

This command is not part of `make test`. It replaces `reserveStrategy` with a lost update: `lock` does nothing, and `reserve` checks the limit on a plain SELECT then writes `reserved + grant` as an absolute value.

```
HOLDFAST_MUTATION=reserve-read-write .tools/pnpm/node_modules/.bin/pnpm --filter agents exec vitest run test/spawn.test.ts -t '10 concurrent spawns'
```

Expected failure: the lost update admits more than 3 children, and the budget invariant trigger raises when later settles drive `reserved` below 0. A run of that command on this worktree exited 1. The assertion that expects 3 `succeeded` results received 1. Workers that hit the invariant do not return a `SpawnResult`.
