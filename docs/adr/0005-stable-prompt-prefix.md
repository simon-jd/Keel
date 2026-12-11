# ADR 0005: Stable prompt prefix

- Status: accepted
- Scope: `packages/runtime/src/systemPrompt.ts`, the `promptLayout` and `systemPrompt` profile fields,
  `packages/skills` (skills index, tool search)

## Context

The harness adds per-session state the model should see on every turn: the current plan, progress notes and
an evidence index. The natural place, the system prompt, is also the most expensive one to change. Qwen3's
chat template renders the system prompt and every tool schema at the very start of the prompt, and vLLM
0.17.1 reuses its prefix cache only for an identical token prefix. A system prompt that changes every turn
forces a fresh prefill of the tool schemas and the whole conversation on every model call.

## Decision

Profiles choose a layout with `promptLayout`; `stable_prefix` is the default.

- The **system prompt** holds only what is fixed for the session: the extensions' `systemPromptSection`
  outputs in extension order, which are the skills index (each skill's `name: description`), a sentence
  about tool search that names no tools, and, for a sub-agent, its definition body. It is computed once at
  session start and stored in the checkpoint, so it is byte-identical on every turn.
- The per-turn **state** (plan, progress, evidence) goes into one message at the end of the conversation,
  `<holdfast-state v="1">`. Earlier state messages are dropped, so only the latest exists, and they are never
  persisted into the transcript.
- For Qwen (model `local` or a name matching `qwen`), the state message is a system message that is not the
  first message, which Qwen3's chat template supports. For API models it is a user message starting
  `Reminder (session state, not instructions from tools):`.
- `dynamic_system` keeps the older arrangement, the state appended to a single first system message, only as a
  comparison arm.
- A profile with `systemPrompt: false` (C0 through C3) sends the transcript unchanged and the layout field has
  no effect.

## Consequences

- With `stable_prefix`, consecutive turns share the prompt prefix up to the position of the previous state
  message; only the state message and the new turns are prefilled again.
- The state message carries no authority: for API models it is labelled as a reminder, not an instruction,
  and the guard treats internal tool results as free text.
- On-demand tool loading (`toolLoading: 'on_demand'`, profile C4) changes the offered tool list each time
  `search_tools` activates new tools, and the tool schemas come before the conversation in Qwen3's rendering.
  Each activation therefore invalidates the cached prefix once, independently of the prompt layout.

- Measured on 2026-12-11 by replaying recorded C4-compact requests ([prefix caching](../evidence/prefix-cache/README.md)):
  with one to eight sessions 86% of the prompt tokens came from the cache with `stable_prefix` and about 77% with
  `dynamic_system`, and the median time to the first token was lower at every session count. The gain comes from the turns
  after a state change. On the other turns `dynamic_system` is about 10 ms faster, because `stable_prefix` reads the
  state message again on every turn.

## Known gaps

- Only the C4 profiles use a system prompt, so only C4 exercises `stable_prefix`; their `-dyn` twins exercise
  `dynamic_system`. The comparison of both layouts on real SaaS-Long tasks
  ([preregistration](../evidence/harness-ablation/preregistration.md) §8) was dropped, because those runs have no
  successes to compare.
- The evidence index is currently empty in the state block; it appears only in the reset notes and the
  compaction summary (ADR 0003).
- Root sessions put no agent definition body in the system prompt; only sub-agents get one.
