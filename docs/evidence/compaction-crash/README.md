# Compaction crash recovery

`faults.json` is written by `packages/context/test/compact.crash.test.ts` (also run by `make test`). The command, git SHA, machine (`platform/arch/cpu model`, no hostname) and node version are recorded with the cases. A failed case stays in the denominator.

## Cases

Twelve cases: loop or step, compact or reset, and one of `after_summary`, `after_artifact`, `before_swap`. The child sets `HOLDFAST_FAILPOINT` to that name. `failpoint` writes `FAILPOINT <compact|reset>/<name>` and then sends SIGKILL. The pre-image P is the checkpoint after the seeded side effect and before the swap. The control child resumes P with no failpoint and produces post-image C.

## Checks

- (a) After the kill, `runs.budget_json` deep-equals P and there are no `PreCompact` or `PostCompact` rows.
- (b) Compaction artifacts linked to the run: none for reset and for compact/`after_summary`; exactly C's summary sha for compact/`after_artifact` and compact/`before_swap`.
- (c) The resume exits 0, leaves one consecutive PreCompact/PostCompact pair, the same `compactionId` as C, and a `budget_json` that deep-equals C.
- (d) `effect_counter` does not increase across the crash plus the resume.
- (e) `autoRecovered` is the conjunction of SIGKILL, the failpoint line, and (a) through (d).

## Section 0.10

`duplicateSideEffects` is the sum of (d). `automaticRecoveryRatio` is `autoRecovered / cases run`. `manualReviewsByReason` counts resumed results whose status is `NEEDS_APPROVAL`, keyed by `errorCode`. `recoveryMs.p50` and `recoveryMs.p95` use the nearest-rank method on the recorded resume times.
