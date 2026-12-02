// Shared by compact-tail.test.ts and compact-tail-golden.test.ts: session shapes near the model window, scripted
// models and stores that record what context preparation does, the hash the golden fixture stores, and an oracle that
// classifies a shape with its own layout builder and tokenizer (independent of tools.ts).
//
// Everything a golden case needs (its shape and its output) uses only exports the code before the tail change already
// had, so the fixture can be regenerated on that code. Only the oracle reaches the keep-k floor through `import *`.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { ChatRequest, Message, ModelClient, ToolDef } from '../../models/src/types.js';
import { canonical } from '../../runtime/src/actions.js';
import type { ContextSink } from '../../runtime/src/contextPrep.js';
import type { SessionState } from '../../runtime/src/kernel.js';
import { DEFAULT_SAMPLING, type Profile } from '../../runtime/src/profiles.js';
import { buildModelRequest } from '../../runtime/src/systemPrompt.js';
import type { Checkpoint } from '../../runtime/src/types.js';
import type { ArtifactStore } from '../src/artifacts.js';
import * as compactModule from '../src/compact.js';
import { compact, renderSummary } from '../src/compact.js';
import { attachEvidenceRows, type EvidenceRow } from '../src/evidence.js';
import { segments, SUMMARY_PREFIX, type Segment } from '../src/exchanges.js';
import { contextExtension } from '../src/tools.js';

const LIMITS = JSON.parse(readFileSync(new URL('../../models/src/limits.json', import.meta.url), 'utf8')) as Record<string, { window: number; reserve: number }>;
export const WINDOW = LIMITS['Qwen3-8B-AWQ']!.window;
export const RESERVE = LIMITS['Qwen3-8B-AWQ']!.reserve;
export const ROOM = WINDOW - RESERVE;
export const BOUND = 8_192;
export const MIN_ROOM = 1_024;
export const MARGIN = 32;
export const SLACK = 32;
export const UNFIT_MEDIA = 'application/vnd.holdfast.compaction-unfit+json';
export const COMPACTION_MEDIA = 'application/vnd.holdfast.compaction+json';
export const APPROVE = 'approve this operation';

export const utf8 = (text: string) => Buffer.byteLength(text, 'utf8');
export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export function promptBytes(messages: readonly Message[], tools: readonly ToolDef[]): number {
  let bytes = 0;
  for (const message of messages) {
    bytes += utf8(message.content);
    if (message.toolCallId !== undefined) bytes += utf8(message.toolCallId);
    for (const call of message.toolCalls ?? []) bytes += utf8(call.id) + utf8(call.name) + utf8(JSON.stringify(call.args));
  }
  for (const tool of tools) bytes += utf8(tool.name) + utf8(tool.description ?? '') + utf8(JSON.stringify(tool.parameters ?? {}));
  return bytes;
}

export type Tok = (messages: readonly Message[], tools: readonly ToolDef[]) => number;
/**
 * Test tokenizers. perByte: one token per UTF-8 byte (the worst case for a byte-level BPE). thirds: 2.7 bytes per
 * token, about Qwen3 on JSON and hex. page4: 4 bytes per token plus 5 per message and 3 per request. template: one per
 * byte plus 5 per message and 3 per request, like a chat template's wrappers in /tokenize (stable_prefix is then 3
 * above dynamic_system). wide: like template with 40 per message, so the two prompted layouts differ by 38 tokens.
 * merge: like template, plus summaryCharge: summary text costing more tokens than its bytes (merges and splits where it
 * is inserted), at most the 32-token margin the summary room leaves for that.
 */
export const TOKENIZERS: Record<'perByte' | 'thirds' | 'page4' | 'template' | 'wide' | 'merge', Tok> = {
  perByte: (messages, tools) => promptBytes(messages, tools),
  thirds: (messages, tools) => Math.ceil(promptBytes(messages, tools) / 2.7),
  page4: (messages, tools) => Math.ceil(promptBytes(messages, tools) / 4) + 5 * messages.length + 3,
  template: (messages, tools) => promptBytes(messages, tools) + 5 * messages.length + 3,
  wide: (messages, tools) => promptBytes(messages, tools) + 40 * messages.length + 3,
  merge: (messages, tools) => promptBytes(messages, tools) + 5 * messages.length + 3 + summaryCharge(messages),
};

/** One token per 64 bytes of the carried-summary messages, at most MARGIN (32) in all. */
export function summaryCharge(messages: readonly Message[]): number {
  const bytes = messages.filter(message => message.role === 'user' && message.content.startsWith(SUMMARY_PREFIX)).reduce((sum, message) => sum + utf8(message.content), 0);
  return Math.min(MARGIN, Math.floor(bytes / 64));
}
export type TokName = keyof typeof TOKENIZERS;

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type LayoutKey = 'C3' | 'C3-dyn' | 'C4' | 'C4-dyn';
/** The shipped compact profiles, one per way buildModelRequest lays a request out around the transcript. */
export function compactProfiles(): Record<LayoutKey, Profile> {
  const dir = new URL('../../../harness/profiles/', import.meta.url);
  const profiles = readdirSync(dir).filter(name => name.endsWith('.json')).sort()
    .map(name => JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as Profile)
    .filter(profile => profile.context === 'compact');
  const pick = (systemPrompt: boolean, promptLayout: string) => {
    const found = profiles.find(profile => profile.systemPrompt === systemPrompt && profile.promptLayout === promptLayout);
    if (!found) throw new Error(`no compact profile with systemPrompt ${systemPrompt} and ${promptLayout}`);
    return found;
  };
  return { C3: pick(false, 'stable_prefix'), 'C3-dyn': pick(false, 'dynamic_system'), C4: pick(true, 'stable_prefix'), 'C4-dyn': pick(true, 'dynamic_system') };
}
const PROFILES = compactProfiles();

