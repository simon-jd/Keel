// Real light stack supervisor (HOLDFAST_REAL_LAKEBRIDGE=1 only): Holdfast-owned PostgreSQL, LakeBridge's Bridge API and
// worker from their own venvs, LakeBridge's tree read-only. Imported only by *.real.test.ts.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';

export type StackConfig = { root: string; data: string; prefix: string; locked: boolean };
export function stackConfig(env: NodeJS.ProcessEnv = process.env): StackConfig {
  const home = homedir();
  return {
    root: env['LAKEBRIDGE_ROOT'] || join(home, 'Desktop/LakeBridge'),
    data: env['LAKEBRIDGE_DATA'] || join(home, 'Desktop/holdfast-data/lakebridge'),
    prefix: env['LAKEBRIDGE_DOCKER_PREFIX'] || 'hfdev-b4-1',
    locked: env['LAKEBRIDGE_STACK_LOCKED'] === '1',
  };
}

export type Stack = {
  config: StackConfig; runDir: string; namespace: string; url: string; agentToken: string; humanToken: string; datasetId: string;
  /** Values that must never reach the MCP child (T-ENV): the human token and the DSN password. Never printed. */
  forbidden: readonly string[];
  register(consumer: string): Promise<void>;
  bridgeSql<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<T[]>;
  agent(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
  human(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
  waitComparison(id: string): Promise<string>;
  waitJob(id: string): Promise<string>;
  /** Fixture: bring a consumer to `release` through Bridge's own routes (compare, plan, human approval, submit, worker). */
  refreshTo(consumer: string, from: string | null, to: string, rebuild?: boolean): Promise<string>;
  stop(): Promise<void>;
};

const secret = () => randomBytes(32).toString('base64url');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = (server.address() as { port: number }).port; server.close(() => resolve(port)); });
  });
}
function docker(args: string[], env?: NodeJS.ProcessEnv): { code: number; out: string } {
  const r = spawnSync('docker', args, { encoding: 'utf8', env: env ?? process.env });
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim() };
}

