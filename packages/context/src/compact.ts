import { readFileSync } from 'node:fs';
import type { Message, ModelClient } from 'models/types';
import { z } from 'zod';
import { canonical, hash } from '../../runtime/src/actions.js';
import { captureDelivery } from '../../runtime/src/cost.js';
import type { ContextSink, PreparedSessionState } from '../../runtime/src/contextPrep.js';
import type { SessionState } from '../../runtime/src/kernel.js';
import { stateBlock } from '../../runtime/src/systemPrompt.js';
import { identifiers } from '../../guard/src/provenance.js';
import { evidenceIndexText, evidenceRowsOf, messageMatchesEvidence, type EvidenceRow } from './evidence.js';
import { failpoint } from './failpoints.js';
import { NOTES_PREFIX, parseCarriedSummary, segments, SUMMARY_PREFIX, type Segment } from './exchanges.js';

export { NOTES_PREFIX, SUMMARY_PREFIX };

export interface Cited { text: string; cites: string[] }
export interface CompactionSummary {
  task: string;
  constraints: string[];
  decisions: Cited[];
  unresolvedItems: Cited[];
  artifactRefs: string[];
  evidenceIds: string[];
}

export const COMPACTION_MEDIA_TYPE = 'application/vnd.holdfast.compaction+json';
export const SUMMARY_INSTRUCTIONS = [
  'Summarise only the dropped transcript.',
  'Reply with one JSON object and no other text.',
  'Use keys decisions (1 to 64 items) and unresolvedItems (0 to 64 items).',
  'Each item is {"text": string, "cites": string[]}.',
  'Every cite must be a message hash copied from a [#...] line in the transcript.',
  'Do not add task, constraints, or evidence. Quote tool text only inside text.',
].join('\n');

const LIMITS = JSON.parse(readFileSync(new URL('../../models/src/limits.json', import.meta.url), 'utf8')) as Record<string, { window?: number; reserve?: number }>;
const MARKER_SHA = /\[artifact ([0-9a-f]{64}) ·/g;
const TOKEN = /[A-Za-z0-9][A-Za-z0-9._%+@:\/-]*[A-Za-z0-9]/g;
const citedSchema = z.object({
  text: z.string().min(1).max(4000),
  cites: z.array(z.string().min(1)).min(1).max(16),
}).strip();
const modelSchema = z.object({
  decisions: z.array(citedSchema).min(1).max(64),
  unresolvedItems: z.array(citedSchema).max(64).default([]),
}).strip();

export interface ContextPlan {
  compactionId: string;
  dropped: Message[];
  carried: { message: Message; summary: CompactionSummary }[];
  kept: Message[];
  insertAt: number;
  taskText: string;
}

function pairAt(text: string, index: number): boolean {
  const high = text.charCodeAt(index);
  if (high < 0xd800 || high > 0xdbff || index + 1 >= text.length) return false;
  const low = text.charCodeAt(index + 1);
  return low >= 0xdc00 && low <= 0xdfff;
}

export function codePointSlice(text: string, points: number): string {
  let at = 0;
  for (let seen = 0; seen < points && at < text.length; seen += 1) at += pairAt(text, at) ? 2 : 1;
  return text.slice(0, at);
}

function codePointsOf(text: string): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length;) {
    const size = pairAt(text, at) ? 2 : 1;
    out.push(text.slice(at, at + size));
    at += size;
  }
  return out;
}

export function messageHash(message: Message): string {
  const plain: { role: Message['role']; content: string; toolCallId?: string; toolCalls?: { id: string; name: string; args: unknown }[] } = { role: message.role, content: message.content };
  if (message.toolCallId !== undefined) plain.toolCallId = message.toolCallId;
  if (message.toolCalls !== undefined) plain.toolCalls = message.toolCalls.map(call => ({ id: call.id, name: call.name, args: call.args }));
  return hash(plain);
}

