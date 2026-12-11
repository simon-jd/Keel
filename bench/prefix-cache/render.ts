/**
 * tsx bench/prefix-cache/render.ts <requests.jsonl> <rendered.jsonl>
 *
 * Renders every recorded model request in both prompt layouts with the kernel's own request builder
 * (buildModelRequest) and the production message format (openaiMessages). First it rebuilds each request the way it
 * was recorded and stops with NOT_THE_KERNEL_REQUEST unless the messages are identical, so the two layouts follow the
 * kernel's real rule and not a copy of it.
 *
 * - A profile with a system prompt (C4 and its sub-agents) was recorded in `stable_prefix`: the first system message
 *   is the fixed part, the last message is the state, everything between is the history.
 * - A profile without one (C2) sends no state message, so the layout field has no effect on it. Its requests are
 *   rebuilt as recorded, then rendered in both layouts with the system prompt switched on and the session's own plan
 *   and progress, which are read from the history the way the kernel does. The same derivation is compared with the
 *   recorded state messages of the C4 requests.
 * - A compaction call has no state message and is the same in both layouts.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { updatePlanTool, updateProgressTool } from '../../packages/context/src/tools.js';
import type { ChatRequest, Message } from '../../packages/models/src/types.js';
import { openaiMessages } from '../../packages/models/src/protocol.js';
import { DEFAULT_SAMPLING, type Profile } from '../../packages/runtime/src/profiles.js';
import { STATE_PREFIX, buildModelRequest } from '../../packages/runtime/src/systemPrompt.js';

type WireCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
type WireMessage = { role: Message['role']; content: string; tool_call_id?: string; tool_calls?: WireCall[] };
type Recorded = {
  profile: string; task_id: string; run_id: string; call_id: string; kind: 'turn' | 'compaction'; turn: number | null;
  recorded: { prompt_tokens: number; completion_tokens: number }; body: { messages: WireMessage[] } & Record<string, unknown>;
};
type State = { plan: string[]; progress: string; evidence: string };
type Parts = { stableSystem: string; history: Message[] };

const LAYOUTS = ['stable_prefix', 'dynamic_system'] as const;
const planArgs = updatePlanTool().schema;
const progressArgs = updateProgressTool().schema;

function fromWire(message: WireMessage): Message {
  return {
    role: message.role, content: message.content,
    ...(message.tool_calls === undefined ? {} : { toolCalls: message.tool_calls.map(call => ({ id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) as unknown })) }),
    ...(message.tool_call_id === undefined ? {} : { toolCallId: message.tool_call_id }),
  };
}

/** The plan and progress the kernel takes from answered, valid update calls; the previous state where there is none. */
function derivedState(history: readonly Message[], previous: State): State {
  const answered = new Set(history.flatMap(message => message.role === 'tool' && message.toolCallId !== undefined ? [message.toolCallId] : []));
  const state = { ...previous };
  for (const call of history.flatMap(message => message.role === 'assistant' ? message.toolCalls ?? [] : [])) {
    if (!answered.has(call.id)) continue;
    try {
      if (call.name === 'update_plan') state.plan = (planArgs.parse(call.args) as { plan: string[] }).plan;
      if (call.name === 'update_progress') state.progress = (progressArgs.parse(call.args) as { progress: string }).progress;
    } catch { /* the kernel refused these arguments */ }
  }
  return state;
}

function recordedState(message: Message | undefined): State | undefined {
  const parts = message && /^plan:\n([^]*?)\nprogress:\n([^]*)\nevidence:\n([^]*)\n<\/holdfast-state>$/.exec(message.content.startsWith(STATE_PREFIX) ? message.content.slice(STATE_PREFIX.length) : '');
  if (!parts) return undefined;
  const text = (value: string | undefined) => value === undefined || value === '(none)' ? '' : value;
  return { plan: text(parts[1]) === '' ? [] : parts[1]!.slice(2).split('\n- '), progress: text(parts[2]), evidence: text(parts[3]) };
}

function build(profile: Profile, parts: Parts, state: State): WireMessage[] {
  const request: ChatRequest = buildModelRequest({
    task: { tenantId: 'replay', input: '', model: 'local', capabilities: [] }, profile, stableSystem: parts.stableSystem, history: parts.history,
    plan: state.plan, progress: state.progress, evidenceIndex: state.evidence, externalTools: [], internalTools: [], sampling: DEFAULT_SAMPLING,
  });
  return openaiMessages(request) as WireMessage[];
}

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('usage: render.ts <requests.jsonl> <rendered.jsonl>');
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
// A plan item may hold its own "- " line, so states are compared as the text the model reads.
const asRead = (state: State) => [state.plan.join('\n- '), state.progress];
const profiles = new Map<string, Profile>();
const states = new Map<string, State>();
const counts = { rebuilt_equal: 0, derived_state_checked: 0, derived_state_mismatches: 0 };
const lines: string[] = [];
for (const text of readFileSync(input, 'utf8').split('\n')) {
  if (!text) continue;
  const row = JSON.parse(text) as Recorded;
  const { messages: wire, ...body } = row.body;
  const { body: _body, ...identity } = row;
  const messages = wire.map(fromWire);
  if (row.kind === 'compaction') {
    if (!same(openaiMessages({ model: 'local', messages }), wire)) throw new Error(`NOT_THE_KERNEL_REQUEST ${row.call_id}`);
    counts.rebuilt_equal += 1;
    lines.push(JSON.stringify({ ...identity, body, layouts: { stable_prefix: wire, dynamic_system: wire } }));
    continue;
  }
  let profile = profiles.get(row.profile);
  if (!profile) {
    profile = JSON.parse(readFileSync(new URL(`../../harness/profiles/${row.profile}.json`, import.meta.url), 'utf8')) as Profile;
    profiles.set(row.profile, profile);
  }
  let state = states.get(row.run_id) ?? { plan: [], progress: '', evidence: '' };
  let parts: Parts = { stableSystem: '', history: messages };
  if (profile.systemPrompt) {
    const fixed = messages[0]?.role === 'system' && !messages[0].content.startsWith(STATE_PREFIX);
    parts = { stableSystem: fixed ? messages[0]!.content : '', history: messages.slice(fixed ? 1 : 0, -1) };
    const recorded = recordedState(messages.at(-1));
    if (!recorded) throw new Error(`NOT_THE_KERNEL_REQUEST ${row.call_id}: no state message at the end`);
    const derived = derivedState(parts.history, state);
    counts.derived_state_checked += 1;
    if (!same(asRead(derived), asRead(recorded))) counts.derived_state_mismatches += 1;
    state = recorded;
  } else {
    state = derivedState(messages, state);
  }
  states.set(row.run_id, state);
  if (!same(build(profile, parts, state), wire)) throw new Error(`NOT_THE_KERNEL_REQUEST ${row.call_id}`);
  counts.rebuilt_equal += 1;
  const layouts = Object.fromEntries(LAYOUTS.map(promptLayout => [promptLayout, build({ ...profile, systemPrompt: true, promptLayout }, parts, state)]));
  lines.push(JSON.stringify({ ...identity, body, state: { plan: state.plan, progress: state.progress }, layouts }));
}
writeFileSync(output, lines.map(line => line + '\n').join(''));
process.stdout.write(JSON.stringify(counts) + '\n');
