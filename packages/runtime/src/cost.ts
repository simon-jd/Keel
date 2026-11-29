import { z } from 'zod';
import type { ChatChunk } from 'models/types';
import type { Checkpoint, RunCost } from './types.js';

const nonnegative = z.number().finite().nonnegative();
const usageSchema = z.object({ input: nonnegative.int(), output: nonnegative.int() });
const accountingSchema = z.object({
  run_id: z.string().optional(), call_id: z.string().optional(), model: z.string(), provider: z.enum(['openai', 'anthropic', 'openaiCompatible']),
  status: z.enum(['success', 'failed', 'aborted']), usage: usageSchema.optional(), costUsd: nonnegative, costStatus: z.enum(['known', 'unknown']),
  attempts: z.array(z.object({ attempt: nonnegative.int(), outcome: z.enum(['success', 'failed', 'aborted']), costStatus: z.enum(['known', 'unknown']), usage: usageSchema.optional(), costUsd: nonnegative.optional() })),
});

/** Accounting carried on a model chunk or a thrown stream error. Invalid fields are omitted. */
export function captureDelivery(raw: unknown): Pick<ChatChunk, 'accounting' | 'observerStatus'> {
  if (typeof raw !== 'object' || raw === null) return {};
  const value = raw as Record<string, unknown>;
  const parsed = accountingSchema.safeParse(value.accounting);
  return {
    ...(parsed.success ? { accounting: parsed.data as NonNullable<ChatChunk['accounting']> } : {}),
    ...(value.observerStatus === 'failed' || value.observerStatus === 'delivered' ? { observerStatus: value.observerStatus } : {}),
  };
}

/** Checkpoint accounting is the source of truth, independent of exporter delivery and process lifetime. */
export function runCost(state: Checkpoint): RunCost {
  const calls = new Map(state.deliveries.map(d => [d.callId, d.accounting]));
  let knownUsd = 0;
  let unknown = calls.size !== state.used.modelCalls;
  for (const accounting of calls.values()) {
    if (!accounting) { unknown = true; continue; }
    knownUsd += accounting.costUsd;
    if (accounting.costStatus === 'unknown') unknown = true;
  }
  return { status: unknown ? 'unknown' : 'known', knownUsd, totalUsd: unknown ? null : knownUsd };
}
