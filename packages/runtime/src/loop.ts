import { runLegacy } from './kernel.js';
import type { Deps, RunResult, Task } from './types.js';

export async function runAgent(runId: string, task: Task, deps: Deps): Promise<RunResult> {
  return runLegacy(runId, task, deps);
}
