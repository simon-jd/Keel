import { z } from 'zod';
import type { ChatRequest, ToolCall } from 'models/types';
import type { SessionState } from './kernel.js';
import type { RunResult, Task } from './types.js';

export type HookEvent = 'SessionStart' | 'PreModel' | 'PostModel' | 'PreTool' | 'PostTool' | 'PreCompact' | 'PostCompact' | 'SubagentStart' | 'SubagentStop' | 'SessionEnd';
export type HookDecision = { kind: 'allow' } | { kind: 'deny'; reason: string } | { kind: 'ask'; reason: string } | { kind: 'modify'; patch: unknown };
export interface HookContext { runId: string; tenantId: string; seq: number; event: HookEvent; state: Readonly<SessionState> }
export interface HookTrailEntry { hook: string; decision: HookDecision; ms: number; error?: string }
export interface Hook { name: string; events: HookEvent[]; timeoutMs?: number; run(ctx: HookContext, payload: unknown): Promise<HookDecision> }
export const HOOK_EVENTS: readonly HookEvent[] = ['SessionStart', 'PreModel', 'PostModel', 'PreTool', 'PostTool', 'PreCompact', 'PostCompact', 'SubagentStart', 'SubagentStop', 'SessionEnd'];
export const DEFAULT_HOOK_TIMEOUT_MS = 2000;
export const hookDecisionSchema: z.ZodType<HookDecision> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('allow') }).strict(),
  z.object({ kind: z.literal('deny'), reason: z.string() }).strict(),
  z.object({ kind: z.literal('ask'), reason: z.string() }).strict(),
  z.object({ kind: z.literal('modify'), patch: z.unknown() }).strict(),
]);
export const SUPPORTED: Readonly<Record<HookEvent, readonly HookDecision['kind'][]>> = {
  PreTool: ['allow', 'deny', 'ask', 'modify'], PostTool: ['allow', 'deny', 'ask', 'modify'],
  SessionStart: ['allow', 'deny'], PreModel: ['allow', 'deny'], PostModel: ['allow', 'deny'],
  PreCompact: ['allow', 'deny'], PostCompact: ['allow', 'deny'], SubagentStart: ['allow', 'deny'],
  SubagentStop: ['allow', 'deny'], SessionEnd: ['allow', 'deny'],
};
export type PreToolPayload = { id: string; name: string; args: unknown; internal: boolean };
export type PostToolPayload = PreToolPayload & { result: unknown };
export type PreModelPayload = { request: ChatRequest };
export type PostModelPayload = { response: { text: string; toolCalls: ToolCall[]; invalidToolCalls: unknown[] } };
export type SessionStartPayload = { task: Task };
export type SessionEndPayload = { result: RunResult };

type Race = { tag: 'timeout' } | { tag: 'reject' } | { tag: 'value'; value: unknown };

/** The hook sees a clone. Copy the provenance index back onto the live session object so a later save keeps it. */
function restoreProvenance(live: SessionState, edited: SessionState): void {
  const next = edited.provenanceIndex;
  const current = live.provenanceIndex;
  if (!next || !current) return;
  current.freeText = [...next.freeText];
  current.freeIds = [...next.freeIds];
  current.structured = [...next.structured];
  current.structuredIds = [...next.structuredIds];
}

export async function runHooks(hooks: Hook[], ctx: HookContext, payload: unknown): Promise<{ decision: HookDecision; trail: HookTrailEntry[] }> {
  const trail: HookTrailEntry[] = [];
  for (const hook of hooks) {
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<Race>(resolve => { timer = setTimeout(() => resolve({ tag: 'timeout' }), hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS); });
    const state = structuredClone(ctx.state) as SessionState;
    const call = Promise.resolve()
      .then(() => hook.run({ ...ctx, state }, structuredClone(payload)))
      .then(value => ({ tag: 'value' as const, value }), () => ({ tag: 'reject' as const }));
    const winner = await Promise.race([call, timeout]);
    clearTimeout(timer);
    // A late settlement lost the race. Copying its snapshot would replace identifiers recorded after the timeout.
    if (winner.tag !== 'timeout') restoreProvenance(ctx.state as SessionState, state);
    const ms = Math.round(performance.now() - started);
    let error: 'timeout' | 'hook_error' | undefined;
    let decision: HookDecision;
    if (winner.tag === 'timeout') error = 'timeout';
    else if (winner.tag === 'reject') error = 'hook_error';
    else {
      const parsed = hookDecisionSchema.safeParse(winner.value);
      if (!parsed.success) error = 'hook_error';
      else if (!SUPPORTED[ctx.event].includes(parsed.data.kind)) decision = { kind: 'deny', reason: 'unsupported_decision' };
      else decision = parsed.data;
    }
    if (error) decision = ctx.event.startsWith('Post') ? { kind: 'allow' } : { kind: 'deny', reason: error };
    const entry: HookTrailEntry = { hook: hook.name, decision: decision!, ms, ...(error ? { error } : {}) };
    trail.push(entry);
    if (decision!.kind !== 'allow') return { decision: decision!, trail };
  }
  return { decision: { kind: 'allow' }, trail };
}
