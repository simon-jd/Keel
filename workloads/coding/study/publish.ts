import { join } from 'node:path';
import type { ScoreInput } from './score.js';
import { readJsonl, writeJsonAtomic } from './io.js';

export interface ReleasedWorkspace {
  workspace_id: string;
  epoch: number;
}

export interface HostResultBody {
  trial_id: string;
  session_id: string | null;
  status: 'completed' | 'error';
  cause: string | null;
  terminal: string;
  released: ReleasedWorkspace | null;
  score_input: 'score-input.json';
}

interface TranscriptEntry {
  kind?: string;
  usage?: {input?: number; output?: number};
  messages?: {role?: string; toolCallId?: string}[];
}

/** A response can be durable even if the following checkpoint failed. Only
 * delivered tool results establish actual tool calls absent a checkpoint. */
function publishedUsage(entries: TranscriptEntry[], checkpoint: ScoreInput['usage'], compacted?: readonly { role?: string; toolCallId?: string; content?: string }[]) {
  const responses = entries.filter(entry => entry.kind === 'response');
  if (!responses.length) return checkpoint;
  const delivered = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== 'request') continue;
    for (const message of entry.messages ?? []) {
      if (message.role === 'tool' && message.toolCallId) delivered.add(message.toolCallId);
    }
  }
  for (const message of compacted ?? []) {
    if (message.toolCallId) delivered.add(message.toolCallId);
  }
  function total(key: 'input' | 'output') {
    let sum = 0;
    for (const response of responses) {
      const value = response.usage?.[key];
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
      sum += value;
    }
    return sum;
  }
  return {model_calls: responses.length, tool_calls: Math.max(checkpoint.tool_calls, delivered.size),
    prompt_tokens: total('input'), completion_tokens: total('output')};
}

/** score-input.json first, host-result.json last. */
export async function publishHostFiles(trialDir: string, score: ScoreInput, result: HostResultBody, compacted?: readonly { role?: string; toolCallId?: string; content?: string }[]): Promise<void> {
  const transcript = await readJsonl(join(trialDir, 'transcript.jsonl')) as TranscriptEntry[];
  await writeJsonAtomic(join(trialDir, 'score-input.json'), {...score, usage: publishedUsage(transcript, score.usage, compacted)});
  await writeJsonAtomic(join(trialDir, 'host-result.json'), result);
}
