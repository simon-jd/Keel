import type { Message, ModelClient, ToolDef } from 'models/types';
import { z } from 'zod';
import { canonical, hash } from '../../runtime/src/actions.js';
import type { PreparedSessionState } from '../../runtime/src/contextPrep.js';
import type { HarnessExtension, SessionState } from '../../runtime/src/kernel.js';
import { DEFAULT_SAMPLING, type Profile } from '../../runtime/src/profiles.js';
import { buildModelRequest } from '../../runtime/src/systemPrompt.js';
import { defineTool, type Tool, type ToolContext } from '../../runtime/src/tools.js';
import type { ArtifactStore } from './artifacts.js';
import { COMPACTION_MEDIA_TYPE, COMPACTION_UNFIT_MEDIA_TYPE, compactionFloor, compactionPlan, compactWithin, KEEP_VERBATIM, messageHash, MIN_SUMMARY_ROOM, modelWindow, SUMMARY_MAX_BYTES } from './compact.js';
import { segments } from './exchanges.js';
import { EVIDENCE_STALE_VIEW, attachEvidenceRows, bindEvidenceSink, evidenceHooks, evidenceRowsOf, isHoldfastRegistry, type EvidenceRegistry } from './evidence.js';
import { failpoint } from './failpoints.js';
import { OFFLOAD_LIMITS, offloadToolResult, sliceTextTokens, textTokenCount } from './offload.js';
import { contextPressure } from './pressure.js';
import { resetContext } from './reset.js';
import { estimatePromptTokens } from './tokens.js';

export const READ_ARTIFACT_MAX_TOKENS = 4_000;
/** read_artifact's result for a ref this run cannot read (A5.6-fix3 item 2). */
const READ_ARTIFACT_MISS = Object.freeze({
  error: 'ARTIFACT_NOT_FOUND',
  message: 'No artifact with this ref is available to this session. Use a ref from an [artifact …] note in this conversation.',
});
// Tokens kept free between the bound on the compacted prompt and the prompt before it, for tokenizer merges
// at the places the summary items are inserted.
const ROOM_MARGIN = 32;
// Tokens a request kept to fewer than KEEP_VERBATIM exchanges leaves free under window - reserve, for the few tokens a
// /tokenize count and the served request can differ by.
const TAIL_SLACK = 32;

// buildModelRequest only reads systemPrompt and promptLayout from the profile.
const PROMPTED: Profile = {
  name: 'compaction-room', hooks: [], context: 'compact', offload: false, subagents: false, skills: false,
  toolLoading: 'eager', systemPrompt: true, promptLayout: 'stable_prefix', budget: { modelCalls: 1, toolCalls: 1 },
};

/**
 * Every request the kernel may build around `transcript` (buildModelRequest): the transcript alone, when the profile has
 * no system prompt, and the transcript with the stable system prompt and the state block in either prompt layout. The
 * kernel sets the stable system prompt only for a profile with a system prompt, so a non-empty one rules out the first.
 */
function kernelRequests(state: SessionState, modelName: string, transcript: Message[]): Message[][] {
  const raw = (state.checkpoint as { stableSystem?: unknown }).stableSystem;
  const stableSystem = typeof raw === 'string' ? raw : '';
  const prompted = (['stable_prefix', 'dynamic_system'] as const).map(promptLayout => buildModelRequest({
    task: { tenantId: '', input: '', model: modelName, capabilities: [] }, profile: { ...PROMPTED, promptLayout }, stableSystem,
    history: transcript, plan: state.plan, progress: state.progress, evidenceIndex: '', externalTools: [], internalTools: [], sampling: DEFAULT_SAMPLING,
  }).messages);
  return stableSystem === '' ? [transcript, ...prompted] : prompted;
}

function bound(state: SessionState): { tenantId: string; runId: string } | undefined {
  const raw = (state.checkpoint as { artifactIds?: unknown }).artifactIds;
  if (!raw || typeof raw !== 'object') return undefined;
  const ids = raw as { tenantId?: unknown; runId?: unknown };
  if (typeof ids.tenantId !== 'string' || ids.tenantId.length === 0 || typeof ids.runId !== 'string' || ids.runId.length === 0) return undefined;
  return { tenantId: ids.tenantId, runId: ids.runId };
}

