import { writeSync } from 'node:fs';

export const FAILPOINTS = ['after_summary', 'after_artifact', 'before_swap'] as const;
export type FailpointName = (typeof FAILPOINTS)[number];

/** Crash-test seam. A matching HOLDFAST_FAILPOINT kills the process after the line is written. */
export function failpoint(name: FailpointName, mode: 'compact' | 'reset'): void {
  if (process.env.HOLDFAST_FAILPOINT !== name) return;
  writeSync(1, `FAILPOINT ${mode}/${name}\n`);
  process.kill(process.pid, 'SIGKILL');
}
