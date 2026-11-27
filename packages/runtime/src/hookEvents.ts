import { trace } from '@opentelemetry/api';
import type { HookEvent, HookTrailEntry } from './hooks.js';
import type { EventInput } from './store.js';

/** Same payload loop mode writes for a hook trail: hook, event, decision, reason?, ms, seq, error?. */
export function hookEvents(event: HookEvent, seq: number, outcome: { trail: readonly HookTrailEntry[] }): EventInput[] {
  return outcome.trail.map(entry => {
    const reason = entry.decision.kind === 'deny' || entry.decision.kind === 'ask' ? entry.decision.reason.slice(0, 200) : undefined;
    return { type: 'hook', payload: { hook: entry.hook, event, decision: entry.decision.kind, ...(reason !== undefined ? { reason } : {}), ms: entry.ms, seq, ...(entry.error ? { error: entry.error } : {}) } };
  });
}

export function noteHookSpan(event: HookEvent, outcome: { trail: readonly HookTrailEntry[] }): void {
  const span = trace.getActiveSpan();
  for (const entry of outcome.trail) span?.addEvent('holdfast.hook', { 'holdfast.hook': entry.hook, 'holdfast.event': event, 'holdfast.decision': entry.decision.kind, 'holdfast.ms': entry.ms });
}
