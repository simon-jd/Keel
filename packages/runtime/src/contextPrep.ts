import type { ChatChunk, Message, ToolDef } from 'models/types';
import type { ProvenanceIndex, SessionState } from './kernel.js';
import type { EventInput } from './store.js';
import type { Checkpoint } from './types.js';

export interface CompactionMeta {
  mode: 'compact' | 'reset';
  compactionId: string;
  callId?: string;
  modelCall: boolean;
  fallback: boolean;
  artifact?: string;
  delivery?: Pick<ChatChunk, 'accounting' | 'observerStatus'>;
}
export interface ContextSink {
  offloadedMessages?: Message[];
  plan?: string[];
  progress?: string;
  meta?: CompactionMeta;
  beforeSwap?: () => void;
}
export type PreCompactGate = (p: { compactionId: string; mode: 'compact' | 'reset' }) => Promise<boolean>;
export type PreparedSessionState = SessionState & {
  compactionSink?: ContextSink;
  abortSignal?: AbortSignal;
  toolDefs?: ToolDef[];
  preCompact?: PreCompactGate;
  enabledHooks?: readonly string[];
};

/** In-memory un-compacted state: offloaded messages, lifted plan, and the summary call if one started. */
export function applyOverlay(checkpoint: ContextCheckpoint, sink: ContextSink): void {
  if (sink.offloadedMessages) checkpoint.messages = sink.offloadedMessages.map(cloneMessage);
  if (checkpoint.session) {
    if (sink.plan !== undefined) checkpoint.session.plan = [...sink.plan];
    if (typeof sink.progress === 'string') checkpoint.session.progress = sink.progress;
  }
  if (!sink.meta?.modelCall) return;
  checkpoint.used.modelCalls += 1;
  if (typeof sink.meta.callId !== 'string') return;
  const item: Checkpoint['deliveries'][number] = { callId: sink.meta.callId };
  if (sink.meta.delivery?.accounting) item.accounting = sink.meta.delivery.accounting;
  if (sink.meta.delivery?.observerStatus) item.observerStatus = sink.meta.delivery.observerStatus;
  checkpoint.deliveries.push(item);
}

/** Replace the live checkpoint with the committed post-image, dropping keys the post-image does not have. */
export function installCheckpoint(live: Checkpoint, post: Checkpoint): void {
  const target = live as unknown as Record<string, unknown>;
  const source = post as unknown as Record<string, unknown>;
  for (const key of Object.keys(target)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) delete target[key];
  }
  Object.assign(target, source);
}

export function compactionEvents(meta: CompactionMeta): EventInput[] {
  const post: { compactionId: string; mode: 'compact' | 'reset'; fallback: boolean; modelCall: boolean; artifact?: string } = {
    compactionId: meta.compactionId, mode: meta.mode, fallback: meta.fallback, modelCall: meta.modelCall,
  };
  if (meta.artifact !== undefined) post.artifact = meta.artifact;
  return [
    { type: 'PreCompact', payload: { compactionId: meta.compactionId, mode: meta.mode } },
    { type: 'PostCompact', payload: post },
  ];
}


export const ARTIFACT_IDS = 'artifactIds';

export type ContextCheckpoint = Checkpoint & {
  session?: {
    plan: string[];
    progress: string;
    activeTools: string[];
    provenanceIndex: ProvenanceIndex;
    compactionId?: string;
  };
};

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function messageOk(message: Message): boolean {
  if (!message || typeof message.content !== 'string') return false;
  if (message.role !== 'system' && message.role !== 'user' && message.role !== 'assistant' && message.role !== 'tool') return false;
  if (message.role === 'tool' && (typeof message.toolCallId !== 'string' || message.toolCallId.length === 0)) return false;
  if (message.toolCalls !== undefined) {
    if (!Array.isArray(message.toolCalls)) return false;
    for (const call of message.toolCalls) {
      if (!call || typeof call.id !== 'string' || typeof call.name !== 'string' || !('args' in call)) return false;
    }
  }
  return true;
}

function cloneMessage(message: Message): Message {
  const copy: Message = { role: message.role, content: message.content };
  if (message.toolCallId !== undefined) copy.toolCallId = message.toolCallId;
  if (message.toolCalls !== undefined) copy.toolCalls = message.toolCalls.map(call => ({ id: call.id, name: call.name, args: call.args }));
  return copy;
}

function sameMessages(left: readonly Message[], right: readonly Message[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (JSON.stringify(cloneMessage(left[index]!)) !== JSON.stringify(cloneMessage(right[index]!))) return false;
  }
  return true;
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function sameProvenance(left: ProvenanceIndex, right: ProvenanceIndex): boolean {
  return sameList(left.freeText, right.freeText) && sameList(left.freeIds, right.freeIds) && sameList(left.structured, right.structured) && sameList(left.structuredIds, right.structuredIds);
}

function takePrepared(value: SessionState): NonNullable<ContextCheckpoint['session']> | undefined {
  if (!strings(value.plan) || typeof value.progress !== 'string' || !strings(value.activeTools) || !value.provenanceIndex) return;
  const source = value.provenanceIndex;
  if (!strings(source.freeText) || !strings(source.freeIds) || !strings(source.structured) || !strings(source.structuredIds)) return;
  if (value.compactionId !== undefined && typeof value.compactionId !== 'string') return;
  const provenanceIndex = { freeText: [...source.freeText], freeIds: [...source.freeIds], structured: [...source.structured], structuredIds: [...source.structuredIds] };
  const base = { plan: [...value.plan], progress: value.progress, activeTools: [...value.activeTools], provenanceIndex };
  return value.compactionId === undefined ? base : { ...base, compactionId: value.compactionId };
}

/** Copy session fields back onto the live checkpoint. Message text is replaced only when an extension changed it. */
export function applyContextPreparation(checkpoint: ContextCheckpoint, next: SessionState): boolean {
  const taken = takePrepared(next);
  const messages = next.checkpoint?.messages;
  if (!taken || !Array.isArray(messages) || messages.some(message => !messageOk(message))) return false;
  if (!sameMessages(checkpoint.messages, messages)) checkpoint.messages = messages.map(cloneMessage);
  const session = checkpoint.session;
  if (!session) return true;
  session.plan = taken.plan;
  session.progress = taken.progress;
  session.activeTools = taken.activeTools;
  if (!sameProvenance(session.provenanceIndex, taken.provenanceIndex)) session.provenanceIndex = taken.provenanceIndex;
  if (taken.compactionId === undefined) delete session.compactionId;
  else session.compactionId = taken.compactionId;
  return true;
}