export function readArtifactTool(store: ArtifactStore): Tool {
  return defineTool({
    name: 'read_artifact',
    description: 'Read a stored tool-output artifact by sha256. offset and length are token counts. At most 4000 tokens are returned.',
    schema: z.object({
      ref: z.string().regex(/^[0-9a-f]{64}$/),
      offset: z.number().int().nonnegative().optional(),
      length: z.number().int().positive().optional(),
    }).strict(),
    sideEffect: false,
    async run(args, ctx: ToolContext) {
      const offset = args.offset ?? 0;
      const length = Math.min(args.length ?? READ_ARTIFACT_MAX_TOKENS, READ_ARTIFACT_MAX_TOKENS);
      let text: string;
      try {
        text = await store.read(ctx.tenantId, ctx.runId, args.ref, { offsetTokens: offset, lengthTokens: length });
      } catch (error) {
        // A miss changed nothing: tell the model, without saying whether the ref exists for another run or tenant.
        if ((error as { code?: unknown } | null)?.code === 'ARTIFACT_NOT_FOUND') return { ...READ_ARTIFACT_MISS };
        throw error;
      }
      return { text };
    },
  });
}

function readArtifactCallIds(state: SessionState): Set<string> {
  const ids = new Set<string>();
  for (const message of state.checkpoint.messages) {
    if (message.role !== 'assistant') continue;
    for (const call of message.toolCalls ?? []) {
      if (call.name === 'read_artifact' && call.id.length > 0) ids.add(call.id);
    }
  }
  return ids;
}

export async function offloadSession(state: SessionState, store: ArtifactStore): Promise<SessionState> {
  const ids = bound(state);
  if (!ids) return state;
  // A read_artifact page is the model's view of the stored body. Replacing it on the next
  // prepareContext would hide the page that was just requested.
  const pages = readArtifactCallIds(state);
  let changed = false;
  const messages = [];
  for (const message of state.checkpoint.messages) {
    if (message.role !== 'tool' || (message.toolCallId !== undefined && pages.has(message.toolCallId))) {
      messages.push(message);
      continue;
    }
    const result = await offloadToolResult(message.content, OFFLOAD_LIMITS, store, ids);
    if (!result.ref) {
      messages.push(message);
      continue;
    }
    changed = true;
    messages.push({ ...message, content: result.contextText });
  }
  if (!changed) return state;
  return { ...state, checkpoint: { ...state.checkpoint, messages } };
}

export function artifactExtension(store: ArtifactStore): HarnessExtension {
  return {
    name: 'context',
    internalTools: () => [readArtifactTool(store)],
    prepareContext: state => offloadSession(state, store),
  };
}

const planSchema = z.object({ plan: z.array(z.string().min(1).max(500)).min(1).max(32) }).strict();
const progressSchema = z.object({ progress: z.string().max(4000) }).strict();

export function updatePlanTool(): Tool {
  return defineTool({
    name: 'update_plan',
    description: 'Replace the session plan with an ordered list of short items.',
    schema: planSchema,
    sideEffect: false,
    async run() { return { ok: true }; },
  });
}

export function updateProgressTool(): Tool {
  return defineTool({
    name: 'update_progress',
    description: 'Replace the session progress note.',
    schema: progressSchema,
    sideEffect: false,
    async run() { return { ok: true }; },
  });
}

function tooLarge(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ARTIFACT_TOO_LARGE';
}

function notStored(text: string): string {
  const tokens = textTokenCount(text);
  const head = sliceTextTokens(text, 0, OFFLOAD_LIMITS.headTokens);
  const tailStart = Math.max(tokens - OFFLOAD_LIMITS.tailTokens, 0);
  const tail = sliceTextTokens(text, tailStart, OFFLOAD_LIMITS.tailTokens);
  const visible = tailStart < OFFLOAD_LIMITS.headTokens ? sliceTextTokens(text, 0, tokens) : `${head}${tail}`;
  const bytes = new TextEncoder().encode(text).byteLength;
  return `${visible}\n[artifact not stored · ${bytes} bytes · over 8 MiB]`;
}

