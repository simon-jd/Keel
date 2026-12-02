import type { Message, ModelClient, ToolDef } from 'models/types';
import { z } from 'zod';
import { canonical } from '../../runtime/src/actions.js';
import type { PreparedSessionState } from '../../runtime/src/contextPrep.js';
import type { HarnessExtension, SessionState } from '../../runtime/src/kernel.js';
import { DEFAULT_SAMPLING, type Profile } from '../../runtime/src/profiles.js';
import { buildModelRequest } from '../../runtime/src/systemPrompt.js';
import { defineTool, type Tool, type ToolContext } from '../../runtime/src/tools.js';
import type { ArtifactStore } from './artifacts.js';
import { COMPACTION_MEDIA_TYPE, compactionFloor, compactionPlan, compactWithin, MIN_SUMMARY_ROOM, modelWindow, SUMMARY_MAX_BYTES } from './compact.js';
import { EVIDENCE_STALE_VIEW, attachEvidenceRows, bindEvidenceSink, evidenceHooks, evidenceRowsOf, isHoldfastRegistry, type EvidenceRegistry } from './evidence.js';
import { failpoint } from './failpoints.js';
import { OFFLOAD_LIMITS, offloadToolResult, sliceTextTokens, textTokenCount } from './offload.js';
import { contextPressure } from './pressure.js';
import { resetContext } from './reset.js';
import { estimatePromptTokens } from './tokens.js';

export const READ_ARTIFACT_MAX_TOKENS = 4_000;
// Tokens kept free between the bound on the compacted prompt and the prompt before it, for tokenizer merges
// at the places the summary items are inserted.
const ROOM_MARGIN = 32;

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
      const text = await store.read(ctx.tenantId, ctx.runId, args.ref, { offsetTokens: offset, lengthTokens: length });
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

function described(tools: readonly ToolDef[] | undefined): ToolDef[] {
  return (tools ?? []).map(tool => ({ name: tool.name, description: tool.description ?? '', parameters: tool.parameters ?? {} }));
}

export function contextExtension(o: { store: ArtifactStore; mode: 'none' | 'compact' | 'reset'; offload: boolean; evidence?: EvidenceRegistry }, model: ModelClient): HarnessExtension {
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
      if (contextPressure(estimate.tokens, window.window, window.reserve) < 0.70) return state;
      const planned = compactionPlan(state, o.mode);
      if (!planned) return state;
      let room = SUMMARY_MAX_BYTES;
      if (o.mode === 'compact') {
        // The floor is the compacted transcript with an item-free summary. The summary adds at most `room` bytes to it,
        // and a byte is at least one token for either estimator, so the compacted prompt stays below the current one.
        // A compaction that cannot free MIN_SUMMARY_ROOM is skipped.
        // Room: when every request the kernel may build around the floor fits the window with the reserve, the summary
        // gets what the largest of them leaves. Otherwise, when one of them fits (the transcript alone, for a profile
        // without a system prompt, or the smaller prompt layout), it gets what that one leaves, and with less than
        // ROOM_MARGIN left the summary is the item-free one, exactly as in the floor. When none fits, no summary size can
        // make the request fit, and the summary keeps MIN_SUMMARY_ROOM for its conclusions.
        const floor = compactionFloor(state);
        if (!floor) return state;
        const tokensOf = async (messages: Message[]) => (await estimatePromptTokens({ model: modelName, messages, tools: described(state.toolDefs) }, model)).tokens;
        const least = await tokensOf(floor);
        const shrink = Math.floor(estimate.tokens - least) - ROOM_MARGIN;
        if (shrink < MIN_SUMMARY_ROOM) return state;
        const left: number[] = [];
        for (const messages of kernelRequests(state, modelName, floor)) left.push(Math.floor(window.window - window.reserve - await tokensOf(messages)));
        const all = Math.min(...left);
        const any = Math.max(...left);
        room = Math.min(SUMMARY_MAX_BYTES, shrink, all >= 0 ? Math.max(all - ROOM_MARGIN, 0) : any >= 0 ? Math.max(any - ROOM_MARGIN, 0) : MIN_SUMMARY_ROOM);
      }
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
      const result = await compactWithin(state, model, room);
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
