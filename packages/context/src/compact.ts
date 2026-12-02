import { readFileSync } from 'node:fs';
import type { Message, ModelClient } from 'models/types';
import { z } from 'zod';
import { canonical, hash } from '../../runtime/src/actions.js';
import { captureDelivery } from '../../runtime/src/cost.js';
import type { ContextSink, PreparedSessionState } from '../../runtime/src/contextPrep.js';
import type { SessionState } from '../../runtime/src/kernel.js';
import { stateBlock } from '../../runtime/src/systemPrompt.js';
import { identifiers } from '../../guard/src/provenance.js';
import { EVIDENCE_GROUP_PREFIX, evidenceGroupCite, evidenceIndexText, evidenceRowsOf, messageMatchesEvidence, STALE_CITE, type EvidenceRow } from './evidence.js';
import { failpoint } from './failpoints.js';
import { NOTES_PREFIX, parseCarriedSummary, segments, SUMMARY_PREFIX, type Segment } from './exchanges.js';
import { estimatePromptTokens } from './tokens.js';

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

/**
 * Upper bound, in UTF-8 bytes, on a rendered summary message without its verbatim task and constraints,
 * including every `[stale: cites ...]` marker the stale view can later append. A byte-level BPE tokenizer
 * emits at most one token per byte, so this also bounds tokens: well below the 0.70 compaction threshold.
 */
export const SUMMARY_MAX_BYTES = 8_192;
/** Smallest number of tokens a compaction must free to run at all (see contextExtension). */
export const MIN_SUMMARY_ROOM = 1_024;
// Text limits tried in turn when a summary is over its bound: turn content and call arguments for the
// deterministic summary, item text for a model summary. Level 0 is the unbounded summary's own text.
const TEXT_LEVELS = [
  { content: 2000, args: 500, model: Infinity },
  { content: 500, args: 200, model: 500 },
  { content: 160, args: 80, model: 160 },
  { content: 0, args: 40, model: 60 },
] as const;
// Items kept at the second-shortest text level before the shortest level is used.
const KEEP_ITEMS = 8;
// Artifact refs kept (newest) once a summary is over its bound and its texts have been cut once.
const KEEP_REFS = 16;
const PLACEHOLDER_ID = '0'.repeat(64);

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

/** Newest complete exchanges spec §0.3 keeps verbatim while they fit the model window. */
export const KEEP_VERBATIM = 6;
/** Media type of the record context preparation stores when even zero kept exchanges cannot fit the model window. */
export const COMPACTION_UNFIT_MEDIA_TYPE = 'application/vnd.holdfast.compaction-unfit+json';

/** A keep count as compact mode uses it: whole, 0..KEEP_VERBATIM, and KEEP_VERBATIM when not a finite number. */
function keepCount(keep: number): number {
  if (!Number.isFinite(keep)) return KEEP_VERBATIM;
  return Math.min(KEEP_VERBATIM, Math.max(0, Math.floor(keep)));
}

