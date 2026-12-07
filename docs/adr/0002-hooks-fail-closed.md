# ADR 0002: Hooks fail closed

- Status: accepted
- Scope: `packages/runtime/src/hooks.ts`, `packages/hooks` (built-in hooks and the replay CLI),
  `packages/guard`

## Context

Keel's injection defenses (capability lists, a frozen plan, session taint, value-level provenance) were
wired directly into its loop and into a separate benchmark bridge. Holdfast needed them, and new checks such
as JSON repair and write-staleness, to run at defined points of every session in both kernel modes, to be
switchable per profile, and to leave an audit trail. A check that times out or crashes must not silently let
a tool call through: a slow or broken defense would then be indistinguishable from no defense.

## Decision

Hooks are functions registered for one of ten events: `SessionStart`, `PreModel`, `PostModel`, `PreTool`,
`PostTool`, `PreCompact`, `PostCompact`, `SubagentStart`, `SubagentStop`, `SessionEnd`. A hook returns one
of four decisions: `allow`, `deny`, `ask` (needs human approval) or `modify` (rewrite arguments or output).
`ask` and `modify` are accepted only on `PreTool` and `PostTool`; any other unsupported decision kind is
treated as `deny`.

- Hooks run in the order the profile lists them; the first decision that is not `allow` wins. A profile must
  name only registered hooks, each exactly once.
- Each hook gets a timeout, 2 s by default (`DEFAULT_HOOK_TIMEOUT_MS`). A timeout, a thrown error or a
  malformed decision is a **deny** on every event whose name does not start with `Post`. On `Post*` events,
  which observe something that already happened, the error is recorded and the run continues.
- Every decision is written to `run_events` as a `hook` event (hook, event, decision, a reason of at most 200
  characters, duration, sequence number, error) and exported as a `holdfast.hook` span event.
- A `PreTool` `modify` patch is re-validated against the tool's schema; a patch that does not parse is a
  deny. An `ask` stops the run as `NEEDS_APPROVAL` (shown as `WAITING_APPROVAL` by the sessions API);
  `POST /v1/sessions/:id/resume` supplies the approval and the run continues from its checkpoint.

The guard became hooks without changing its policies. `guardHooks(mode, host)` in
`packages/hooks/src/builtin/guard.ts` returns one hook per mode (`capability`, `plan`, `taint`, `provenance`,
`all`, `all-prov`) on `PreTool` and `PostTool`, built on the same state machine as the C0 benchmark bridge.
Provenance's identifier index is stored in the checkpoint (`session.provenanceIndex`), not re-derived from
messages, so it survives compaction and reset (ADR 0003).

Parity with Keel was checked by replay: `packages/hooks/src/cli/replay.ts` feeds recorded guard events
through the hook, and `services/bench-adapters/replay_guard.py` compares its decisions with the ones Keel
recorded in its AgentDojo evidence.

`json-repair` is a `PostModel` hook: when tool-call arguments do not parse or do not match the schema, it
denies with the validation error, and step mode asks the model to rewrite the call once before returning
upstream.

## Consequences

- A broken or slow pre-action check blocks the action instead of passing it. The cost is availability: a hook
  that is consistently slow fails runs, and the 2 s default has to suit every hook on the path.
- Every allow, deny and ask is in the run's event log, so a blocked or approved action can be explained after
  the fact.
- Because the provenance index lives in the checkpoint, the guard's view of which identifiers came only from
  untrusted free text is the same before and after compaction.
- In step mode the benchmark, not the kernel, executes tools. The kernel evaluates the guard and returns its
  verdicts in the response's `decisions`; the adapter (`holdfast_guard.py`) enforces them, and it fails
  closed when it sent a host but finds no decision for a tool. The guard therefore stops a call in both
  modes, but in step mode the enforcement point is the adapter.

## Known gaps

- Fail-closed covers every non-`Post` event, not only `PreTool` and `PreModel`. A `SessionEnd` deny is
  recorded but cannot change a run that has already ended.
- An explicit `deny` on a `Post*` hook still fails the run; only errors are "logged only" there.
- In loop mode `json-repair` does not retry: a `PostModel` deny ends the run with `MODEL_ERROR`. The retry
  exists only in step mode, which is where it was measured (τ²-bench, profile C1j).
- The `audit` hook is never listed in a profile; the event log written by the kernel is the audit trail.