export const STABLE = `You are the support operations agent. ${'Follow the tenant policy for every write. '.repeat(20)}`;

const def = (name: string, description: string, properties: Record<string, unknown>): ToolDef => ({ name, description, parameters: { type: 'object', properties, additionalProperties: false } });
/** The tool definitions of a C3 session (eager loading). */
export const C3_TOOLS: ToolDef[] = [
  def('read_artifact', 'Read a stored tool-output artifact by sha256. offset and length are token counts. At most 4000 tokens are returned.', { ref: { type: 'string' }, offset: { type: 'integer' }, length: { type: 'integer' } }),
  def('update_plan', 'Replace the session plan with an ordered list of short items.', { plan: { type: 'array', items: { type: 'string' } } }),
  def('update_progress', 'Replace the session progress note.', { progress: { type: 'string' } }),
  def('spawn_agent', 'Start a sub-agent on a narrower task. evidence is optional and may only list evidence ids recorded in this session.', { task: { type: 'string' }, evidence: { type: 'array', items: { type: 'string' } } }),
  def('salesforce.query', 'Run a read-only SOQL query against the connected Salesforce org.', { soql: { type: 'string' } }),
  def('lookup', 'Look up one record.', { i: { type: 'integer' } }),
];

export interface Shape {
  layout: LayoutKey;
  tok: TokName;
  task: string;
  messages: Message[];
  plan?: string[];
  progress?: string;
  tools?: ToolDef[];
  stableSystem?: string;
}

export function stableOf(shape: Shape): string {
  return shape.stableSystem ?? (PROFILES[shape.layout].systemPrompt ? STABLE : '');
}