async function offloadWithMarker(state: SessionState, store: ArtifactStore): Promise<SessionState> {
  try { return await offloadSession(state, store); }
  catch (error) { if (!tooLarge(error)) throw error; }
  const ids = bound(state);
  if (!ids) return state;
  const pages = readArtifactCallIds(state);
  let changed = false;
  const messages: Message[] = [];
  for (const message of state.checkpoint.messages) {
    if (message.role !== 'tool' || (message.toolCallId !== undefined && pages.has(message.toolCallId))) { messages.push(message); continue; }
    if (textTokenCount(message.content) <= OFFLOAD_LIMITS.thresholdTokens) { messages.push(message); continue; }
    try {
      const result = await offloadToolResult(message.content, OFFLOAD_LIMITS, store, ids);
      if (!result.ref) { messages.push(message); continue; }
      changed = true;
      messages.push({ ...message, content: result.contextText });
    } catch (error) {
      if (!tooLarge(error)) throw error;
      changed = true;
      messages.push({ ...message, content: notStored(message.content) });
    }
  }
  if (!changed) return state;
  return { ...state, checkpoint: { ...state.checkpoint, messages } };
}

function reattach(next: SessionState, from: PreparedSessionState): PreparedSessionState {
  const prepared = next as PreparedSessionState;
  if (from.compactionSink) prepared.compactionSink = from.compactionSink;
  if (from.abortSignal) prepared.abortSignal = from.abortSignal;
  if (from.toolDefs) prepared.toolDefs = from.toolDefs;
  if (from.preCompact) prepared.preCompact = from.preCompact;
  if (from.enabledHooks) prepared.enabledHooks = from.enabledHooks;
  const ids = (from.checkpoint as { artifactIds?: { tenantId: string; runId: string } }).artifactIds;
  if (ids) (prepared.checkpoint as { artifactIds?: { tenantId: string; runId: string } }).artifactIds = ids;
  const rows = evidenceRowsOf(from) ?? evidenceRowsOf(prepared);
  if (rows) attachEvidenceRows(prepared, rows);
  return prepared;
}

function cloneMessages(messages: readonly Message[]): Message[] {
  return messages.map(message => ({
    role: message.role, content: message.content,
    ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
    ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls.map(call => ({ id: call.id, name: call.name, args: call.args })) } : {}),
  }));
}

function lift(state: SessionState): void {
  const answered = new Set(state.checkpoint.messages.filter(message => message.role === 'tool' && message.toolCallId).map(message => message.toolCallId!));
  let plan: string[] | undefined;
  let progress: string | undefined;
  for (const message of state.checkpoint.messages) {
    if (message.role !== 'assistant') continue;
    for (const call of message.toolCalls ?? []) {
      if (!answered.has(call.id)) continue;
      if (call.name === 'update_plan') {
        const parsed = planSchema.safeParse(call.args);
        if (parsed.success) plan = parsed.data.plan;
      }
      if (call.name === 'update_progress') {
        const parsed = progressSchema.safeParse(call.args);
        if (parsed.success) progress = parsed.data.progress;
      }
    }
  }
  if (plan) state.plan = plan;
  if (progress !== undefined) state.progress = progress;
}

/**
 * Room for the summary from what each kernel request around a floor leaves (`left`, less `slack`): what the largest
 * leaves when all fit, else what a fitting one leaves (the transcript alone, for a profile without a system prompt, or
 * the smaller prompt layout), less ROOM_MARGIN and at least 0; when none fits, no summary size can make the request fit,
 * and the summary keeps MIN_SUMMARY_ROOM for its conclusions.
 */
function fitRoom(left: readonly number[], slack: number): number {
  const all = Math.min(...left) - slack;
  const any = Math.max(...left) - slack;
  return all >= 0 ? Math.max(all - ROOM_MARGIN, 0) : any >= 0 ? Math.max(any - ROOM_MARGIN, 0) : MIN_SUMMARY_ROOM;
}

function stableSystemOf(state: SessionState): string {
  const raw = (state.checkpoint as { stableSystem?: unknown }).stableSystem;
  return typeof raw === 'string' ? raw : '';
}