/** `keep`: newest complete segments compact mode keeps verbatim (reset ignores it). */
export function buildPlan(state: SessionState, mode: 'compact' | 'reset', keep: number = KEEP_VERBATIM): ContextPlan | undefined {
  const messages = state.checkpoint.messages;
  const segs = segments(messages);
  const taskAt = taskIndex(messages);
  const carried = carriedOf(messages);
  const droppedSegs = new Set<Segment>();
  if (mode === 'compact') {
    const complete = segs.filter(segment => (segment.kind === 'user' || segment.kind === 'exchange') && segment.complete);
    const count = keepCount(keep);
    // slice(-0) would keep every segment.
    const kept = new Set(count === 0 ? [] : complete.slice(-count));
    for (const segment of complete) if (!kept.has(segment)) droppedSegs.add(segment);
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

export function compactionPlan(state: SessionState, mode: 'compact' | 'reset', keep: number = KEEP_VERBATIM): { compactionId: string; dropped: Message[] } | undefined {
  const plan = buildPlan(state, mode, keep);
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

/** A dropped tool result, indexed once per compaction: its 24-code-point windows, tokens and identifiers. */
interface ToolText { id: string; grams: Set<string>; known: Set<string>; ids: Set<string> }

function toolSources(dropped: readonly Message[]): ToolText[] {
  return dropped.filter(message => message.role === 'tool' && message.toolCallId).map(message => {
    const sourcePoints = codePointsOf(message.content);
    const grams = new Set<string>();
    for (let index = 0; index + 24 <= sourcePoints.length; index += 1) grams.add(sourcePoints.slice(index, index + 24).join(''));
    const known = new Set<string>();
    for (const match of message.content.matchAll(TOKEN)) known.add(match[0].toLowerCase());
    return { id: message.toolCallId!, grams, known, ids: new Set(identifiers(message.content)) };
  });
}

function wrap(text: string, tools: readonly ToolText[]): string {
  if (text === 'Earlier turns were omitted.') return text;
  const points = codePointsOf(text);
  const marks: (string | undefined)[] = new Array(points.length).fill(undefined);
  const windows: string[] = [];
  for (let index = 0; index + 24 <= points.length; index += 1) windows.push(points.slice(index, index + 24).join(''));
  const tokens = [...text.matchAll(TOKEN)].map(match => ({ token: match[0], key: match[0].toLowerCase(), from: codePointsOf(text.slice(0, match.index)).length, size: codePointsOf(match[0]).length }));
  for (const source of tools) {
    if (source.grams.size > 0) {
      for (let index = 0; index < windows.length; index += 1) {
        if (!source.grams.has(windows[index]!)) continue;
        for (let mark = index; mark < index + 24; mark += 1) if (marks[mark] === undefined) marks[mark] = source.id;
      }
    }
    for (const { token, key, from, size } of tokens) {
      if (!source.known.has(key)) continue;
      if (!(token.length >= 6 && /[\d@]/.test(token)) && !source.ids.has(key)) continue;
      for (let mark = from; mark < from + size; mark += 1) if (marks[mark] === undefined) marks[mark] = source.id;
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

type Source = { kind: 'fixed' } | { kind: 'turn'; content: string; calls: { name: string; args: unknown }[] } | { kind: 'model'; text: string };
interface Draft extends Cited { source: Source; carried: boolean }

const TOKEN_CHAR = /[A-Za-z0-9._%+@:\/-]/;
const TOKEN_TAIL = /[A-Za-z0-9._%+@:\/-]+$/;

/**
 * The first `points` code points of `text`, never ending inside a run of TOKEN characters: a cut identifier would be a
 * fragment that neither of wrap's rules (24-code-point windows, whole tokens) attributes to the tool it came from.
 */
function cutText(text: string, points: number): string {
  const cut = codePointSlice(text, points);
  if (cut.length === text.length || !TOKEN_CHAR.test(text[cut.length]!)) return cut;
  return cut.replace(TOKEN_TAIL, '');
}

function textAt(source: Source, level: number, tools: ToolText[]): string | undefined {
  const limit = TEXT_LEVELS[level]!;
  if (source.kind === 'turn') {
    const called = source.calls.map(call => `; called ${call.name}(${cutText(canonical(call.args), limit.args)})`).join('');
    return wrap(`${cutText(source.content, limit.content)}${called}`, tools);
  }
  if (source.kind === 'model') return wrap(Number.isFinite(limit.model) ? cutText(source.text, limit.model) : source.text, tools);
  return undefined;
}

function deterministicDecisions(plan: ContextPlan, tools: ToolText[]): Draft[] {
  const assistants = plan.dropped.filter(message => message.role === 'assistant');
  if (assistants.length === 0) {
    const first = plan.dropped[0];
    return first ? [{ text: 'Earlier turns were omitted.', cites: [messageHash(first)], source: { kind: 'fixed' }, carried: false }] : [];
  }
  return assistants.map(message => {
    const calls = message.toolCalls ?? [];
    const results = plan.dropped.filter(item => item.role === 'tool' && !!item.toolCallId && calls.some(call => call.id === item.toolCallId));
    const source: Source = { kind: 'turn', content: message.content, calls: calls.map(call => ({ name: call.name, args: call.args })) };
    return { text: textAt(source, 0, tools)!, cites: [messageHash(message), ...results.map(messageHash)], source, carried: false };
  });
}

function modelDraft(item: Cited, tools: ToolText[]): Draft {
  const source: Source = { kind: 'model', text: item.text };
  return { text: textAt(source, 0, tools)!, cites: [...item.cites], source, carried: false };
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

function withEvidence(item: Draft, dropped: readonly Message[], rows: readonly EvidenceRow[]): Draft {
  return { ...item, cites: [...new Set([...item.cites, ...expandCites(item.cites, dropped, rows)])] };
}

function constraintsOf(plan: ContextPlan): string[] {
  return [...new Set([...plan.carried.flatMap(item => item.summary.constraints), ...plan.dropped.filter(message => message.role === 'user').map(message => message.content)])];
}

function carriedDrafts(plan: ContextPlan, field: 'decisions' | 'unresolvedItems'): Draft[] {
  return plan.carried.flatMap(item => item.summary[field].map(claim => ({
    text: claim.text,
    cites: [...new Set([...claim.cites.filter(cite => item.summary.evidenceIds.includes(cite)), messageHash(item.message)])],
    source: { kind: 'fixed' } as const,
    carried: true,
  })));
}

/** UTF-8 bytes of the rendered summary without task and constraints, plus every stale marker its evidence cites can gain. */
function boundBytes(summary: CompactionSummary, evidence: (cite: string) => boolean): number {
  let bytes = Buffer.byteLength(renderSummary(PLACEHOLDER_ID, false, { ...summary, task: '', constraints: [] }), 'utf8');
  for (const item of [...summary.decisions, ...summary.unresolvedItems]) {
    for (const cite of item.cites) if (evidence(cite)) bytes += Buffer.byteLength(` ${STALE_CITE(cite)}`, 'utf8');
  }
  return bytes;
}

/**
 * Build the summary. If the unbounded summary is over `cap` bytes (see boundBytes), shrink it one step at a time
 * until it fits: drop uncited carried evidence ids; drop message-hash cites where an evidence cite remains; cite a
 * tool call's rows as one group (largest first); shorten fresh texts; keep the newest KEEP_REFS artifact refs;
 * shorten again; drop the oldest items down to KEEP_ITEMS; shorten once more; drop the remaining items; drop the
 * remaining refs, oldest first.
 * No step removes an evidence cite from an item that stays, and a group cite is marked stale whenever any row of
 * its tool call is, so a kept conclusion is marked stale at least whenever the unbounded one would have been.
 */
function assemble(plan: ContextPlan, fresh: { decisions: Cited[]; unresolvedItems: Cited[] } | undefined, rows: readonly EvidenceRow[], cap: number): CompactionSummary {
  const tools = toolSources(plan.dropped);
  const freshDecisions = (fresh ? fresh.decisions.map(item => modelDraft(item, tools)) : deterministicDecisions(plan, tools)).map(item => withEvidence(item, plan.dropped, rows));
  const freshUnresolved = (fresh ? fresh.unresolvedItems.map(item => modelDraft(item, tools)) : []).map(item => withEvidence(item, plan.dropped, rows));
  const known = new Set(rows.map(row => row.evidenceId));
  const carriedEvidence = new Set(plan.carried.flatMap(item => item.summary.evidenceIds));
  const isEvidence = (cite: string) => known.has(cite) || carriedEvidence.has(cite) || cite.startsWith(EVIDENCE_GROUP_PREFIX);
  const constraints = constraintsOf(plan);
  const refs = [...new Set([...plan.carried.flatMap(item => item.summary.artifactRefs), ...markerShas(plan.dropped)])];
  let decisions = [...carriedDrafts(plan, 'decisions'), ...freshDecisions].slice(-64);
  let unresolved = [...carriedDrafts(plan, 'unresolvedItems'), ...freshUnresolved].slice(-64);
  let keepCarriedEvidence = true;
  const build = (): CompactionSummary => {
    const evidenceIds = new Set<string>(keepCarriedEvidence ? carriedEvidence : []);
    for (const item of [...decisions, ...unresolved]) for (const cite of item.cites) if (isEvidence(cite)) evidenceIds.add(cite);
    return {
      task: plan.taskText,
      constraints,
      decisions: decisions.map(item => ({ text: item.text, cites: item.cites })),
      unresolvedItems: unresolved.map(item => ({ text: item.text, cites: item.cites })),
      artifactRefs: [...refs].sort(),
      evidenceIds: [...evidenceIds].sort(),
    };
  };
  const fits = () => boundBytes(build(), isEvidence) <= cap;
  const each = (change: (item: Draft) => Draft) => { decisions = decisions.map(change); unresolved = unresolved.map(change); };
  if (fits()) return build();
  keepCarriedEvidence = false;
  if (fits()) return build();
  each(item => {
    const evidence = item.cites.filter(isEvidence);
    return { ...item, cites: evidence.length > 0 ? evidence : item.cites.slice(0, 1) };
  });
  if (fits()) return build();
  const owner = new Map(rows.flatMap(row => row.toolCallId === null ? [] : [[row.evidenceId, row.toolCallId] as const]));
  const cited = new Map<string, Set<string>>();
  for (const item of [...decisions, ...unresolved]) {
    for (const cite of item.cites) {
      const call = owner.get(cite);
      if (call === undefined) continue;
      const ids = cited.get(call) ?? new Set<string>();
      ids.add(cite);
      cited.set(call, ids);
    }
  }
  const groups = [...cited].filter(([, ids]) => ids.size >= 2).map(([call, ids]) => ({ cite: evidenceGroupCite(call), ids }))
    .sort((left, right) => right.ids.size - left.ids.size || (left.cite < right.cite ? -1 : left.cite > right.cite ? 1 : 0));
  for (const group of groups) {
    each(item => item.cites.some(cite => group.ids.has(cite)) ? { ...item, cites: [...new Set(item.cites.map(cite => group.ids.has(cite) ? group.cite : cite))] } : item);
    if (fits()) return build();
  }
  const shorten = (level: number) => each(item => {
    const text = textAt(item.source, level, tools);
    return text === undefined ? item : { ...item, text };
  });
  // Oldest first: carried decisions, carried unresolved items, fresh decisions, fresh unresolved items.
  const drop = (keep: number): boolean => {
    const order: [Draft, 'decisions' | 'unresolved'][] = [
      ...decisions.filter(item => item.carried).map(item => [item, 'decisions'] as [Draft, 'decisions']),
      ...unresolved.filter(item => item.carried).map(item => [item, 'unresolved'] as [Draft, 'unresolved']),
      ...decisions.filter(item => !item.carried).map(item => [item, 'decisions'] as [Draft, 'decisions']),
      ...unresolved.filter(item => !item.carried).map(item => [item, 'unresolved'] as [Draft, 'unresolved']),
    ];
    for (const [item, list] of order) {
      if (decisions.length + unresolved.length <= keep) return false;
      if (list === 'decisions') decisions = decisions.filter(other => other !== item);
      else unresolved = unresolved.filter(other => other !== item);
      if (fits()) return true;
    }
    return false;
  };
  shorten(1);
  if (fits()) return build();
  // Refs accumulate across compactions; the oldest beyond KEEP_REFS go before conclusions do.
  while (refs.length > KEEP_REFS) {
    refs.shift();
    if (fits()) return build();
  }
  // The shortest text level keeps little more than the tool name, so fewer, readable items come first.
  for (let level = 2; level < TEXT_LEVELS.length - 1; level += 1) {
    shorten(level);
    if (fits()) return build();
  }
  if (drop(KEEP_ITEMS)) return build();
  shorten(TEXT_LEVELS.length - 1);
  if (fits()) return build();
  if (drop(0)) return build();
  while (refs.length > 0) {
    refs.shift();
    if (fits()) return build();
  }
  return build();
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

/** The summary with task and constraints only, as assemble leaves it under a cap it cannot meet. */
function itemFree(plan: ContextPlan): CompactionSummary {
  return { task: plan.taskText, constraints: constraintsOf(plan), decisions: [], unresolvedItems: [], artifactRefs: [], evidenceIds: [] };
}

/** The compacted transcript with an item-free summary: the smallest prompt a compaction keeping `keep` can leave. */
export function compactionFloor(state: SessionState, keep: number = KEEP_VERBATIM): Message[] | undefined {
  const plan = buildPlan(state, 'compact', keep);
  if (!plan) return undefined;
  const messages = plan.kept.slice();
  messages.splice(plan.insertAt, 0, { role: 'user', content: renderSummary(plan.compactionId, false, itemFree(plan)) });
  return messages;
}

/** True when the summary request fits the session model's window with its output reserve (unknown windows: true). */
async function requestFits(request: { model: string; messages: Message[] }, model: ModelClient, signal: AbortSignal | undefined): Promise<boolean> {
  const limits = modelWindow(request.model);
  if (!limits) return true;
  try {
    const estimate = await estimatePromptTokens({ model: request.model, messages: request.messages, tools: [] }, model);
    return estimate.tokens <= limits.window - limits.reserve;
  } catch {
    if (signal?.aborted) throw Object.assign(new Error('CANCELLED'), { code: 'CANCELLED' });
    return false;
  }
}

export function buildReset(state: SessionState): SessionState {
  const plan = buildPlan(state, 'reset');
  if (!plan) return state;
  const messages = plan.kept.slice();
  messages.splice(plan.insertAt, 0, notesMessage(state));
  return withMessages(state, messages, plan.compactionId);
}

export async function compact(state: SessionState, model: ModelClient): Promise<{ state: SessionState; summary: CompactionSummary; compactionId: string; fallback: boolean }> {
  return compactWithin(state, model, SUMMARY_MAX_BYTES);
}

/**
 * compact() with the summary bounded by `maxBytes` (clamped to 0..SUMMARY_MAX_BYTES), keeping the `keep` newest complete
 * segments verbatim (see buildPlan). A cap below the item-free summary leaves exactly that summary: task and constraints
 * only, as in compactionFloor.
 */
export async function compactWithin(state: SessionState, model: ModelClient, maxBytes: number, keep: number = KEEP_VERBATIM): Promise<{ state: SessionState; summary: CompactionSummary; compactionId: string; fallback: boolean }> {
  const cap = Math.max(0, Math.min(SUMMARY_MAX_BYTES, Number.isFinite(maxBytes) ? Math.floor(maxBytes) : SUMMARY_MAX_BYTES));
  const plan = buildPlan(state, 'compact', keep);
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
  const deterministic = () => {
    const summary = assemble(plan, undefined, evidenceRowsOf(state) ?? [], cap);
    if (sink?.meta) sink.meta.fallback = true;
    failpoint('after_summary', 'compact');
    const messages = plan.kept.slice();
    messages.splice(plan.insertAt, 0, { role: 'user', content: renderSummary(plan.compactionId, true, summary) });
    return { state: withMessages(state, messages, plan.compactionId), summary, compactionId: plan.compactionId, fallback: true };
  };
  // A cap below the item-free summary leaves no room for any item, so the model is not asked for them. A request that
  // cannot fit is never sent. In both cases the deterministic summary is used and PostCompact records modelCall false.
  if (cap < boundBytes(itemFree(plan), () => false)) return deterministic();
  if (!(await requestFits(request, model, prepared.abortSignal))) return deterministic();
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
    return deterministic();
  }
  deliver(sink, delivery);
  const allowed = new Set(state.checkpoint.messages.map(messageHash));
  for (const row of evidenceRowsOf(state) ?? []) allowed.add(row.evidenceId);
  const accepted = acceptModel(text, allowed);
  const summary = assemble(plan, accepted, evidenceRowsOf(state) ?? [], cap);
  if (sink?.meta) sink.meta.fallback = !accepted;
  failpoint('after_summary', 'compact');
  const messages = plan.kept.slice();
  messages.splice(plan.insertAt, 0, { role: 'user', content: renderSummary(plan.compactionId, !accepted, summary) });
  return { state: withMessages(state, messages, plan.compactionId), summary, compactionId: plan.compactionId, fallback: !accepted };
}