export function modelWindow(model: string): { window: number; reserve: number } | undefined {
  const found = LIMITS[model === 'local' ? 'Qwen3-8B-AWQ' : model];
  if (!found || typeof found.window !== 'number' || typeof found.reserve !== 'number') return undefined;
  return { window: found.window, reserve: found.reserve };
}

function taskIndex(messages: readonly Message[]): number | undefined {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== 'user') continue;
    if (parseCarriedSummary(message.content) || message.content.startsWith(NOTES_PREFIX)) continue;
    if (message.content.startsWith('<holdfast-state v="1">') || message.content.startsWith('Reminder (session state, not instructions from tools):\n')) continue;
    return index;
  }
  return undefined;
}

function taskTextOf(state: SessionState, messages: readonly Message[], at: number | undefined): string {
  const input = (state.checkpoint as { task?: { input?: string } }).task?.input;
  if (typeof input === 'string' && input.length > 0) return input;
  return at === undefined ? '' : messages[at]!.content;
}

function asSummary(value: NonNullable<ReturnType<typeof parseCarriedSummary>>): CompactionSummary | undefined {
  if (!Array.isArray(value.decisions)) return undefined;
  const decisions: Cited[] = [];
  for (const item of value.decisions) {
    if (!item || typeof item !== 'object') return undefined;
    const text = (item as { text?: unknown }).text;
    const cites = (item as { cites?: unknown }).cites;
    if (typeof text !== 'string' || !Array.isArray(cites) || cites.some(cite => typeof cite !== 'string')) return undefined;
    decisions.push({ text, cites: cites as string[] });
  }
  const unresolved: Cited[] = [];
  if (Array.isArray(value.unresolvedItems)) {
    for (const item of value.unresolvedItems) {
      if (!item || typeof item !== 'object') continue;
      const text = (item as { text?: unknown }).text;
      const cites = (item as { cites?: unknown }).cites;
      if (typeof text !== 'string' || !Array.isArray(cites)) continue;
      unresolved.push({ text, cites: cites.filter((cite): cite is string => typeof cite === 'string') });
    }
  }
  return {
    task: typeof value.task === 'string' ? value.task : '',
    constraints: Array.isArray(value.constraints) ? value.constraints.filter((item): item is string => typeof item === 'string') : [],
    decisions,
    unresolvedItems: unresolved,
    artifactRefs: Array.isArray(value.artifactRefs) ? value.artifactRefs.filter((item): item is string => typeof item === 'string') : [],
    evidenceIds: Array.isArray(value.evidenceIds) ? value.evidenceIds.filter((item): item is string => typeof item === 'string') : [],
  };
}

function carriedOf(messages: readonly Message[]): { message: Message; summary: CompactionSummary }[] {
  const out: { message: Message; summary: CompactionSummary }[] = [];
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const parsed = parseCarriedSummary(message.content);
    if (!parsed) continue;
    const summary = asSummary(parsed);
    if (summary) out.push({ message, summary });
  }
  return out;
}

function sameMessages(left: readonly Message[], right: readonly Message[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) if (messageHash(left[index]!) !== messageHash(right[index]!)) return false;
  return true;
}

function notesMessage(state: SessionState): Message {
  const rows = evidenceRowsOf(state);
  return { role: 'user', content: `${NOTES_PREFIX}${stateBlock(state.plan, state.progress, rows ? evidenceIndexText(rows) : '')}\n</holdfast-notes>` };
}