export async function startStack(config: StackConfig = stackConfig()): Promise<Stack> {
  const { root, data, prefix, locked } = config;
  for (const path of ['.venv/bin/lakebridge-consumer', '.venv-dbt/bin/dbt', 'ops-agent/.venv/bin/python', 'examples/consumer/pinned-exports/saas_seed_42']) {
    if (!existsSync(join(root, path))) throw new Error(`LAKEBRIDGE_MISSING ${path}`);
  }
  mkdirSync(data, { recursive: true });
  if (locked) {
    for (const entry of readdirSync(data)) if (entry.startsWith(`run-${prefix}-`)) rmSync(join(data, entry, 'secrets.json'), { force: true });
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z');
  const runDir = join(data, `run-${prefix}-${stamp}-${randomBytes(4).toString('hex')}`);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);
  const secrets = { pg: secret(), agent: secret(), human: secret() };
  writeFileSync(join(runDir, 'secrets.json'), JSON.stringify(secrets), { mode: 0o600 });

  const container = `${prefix}-postgres`;
  const volume = `${prefix}-pgdata`;
  const exists = docker(['ps', '-a', '--filter', `name=^${container}$`, '--format', '{{.Names}}']).out === container || docker(['volume', 'ls', '--filter', `name=^${volume}$`, '--format', '{{.Name}}']).out === volume;
  if (exists) {
    if (!locked) throw new Error('STACK_NAME_IN_USE');
    docker(['rm', '-f', container]); docker(['volume', 'rm', volume]);
  }
  const children: ChildProcess[] = [];
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    for (const child of children) child.kill('SIGTERM');
    await sleep(500);
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    docker(['rm', '-f', container]); docker(['volume', 'rm', volume]);
    rmSync(join(runDir, 'secrets.json'), { force: true });
  };
  try {
    if (docker(['volume', 'create', volume]).code !== 0) throw new Error('STACK_VOLUME_FAILED');
    const run = docker(['run', '-d', '--name', container, '--label', 'project=holdfast', '-v', `${volume}:/var/lib/postgresql/data`, '-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432', 'postgres:17.6-alpine'], { ...process.env, POSTGRES_PASSWORD: secrets.pg });
    if (run.code !== 0) throw new Error('STACK_POSTGRES_FAILED');
    const port = docker(['port', container, '5432/tcp']).out.split('\n')[0]!.split(':').at(-1)!;
    let ready = false;
    for (let i = 0; i < 90 && !ready; i++) { ready = docker(['exec', container, 'pg_isready', '-U', 'postgres', '-h', '127.0.0.1']).code === 0; if (!ready) await sleep(1000); }
    if (!ready) throw new Error('STACK_POSTGRES_NOT_READY');
    await sleep(1500);
    const dsn = `postgresql://postgres:${encodeURIComponent(secrets.pg)}@127.0.0.1:${port}/postgres`;
    const namespace = `hf_b41a_${randomBytes(4).toString('hex')}`;
    const env: NodeJS.ProcessEnv = { ...process.env, LAKEBRIDGE_CONSUMER_DSN: dsn, LB_AGENT_TOKEN: secrets.agent, LB_HUMAN_TOKEN: secrets.human, PYTHONDONTWRITEBYTECODE: '1' };
    const cliBase = [join(root, '.venv/bin/lakebridge-consumer'), '--namespace', namespace, '--registry', join(root, 'examples/consumer/pinned-exports'), '--artifacts', join(runDir, 'diffs')];
    const cli = (...args: string[]) => {
      const r = spawnSync(cliBase[0]!, [...cliBase.slice(1), ...args], { cwd: runDir, env, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`LAKEBRIDGE_CLI_FAILED ${args[0]}: ${(r.stderr ?? '').split('\n').filter(Boolean).at(-1) ?? ''}`.slice(0, 300));
      return r.stdout;
    };
    cli('init');
    mkdirSync(join(runDir, 'dbt-project'), { recursive: true });
    for (const item of ['dbt_project.yml', 'profiles.yml', 'models']) cpSync(join(root, 'consumer-dbt', item), join(runDir, 'dbt-project', item), { recursive: true });
    writeFileSync(join(runDir, 'api.json'), JSON.stringify({
      dsn_env: 'LAKEBRIDGE_CONSUMER_DSN', namespace, registry: join(root, 'examples/consumer/pinned-exports'), artifacts: join(runDir, 'diffs'),
      identities: [{ token_env: 'LB_AGENT_TOKEN', principal_id: 'agent', entrypoint: 'agent' }, { token_env: 'LB_HUMAN_TOKEN', principal_id: 'human', entrypoint: 'human' }],
      runbooks: { 'usage.v1': join(root, 'docs/consumer-runbook.md') },
    }, null, 2));
    const apiPort = await freePort();
    const logs = (name: string) => openSync(join(runDir, name), 'a');
    children.push(spawn(cliBase[0]!, ['serve', '--config', join(runDir, 'api.json'), '--port', String(apiPort)], { cwd: runDir, env, stdio: ['ignore', logs('api.log'), logs('api.log')] }));
    children.push(spawn(cliBase[0]!, [...cliBase.slice(1), 'worker', '--dbt', join(root, '.venv-dbt/bin/dbt'), '--project', join(runDir, 'dbt-project'), '--evidence', join(runDir, 'jobs')], { cwd: runDir, env, stdio: ['ignore', logs('worker.log'), logs('worker.log')] }));
    const url = `http://127.0.0.1:${apiPort}`;
    const call = async (token: string, method: string, path: string, body?: unknown) => {
      const res = await fetch(url + path, { method, headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      let parsed: Record<string, unknown> = {};
      try { parsed = await res.json() as Record<string, unknown>; } catch { parsed = {}; }
      return { status: res.status, body: parsed };
    };
    let up = false;
    for (let i = 0; i < 80 && !up; i++) { try { await fetch(url + '/consumers/none', { headers: { Authorization: `Bearer ${secrets.agent}` } }); up = true; } catch { await sleep(250); } }
    if (!up) throw new Error('LAKEBRIDGE_API_NOT_READY');
    const bridgeSql = async <T>(text: string, values: unknown[] = []): Promise<T[]> => {
      const client = new Client({ connectionString: dsn });
      await client.connect();
      try { return (await client.query(text.replaceAll('{control}', `${namespace}_control`), values)).rows as T[]; } finally { await client.end(); }
    };
    const waitState = async (path: string, done: string[]): Promise<string> => {
      for (let i = 0; i < 600; i++) {
        const r = await call(secrets.agent, 'GET', path);
        const state = String(r.body['state'] ?? '');
        if (done.includes(state)) return state;
        await sleep(500);
      }
      throw new Error(`LAKEBRIDGE_TIMEOUT ${path}`);
    };
    const stack: Stack = {
      config, runDir, namespace, url, agentToken: secrets.agent, humanToken: secrets.human, datasetId: 'saas_seed_42', forbidden: [secrets.human, secrets.pg],
      async register(consumer) {
        cli('register', consumer, 'saas_seed_42', 't0000', '2025-01-01', '2025-01-08');
        cli('grant', 'agent', consumer, 'read', 'plan', 'execute');
        cli('grant', 'human', consumer, 'read', 'approve');
      },
      bridgeSql,
      agent: (method, path, body) => call(secrets.agent, method, path, body),
      human: (method, path, body) => call(secrets.human, method, path, body),
      waitComparison: id => waitState(`/comparisons/${id}`, ['COMPLETE', 'FAILED']),
      waitJob: id => waitState(`/refresh-jobs/${id}`, ['SUCCEEDED', 'FAILED']),
      async refreshTo(consumer, from, to, rebuild = false) {
        const cmp = await call(secrets.agent, 'POST', '/comparisons', { consumer_id: consumer, from_release: from, to_release: to });
        const id = String(cmp.body['comparison_id']);
        if (await stack.waitComparison(id) !== 'COMPLETE') throw new Error('FIXTURE_COMPARISON_FAILED');
        const plan = await call(secrets.agent, 'POST', '/refresh-plans', { comparison_id: id, consumer_id: consumer, rebuild });
        const approval = await call(secrets.human, 'POST', `/refresh-plans/${String(plan.body['plan_id'])}/approvals`, { plan_hash: plan.body['plan_hash'], decision: 'approved' });
        const job = await call(secrets.agent, 'POST', '/refresh-jobs', { plan_id: plan.body['plan_id'], approval_id: approval.body['approval_id'], idempotency_key: `fixture_${randomBytes(8).toString('hex')}` });
        const state = await stack.waitJob(String(job.body['job_id']));
        if (state !== 'SUCCEEDED') throw new Error('FIXTURE_REFRESH_FAILED');
        return String(job.body['job_id']);
      },
      stop,
    };
    return stack;
  } catch (error) { await stop(); throw error; }
}