function completeCount(messages: Message[]): number {
  return segments(messages).filter(segment => (segment.kind === 'user' || segment.kind === 'exchange') && segment.complete).length;
}

/** What the compaction size checks need: the session, its model's window, the trigger's estimate and the estimator. */
interface Sizing {
  state: SessionState;
  modelName: string;
  window: { window: number; reserve: number };
  estimate: number;
  tokensOf(messages: Message[]): Promise<number>;
}

/** What each request the kernel may build around `transcript` leaves under window - reserve, in kernelRequests order. */
async function leftOf(s: Sizing, transcript: Message[]): Promise<number[]> {
  const left: number[] = [];
  for (const messages of kernelRequests(s.state, s.modelName, transcript)) left.push(Math.floor(s.window.window - s.window.reserve - await s.tokensOf(messages)));
  return left;
}

/** The current code's keep-six selection: `today` is its summary room, undefined when it plans nothing or skips. */
interface SixSelection { floor?: Message[]; shrink?: number; left?: number[]; today?: number }

/**
 * The floor is the compacted transcript with an item-free summary. The summary adds at most `room` bytes to it, and a
 * byte is at least one token for either estimator, so the compacted prompt stays below the current one. A compaction
 * that cannot free MIN_SUMMARY_ROOM is skipped. Room: fitRoom of the requests around the floor. Calls and failures are
 * the current code's, in its order.
 */
async function keepSix(s: Sizing): Promise<SixSelection> {
  const floor = compactionFloor(s.state);
  if (!floor) return {};
  const least = await s.tokensOf(floor);
  const shrink = Math.floor(s.estimate - least) - ROOM_MARGIN;
  if (shrink < MIN_SUMMARY_ROOM) return { floor, shrink };
  const left = await leftOf(s, floor);
  return { floor, shrink, left, today: Math.min(SUMMARY_MAX_BYTES, shrink, fitRoom(left, 0)) };
}

/** Some request the kernel may build around the current transcript fits (the transcript alone is the estimate). */
async function currentFits(s: Sizing): Promise<boolean> {
  const requests = kernelRequests(s.state, s.modelName, s.state.checkpoint.messages);
  const plain = stableSystemOf(s.state) === '';
  for (let index = 0; index < requests.length; index += 1) {
    const tokens = index === 0 && plain ? s.estimate : await s.tokensOf(requests[index]!);
    if (Math.floor(s.window.window - s.window.reserve - tokens) >= 0) return true;
  }
  return false;
}

type Tail = { keep: number; room: number } | 'today' | 'unfit';

/**
 * Where the keep-six selection is left as it is ('today'), replaced by another keep and room, or cannot fit at all
 * ('unfit'). Six fit: today's selection, except where today skips and the current request does not fit; then keep six
 * with the room today would have used. Six do not fit (or no more than six segments) and the current request does not
 * fit either: the largest keep below six whose floor fits with TAIL_SLACK to spare in every request the session can
 * send (the transcript alone without a system prompt; both prompt layouts with one), else the largest that fits the
 * smaller layout. `floors` collects what each keep the scan evaluated leaves. It only reads.
 */
async function selectTail(s: Sizing, six: SixSelection, floors: { keep: number; left: number[] }[]): Promise<Tail> {
  if (six.floor) {
    const left6 = six.left ?? await leftOf(s, six.floor);
    if (Math.max(...left6) >= 0) {
      if (six.today !== undefined || await currentFits(s)) return 'today';
      return { keep: KEEP_VERBATIM, room: Math.max(0, Math.min(SUMMARY_MAX_BYTES, six.shrink!, fitRoom(left6, 0))) };
    }
  }
  if (await currentFits(s)) return 'today';
  const plain = stableSystemOf(s.state) === '';
  let loose: { keep: number; floor: Message[]; left: number[] } | undefined;
  for (let keep = KEEP_VERBATIM - 1; keep >= 0; keep -= 1) {
    const floor = compactionFloor(s.state, keep);
    if (!floor) continue;
    const left = await leftOf(s, floor);
    floors.push({ keep, left });
    if ((plain ? Math.max(...left) : Math.min(...left)) >= TAIL_SLACK) return { keep, room: await tailRoom(s, floor, left) };
    if (!loose && Math.max(...left) >= TAIL_SLACK) loose = { keep, floor, left };
  }
  if (loose) return { keep: loose.keep, room: await tailRoom(s, loose.floor, loose.left) };
  return 'unfit';
}