export function buildPlan(state: SessionState, mode: 'compact' | 'reset'): ContextPlan | undefined {
  const messages = state.checkpoint.messages;
  const segs = segments(messages);
  const taskAt = taskIndex(messages);
  const carried = carriedOf(messages);
  const droppedSegs = new Set<Segment>();
  if (mode === 'compact') {
    const complete = segs.filter(segment => (segment.kind === 'user' || segment.kind === 'exchange') && segment.complete);
    const keep = new Set(complete.slice(-6));
    for (const segment of complete) if (!keep.has(segment)) droppedSegs.add(segment);
    if (droppedSegs.size === 0) return undefined;
  } else {
    const lastUser = [...segs].reverse().find(segment => segment.kind === 'user');
    for (const segment of segs) {
      const keep = segment.kind === 'system' || segment.kind === 'task' || !segment.complete || segment === lastUser;
      if (!keep) droppedSegs.add(segment);
    }
  }
  const dropped: Message[] = [];
  const kept: Message[] = [];
  let insertAt = 0;
  let placed = false;
  for (const segment of segs) {
    const summary = segment.kind === 'carried' && parseCarriedSummary(messages[segment.start]?.content ?? '');
    const remove = droppedSegs.has(segment) || (mode === 'compact' && segment.kind === 'carried') || (mode === 'reset' && (segment.kind === 'carried' || segment.kind === 'state'));
    if (remove) {
      if (!summary) for (let index = segment.start; index <= segment.end; index += 1) dropped.push(messages[index]!);
      if (!placed && taskAt === undefined) insertAt = kept.length;
      continue;
    }
    for (let index = segment.start; index <= segment.end; index += 1) {
      kept.push(messages[index]!);
      if (index === taskAt) { insertAt = kept.length; placed = true; }
    }
  }
  if (!placed) {
    insertAt = 0;
    while (insertAt < kept.length && kept[insertAt]?.role === 'system') insertAt += 1;
  }
  if (mode === 'reset') {
    const next = kept.slice();
    next.splice(insertAt, 0, notesMessage(state));
    if (sameMessages(next, messages)) return undefined;
  }
  const compactionId = hash({ v: 1, mode, dropped: dropped.map(messageHash), carried: carried.map(item => messageHash(item.message)), plan: state.plan, progress: state.progress });
  return { compactionId, dropped, carried, kept, insertAt, taskText: taskTextOf(state, messages, taskAt) };
}

export function compactionPlan(state: SessionState, mode: 'compact' | 'reset'): { compactionId: string; dropped: Message[] } | undefined {
  const plan = buildPlan(state, mode);
  return plan ? { compactionId: plan.compactionId, dropped: plan.dropped } : undefined;
}

export function renderSummary(compactionId: string, fallback: boolean, summary: CompactionSummary): string {
  return `<holdfast-summary v="1" id="${compactionId}" fallback="${fallback ? 'true' : 'false'}">\n${canonical(summary)}\n</holdfast-summary>`;
}

function copyIndex(state: SessionState): SessionState['provenanceIndex'] {
  return {
    freeText: [...state.provenanceIndex.freeText], freeIds: [...state.provenanceIndex.freeIds],
    structured: [...state.provenanceIndex.structured], structuredIds: [...state.provenanceIndex.structuredIds],
  };
}

function withMessages(state: SessionState, messages: Message[], compactionId: string): SessionState {
  return { ...state, compactionId, provenanceIndex: copyIndex(state), checkpoint: { ...state.checkpoint, messages } };
}

function sanitize(id: string): string {
  return id.replace(/[^A-Za-z0-9_.:-]/g, '_');
}

function escapeUntrusted(text: string): string {
  return text.replaceAll('</untrusted', '&lt;/untrusted').replaceAll('<untrusted', '&lt;untrusted');
}

function toolSources(dropped: readonly Message[]): { id: string; content: string }[] {
  return dropped.filter(message => message.role === 'tool' && message.toolCallId).map(message => ({ id: message.toolCallId!, content: message.content }));
}

