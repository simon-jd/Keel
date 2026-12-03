// Runs the operator's one command: `explain --session-id <run>` through the standalone read endpoint
// (packages/executor/src/cli/serveExplain.ts) with Bridge's by-key lookup wired in. Used by the lost-reply incident and its tests.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXECUTOR = fileURLToPath(new URL('../../../packages/executor/', import.meta.url));

export type ExplainCliResult = { exitCode: number | null; stdout: string; stderr: string; json: unknown };

/** Starts the read endpoint (read-only database session, tenant scope, optional run scope), runs the explain CLI once,
 * stops the endpoint. The operator token and the Bridge token live in a 0700 temporary directory that is removed after. */
export async function explainSession(o: { databaseUrl: string; tenant: string; runId: string; bridge?: { url: string; token: string } }): Promise<ExplainCliResult> {
  // sockaddr_un.sun_path includes the terminating NUL. Node can silently truncate a longer path.
  const limit = process.platform === 'linux' ? 107 : 103;
  const preferred = resolve(tmpdir());
  const fits = Buffer.byteLength(join(preferred, 'hf-explain-XXXXXX', 'reader.sock')) <= limit;
  let dir: string;
  try {
    dir = mkdtempSync(join(fits ? preferred : '/tmp', 'hf-explain-'));
  } catch (error) {
    if (fits) throw error;
    throw new Error(`explain socket exceeds ${limit} bytes in TMPDIR and a private directory under /tmp is unavailable`, { cause: error });
  }
  chmodSync(dir, 0o700);
  const socket = join(dir, 'reader.sock');
  const operator = randomBytes(32).toString('base64url');
  writeFileSync(join(dir, 'operator-token'), operator, { mode: 0o600 });
  const readUrl = new URL(o.databaseUrl);
  readUrl.searchParams.set('options', '-c default_transaction_read_only=on');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'], HOLDFAST_EXPLAIN_SOCKET: socket, HOLDFAST_TOKEN_FILE: join(dir, 'operator-token'),
    HOLDFAST_EXPLAIN_TENANT: o.tenant, HOLDFAST_EXPLAIN_RUN: o.runId, HOLDFAST_DATABASE_URL: readUrl.toString(),
  };
  if (o.bridge) {
    writeFileSync(join(dir, 'bridge-token'), o.bridge.token, { mode: 0o600 });
    env['HOLDFAST_EXPLAIN_BRIDGE_URL'] = o.bridge.url;
    env['HOLDFAST_EXPLAIN_BRIDGE_TOKEN_FILE'] = join(dir, 'bridge-token');
  }
  const reader = spawn(process.execPath, ['--import', 'tsx', 'src/cli/serveExplain.ts'], { cwd: EXECUTOR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = new Promise<void>(resolve => reader.once('close', () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('explain reader not ready')), 60_000);
      reader.stdout.once('data', chunk => { clearTimeout(timer); if (String(chunk).trim() === 'ready') resolve(); else reject(new Error('invalid readiness')); });
      reader.once('exit', code => { clearTimeout(timer); reject(new Error('explain reader exited ' + code)); });
    });
    return await new Promise<ExplainCliResult>(resolve => {
      const cli = spawn(process.execPath, ['--import', 'tsx', 'src/cli/explain.ts', '--session-id', o.runId], {
        cwd: EXECUTOR, env: { PATH: process.env['PATH'], HOLDFAST_EXPLAIN_SOCKET: socket, HOLDFAST_EXPLAIN_TOKEN: operator }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = ''; let stderr = '';
      cli.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
      cli.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
      cli.on('close', exitCode => {
        let json: unknown = null;
        try { json = JSON.parse((exitCode === 0 ? stdout : stderr).trim()); } catch { json = null; }
        resolve({ exitCode, stdout, stderr, json });
      });
    });
  } finally {
    reader.kill('SIGTERM');
    await ended;
    rmSync(dir, { recursive: true, force: true });
  }
}