/** Summary room for a keep below six: no larger than the prompt shrinks, fitting with TAIL_SLACK; may be 0. */
async function tailRoom(s: Sizing, floor: Message[], left: number[]): Promise<number> {
  const shrink = Math.floor(s.estimate - await s.tokensOf(floor)) - ROOM_MARGIN;
  return Math.max(0, Math.min(SUMMARY_MAX_BYTES, shrink, fitRoom(left, TAIL_SLACK)));
}

/**
 * Records that even keeping no exchange cannot fit the window. The body is a function of the prepared state, so a retry
 * or a resume stores the same content-addressed artifact; a store that fails changes nothing about the session.
 * `compactionId` names the keep-six compaction the current code plans here (committed only if a PostCompact carries it).
 */
async function recordUnfit(store: ArtifactStore, s: Sizing, six: SixSelection, floors: { keep: number; left: number[] }[]): Promise<void> {
  const ids = bound(s.state);
  if (!ids) return;
  const messages = s.state.checkpoint.messages;
  try {
    const body = new TextEncoder().encode(canonical({
      v: 1, kind: 'compaction_unfit', mode: 'compact', model: s.modelName, window: s.window.window, reserve: s.window.reserve,
      estimate: s.estimate, completeSegments: completeCount(messages), floors, transcript: hash(messages.map(messageHash)),
      compactionId: six.today === undefined ? null : compactionPlan(s.state, 'compact')?.compactionId ?? null,
    }));
    await store.put(ids.tenantId, ids.runId, body, COMPACTION_UNFIT_MEDIA_TYPE);
  } catch { /* the record never changes what the session does */ }
}

function described(tools: readonly ToolDef[] | undefined): ToolDef[] {
  return (tools ?? []).map(tool => ({ name: tool.name, description: tool.description ?? '', parameters: tool.parameters ?? {} }));
}

/** A caller's request for one compaction below the pressure threshold (write-staleness timing iii, B5.2di).
 *  Called once per compact-mode preparation that has a keep-0 plan, after offload and the estimate, before the
 *  pressure check. `compactionId` is the keep-0 plan's id; `seq` is checkpoint.nextSeq. True runs that compaction
 *  in this preparation. */
export type CompactionRequest = (p: { state: Readonly<SessionState>; compactionId: string; seq: number }) => Promise<boolean>;

/** Room for a caller-requested compaction, computed before the callback so a tokenizer failure persists nothing. */
async function forcedRoom(request: CompactionRequest, state: PreparedSessionState, modelName: string, window: { window: number; reserve: number }, estimate: number, model: ModelClient): Promise<{ compactionId: string; room: number } | undefined> {
  const plan = compactionPlan(state, 'compact', 0);
  if (!plan) return undefined;
  const floor = compactionFloor(state, 0)!;
  const tokensOf = async (messages: Message[]) => (await estimatePromptTokens({ model: modelName, messages, tools: described(state.toolDefs) }, model)).tokens;
  const sizing: Sizing = { state, modelName, window, estimate, tokensOf };
  const left = await leftOf(sizing, floor);
  const room = Math.min(SUMMARY_MAX_BYTES, fitRoom(left, 0));
  if (!(await request({ state, compactionId: plan.compactionId, seq: state.checkpoint.nextSeq }))) return undefined;
  return { compactionId: plan.compactionId, room };
}