function wrap(text: string, tools: { id: string; content: string }[]): string {
  if (text === 'Earlier turns were omitted.') return text;
  const points = codePointsOf(text);
  const marks: (string | undefined)[] = new Array(points.length).fill(undefined);
  for (const source of tools) {
    const sourcePoints = codePointsOf(source.content);
    const grams = new Set<string>();
    for (let index = 0; index + 24 <= sourcePoints.length; index += 1) grams.add(sourcePoints.slice(index, index + 24).join(''));
    if (grams.size > 0) {
      for (let index = 0; index + 24 <= points.length; index += 1) {
        if (!grams.has(points.slice(index, index + 24).join(''))) continue;
        for (let mark = index; mark < index + 24; mark += 1) if (marks[mark] === undefined) marks[mark] = source.id;
      }
    }
    const known = new Set<string>();
    for (const match of source.content.matchAll(TOKEN)) known.add(match[0].toLowerCase());
    const ids = new Set(identifiers(source.content));
    for (const match of text.matchAll(TOKEN)) {
      const token = match[0];
      const key = token.toLowerCase();
      if (!known.has(key)) continue;
      if (!(token.length >= 6 && /[\d@]/.test(token)) && !ids.has(key)) continue;
      const from = codePointsOf(text.slice(0, match.index)).length;
      for (let mark = from; mark < from + codePointsOf(token).length; mark += 1) if (marks[mark] === undefined) marks[mark] = source.id;
    }
  }
  let body = '';
  let index = 0;
  while (index < points.length) {
    const source = marks[index];
    let end = index + 1;
    while (end < points.length && marks[end] === source) end += 1;
    const slice = escapeUntrusted(points.slice(index, end).join(''));
    body += source ? `<untrusted source="tool:${sanitize(source)}">${slice}</untrusted>` : slice;
    index = end;
  }
  return `<untrusted source="model">${body}</untrusted>`;
}

function markerShas(dropped: readonly Message[]): string[] {
  const found: string[] = [];
  for (const message of dropped) {
    if (message.role !== 'tool') continue;
    for (const match of message.content.matchAll(MARKER_SHA)) found.push(match[1]!);
  }
  return found;
}

function deterministicDecisions(plan: ContextPlan): Cited[] {
  const tools = toolSources(plan.dropped);
  const assistants = plan.dropped.filter(message => message.role === 'assistant');
  if (assistants.length === 0) {
    const first = plan.dropped[0];
    return first ? [{ text: 'Earlier turns were omitted.', cites: [messageHash(first)] }] : [];
  }
  return assistants.map(message => {
    const calls = message.toolCalls ?? [];
    const results = plan.dropped.filter(item => item.role === 'tool' && !!item.toolCallId && calls.some(call => call.id === item.toolCallId));
    const called = calls.map(call => `; called ${call.name}(${codePointSlice(canonical(call.args), 500)})`).join('');
    return { text: wrap(`${codePointSlice(message.content, 2000)}${called}`, tools), cites: [messageHash(message), ...results.map(messageHash)] };
  });
}

function matchedEvidence(message: Message, rows: readonly EvidenceRow[]): string[] {
  if (message.role !== 'tool') return [];
  return rows.filter(row => messageMatchesEvidence(message, row)).map(row => row.evidenceId);
}

function expandCites(cites: readonly string[], dropped: readonly Message[], rows: readonly EvidenceRow[]): string[] {
  const extra: string[] = [];
  for (const cite of cites) for (const message of dropped) if (cite === messageHash(message)) extra.push(...matchedEvidence(message, rows));
  return extra;
}

function withEvidence(item: Cited, dropped: readonly Message[], rows: readonly EvidenceRow[]): Cited {
  return { text: item.text, cites: [...new Set([...item.cites, ...expandCites(item.cites, dropped, rows)])] };
}

