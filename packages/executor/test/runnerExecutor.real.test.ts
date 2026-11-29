import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { connectRunner, RunnerError, type RunnerClient } from '../src/runnerClient.js';
import { sqlLeaseStore, type LeaseStore } from '../src/leases.js';
import { RunnerExecutor } from '../src/runnerExecutor.js';
import type { Operation, OperationRequest, WorkspaceBinding } from '../src/types.js';

// Real-runner proof for B1.1. Plain `make test` leaves HOLDFAST_REAL_RUNNER unset, so every
// test below skips before it touches the pool, Docker, or Postgres. `make test-real` sets the
// variable and holds pool.lock.
const real = process.env.HOLDFAST_REAL_RUNNER === '1';
const configPath = '/home/postedism/Desktop/holdfast-data/runner-deploy/var/local/runner.json';
const dockerHost = 'unix:///run/user/1000/holdfast-runner-docker.sock';
const protoPath = fileURLToPath(new URL('../../../runner/proto/runner/v1/runner.proto', import.meta.url));
const execFileAsync = promisify(execFile);
const terminal = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

type RunnerConfig = {
  root_dir: string;
  signing_key_file: string;
  docker_host: string;
  server: { unix_socket: string };
};

let config: RunnerConfig;
let signingKey: Uint8Array;
let rootDir: string;
let socketPath: string;
let db: Client | undefined;
let container: { getConnectionUri: () => string; stop: () => Promise<unknown> } | undefined;
let leases: LeaseStore;

beforeAll(async () => {
  if (!real) return;
  config = JSON.parse(await readFile(configPath, 'utf8')) as RunnerConfig;
  if (config.docker_host !== dockerHost) throw new Error(`runner docker_host is ${config.docker_host}`);
  if (!config.server.unix_socket.startsWith('/')) throw new Error('runner socket is not absolute');
  socketPath = config.server.unix_socket;
  rootDir = config.root_dir;
  signingKey = new Uint8Array(await readFile(config.signing_key_file));
  container = await new PostgreSqlContainer('pgvector/pgvector:0.8.1-pg17').withLabels({ project: 'holdfast', purpose: 'executor-real' }).withResourcesQuota({ memory: 512 * 1024 * 1024, cpu: 1 }).start();
  db = new Client({ connectionString: container.getConnectionUri() });
  await db.connect();
  const migrationDirectory = new URL('../../db/migrations/', import.meta.url);
  const { readdir } = await import('node:fs/promises');
  const ups = (await readdir(migrationDirectory)).filter((name) => name.endsWith('.up.sql')).sort();
  for (const name of ups) await db.query(await readFile(new URL(name, migrationDirectory), 'utf8'));
  leases = sqlLeaseStore(db);
}, 180_000);

afterAll(async () => {
  try {
    await db?.end();
  } finally {
    await container?.stop();
  }
});

function skip(ctx: { skip: () => void }): boolean {
  if (real) return false;
  ctx.skip();
  return true;
}

function ids(epoch: number): WorkspaceBinding {
  const n = randomBytes(8).toString('hex');
  return { tenantId: 'b11tenant', runId: `b11run${n}`, workspaceId: `b11ws${n}`, epoch };
}

function runCommand(binding: WorkspaceBinding, operationId: string, expectedRevision: number, code: string): OperationRequest {
  return {
    binding,
    operationId,
    expectedRevision,
    toolKind: 'run_command',
    args: { command: ['python', '-I', '-B', '-c', code] },
    deadlineMs: Date.now() + 45_000,
  };
}

function readRequest(binding: WorkspaceBinding, operationId: string, expectedRevision: number, path: string): OperationRequest {
  return {
    binding,
    operationId,
    expectedRevision,
    toolKind: 'read_file',
    args: { path },
    deadlineMs: Date.now() + 30_000,
  };
}

