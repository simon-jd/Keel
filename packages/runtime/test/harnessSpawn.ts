import { spawn } from 'node:child_process';
import { expect } from 'vitest';

export type ChildResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; killedBy?: 'marker' | 'timeout' };
export function spawnHarness(opts: { url: string; runId: string; scenario: string; failpoint?: string; killOn?: 'EFFECT_COMMITTED' | 'PRETOOL_RUNNING' | 'PREMODEL_RUNNING' }): Promise<ChildResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_SCENARIO: opts.scenario, TEST_DATABASE_URL: opts.url, TEST_RUN_ID: opts.runId };
  if (opts.failpoint) env.HARNESS_FAILPOINT = opts.failpoint;
  else delete env.HARNESS_FAILPOINT;
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', new URL('./harness-worker.ts', import.meta.url).pathname], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let killedBy: ChildResult['killedBy'];
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, ...(killedBy ? { killedBy } : {}) });
    };
    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
      if (opts.killOn && stdout.includes(opts.killOn) && killedBy === undefined) { killedBy = 'marker'; child.kill('SIGKILL'); }
    });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    const timer = setTimeout(() => { if (killedBy === undefined) killedBy = 'timeout'; child.kill('SIGKILL'); }, 20_000);
    child.on('close', finish);
  });
}
export function expectKilledAt(child: ChildResult, point?: 'after_create' | 'after_reserve' | 'after_mark' | 'after_mark_failed'): void {
  expect(child.signal).toBe('SIGKILL');
  expect(child.code).toBeNull();
  expect(child.stderr).toBe('');
  expect(child.killedBy).not.toBe('timeout');
  expect(child.stdout.includes('RESULT')).toBe(false);
  if (point) {
    const lines = child.stdout.trim().split('\n').filter(line => line.length > 0);
    expect(lines.filter(line => line === `FAILPOINT ${point}`)).toHaveLength(1);
    expect(lines.at(-1)).toBe(`FAILPOINT ${point}`);
  } else expect(child.killedBy).toBe('marker');
}