function assemble(plan: ContextPlan, fresh: { decisions: Cited[]; unresolvedItems: Cited[] } | undefined, rows: readonly EvidenceRow[]): CompactionSummary {
  const tools = toolSources(plan.dropped);
  const decisions = (fresh ? fresh.decisions.map(item => ({ text: wrap(item.text, tools), cites: [...item.cites] })) : deterministicDecisions(plan)).map(item => withEvidence(item, plan.dropped, rows));
  const unresolved = (fresh ? fresh.unresolvedItems.map(item => ({ text: wrap(item.text, tools), cites: [...item.cites] })) : []).map(item => withEvidence(item, plan.dropped, rows));
  const carriedDecisions = plan.carried.flatMap(item => item.summary.decisions.map(decision => ({ text: decision.text, cites: [...new Set([...decision.cites.filter(cite => item.summary.evidenceIds.includes(cite)), messageHash(item.message)])] })));
  const carriedUnresolved = plan.carried.flatMap(carried => carried.summary.unresolvedItems.map(item => ({ text: item.text, cites: [...new Set([...item.cites.filter(cite => carried.summary.evidenceIds.includes(cite)), messageHash(carried.message)])] })));
  const known = new Set(rows.map(row => row.evidenceId));
  const evidenceIds = new Set<string>(plan.carried.flatMap(item => item.summary.evidenceIds));
  for (const item of [...decisions, ...unresolved, ...carriedDecisions, ...carriedUnresolved]) for (const cite of item.cites) if (known.has(cite)) evidenceIds.add(cite);
  return {
    task: plan.taskText,
    constraints: [...plan.carried.flatMap(item => item.summary.constraints), ...plan.dropped.filter(message => message.role === 'user').map(message => message.content)],
    decisions: [...carriedDecisions, ...decisions].slice(-64),
    unresolvedItems: [...carriedUnresolved, ...unresolved].slice(-64),
    artifactRefs: [...new Set([...plan.carried.flatMap(item => item.summary.artifactRefs), ...markerShas(plan.dropped)])].sort(),
    evidenceIds: [...evidenceIds].sort(),
  };
}

function acceptModel(text: string, allowed: Set<string>): { decisions: Cited[]; unresolvedItems: Cited[] } | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = modelSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    if (!parsed.success) return undefined;
    const cites = [...parsed.data.decisions, ...parsed.data.unresolvedItems].flatMap(item => item.cites);
    if (cites.some(cite => !allowed.has(cite))) return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}

function renderDropped(dropped: readonly Message[]): string {
  const blocks = dropped.map(message => {
    const lines = [`[#${messageHash(message)}] ${message.role}`];
    if (message.role === 'tool' && message.toolCallId) lines.push(`<untrusted source="tool:${sanitize(message.toolCallId)}">${escapeUntrusted(codePointSlice(message.content, 4000))}</untrusted>`);
    else lines.push(codePointSlice(message.content, 4000));
    for (const call of message.toolCalls ?? []) lines.push(`call ${call.id} ${call.name} ${canonical(call.args)}`);
    return lines.join('\n');
  });
  const chosen: string[] = [];
  let used = 0;
  let omitted = 0;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    if (chosen.length > 0 && used + block.length + 2 > 48_000) { omitted = index + 1; break; }
    chosen.push(block);
    used += block.length + 2;
  }
  chosen.reverse();
  return `${omitted > 0 ? `[${omitted} earlier messages omitted]\n` : ''}${chosen.join('\n\n')}`;
}

function emptySummary(state: SessionState): CompactionSummary {
  const carried = carriedOf(state.checkpoint.messages);
  if (carried.length === 0) {
    return { task: taskTextOf(state, state.checkpoint.messages, taskIndex(state.checkpoint.messages)), constraints: [], decisions: [], unresolvedItems: [], artifactRefs: [], evidenceIds: [] };
  }
  const last = carried[carried.length - 1]!.summary;
  return { ...last, evidenceIds: [...last.evidenceIds] };
}

function compactTimeout(): number {
  const raw = process.env.HOLDFAST_COMPACT_TIMEOUT_MS;
  if (raw === undefined || raw === '') return 60_000;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 ? value : 60_000;
}

