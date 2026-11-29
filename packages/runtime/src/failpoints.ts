import { writeSync } from 'node:fs';

/** Crash-injection point. A matching HOLDFAST_FAILPOINT kills this process after one stdout line. */
export function failpoint(name: string): void {
  if (process.env.HOLDFAST_FAILPOINT === name) {
    writeSync(1, `FAILPOINT ${name}\n`);
    process.kill(process.pid, 'SIGKILL');
  }
}