function openExecutor(runner: string, targetSocket: string, deadlineMs = 30_000): { exec: RunnerExecutor; client: RunnerClient } {
  const client = connectRunner({ socketPath: targetSocket, protoPath, deadlineMs });
  const exec = new RunnerExecutor({ client, signingKey, runner, policyVersion: 'b11-real-v1', leases });
  return { exec, client };
}

async function untilTerminal(exec: RunnerExecutor, binding: WorkspaceBinding, operationId: string): Promise<Operation> {
  const deadline = Date.now() + 60_000;
  let last: Operation | null = null;
  while (Date.now() < deadline) {
    last = await exec.inspectOperation(binding, operationId);
    if (last && terminal.has(last.status)) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`operation ${operationId} did not finish: ${JSON.stringify(last)}`);
}

function jobId(binding: WorkspaceBinding, operationId: string): string {
  const material = [rootDir, binding.tenantId, binding.runId, binding.workspaceId, operationId].join('\n');
  return 'hf-' + createHash('sha256').update(material).digest('hex').slice(0, 40);
}

async function dockerIds(name: string): Promise<string[]> {
  const { stdout } = await execFileAsync('docker', ['--host', dockerHost, 'ps', '-aq', '--filter', `name=${name}`], { timeout: 8_000 });
  return stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

async function releaseQuiet(exec: RunnerExecutor, binding: WorkspaceBinding): Promise<void> {
  try {
    await exec.releaseWorkspace(binding);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(`release ${binding.workspaceId} failed: ${message}`);
  }
}

const terminalStatus = new Set(['OPERATION_STATUS_SUCCEEDED', 'OPERATION_STATUS_FAILED', 'OPERATION_STATUS_CANCELLED', '3', '4', '5']);

// Drops the StartOperation response after the real runner has finished the operation,
// so the client observes one deadline and RunnerExecutor may inspect only once.
async function dropStartProxy(upstreamSocket: string): Promise<{ socketPath: string; counts: { start: number; inspect: number }; close: () => Promise<void> }> {
  const def = protoLoader.loadSync(protoPath, { keepCase: false, longs: String, enums: String, defaults: true, oneofs: true });
  const loaded = grpc.loadPackageDefinition(def) as {
    holdfast?: { runner?: { v1?: { RunnerService?: grpc.ServiceClientConstructor & { service: Record<string, { responseStream: boolean }> } } } };
  };
  const Service = loaded.holdfast?.runner?.v1?.RunnerService;
  if (!Service?.service) throw new Error('runner proto has no RunnerService');
  const upstream = new Service(`unix://${upstreamSocket}`, grpc.credentials.createInsecure(), {
    'grpc.max_send_message_length': 8 * 1024 * 1024,
    'grpc.max_receive_message_length': 8 * 1024 * 1024,
  }) as unknown as Record<string, (req: unknown, options: { deadline: Date }, cb?: (err: grpc.ServiceError | null, res?: unknown) => void) => { on: (ev: string, cb: (v?: unknown) => void) => void; cancel: () => void }>;
  const counts = { start: 0, inspect: 0 };
  const dir = await mkdtemp(join(tmpdir(), 'hf-b11-'));
  const proxySocket = join(dir, 'proxy.sock');
  const server = new grpc.Server({ 'grpc.max_send_message_length': 8 * 1024 * 1024, 'grpc.max_receive_message_length': 8 * 1024 * 1024 });
  const impl: Record<string, grpc.UntypedServiceImplementation[string]> = {};
  for (const name of Object.keys(Service.service)) {
    const spec = Service.service[name];
    if (!spec) continue;
    if (spec.responseStream) {
      impl[name] = (call: grpc.ServerWritableStream<unknown, unknown>) => {
        const stream = upstream[name]!(call.request, { deadline: new Date(Date.now() + 60_000) });
        stream.on('data', (chunk) => call.write(chunk));
        stream.on('end', () => call.end());
        stream.on('error', (err) => call.destroy(err instanceof Error ? err : new Error('artifact stream failed')));
      };
      continue;
    }
    if (name === 'StartOperation') {
      impl[name] = (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
        counts.start += 1;
        let cancelled = false;
        call.on('cancelled', () => { cancelled = true; });
        upstream[name]!(call.request, { deadline: new Date(Date.now() + 60_000) }, (err) => {
          if (err) { cb(err); return; }
          const request = call.request as { binding?: unknown; operationId?: unknown };
          const poll = (): void => {
            if (cancelled) return;
            upstream.InspectOperation!({ binding: request.binding, operationId: request.operationId }, { deadline: new Date(Date.now() + 20_000) }, (inspectErr, op) => {
              if (cancelled) return;
              const status = typeof op === 'object' && op !== null ? String((op as { status?: unknown }).status ?? '') : '';
              if (inspectErr || !terminalStatus.has(status)) {
                setTimeout(poll, 200);
                return;
              }
              // Withhold the admission response. The client's deadline becomes the one inspect.
            });
          };
          poll();
        });
      };
      continue;
    }
    impl[name] = (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      if (name === 'InspectOperation') counts.inspect += 1;
      upstream[name]!(call.request, { deadline: new Date(Date.now() + 60_000) }, (err, res) => cb(err, res));
    };
  }
  server.addService(Service.service, impl);
  await new Promise<void>((resolve, reject) => {
    server.bindAsync(`unix://${proxySocket}`, grpc.ServerCredentials.createInsecure(), (err) => (err ? reject(err) : resolve()));
  });
  return {
    socketPath: proxySocket,
    counts,
    close: () => new Promise((resolve) => {
      server.tryShutdown(() => {
        (upstream as unknown as { close: () => void }).close();
        void rm(dir, { recursive: true, force: true }).finally(() => resolve());
      });
    }),
  };
}

test('run_command writes a receipt readable via readArtifact', async (ctx) => {
  if (skip(ctx)) return;
  const binding = ids(1);
  const operationId = `b11rcpt${randomBytes(6).toString('hex')}`;
  const { exec, client } = openExecutor('b11-receipt', socketPath);
  try {
    const prepared = await exec.prepareWorkspace(binding, 'clamp', 'python-clamp');
    const req = runCommand(binding, operationId, prepared.revision, "open('receipt.txt','w').write('from-run-command\\n'); print('from-run-command')");
    await exec.startOperation(req);
    const done = await untilTerminal(exec, binding, operationId);
    expect(done.status, JSON.stringify(done.error)).toBe('SUCCEEDED');
    expect(done.receiptRef).toEqual(expect.any(String));
    const ref = JSON.parse(done.receiptRef!) as { sha256: string; byteSize: number; kind: string };
    const bytes = await exec.readArtifact(binding, done.receiptRef!);
    expect(bytes.byteLength).toBe(ref.byteSize);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(ref.sha256);
    const receipt = JSON.parse(Buffer.from(bytes).toString('utf8')) as { status?: string; request?: { operation_id?: string } };
    expect(receipt.status).toBe('succeeded');
    expect(receipt.request?.operation_id).toBe(operationId);
    expect(ref.kind).toBe('operation_receipt');
    const readId = `b11read${randomBytes(6).toString('hex')}`;
    await exec.startOperation(readRequest(binding, readId, done.afterRevision ?? prepared.revision, 'receipt.txt'));
    const read = await untilTerminal(exec, binding, readId);
    expect(read.status, JSON.stringify(read.error)).toBe('SUCCEEDED');
    expect(read.result).toMatchObject({ path: 'receipt.txt', content: 'from-run-command\n' });
  } finally {
    await releaseQuiet(exec, binding);
    client.close();
  }
}, 120_000);

test('the same operationId twice starts one container', async (ctx) => {
  if (skip(ctx)) return;
  const binding = ids(1);
  const operationId = `b11once${randomBytes(6).toString('hex')}`;
  const { exec, client } = openExecutor('b11-once', socketPath);
  try {
    const prepared = await exec.prepareWorkspace(binding, 'clamp', 'python-clamp');
    const req = runCommand(binding, operationId, prepared.revision, "import os\nwith open('operation-count.txt','a') as f:\n f.write('1\\n'); f.flush(); os.fsync(f.fileno())");
    await exec.startOperation(req);
    const done = await untilTerminal(exec, binding, operationId);
    expect(done.status, JSON.stringify(done.error)).toBe('SUCCEEDED');
    const replay = await exec.startOperation(req);
    expect(replay.status).toBe(done.status);
    expect(replay.receiptRef).toBe(done.receiptRef);
    expect(replay.afterRevision).toBe(done.afterRevision);
    const readId = `b11cnt${randomBytes(6).toString('hex')}`;
    await exec.startOperation(readRequest(binding, readId, done.afterRevision ?? prepared.revision, 'operation-count.txt'));
    const read = await untilTerminal(exec, binding, readId);
    expect(read.status, JSON.stringify(read.error)).toBe('SUCCEEDED');
    expect(read.result).toMatchObject({ content: '1\n' });
    const containers = await dockerIds(jobId(binding, operationId));
    expect(containers).toHaveLength(1);
  } finally {
    await releaseQuiet(exec, binding);
    client.close();
  }
}, 120_000);

test('timeout then inspect returns the finished operation', async (ctx) => {
  if (skip(ctx)) return;
  const binding = ids(1);
  const operationId = `b11to${randomBytes(6).toString('hex')}`;
  const proxy = await dropStartProxy(socketPath);
  // The proxy withholds StartOperation. This deadline is the one timeout, then one inspect.
  const { exec, client } = openExecutor('b11-timeout', proxy.socketPath, 20_000);
  try {
    const prepared = await exec.prepareWorkspace(binding, 'clamp', 'python-clamp');
    const req = runCommand(binding, operationId, prepared.revision, "open('timeout.txt','w').write('finished\\n'); print('finished')");
    const done = await exec.startOperation(req);
    expect(proxy.counts.start).toBe(1);
    expect(proxy.counts.inspect).toBe(1);
    expect(done.status, JSON.stringify(done.error)).toBe('SUCCEEDED');
    expect(done.operationId).toBe(operationId);
    expect(done.receiptRef).toEqual(expect.any(String));
    const bytes = await exec.readArtifact(binding, done.receiptRef!);
    const receipt = JSON.parse(Buffer.from(bytes).toString('utf8')) as { status?: string; request?: { operation_id?: string } };
    expect(receipt.status).toBe('succeeded');
    expect(receipt.request?.operation_id).toBe(operationId);
  } finally {
    await releaseQuiet(exec, binding);
    client.close();
    await proxy.close();
  }
}, 120_000);

// Holds StartOperation after RunnerExecutor has passed its lease check and minted its grant,
// so the request reaches the real runner only when the test releases it: a late request.
function lateStartClient(inner: RunnerClient): {
  client: RunnerClient;
  held: Promise<void>;
  release: () => void;
  seen: { forwarded: number; epoch?: number; error?: unknown };
} {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let markHeld!: () => void;
  const held = new Promise<void>((resolve) => { markHeld = resolve; });
  const seen: { forwarded: number; epoch?: number; error?: unknown } = { forwarded: 0 };
  const client: RunnerClient = {
    ...inner,
    async startOperation(request) {
      markHeld();
      await gate;
      seen.forwarded += 1;
      seen.epoch = request.binding.epoch;
      try {
        return await inner.startOperation(request);
      } catch (err) {
        seen.error = err;
        throw err;
      }
    },
  };
  return { client, held, release, seen };
}

test('a request with a stale epoch is rejected and changes nothing', async (ctx) => {
  if (skip(ctx)) return;
  const binding = ids(1);
  const next = { ...binding, epoch: binding.epoch + 1 };
  const writeId = `b11w${randomBytes(6).toString('hex')}`;
  const lateId = `b11late${randomBytes(6).toString('hex')}`;
  const staleId = `b11stale${randomBytes(6).toString('hex')}`;
  const readId = `b11stale${randomBytes(4).toString('hex')}r`;
  // `exec` is the controller that takes over at epoch 2; `old` is the one it replaces.
  const { exec, client } = openExecutor('b11-epoch', socketPath);
  const oldClient = connectRunner({ socketPath, protoPath, deadlineMs: 30_000 });
  const late = lateStartClient(oldClient);
  const old = new RunnerExecutor({ client: late.client, signingKey, runner: 'b11-epoch-old', policyVersion: 'b11-real-v1', leases });
  let bodyPassed = false;
  try {
    const prepared = await exec.prepareWorkspace(binding, 'clamp', 'python-clamp');
    await exec.startOperation(runCommand(binding, writeId, prepared.revision, "open('epoch-marker.txt','w').write('first\\n')"));
    const wrote = await untilTerminal(exec, binding, writeId);
    expect(wrote.status, JSON.stringify(wrote.error)).toBe('SUCCEEDED');
    const current = wrote.afterRevision!;
    expect(current).toBeGreaterThan(prepared.revision);

    // The old controller passes the lease check at epoch 1 with the current revision and a
    // valid grant, then stalls before its StartOperation reaches the runner.
    const lateOutcome = old
      .startOperation(runCommand(binding, lateId, current, "open('epoch-marker.txt','w').write('late\\n')"))
      .then((op) => ({ op }), (err: unknown) => ({ err }));
    await late.held;
    expect(late.seen.forwarded).toBe(0);

    const adopted = await exec.prepareWorkspace(next, 'clamp', 'python-clamp');
    expect(adopted.revision).toBe(current);
    const row = await db!.query<{ epoch: number; runner: string }>('SELECT epoch, runner FROM workspace_leases WHERE workspace_id = $1', [binding.workspaceId]);
    expect(row.rows).toEqual([{ epoch: next.epoch, runner: 'b11-epoch' }]);

    // The late request now arrives. Only the runner's own fence can stop it.
    late.release();
    const outcome = await lateOutcome;
    expect('err' in outcome, JSON.stringify(outcome)).toBe(true);
    expect((outcome as { err: unknown }).err).toMatchObject({ name: 'ExecutorError', code: 'lease_fenced' });
    expect(late.seen.forwarded).toBe(1);
    expect(late.seen.epoch).toBe(binding.epoch);
    expect(late.seen.error).toBeInstanceOf(RunnerError);
    expect(late.seen.error).toMatchObject({ reason: 'lease_fenced', domain: 'holdfast.runner', grpcCode: grpc.status.FAILED_PRECONDITION });

    // A stale caller that goes through the control plane is refused before any RPC.
    await expect(old.startOperation(runCommand(binding, staleId, current, "open('epoch-marker.txt','w').write('stale\\n')")))
      .rejects.toMatchObject({ name: 'ExecutorError', code: 'lease_fenced' });
    expect(late.seen.forwarded).toBe(1);

    // Nothing changed: no journal record, no container, same revision, same file.
    expect(await exec.inspectOperation(next, lateId)).toBeNull();
    expect(await exec.inspectOperation(next, staleId)).toBeNull();
    expect(await dockerIds(jobId(binding, lateId))).toEqual([]);
    expect(await dockerIds(jobId(binding, staleId))).toEqual([]);
    await exec.startOperation(readRequest(next, readId, current, 'epoch-marker.txt'));
    const read = await untilTerminal(exec, next, readId);
    expect(read.status, JSON.stringify(read.error)).toBe('SUCCEEDED');
    expect(read.result).toMatchObject({ content: 'first\n' });
    bodyPassed = true;
  } finally {
    late.release();
    try {
      try {
        await exec.releaseWorkspace(next);
      } catch {
        await releaseQuiet(exec, binding);
      }
    } catch (err) {
      // A cleanup error fails a passing test, but must not hide the assertion that failed.
      if (bodyPassed) throw err;
      console.warn(err instanceof Error ? err.message : String(err));
    }
    client.close();
    oldClient.close();
  }
}, 120_000);