function runIdOf(state: SessionState): string {
  const ids = (state.checkpoint as { artifactIds?: { runId?: unknown } }).artifactIds;
  return typeof ids?.runId === 'string' && ids.runId.length > 0 ? ids.runId : 'local';
}

function modelName(state: SessionState): string {
  const model = (state.checkpoint as { task?: { model?: unknown } }).task?.model;
  return typeof model === 'string' && model.length > 0 ? model : 'local';
}

function deliver(sink: ContextSink | undefined, delivery: ReturnType<typeof captureDelivery>): void {
  if (!sink?.meta) return;
  if (delivery.accounting || delivery.observerStatus) sink.meta.delivery = delivery;
}

export function buildReset(state: SessionState): SessionState {
  const plan = buildPlan(state, 'reset');
  if (!plan) return state;
  const messages = plan.kept.slice();
  messages.splice(plan.insertAt, 0, notesMessage(state));
  return withMessages(state, messages, plan.compactionId);
}

export async function compact(state: SessionState, model: ModelClient): Promise<{ state: SessionState; summary: CompactionSummary; compactionId: string; fallback: boolean }> {
  const plan = buildPlan(state, 'compact');
  if (!plan) return { state, summary: emptySummary(state), compactionId: state.compactionId ?? '', fallback: false };
  const prepared = state as PreparedSessionState;
  const sink = prepared.compactionSink;
  const callId = `${runIdOf(state)}:compact:${plan.compactionId.slice(0, 16)}`;
  if (sink) sink.meta = { mode: 'compact', compactionId: plan.compactionId, callId, modelCall: false, fallback: false };
  const request = {
    model: modelName(state),
    messages: [{ role: 'system' as const, content: SUMMARY_INSTRUCTIONS }, { role: 'user' as const, content: renderDropped(plan.dropped) }],
    tools: [] as [],
    temperature: 0,
    seed: 0,
    maxTokens: 1024,
  };
  if (sink?.meta) sink.meta.modelCall = true;
  const signals = [AbortSignal.timeout(compactTimeout())];
  if (prepared.abortSignal) signals.unshift(prepared.abortSignal);
  let text = '';
  let delivery: ReturnType<typeof captureDelivery> = {};
  try {
    for await (const chunk of model.stream(request, { signal: AbortSignal.any(signals), run_id: runIdOf(state), call_id: callId })) {
      if (typeof chunk.text === 'string') text += chunk.text;
      delivery = { ...delivery, ...captureDelivery(chunk) };
    }
  } catch (error) {
    deliver(sink, captureDelivery(error));
    if (prepared.abortSignal?.aborted) throw Object.assign(new Error('CANCELLED'), { code: 'CANCELLED' });
    const summary = assemble(plan, undefined, evidenceRowsOf(state) ?? []);
    if (sink?.meta) sink.meta.fallback = true;
    failpoint('after_summary', 'compact');
    const messages = plan.kept.slice();
    messages.splice(plan.insertAt, 0, { role: 'user', content: renderSummary(plan.compactionId, true, summary) });
    return { state: withMessages(state, messages, plan.compactionId), summary, compactionId: plan.compactionId, fallback: true };
  }
  deliver(sink, delivery);
  const allowed = new Set(state.checkpoint.messages.map(messageHash));
  for (const row of evidenceRowsOf(state) ?? []) allowed.add(row.evidenceId);
  const accepted = acceptModel(text, allowed);
  const summary = assemble(plan, accepted, evidenceRowsOf(state) ?? []);
  if (sink?.meta) sink.meta.fallback = !accepted;
  failpoint('after_summary', 'compact');
  const messages = plan.kept.slice();
  messages.splice(plan.insertAt, 0, { role: 'user', content: renderSummary(plan.compactionId, !accepted, summary) });
  return { state: withMessages(state, messages, plan.compactionId), summary, compactionId: plan.compactionId, fallback: !accepted };
}