export function session(shape: Shape): SessionState {
  const checkpoint = {
    version: 1 as const, fingerprint: 'fp', limits: { modelCalls: 60, toolCalls: 120 }, used: { modelCalls: 0, toolCalls: 0 },
    messages: structuredClone(shape.messages), nextSeq: 1, corrections: 0, pending: [], deliveries: [],
    task: { tenantId: 'tenant-a', input: shape.task, model: 'local', capabilities: [] as string[] },
    artifactIds: { tenantId: 'tenant-a', runId: 'run-tail' },
    stableSystem: stableOf(shape),
  } as Checkpoint & { task: unknown; artifactIds: unknown; stableSystem: string };
  return { checkpoint, plan: [...(shape.plan ?? [])], progress: shape.progress ?? '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] } };
}

export const user = (content: string): Message => ({ role: 'user', content });
export const assistant = (content: string, calls: { id: string; name: string; args: unknown }[] = []): Message => ({ role: 'assistant', content, ...(calls.length ? { toolCalls: calls } : {}) });
export const toolResult = (id: string, content: string): Message => ({ role: 'tool', content, toolCallId: id });

/** One complete exchange: a lookup call and its result of `size` bytes. */
export function exchange(id: string, size: number, name = 'lookup'): Message[] {
  return [assistant('', [{ id, name, args: { i: id } }]), toolResult(id, `r${id}:${'x'.repeat(Math.max(0, size))}`)];
}

/** Append `pad` bytes to the last message of `messages` (a copy). */
export function padLast(messages: readonly Message[], pad: number): Message[] {
  const out = messages.slice();
  const at = out.length - 1;
  out[at] = { ...out[at]!, content: out[at]!.content + 'y'.repeat(Math.max(0, pad)) };
  return out;
}

/** Largest pad with tok(build(pad)) <= target (0 when even pad 0 is above it). */
export function padTo(build: (pad: number) => Message[], tok: Tok, tools: readonly ToolDef[], target: number): number {
  if (tok(build(0), tools) > target) return 0;
  let lo = 0;
  let hi = 1;
  while (tok(build(hi), tools) <= target) hi *= 2;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (tok(build(mid), tools) <= target) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------------------------------------------------
// Recording store and scripted model.

export interface Put { tenant: string; run: string; media: string; sha256: string; body: string }
export type RecordingStore = ArtifactStore & { puts: Put[] };
export function recordingStore(fail: (media: string) => boolean = () => false): RecordingStore {
  const store: RecordingStore = {
    puts: [],
    async put(tenant, run, body, media) {
      const sha256 = createHash('sha256').update(body).digest('hex');
      store.puts.push({ tenant, run, media: String(media), sha256, body: new TextDecoder().decode(body) });
      if (fail(String(media))) throw new Error('artifact store down');
      return { sha256, bytes: body.byteLength, tokens: 1 };
    },
    async read() { return ''; },
  };
  return store;
}

export type Summarizer = 'throw' | 'cite';
export type Scripted = ModelClient & { summaries: ChatRequest[]; tokenizeCalls: number; tokenize(messages: Message[], tools: ToolDef[]): Promise<number> };
/**
 * A model whose tokenize is `tok` and whose summary call either fails (deterministic summary) or answers one decision
 * citing the first 64-hex id in the dropped transcript it was given. `failAfter`: tokenize throws from that call on.
 */
export function scriptedModel(tok: Tok, summarizer: Summarizer, failAfter = Infinity): Scripted {
  const model: Scripted = {
    summaries: [],
    tokenizeCalls: 0,
    async tokenize(messages, tools) {
      model.tokenizeCalls += 1;
      if (model.tokenizeCalls > failAfter) throw new Error('tokenizer unreachable');
      return tok(messages, tools);
    },
    async *stream(request) {
      if ((request.tools ?? []).length > 0) throw new Error('only the summary call is expected here');
      model.summaries.push(structuredClone(request));
      if (summarizer === 'throw') throw new Error('summarizer down');
      const cite = /[0-9a-f]{64}/.exec(request.messages.map(message => message.content).join('\n'))?.[0] ?? 'none';
      yield { text: JSON.stringify({ decisions: [{ text: 'The dropped rounds were read; nothing was changed yet.', cites: [cite] }], unresolvedItems: [] }) };
    },
  };
  return model;
}

// ---------------------------------------------------------------------------------------------------------------------
// Running a case, and the hash the golden fixture stores.

type Prepared = SessionState & { compactionSink?: ContextSink; toolDefs?: ToolDef[]; preCompact?: (p: { compactionId: string; mode: 'compact' | 'reset' }) => Promise<boolean> };

export interface RunOptions { mode?: 'compact' | 'reset'; summarizer?: Summarizer; offload?: boolean; store?: RecordingStore; model?: ModelClient & { summaries: ChatRequest[] }; rows?: EvidenceRow[] }
export interface Run {
  state: SessionState;
  next: SessionState;
  sink: ContextSink;
  gates: number;
  gatePayloads: { compactionId: string; mode: string }[];
  store: RecordingStore;
  model: ModelClient & { summaries: ChatRequest[] };
  threw: string | null;
}

export async function runPrepare(shape: Shape, options: RunOptions = {}): Promise<Run> {
  const state = session(shape) as Prepared;
  const sink: ContextSink = {};
  state.compactionSink = sink;
  state.toolDefs = structuredClone(shape.tools ?? []);
  if (options.rows) attachEvidenceRows(state, options.rows);
  const gatePayloads: { compactionId: string; mode: string }[] = [];
  state.preCompact = async payload => { gatePayloads.push({ compactionId: payload.compactionId, mode: payload.mode }); return true; };
  const store = options.store ?? recordingStore();
  const model = options.model ?? scriptedModel(TOKENIZERS[shape.tok], options.summarizer ?? 'throw');
  let next: SessionState = state;
  let threw: string | null = null;
  try {
    next = await contextExtension({ store, mode: options.mode ?? 'compact', offload: options.offload ?? false }, model).prepareContext!(state);
  } catch (error) {
    threw = String(error);
  }
  return { state, next, sink, gates: gatePayloads.length, gatePayloads, store, model, threw };
}

const plain = (value: unknown): unknown => value === undefined ? null : JSON.parse(JSON.stringify(value));

/** The compared output of a prepareContext run. `dropUnfit` removes puts of the unfit media type (class D only). */
export function runHash(run: Run, dropUnfit = false): string {
  const puts = run.store.puts.filter(put => !(dropUnfit && put.media === UNFIT_MEDIA)).map(put => ({ tenant: put.tenant, run: put.run, media: put.media, sha256: put.sha256 }));
  return sha(canonical({
    messages: plain(run.next.checkpoint.messages),
    compactionId: run.next.compactionId ?? null,
    meta: plain(run.sink.meta),
    offloadedMessages: plain(run.sink.offloadedMessages),
    plan: plain(run.sink.plan),
    progress: plain(run.sink.progress),
    beforeSwap: typeof run.sink.beforeSwap === 'function',
    gates: run.gates,
    gatePayloads: plain(run.gatePayloads),
    summaryRequests: plain(run.model.summaries),
    puts,
    threw: run.threw,
  }));
}

/** The compared output of spec 2.3's compact() (its signature is unchanged: it keeps six). */
export async function compactHash(shape: Shape, summarizer: Summarizer): Promise<string> {
  const state = session(shape) as Prepared;
  const sink: ContextSink = {};
  state.compactionSink = sink;
  const model = scriptedModel(TOKENIZERS[shape.tok], summarizer);
  const result = await compact(state, model);
  return sha(canonical({
    messages: plain(result.state.checkpoint.messages), compactionId: result.compactionId, fallback: result.fallback,
    summary: plain(result.summary), meta: plain(sink.meta), summaryRequests: plain(model.summaries),
  }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Oracle.

const ROOM_PROFILE: Profile = {
  name: 'oracle', hooks: [], context: 'compact', offload: false, subagents: false, skills: false,
  toolLoading: 'eager', systemPrompt: true, promptLayout: 'stable_prefix', budget: { modelCalls: 1, toolCalls: 1 },
};

export function complete(messages: Message[]): Segment[] {
  return segments(messages).filter(segment => (segment.kind === 'user' || segment.kind === 'exchange') && segment.complete);
}

/** The request the kernel sends for this shape's profile around `history`. */
export function sent(shape: Shape, history: Message[], plan: string[] = shape.plan ?? [], progress: string = shape.progress ?? ''): Message[] {
  return buildModelRequest({
    task: { tenantId: 'tenant-a', input: shape.task, model: 'local', capabilities: [] }, profile: PROFILES[shape.layout], stableSystem: stableOf(shape),
    history, plan, progress, evidenceIndex: '', externalTools: [], internalTools: [], sampling: DEFAULT_SAMPLING,
  }).messages;
}

/** Tokens of every request a session with this stable system prompt may send around `history` (kernel order). */
export function layouts(shape: Shape, history: Message[], plan: string[] = shape.plan ?? [], progress: string = shape.progress ?? ''): number[] {
  const tok = TOKENIZERS[shape.tok];
  const tools = shape.tools ?? [];
  const stableSystem = stableOf(shape);
  const prompted = (['stable_prefix', 'dynamic_system'] as const).map(promptLayout => tok(buildModelRequest({
    task: { tenantId: '', input: '', model: 'local', capabilities: [] }, profile: { ...ROOM_PROFILE, promptLayout }, stableSystem,
    history, plan, progress, evidenceIndex: '', externalTools: [], internalTools: [], sampling: DEFAULT_SAMPLING,
  }).messages, tools));
  return stableSystem === '' ? [tok(history, tools), ...prompted] : prompted;
}

export type Klass = 'none' | 'A' | 'A0' | 'E' | 'B' | 'C' | "C'" | 'D';
export interface Verdict {
  klass: Klass;
  n: number;
  estimate: number;
  currentLeft: number[];
  left6?: number[] | undefined;
  shrink6?: number | undefined;
  keep?: number | undefined;
  floors: { keep: number; left: number[] }[];
}

/** The keep-k floor of the code under test (keep defaults to six there). */
export function floorAt(state: SessionState, keep: number): Message[] | undefined {
  const floor = (compactModule as unknown as { compactionFloor: (s: SessionState, k?: number) => Message[] | undefined }).compactionFloor(state, keep);
  const n = complete(state.checkpoint.messages).length;
  if (keep < n && (floor === undefined || complete(floor).length !== keep)) throw new Error(`compactionFloor(state, ${keep}) does not keep ${keep} of ${n} segments: the code under test has no keep-k floor`);
  return floor;
}

/**
 * The class the selection rule assigns, computed from the shape with the test's own layouts and tokenizer:
 * - none: below 0.70 of the room;
 * - more than six segments whose keep-six floor fits some request: A (today compacts: it frees at least MIN_ROOM),
 *   A0 (today skips and the current request fits), E (today skips and the current request does not fit);
 * - B: the current request fits (and six do not fit, or there are no more than six segments);
 * - C: the largest keep below six whose floor leaves SLACK in every request the session can send (the transcript
 *   alone without a system prompt, both prompted layouts with one); C': none does, the largest leaving SLACK in one;
 * - D: no keep fits at all.
 * `seen` is what the run saw after lifting plan and progress and after offload (the transcript prepareContext classified).
 */
export function oracle(shape: Shape, seen?: { messages?: Message[] | undefined; plan?: string[] | undefined; progress?: string | undefined }): Verdict {
  const tok = TOKENIZERS[shape.tok];
  const tools = shape.tools ?? [];
  const messages = seen?.messages ?? shape.messages;
  const plan = seen?.plan ?? shape.plan ?? [];
  const progress = seen?.progress ?? shape.progress ?? '';
  const view: Shape = { ...shape, messages, plan, progress };
  const state = session(view);
  const left = (history: Message[]) => layouts(view, history, plan, progress).map(tokens => Math.floor(ROOM - tokens));
  const estimate = tok(messages, tools);
  const n = complete(messages).length;
  const currentLeft = left(messages);
  const floors: { keep: number; left: number[] }[] = [];
  if (estimate / ROOM < 0.70) return { klass: 'none', n, estimate, currentLeft, floors };
  const currentFits = Math.max(...currentLeft) >= 0;
  let left6: number[] | undefined;
  let shrink6: number | undefined;
  if (n > 6) {
    const floor6 = floorAt(state, 6)!;
    left6 = left(floor6);
    shrink6 = Math.floor(estimate - tok(floor6, tools)) - MARGIN;
    if (Math.max(...left6) >= 0) {
      const klass: Klass = shrink6 >= MIN_ROOM ? 'A' : currentFits ? 'A0' : 'E';
      return { klass, n, estimate, currentLeft, left6, shrink6, floors, ...(klass === 'E' || klass === 'A' ? { keep: 6 } : {}) };
    }
  }
  if (currentFits) return { klass: 'B', n, estimate, currentLeft, left6, shrink6, floors };
  const strictStable = stableOf(view) === '';
  let loose: number | undefined;
  for (let keep = 5; keep >= 0; keep -= 1) {
    if (keep >= n) continue;
    const floor = floorAt(state, keep)!;
    const l = left(floor);
    floors.push({ keep, left: l });
    if ((strictStable ? Math.max(...l) : Math.min(...l)) >= SLACK) return { klass: 'C', n, estimate, currentLeft, left6, shrink6, keep, floors };
    if (loose === undefined && Math.max(...l) >= SLACK) loose = keep;
  }
  if (loose !== undefined) return { klass: "C'", n, estimate, currentLeft, left6, shrink6, keep: loose, floors };
  return { klass: 'D', n, estimate, currentLeft, left6, shrink6, floors };
}

/** Classes whose output must equal the code before the change. */
export const UNCHANGED: ReadonlySet<Klass> = new Set<Klass>(['none', 'A', 'A0', 'B', 'D']);

// ---------------------------------------------------------------------------------------------------------------------
// Shapes.

export interface GoldenCase { label: string; family: string; shape: Shape; kind: 'prepare' | 'reset' | 'compact'; summarizer: Summarizer; offload: boolean; expect: readonly Klass[] }

/** The floor's six-kept transcript in the shape's own sent layout (one-argument compactionFloor, as the base has it). */
function floor6Of(shape: Shape): Message[] | undefined {
  return (compactModule as unknown as { compactionFloor: (s: SessionState) => Message[] | undefined }).compactionFloor(session(shape));
}

/** A5.0-compact's near-window family: 20 short dropped exchanges, six kept 4,000-byte ones, the floor at ROOM - distance. */
function nearWindow(layout: LayoutKey, tok: TokName, distance: number): Shape {
  const plan = Array.from({ length: 6 }, (_unused, n) => `reconcile account batch ${n} and record the closed case ids`);
  const progress = `batches 0-2 reconciled; 3 waiting on the escalation thread. ${'Case notes kept for the report. '.repeat(14)}`;
  const build = (pad: number): Shape => {
    const messages: Message[] = [user('do the task')];
    for (let n = 0; n < 20; n += 1) messages.push(assistant(`checked record ${n}: ${'fine. '.repeat(70)}`, [{ id: `d${n}`, name: 'lookup', args: { n } }]), toolResult(`d${n}`, `record ${n} ok`));
    for (let n = 0; n < 6; n += 1) messages.push(assistant('k'.repeat(n === 5 ? 4_000 + pad : 4_000), [{ id: `k${n}`, name: 'lookup', args: { n } }]), toolResult(`k${n}`, 'ok'));
    return { layout, tok, task: 'do the task', messages, plan, progress, tools: [] };
  };
  const at = (shape: Shape) => TOKENIZERS[tok](sent(shape, floor6Of(shape)!), []);
  const start = at(build(0));
  return build(ROOM - distance - start);
}

const STAMP = '2026-12-01T22:32:59.000Z';
const C2_TASK = [
  'Reconcile the open support cases for the accounts listed in the shared sheet.',
  'For each account, list its Salesforce cases, compare them with the Slack escalation thread,',
  'and close every case that the thread marks as resolved. Do not close a case that has an open',
  'customer reply. Report the case ids you closed and the ones you left open, with a reason for each.',
].join(' ');

/** The C2 dry-run shape (dev-02): each round a salesforce.query, its offloaded 50-row result, and the approval resume. */
export function c2Rounds(count: number, extra: Record<number, string> = {}): Message[] {
  const messages: Message[] = [user(C2_TASK)];
  for (let r = 0; r < count; r += 1) {
    const id = `chatcmpl-tool-${sha(`call-${r}`).slice(0, 16)}`;
    const soql = `SELECT Id, CaseNumber, Subject, Status, Priority, SystemModstamp FROM Case WHERE AccountId = '001${String(r).padStart(12, '0')}AAA' ORDER BY CreatedDate LIMIT 50`;
    const records = Array.from({ length: 50 }, (_unused, k) => ({ Id: `500${String(r).padStart(4, '0')}${String(k).padStart(8, '0')}AAA`, CaseNumber: String(10_000 + r * 100 + k), Subject: `Escalation ${r}-${k} for invoice mismatch`, Status: k % 3 === 0 ? 'Working' : 'New', Priority: 'High', SystemModstamp: STAMP }));
    const body = JSON.stringify({ totalSize: 50, done: true, records });
    const content = `${body.slice(0, 1_050)}${body.slice(-350)}\n[artifact ${sha(body)} · ${utf8(body)} bytes · ${Math.ceil(body.length / 3.5)} tokens · use read_artifact]`;
    if (extra[r] !== undefined) messages.push(user(extra[r]!));
    messages.push(assistant(`Listing the cases for account ${r} before comparing them with the escalation thread.`, [{ id, name: 'salesforce.query', args: { soql } }]), toolResult(id, content), user(APPROVE));
  }
  return messages;
}

const DRY_TASK = `${'Reconcile the case export for the accounts in the sheet against the escalation thread; '.repeat(9)}report what you closed.`.slice(0, 789);

/**
 * The shape of a C3-compact dry-run checkpoint that overran the window: task, carried summary, approval, update_plan +
 * update_progress, a refused spawn, four read_artifact pages, a refused spawn, the same four pages. `older` adds that many earlier
 * exchanges (before the approval) of `olderBytes` each.
 */
export function dryShape(layout: LayoutKey, tok: TokName, pageBytes: number, older = 0, olderBytes = 600): Shape {
  const carried = renderSummary('c'.repeat(64), true, {
    task: DRY_TASK, constraints: [], artifactRefs: [], evidenceIds: [], unresolvedItems: [],
    decisions: [{ text: `Listed the open cases of the first accounts. ${'Compared them with the thread. '.repeat(30)}`.slice(0, 1_000), cites: ['d'.repeat(64)] }],
  });
  const refs = Array.from({ length: 4 }, (_unused, k) => sha(`artifact-${k}`));
  const page = (k: number, round: number) => `{"page":${k},"round":${round},"rows":"${'case;status;owner;'.repeat(Math.ceil(pageBytes / 18)).slice(0, pageBytes)}"}`;
  const messages: Message[] = [user(DRY_TASK), user(carried)];
  for (let n = 0; n < older; n += 1) messages.push(...exchange(`old-${n}`, olderBytes));
  messages.push(user(APPROVE));
  messages.push(assistant('Planning the reconciliation.', [
    { id: 'plan-1', name: 'update_plan', args: { plan: ['read the export pages', 'compare with the thread', 'close resolved cases'] } },
    { id: 'prog-1', name: 'update_progress', args: { progress: 'reading the export' } },
  ]), toolResult('plan-1', '{"ok":true}'), toolResult('prog-1', '{"ok":true}'));
  for (const round of [1, 2]) {
    const spawn = `spawn-${round}`;
    messages.push(assistant('', [{ id: spawn, name: 'spawn_agent', args: { task: 'compare the pages with the thread', evidence: ['read_artifact'] } }]),
      toolResult(spawn, '{"refused":"MISSING_EVIDENCE","detail":"evidence must list evidence ids recorded in this session; none matched."}'));
    const calls = refs.map((ref, k) => ({ id: `page-${round}-${k}`, name: 'read_artifact', args: { ref, offset: 0, length: 4000 } }));
    messages.push(assistant('', calls), ...calls.map((call, k) => toolResult(call.id, page(k, round))));
  }
  return { layout, tok, task: DRY_TASK, messages, tools: C3_TOOLS };
}

/**
 * A band shape: n = 7, oldest 800 bytes, six equal segments, the last padded so the request the profile sends is
 * ROOM + over tokens (C3: the transcript alone; C4: its prompted layout). For over between 1 and maxBandOver the
 * keep-six floor fits but frees less than MIN_ROOM, so the code before the change skipped the compaction (class E).
 */
export function bandShape(layout: LayoutKey, tok: TokName, over: number, oldest = 800): Shape {
  const task = 'Reconcile the export with the thread and close the resolved cases.';
  const shapeOf = (each: number, pad: number): Shape => {
    const messages: Message[] = [user(task), ...exchange('b0', oldest)];
    for (let n = 1; n <= 6; n += 1) messages.push(...exchange(`b${n}`, each));
    return { layout, tok, task, messages: padLast(messages, pad), tools: [] };
  };
  const t = TOKENIZERS[tok];
  const size = (shape: Shape) => t(sent(shape, shape.messages), []);
  let each = 1_000;
  while (size(shapeOf(each + 50, 0)) <= ROOM + over) each += 50;
  const pad = padTo(p => sent(shapeOf(each, p), shapeOf(each, p).messages), t, [], ROOM + over);
  return shapeOf(each, pad);
}

/** The largest over (1..2*MIN_ROOM) for which the band shape's keep-six floor still fits some layout. */
export function maxBandOver(layout: LayoutKey, tok: TokName, oldest = 800): number {
  const fits = (over: number) => {
    const shape = bandShape(layout, tok, over, oldest);
    return Math.max(...layouts(shape, floor6Of(shape)!).map(tokens => ROOM - tokens)) >= 0;
  };
  let lo = 1;
  let hi = 2 * MIN_ROOM;
  if (!fits(lo)) return 0;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (fits(mid)) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** The band shape whose keep-six floor leaves between 0 and 31 tokens in its best layout (so E's room is 0). */
export function roomZeroOver(layout: LayoutKey, tok: TokName, oldest = 800): number {
  const max = maxBandOver(layout, tok, oldest);
  for (let over = max; over >= 1; over -= 1) {
    const shape = bandShape(layout, tok, over, oldest);
    const best = Math.max(...layouts(shape, floor6Of(shape)!).map(tokens => Math.floor(ROOM - tokens)));
    if (best >= 0 && best < MARGIN) return over;
  }
  throw new Error('no room-zero band over');
}

/**
 * The keep-k floor predicted without the keep parameter, for a transcript that is the task message followed by complete
 * exchanges (no user turns among the dropped ones, no carried summary): the task, the item-free summary of the task (its
 * id has the same length as any compaction id), the newest k segments, then any unanswered calls.
 */
export function predictedFloor(shape: Shape, keep: number): Message[] {
  const segs = segments(shape.messages);
  const done = segs.filter(segment => (segment.kind === 'user' || segment.kind === 'exchange') && segment.complete);
  const kept = keep === 0 ? [] : done.slice(-keep);
  const open = segs.filter(segment => segment.kind === 'exchange' && !segment.complete);
  const slice = (segment: Segment) => shape.messages.slice(segment.start, segment.end + 1);
  const summary = renderSummary('0'.repeat(64), false, { task: shape.task, constraints: [], decisions: [], unresolvedItems: [], artifactRefs: [], evidenceIds: [] });
  return [user(shape.task), user(summary), ...[...kept, ...open].sort((a, b) => a.start - b.start).flatMap(slice)];
}

export function predictedFloor0(shape: Shape): Message[] {
  return predictedFloor(shape, 0);
}

/**
 * C4, no keep fits both prompted layouts but keep 0 fits the smaller one (class C'). The stable system
 * prompt is padded so the predicted keep-0 floor leaves `gapLeft` tokens in dynamic_system; the segments are large
 * enough that no larger keep fits loosely and the current request fits neither layout.
 */
export function cPrimeShape(layout: 'C4' | 'C4-dyn', tok: TokName, gapLeft: number, segs: number[]): Shape {
  const task = `Close the resolved cases listed in the escalation thread. ${'Keep a note per case. '.repeat(8)}`;
  const messages: Message[] = [user(task)];
  segs.forEach((size, n) => messages.push(...exchange(`p${n}`, size)));
  const base: Shape = { layout, tok, task, messages, tools: [], stableSystem: 'S' };
  const dynLeft = (stable: number) => {
    const shape = { ...base, stableSystem: 'S'.repeat(stable) };
    return Math.floor(ROOM - layouts(shape, predictedFloor0(shape))[1]!);
  };
  let lo = 1;
  let hi = ROOM;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (dynLeft(mid) >= gapLeft) lo = mid; else hi = mid - 1;
  }
  return { ...base, stableSystem: 'S'.repeat(lo) };
}

/** n > 6, the current request fits, the keep-six floor does not, the keep-5 floor does (class B). */
export function g6Shape(taskBytes: number, each: number): Shape {
  const task = `Summarise every account note. ${'Each note must be kept in full in the final report. '.repeat(Math.ceil(taskBytes / 52))}`.slice(0, taskBytes);
  const messages: Message[] = [user(task)];
  for (let n = 0; n < 7; n += 1) messages.push(...exchange(`g${n}`, each));
  return { layout: 'C3', tok: 'perByte', task, messages, tools: [] };
}

/** A task larger than ROOM / 2, so even keep 0 (task and its summary) cannot fit (class D). */
export function unfitShape(layout: LayoutKey, tok: TokName, n: number, each: number, oldest = each): Shape {
  const task = `Copy the following policy into the report verbatim. ${'Policy clause: every write needs approval. '.repeat(400)}`;
  const messages: Message[] = [user(task)];
  for (let k = 0; k < n; k += 1) messages.push(...exchange(`u${k}`, k === 0 ? oldest : each));
  return { layout, tok, task, messages, tools: [] };
}

/** Seeded random shapes (golden family G7): general sessions, band and A0 neighbours, unfit tasks, C' and G6-like shapes. */
export function randomShapes(seed = 20261202, count = 300): { family: string; shape: Shape }[] {
  const r = rng(seed);
  const keys: LayoutKey[] = ['C3', 'C3-dyn', 'C4', 'C4-dyn'];
  // About one token per byte, so a session near the window stays near 30 KB: compacting a transcript several times
  // larger costs seconds of CPU in the summary's excerpt attribution, which these shapes do not need.
  const toks: TokName[] = ['perByte', 'template'];
  const pick = <T>(items: readonly T[]) => items[Math.floor(r() * items.length)]!;
  const out: { family: string; shape: Shape }[] = [];
  for (let i = 0; i < count; i += 1) {
    const slot = i % 15;
    const family = slot < 5 ? 'any' : slot < 7 ? 'few' : slot < 10 ? 'band' : slot < 11 ? 'band-fit' : slot < 12 ? 'unfit' : slot < 14 ? 'cprime' : 'g6';
    if (family === 'band' || family === 'band-fit') {
      const layout = pick(['C3', 'C3-dyn'] as const);
      const tok = pick(['perByte', 'page4'] as const);
      const over = family === 'band' ? 1 + Math.floor(r() * MIN_ROOM) : -1 - Math.floor(r() * 400);
      out.push({ family, shape: bandShape(layout, tok, over, 300 + Math.floor(r() * 900)) });
      continue;
    }
    if (family === 'unfit') {
      out.push({ family, shape: unfitShape(pick(keys), pick(['perByte', 'template'] as const), 1 + Math.floor(r() * 8), 500 + Math.floor(r() * 3_000), 500 + Math.floor(r() * 12_000)) });
      continue;
    }
    if (family === 'cprime') {
      const segs = Array.from({ length: 1 + Math.floor(r() * 5) }, () => 200 + Math.floor(r() * 400));
      segs.push(ROOM);
      out.push({ family, shape: cPrimeShape(pick(['C4', 'C4-dyn'] as const), 'wide', 32 + Math.floor(r() * 37), segs) });
      continue;
    }
    if (family === 'g6') {
      out.push({ family, shape: g6Shape(5_800 + Math.floor(r() * 400), 2_900 + Math.floor(r() * 200)) });
      continue;
    }
    const layout = pick(keys);
    const tok = pick(toks);
    const stableSystem = PROFILES[layout].systemPrompt ? `You are the agent. ${'Follow the policy. '.repeat(10 + Math.floor(r() * 120))}` : '';
    const plan = Array.from({ length: Math.floor(r() * 5) }, (_unused, k) => `step ${k} ${'p'.repeat(Math.floor(r() * 80))}`);
    const progress = r() < 0.5 ? '' : 'progress '.repeat(1 + Math.floor(r() * 60));
    const tools = r() < 0.3 ? [] : C3_TOOLS;
    const task = `Do the task ${i}. ${'detail '.repeat(5 + Math.floor(r() * 150))}`;
    const n = family === 'few' ? 1 + Math.floor(r() * 6) : 1 + Math.floor(r() * 12);
    const body: Message[] = [];
    for (let s = 0; s < n; s += 1) {
      if (r() < 0.12) { body.push(user(r() < 0.5 ? APPROVE : `note ${s} ${'u'.repeat(Math.floor(r() * 300))}`)); continue; }
      const calls = 1 + Math.floor(r() * 3);
      const size = r() < 0.3 ? 4_000 + Math.floor(r() * 12_000) : 20 + Math.floor(r() * 2_500);
      const id = `c${i}-${s}`;
      body.push(assistant(r() < 0.3 ? 'checking' : '', Array.from({ length: calls }, (_unused, j) => ({ id: `${id}-${j}`, name: 'lookup', args: { i: j } }))));
      for (let j = 0; j < calls; j += 1) body.push(toolResult(`${id}-${j}`, `r${id}-${j}:${'x'.repeat(Math.floor(size / calls))}`));
    }
    const incomplete = r() < 0.15 ? [assistant('', [{ id: `open-${i}`, name: 'lookup', args: { i: 99 } }])] : [];
    const over = Math.floor(r() * 9_000) - 3_000;
    const build = (pad: number) => [user(task), ...padLast(body.length ? body : [user('start')], pad), ...incomplete];
    const pad = padTo(build, TOKENIZERS[tok], tools, ROOM + over);
    out.push({ family, shape: { layout, tok, task, messages: build(pad), plan, progress, tools, stableSystem } });
  }
  return out;
}

/** Every golden case (families G1-G8). */
export function goldenCases(): GoldenCase[] {
  const out: GoldenCase[] = [];
  const add = (family: string, label: string, shape: Shape, expect: readonly Klass[], kind: GoldenCase['kind'] = 'prepare', summarizer: Summarizer = 'throw', offload = false) =>
    out.push({ label: `${family}/${label}`, family, shape, kind, summarizer, offload, expect });
  const keys: LayoutKey[] = ['C3', 'C3-dyn', 'C4', 'C4-dyn'];
  // G1: A5.0-compact's near-window family (every class A).
  for (const layout of keys) for (const tok of ['perByte', 'template'] as const) for (const distance of [0, 1, 2, 3, 5, 8, 13, 21, 40, 100, 250, 600, 1_000, 2_000]) {
    add('G1', `${layout}/${tok}/${distance}`, nearWindow(layout, tok, distance), ['A']);
  }
  // G2: the C2 dry-run shape, prepareContext compact (both summaries) and reset, and compact().
  for (const rounds of [18, 22, 26, 29]) {
    const shape: Shape = { layout: 'C3', tok: 'thirds', task: C2_TASK, messages: c2Rounds(rounds, { 3: 'Only touch cases for accounts in the shared sheet.', 11: 'Do not post anything to Slack.' }), tools: C3_TOOLS };
    add('G2', `${rounds}/compact/throw`, shape, ['none', 'A', 'A0', 'B'], 'prepare', 'throw', true);
    add('G2', `${rounds}/compact/cite`, shape, ['none', 'A', 'A0', 'B'], 'prepare', 'cite', true);
    add('G2', `${rounds}/reset`, shape, ['none', 'A', 'A0', 'B', 'C', "C'", 'D', 'E'], 'reset');
    add('G2', `${rounds}/compact()`, shape, ['none', 'A', 'A0', 'B', 'C', "C'", 'D', 'E'], 'compact', 'cite');
  }
  // G3: the dry-run shape with smaller pages, where everything fits.
  for (const [tok, sizes] of [['thirds', [6_500, 7_500, 8_000, 8_400]], ['page4', [9_000, 10_500, 11_500, 12_200]]] as const) for (const pageBytes of sizes) for (const older of [0, 1, 3]) {
    add('G3', `${tok}/${pageBytes}/${older}`, dryShape('C3', tok, pageBytes, older), ['none', 'A', 'A0', 'B']);
  }
  // G4: no more than six segments, above 0.70, fitting.
  for (const layout of keys) for (const tok of ['perByte', 'thirds', 'template'] as const) for (const n of [1, 3, 6]) for (const level of [0.72, 0.85, 0.93]) {
    const task = 'Check every listed account and report the open cases.';
    const tools = layout.startsWith('C4') ? [] : C3_TOOLS;
    const build = (pad: number) => { const messages: Message[] = [user(task)]; for (let k = 0; k < n; k += 1) messages.push(...exchange(`f${k}`, 400)); return padLast(messages, pad); };
    const t = TOKENIZERS[tok];
    const shape: Shape = { layout, tok, task, messages: build(padTo(build, t, tools, Math.floor(level * ROOM))), tools };
    add('G4', `${layout}/${tok}/${n}/${level}`, shape, ['B']);
  }
  // G5: even keep 0 cannot fit (n > 6 with and without a compaction today; n <= 6).
  for (const layout of ['C3', 'C4'] as const) for (const tok of ['perByte', 'template'] as const) {
    add('G5', `${layout}/${tok}/n7-skip`, unfitShape(layout, tok, 7, 2_000), ['D']);
    add('G5', `${layout}/${tok}/n7-compact`, unfitShape(layout, tok, 7, 2_000, 20_000), ['D']);
    add('G5', `${layout}/${tok}/n3`, unfitShape(layout, tok, 3, 4_000), ['D']);
    add('G5', `${layout}/${tok}/n6`, unfitShape(layout, tok, 6, 2_000), ['D']);
  }
  // G6: n > 6, the current request fits, the keep-six floor does not, keep 5 would.
  for (const taskBytes of [5_800, 6_000, 6_200]) for (const each of [2_900, 3_000]) add('G6', `${taskBytes}/${each}`, g6Shape(taskBytes, each), ['B']);
  // G8: band shapes and their A0 neighbours.
  for (const [layout, tok] of [['C3', 'perByte'], ['C3', 'page4'], ['C3-dyn', 'perByte'], ['C4', 'template']] as const) {
    const max = maxBandOver(layout, tok);
    // C4: over must exceed the 3 tokens stable_prefix is above dynamic_system (below that the request fits: A0).
    const overs = [...new Set([layout === 'C4' ? 4 : 1, Math.min(50, max), Math.floor(max / 2), max])].filter(over => over >= 1 && over <= max);
    for (const over of overs) add('G8', `${layout}/${tok}/E/${over === max ? 'max' : over}`, bandShape(layout, tok, over), ['E']);
    if (layout === 'C4') add('G8', `${layout}/${tok}/A0/1`, bandShape(layout, tok, 1), ['A0']);
    for (const over of [-1, -50, -300]) add('G8', `${layout}/${tok}/A0/${over}`, bandShape(layout, tok, over), ['A0']);
  }
  add('G8', 'C3/perByte/E/room0', bandShape('C3', 'perByte', roomZeroOver('C3', 'perByte')), ['E']);
  // G7: seeded random shapes (every class).
  randomShapes().forEach(({ family, shape }, index) => add('G7', `${String(index).padStart(3, '0')}/${family}`, shape, ['none', 'A', 'A0', 'E', 'B', 'C', "C'", 'D']));
  return out;
}

/** Lets the worker's event loop run (long synchronous stretches make vitest's worker RPC time out). */
export function yieldToLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

/** Runs a golden case and returns its hash and, for prepareContext cases, the run. */
export async function runGolden(item: GoldenCase, dropUnfit = false): Promise<{ hash: string; run?: Run }> {
  if (item.kind === 'compact') return { hash: await compactHash(item.shape, item.summarizer) };
  const run = await runPrepare(item.shape, { mode: item.kind === 'reset' ? 'reset' : 'compact', summarizer: item.summarizer, offload: item.offload });
  return { hash: runHash(run, dropUnfit), run };
}
