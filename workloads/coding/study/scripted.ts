import { access, open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ChatChunk, ModelClient, Usage } from 'models/types';
import { appendJsonl, readJson } from './io.js';
import type { TrialGate } from './spec.js';

export interface ScriptTurn {
  point?: string;
  text?: string;
  toolCalls?: { id: string; name: string; args: unknown }[];
  usage?: { input?: number; output?: number };
}

function whole(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function usageOf(raw: ScriptTurn['usage']): Usage {
  return { input: whole(raw?.input), output: whole(raw?.output) };
}

function accounting(usage: Usage, runId: string | undefined, callId: string | undefined): NonNullable<ChatChunk['accounting']> {
  return {
    model: 'scripted',
    provider: 'openaiCompatible',
    status: 'success',
    usage,
    costUsd: 0,
    costStatus: 'known',
    attempts: [{ attempt: 1, outcome: 'success', costStatus: 'known', usage, costUsd: 0 }],
    ...(runId ? { run_id: runId } : {}),
    ...(callId ? { call_id: callId } : {}),
  };
}

export async function loadScriptFile(path: string): Promise<{ turns: ScriptTurn[]; compaction?: 'cite-assistant' }> {
  const body = await readJson(path);
  if (!body || typeof body !== 'object' || !Array.isArray((body as { turns?: unknown }).turns)) {
    throw new Error('invalid trial spec: script turns');
  }
  const compaction = (body as { compaction?: unknown }).compaction;
  if (compaction !== undefined && compaction !== 'cite-assistant') throw new Error('invalid trial spec: script compaction');
  const turns = (body as { turns: ScriptTurn[] }).turns;
  return compaction === 'cite-assistant' ? { turns, compaction: 'cite-assistant' } : { turns };
}

export async function loadScript(path: string): Promise<ScriptTurn[]> {
  return (await loadScriptFile(path)).turns;
}

function citedAssistant(messages: readonly { content: string }[]): string {
  for (const message of messages) {
    const hash = /\[#([a-f0-9]{64})\] assistant/.exec(message.content)?.[1];
    if (hash) return hash;
  }
  throw new Error('script compaction cite missing');
}

async function markWaiting(trialDir: string): Promise<void> {
  const handle = await open(join(trialDir, 'gate-waiting'), 'w', 0o600);
  try {
    await handle.writeFile(new Date().toISOString());
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Replay a JSON turn list. Compaction calls do not consume a turn. A named point waits on the gate file. */
export function scriptedModel(options: {
  turns: readonly ScriptTurn[];
  compaction?: 'cite-assistant';
  gate: TrialGate | null;
  trialDir: string;
  hostSignal: AbortSignal;
  onRun: (runId: string) => void;
}): ModelClient {
  let index = 0;
  return {
    async *stream(request, opts) {
      if (opts.run_id) options.onRun(opts.run_id);
      const transcript = join(options.trialDir, 'transcript.jsonl');
      await appendJsonl(transcript, {
        kind: 'request',
        call_id: opts.call_id ?? null,
        run_id: opts.run_id ?? null,
        messages: request.messages,
        tools: request.tools?.map(tool => tool.name) ?? [],
      });
      if (opts.call_id?.includes(':compact:')) {
        const usage = { input: 1, output: 1 };
        const text = options.compaction === 'cite-assistant'
          ? JSON.stringify({ decisions: [{ text: 'Earlier turns were summarised.', cites: [citedAssistant(request.messages)] }], unresolvedItems: [] })
          : 'compacted';
        const chunk: ChatChunk = { text, usage, accounting: accounting(usage, opts.run_id, opts.call_id) };
        await appendJsonl(transcript, { kind: 'response', call_id: opts.call_id ?? null, text: chunk.text, compact: true, usage });
        yield chunk;
        return;
      }
      const turn = options.turns[index];
      index += 1;
      const stop = AbortSignal.any([opts.signal, options.hostSignal]);
      if (turn?.point && options.gate && turn.point === options.gate.before) {
        await markWaiting(options.trialDir);
        while (!stop.aborted) {
          try {
            await access(options.gate.file);
            break;
          } catch {
            await sleep(50);
          }
        }
        if (stop.aborted) return;
      }
      const usage = usageOf(turn?.usage);
      const text = turn?.text ?? (turn?.toolCalls && turn.toolCalls.length > 0 ? '' : 'done');
      const chunk: ChatChunk = {
        text,
        ...(turn?.toolCalls && turn.toolCalls.length > 0 ? { toolCalls: turn.toolCalls } : {}),
        usage,
        accounting: accounting(usage, opts.run_id, opts.call_id),
      };
      await appendJsonl(transcript, {
        kind: 'response',
        call_id: opts.call_id ?? null,
        text,
        toolCalls: turn?.toolCalls ?? [],
        usage,
      });
      yield chunk;
    },
  };
}
