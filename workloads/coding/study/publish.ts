import { join } from 'node:path';
import { writeJsonAtomic } from './io.js';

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

/** score-input.json first, host-result.json last. */
export async function publishHostFiles(trialDir: string, score: unknown, result: HostResultBody): Promise<void> {
  await writeJsonAtomic(join(trialDir, 'score-input.json'), score);
  await writeJsonAtomic(join(trialDir, 'host-result.json'), result);
}
