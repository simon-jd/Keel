# ADR 0006: Reconciling calls whose outcome is unknown

- Status: accepted
- Scope: `packages/runtime` (`actions.ts`, `kernel.ts`, `store.ts`), `packages/mcp-servers/common` (action
  journal, `/actions/lookup`), `packages/executor` (types, reconciler, runner client, `explain` CLI),
  `workloads/data`, `services/api/src/routes/sessions.ts`

## Context

A side-effecting call can time out, lose its reply, or be cut off by a crash of the calling process after the
receiver acted. The caller then does not know whether the effect happened. Retrying can post a message twice,
update a case twice or re-run a job; giving up can drop an approved action. This applies to SaaS writes, MCP
Tasks, the plan B runner's operations and LakeBridge refreshes alike, so the rule has to be one rule.

## Decision

Every side-effecting call carries an **idempotency key that stands for one business intent**. The harness
generates it, writes it to Postgres before the first attempt, and never shows it to the model, so the key
stays the same when the model repeats the call on a later turn or a different control process resumes the
run. The same arguments sent again as a new user request are a new intent with a new key.

- Kernel tool calls: `actionKey = hash([runId, stepSeq, tool, args])`, reserved as a `PENDING` row in
  `actions` in the same transaction as the checkpoint, before the call (with a `PreTool` `modify`, the
  rewritten arguments).
- Runner operations: the caller-generated `operationId` (the action key for the first attempt).
- LakeBridge refreshes: the Bridge `idempotency_key`, derived from the intent and stripped from what the model
  sees.

After a timeout, disconnect or kill, the outcome is decided in this order:

1. **Proven done** (a receipt or a terminal state): record the result. On resume, a `PENDING` row becomes
   `UNKNOWN`; the tool's lookup (for MCP servers, `/actions/lookup`, answered from the server's action journal
   or the provider) returning `done` marks it `SUCCEEDED` without calling again.
2. **Proven never executed, or the receiver deduplicates by our key**: resend with the same key. A lookup
   returning `absent` re-runs the call with the same key; the runner and the MCP journals return the first
   result for a repeated key.
3. **Read-only**: resend; a repeated read is counted as a duplicate run, not a duplicate side effect.
4. **Anything else**: keep the action `UNKNOWN` and stop the session as `NEEDS_APPROVAL` with reason
   `ACTION_UNKNOWN` (shown as `WAITING_APPROVAL`), so a person checks before anything is resent.

The executor interface (`packages/executor`, mirroring the runner's `RunnerService`) adds the caller's side
of the rule: a `startOperation` that times out or disconnects is never retried; the caller calls
`inspectOperation` once, and if that still finds nothing the operation is `UNKNOWN` until the next
reconciliation. Each workspace has at most one operation in flight and requires the expected revision. The
reconciler's outcomes are `receipt`, `resent`, `pending` (wait, with a reason such as `start_uncertain` or
`missing_terminal_receipt`) and `manual` (with a reason such as `runner_record_lost` or
`reconciliation_required`).

The `explain` command (`packages/executor/src/cli/explain.ts`, by `--operation-id` or `--session-id`; see
the [executor README](../../packages/executor/README.md)) prints one timeline across the harness, runner,
MCP and Bridge records and says whether the effect happened and whether anyone still has to act.

## Consequences

- Every fault test reports the same four numbers: duplicate side effects (must be 0), the share recovered
  automatically, manual reviews by reason, and recovery time p50 and p95. Results:
  [compaction crashes](../evidence/compaction-crash/README.md) 0 duplicates, 12 of 12 automatic;
  [MCP Tasks](../evidence/mcp-tasks/faults.md) 0 duplicates, 6 of 8 automatic;
  [sub-agent recovery](../evidence/subagent-recovery/README.md) 0 duplicates, 8 of 9 automatic, 1 sent to
  review (`ACTION_UNKNOWN` after an ambiguous effect);
  [cross-plane faults](../evidence/cross-plane-faults/README.md) 0 duplicates, 25 of 30 automatic, 5 sent to
  review as `reconciliation_required`; the [lost-reply incident](../evidence/incidents/lost-reply/README.md)
  0 duplicates and no manual review.
- The unrecoverable cases cost a person's attention instead of a duplicate effect. That is the intended trade:
  a call is resent only when a record proves it safe.
- Keys are persisted before the first attempt, so recovery never depends on the model reproducing a call.

## Known gaps

- Rule 3 applies only where a lookup exists. MCP pool tools have one only on HTTP servers configured with
  approvals; a read-only call to any other server that is cut off stays `UNKNOWN` and goes to review.
- The kernel counts no duplicate reads at run time; the duplicate-run counts exist only in the fault-test
  evidence.
- The runtime uses the single reason code `ACTION_UNKNOWN`; the detailed reasons are in the executor's
  reconciliation records and in `explain`.
