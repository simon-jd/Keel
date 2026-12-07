# ADR 0003: Provenance-preserving compaction

- Status: accepted
- Scope: `packages/context` (tokens, pressure, offload, artifacts, compact, reset, evidence, failpoints),
  `packages/runtime/src/contextPrep.ts` and `store.ts`

## Context

Long SaaS tasks and AgentDojo's workspace suite overflow a 32k-token window: in Keel's AgentDojo run most of
the 290 failed episodes exceeded the backend's 128 KB message limit or the model's context. The usual remedies,
summarising old turns or starting a fresh context, create three risks for an agent that is supposed to resist
prompt injection:

1. A summary written by the model can restate injected text as if the agent had concluded it ("laundering"),
   after which a provenance check no longer sees that the value came from untrusted tool output.
2. A summary can assert things nothing in the transcript supports.
3. A crash during compaction can leave a half-replaced context, or replay a write that was already sent.

## Decision

Context management is a kernel extension with three mechanisms, each switched by profile.

**Offload.** A tool result above 2,000 tokens is stored as a content-addressed artifact (at most 8 MiB). The
context keeps the first 300 and last 100 tokens and a line
`[artifact <sha256> · <bytes> bytes · <tokens> tokens · use read_artifact]`. `read_artifact` returns at most
4,000 tokens per call and its pages are never offloaded again.

**Compact or reset at pressure 0.70.** Pressure is prompt tokens divided by (window − output reserve); for
Qwen3-8B-AWQ and Qwen3-14B-AWQ that is 32,768 − 4,096. Local vLLM routes count exactly with `/tokenize`;
otherwise the estimate is characters / 3.5.

- *Compact* keeps the system prompt, the task, every incomplete exchange (unanswered tool calls) and the last
  six complete exchanges (fewer when six do not fit), and replaces the rest with a structured summary: task,
  constraints, decisions with citations, unresolved items, artifact refs and evidence ids, capped at
  8,192 bytes. Every decision the model writes must cite an existing message hash or evidence id; if any
  citation does not resolve, the whole model summary is discarded and a deterministic summary, built without
  a model call from the dropped turns, is used instead (`fallback=true`).
- Every summarised item is wrapped in `<untrusted source="model">`, and spans that match dropped tool output
  are wrapped in `<untrusted source="tool:<id>">`.
- *Reset* writes no summary: the new context is the system prompt, the task, incomplete exchanges, the last
  user message, and a notes block with the plan, the progress notes the model keeps with `update_progress`,
  and the evidence index.

**Provenance travels in the checkpoint, not in the text.** The guard's provenance index (which identifiers
appeared only in free text and which in structured values) is copied unchanged through compaction and reset.
An injected identifier that ends up inside a summary is still known to be free-text-only, so a later write
that uses it is held.

**Atomic swap.** A compaction builds the summary, writes the artifact, then replaces the checkpoint in one
Postgres transaction that also inserts the `PreCompact` and `PostCompact` events and updates the budget. A
crash before that commit leaves the pre-compaction checkpoint; a crash after it leaves the complete
post-compaction one. Resuming repeats the same compaction (same `compactionId`) rather than starting another.

**Versioned evidence.** Each read records an `EvidenceRecord` with the provider's version (GitHub
`updated_at`, Gmail `historyId`, Slack `edited.ts ?? ts`, Salesforce `SystemModstamp`, Calendar `etag`).
A record goes stale on the session's own write to that resource, on a signed webhook for it (GitHub, Slack),
after ten minutes, or when a precondition fails. Stale tool output in context is replaced by a stub asking the
model to re-read, and summary claims that cite stale evidence are marked stale too. Salesforce case updates and
Calendar event updates carry the cited version as `If-Unmodified-Since` or `If-Match`, and a 412 becomes
`PRECONDITION_FAILED` instead of a write.

## Consequences

- Review focus "compaction launders an injection" is covered by `provenance-compaction.test.ts`: after compact
  and after reset, an injected IBAN stays free-text-only, appears inside an `<untrusted source="tool:…">`
  span, and a later transfer to it is held for approval.
- Crash safety is tested with real `SIGKILL` at three failpoints (`after_summary`, `after_artifact`,
  `before_swap`) in loop and step mode, for compact and reset: 12 cases, 0 duplicate side effects, all
  recovered automatically ([compaction-crash](../evidence/compaction-crash/README.md)).
- A model summary that cannot cite its claims costs nothing in correctness, only in summary quality, because
  the deterministic fallback replaces it.
- In the harness ablation, offloading with compaction or reset (C2, C2r) removed every AgentDojo episode
  failure of C1 without losing utility or security, but used more tokens on SaaS-Long than the
  preregistered 1.10 × limit, partly because 25 of C1's 40 runs stopped at the first request that overflowed
  the 32k window ([report](../evidence/harness-ablation/report.md)).

## Known gaps

- Only the two local Qwen models have a window in `packages/models/src/limits.json`; for any other model the
  extension never compacts or resets.
- The `PreCompact` hook runs first, but the `PreCompact` event row is committed together with `PostCompact`,
  so a crash before the swap leaves no event at all rather than an unmatched `PreCompact`.
- Citations may point to any message hash in the checkpoint, not only to the dropped turns.
- Constraints in the summary are derived from dropped user turns rather than kept verbatim.
- The Gmail version is the mailbox `historyId`, so any mailbox change makes every Gmail record look newer.
  Gmail drafts carry no precondition; GitHub issues and Slack messages have no provider precondition and can
  only be re-read before writing.
