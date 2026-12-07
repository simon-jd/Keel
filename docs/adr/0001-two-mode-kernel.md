# ADR 0001: One kernel, two modes (loop and step)

- Status: accepted
- Scope: `packages/runtime` (kernel, step sessions, profiles), `services/api/src/routes/agent.ts` and `sessions.ts`

## Context

Keel had a single agent loop (`runAgent`) that executed every tool itself, plus a stateless
`POST /v1/agent/step` route that the AgentDojo, τ²-bench and BFCL adapters call once per model turn while
the benchmark executes the environment's tools. The harness features added for Holdfast (hooks, context
management, sub-agents, skills, on-demand tool loading) had to be measured on those public benchmarks with
their unchanged adapters and scorers, and also on SaaS-Long, where Holdfast runs the whole task against MCP
servers. Two separate implementations would have meant two copies of every feature and no guarantee that the
benchmark numbers describe the code that runs in a session.

Keel's own behaviour had to stay reproducible as the comparison baseline (profile C0), including the
`413 INPUT_LIMIT` response of the step route.

## Decision

One kernel, `createHarness(cfg)` in `packages/runtime/src/kernel.ts`, returns a `Harness` with three
methods:

- `run(runId, task)`: **loop mode**. The kernel executes every tool call. External tools are whatever
  `Tool` objects the caller passes in `cfg.tools`; sessions and workloads pass MCP-backed tools
  (`McpClientPool`) or, in plan B, runner-backed tools through the executor interface.
- `step(sessionId, req)`: **step mode**, behind `POST /v1/agent/step`. External tool calls go back to the
  upstream benchmark, which executes them. The kernel executes only its own internal tools and keeps going
  until the model produces an external call or a final answer, then returns.
- `resume(runId)`: continue a loop run from its Postgres checkpoint after a crash or an approval.

Features are `HarnessExtension` objects (`name`, `internalTools`, `hooks`, `systemPromptSection`,
`prepareContext`, and `unknownToolHint`, which in loop mode adds a correcting hint when the model calls a tool
name that is not offered). Context management, sub-agents, skills and tool search are extensions; the kernel
does not know about any of them.

Tools come in two classes:

- **Internal tools** run inside the kernel and do not count against the external tool budget:
  `read_artifact`, `update_plan`, `update_progress`, `search_tools`, `load_skill`, `read_skill_file`, and
  `spawn_agent`, which exists only in loop mode (step mode refuses it with `STEP_MODE`).
- **External tools** count against `toolCalls`; every one is reserved in the `actions` table before it runs
  (see ADR 0006).

Step mode keeps a session, keyed by the request's optional `session_id` (the adapters send the job id). The
checkpoint stores the upstream messages, a hash of the upstream history and its length. On each request the
kernel checks that the stored prefix still hashes the same: if it does, only the new suffix is appended to the
kernel's own transcript (which includes its internal turns); if not, the session is rebuilt from the incoming
history and a `step_rebuild` event is written. A response returns at most one external call; any further
calls from the same model turn are queued and released on later requests.

Every feature switch lives in a named profile, `harness/profiles/<name>.json` (`C0`, `C1`, `C1j`, `C2`,
`C2r`, `C3-*`, `C4-*`, `W0`–`W3`). A run records the sha256 of the profile file and of its parsed fields, so
each result can be tied to the exact configuration that produced it.

C0 does not go through the new kernel at all. In step mode the route forwards C0 straight to the model, with
Keel's request size checks (`413 INPUT_LIMIT` above 131,072 bytes of `{messages, tools}`). In sessions, C0 runs
`runAgent`, which is the preserved Keel loop with a frozen profile and no hooks.

## Consequences

- The same feature code is measured on AgentDojo, τ²-bench and BFCL (step mode) and on SaaS-Long (loop mode).
  The adapters needed only the optional request fields `session_id` and `profile` and the optional response
  field `decisions`; the request and response formats are otherwise unchanged.
- Results are per profile, and profiles are content-addressed, so a changed profile is a different arm.
- Step mode cannot offer `spawn_agent`: the upstream benchmark owns the environment and a child agent would
  need tools the kernel cannot execute there. Sub-agents are therefore only measured on SaaS-Long.
- Because a rebuilt step session drops the kernel's own turns, an upstream that rewrites history loses
  internal state such as plan notes; the `step_rebuild` event makes this visible.
- Keeping C0 on the old code path means C0 cannot regress through kernel changes, but it also means C0 and
  C1 differ in more than the guard; the preregistered consistency rule (C1 against C0 within Keel's measured
  run-to-run spread on AgentDojo) checks that this difference does not change results.

## Known gaps

- `runAgent` wraps the preserved Keel loop rather than `createHarness`. The two share the store and the
  action table, not the loop body.
- Step mode runs no `SessionStart` or `SessionEnd` hooks and writes no session start or end events.
- In step mode the guard is not a blocking hook: the kernel evaluates it and returns its verdicts in
  `decisions`, and the benchmark adapter enforces them (ADR 0002).