export function contextExtension(o: { store: ArtifactStore; mode: 'none' | 'compact' | 'reset'; offload: boolean; evidence?: EvidenceRegistry; requestCompaction?: CompactionRequest }, model: ModelClient): HarnessExtension {
  if (isHoldfastRegistry(o.evidence)) bindEvidenceSink(o.evidence.sink);
  const internalTools = (): Tool[] => {
    const tools: Tool[] = [];
    if (o.offload) tools.push(readArtifactTool(o.store));
    if (o.mode !== 'none') { tools.push(updatePlanTool()); tools.push(updateProgressTool()); }
    return tools;
  };
  return {
    name: 'context',
    hooks: evidenceHooks(o.evidence),
    internalTools,
    async prepareContext(raw) {
      let state = raw as PreparedSessionState;
      const viewOn = Boolean(o.evidence) && (state.enabledHooks === undefined || state.enabledHooks.includes(EVIDENCE_STALE_VIEW));
      if (viewOn && o.evidence) state = reattach(await o.evidence.applyToContext(state), state);
      if (o.mode === 'none') return o.offload ? offloadWithMarker(state, o.store) : state;
      lift(state);
      if (o.offload) state = reattach(await offloadWithMarker(state, o.store), state);
      const sink = state.compactionSink;
      if (sink) {
        sink.offloadedMessages = cloneMessages(state.checkpoint.messages);
        sink.plan = [...state.plan];
        sink.progress = state.progress;
      }
      const modelName = (state.checkpoint as { task?: { model?: string } }).task?.model ?? 'local';
      const window = modelWindow(modelName);
      if (!window) return state;
      const estimate = await estimatePromptTokens({ model: modelName, messages: state.checkpoint.messages, tools: described(state.toolDefs) }, model);
      const forced = o.mode === 'compact' && o.requestCompaction ? await forcedRoom(o.requestCompaction, state, modelName, window, estimate.tokens, model) : undefined;
      if (forced === undefined && contextPressure(estimate.tokens, window.window, window.reserve) < 0.70) return state;
      let keep = forced === undefined ? KEEP_VERBATIM : 0;
      let room = forced === undefined ? SUMMARY_MAX_BYTES : forced.room;
      if (o.mode === 'compact' && forced === undefined) {
        const tokensOf = async (messages: Message[]) => (await estimatePromptTokens({ model: modelName, messages, tools: described(state.toolDefs) }, model)).tokens;
        const sizing: Sizing = { state, modelName, window, estimate: estimate.tokens, tokensOf };
        const six = await keepSix(sizing);
        // Every count beyond the keep-six selection's own is guarded: a failing /tokenize leaves that selection.
        const floors: { keep: number; left: number[] }[] = [];
        let tail: Tail = 'today';
        try { tail = await selectTail(sizing, six, floors); } catch { tail = 'today'; }
        if (typeof tail === 'object') {
          keep = tail.keep;
          room = tail.room;
        } else {
          if (tail === 'unfit') await recordUnfit(o.store, sizing, six, floors);
          if (six.today === undefined) return state;
          room = six.today;
        }
      }
      const planned = compactionPlan(state, o.mode, keep);
      if (forced !== undefined && planned?.compactionId !== forced.compactionId) throw new Error('forced compaction plan changed');
      if (!planned) return state;
      if (state.preCompact && !(await state.preCompact({ compactionId: planned.compactionId, mode: o.mode }))) return state;
      if (isHoldfastRegistry(o.evidence) && bound(state)) {
        if (state.abortSignal?.aborted) throw new Error('CANCELLED');
        attachEvidenceRows(state, await o.evidence.rows(bound(state)!.runId));
      }
      if (o.mode === 'reset') {
        const out = resetContext(state);
        if (sink) {
          sink.meta = { mode: 'reset', compactionId: out.compactionId ?? planned.compactionId, modelCall: false, fallback: false };
          failpoint('after_summary', 'reset');
          failpoint('after_artifact', 'reset');
          sink.beforeSwap = () => failpoint('before_swap', 'reset');
        }
        return out;
      }
      const result = await compactWithin(state, model, room, keep);
      const ids = bound(state);
      if (sink?.meta && ids) {
        const body = new TextEncoder().encode(canonical({ compactionId: result.compactionId, fallback: result.fallback, summary: result.summary }));
        const ref = await o.store.put(ids.tenantId, ids.runId, body, COMPACTION_MEDIA_TYPE);
        sink.meta.artifact = ref.sha256;
        failpoint('after_artifact', 'compact');
        sink.beforeSwap = () => failpoint('before_swap', 'compact');
      }
      return result.state;
    },
  };
}
