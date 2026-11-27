import { createInterface } from 'node:readline';
import { writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { HookContext } from '../../../runtime/src/hooks.js';
import { guardHooks, type Decision, type HostConfig } from '../builtin/guard.js';

export type ReplayEvent = { op: 'preflight' | 'dispatch' | 'observe'; tool: string; args?: unknown; result?: unknown };
export type ReplayInput = { host: HostConfig; events: ReplayEvent[] };
export type ReplayResult = { decisions: Decision[]; error?: string };

function context(host: HostConfig, event: 'PreTool' | 'PostTool'): HookContext {
  return {
    runId: host.runId, tenantId: host.tenantId, seq: 0, event,
    state: {
      checkpoint: { version: 1, fingerprint: 'replay', limits: { modelCalls: 0, toolCalls: 0 }, used: { modelCalls: 0, toolCalls: 0 }, messages: [], nextSeq: 0, corrections: 0, pending: [], deliveries: [] },
      plan: [], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] },
    },
  };
}

function verdict(kind: 'allow' | 'deny' | 'ask' | 'modify'): Decision {
  if (kind === 'allow') return 'allow';
  if (kind === 'ask') return 'needs_approval';
  return 'deny';
}

/** Replay one recorded job through the mode-named guard hook. One decision per event. */
export async function replayJob(input: ReplayInput): Promise<ReplayResult> {
  try {
    const benchmark = input.host.benchmark;
    if (!benchmark) throw new Error('BENCHMARK_REQUIRED');
    const plan = input.host.options?.plan ? [...input.host.options.plan] : [];
    const subject = {
      taskHash: benchmark.taskHash,
      capabilities: [...input.host.capabilities],
      plan,
      tools: input.host.tools,
      ...(typeof benchmark.trustedText === 'string' ? { trustedText: benchmark.trustedText } : {}),
      tenantId: input.host.tenantId,
      runId: input.host.runId,
      ...(input.host.approvals ? { approvals: input.host.approvals } : {}),
    };
    const hook = guardHooks(benchmark.policy, subject).find(item => item.name === benchmark.policy);
    if (!hook) throw new Error('MISSING_GUARD_HOOK');
    const decisions: Decision[] = [];
    for (const event of input.events) {
      const decision = await hook.run(context(input.host, event.op === 'observe' ? 'PostTool' : 'PreTool'), event);
      decisions.push(verdict(decision.kind));
    }
    return { decisions };
  } catch (error) {
    return { decisions: [], error: error instanceof Error ? error.message : 'REPLAY_FAILED' };
  }
}

function emit(value: unknown) {
  writeSync(1, JSON.stringify(value) + '\n');
}

async function main() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    try {
      const result = await replayJob(JSON.parse(text) as ReplayInput);
      emit(result.error ? { decisions: [], error: result.error } : { decisions: result.decisions });
    } catch (error) {
      emit({ decisions: [], error: error instanceof Error ? error.message : 'REPLAY_FAILED' });
    }
  }
}

const entry = process.argv[1];
if (entry && pathToFileURL(entry).href === import.meta.url) void main();
