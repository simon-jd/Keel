import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, stat, readFile, readdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { hash } from 'runtime/actions';
import { registerDirectRun, submitOperation, recoverRun } from '../src/reconcile.js';
import { ExecutorError } from '../src/fake.js';
import { mintGrant } from '../src/grant.js';
import { installSessionSchema } from '../src/sessionSchema.js';
import type { Executor, Operation } from '../src/types.js';
import { connectRunner, type RunnerClient, type RunnerBinding, type RunnerStopReceipt } from '../src/runnerClient.js';
import { RunnerExecutor, formatGoTime } from '../src/runnerExecutor.js';
import { assignedLeaseStore, SupervisorLease, investigationReader } from '../src/supervisor.js';
import { sqlLeaseStore } from '../src/leases.js';
import { AssignmentCoordinator, AssignmentReceiver, LocalAssignmentAuthority, installAssignmentSchema, readJournalIdentity, type AssignmentRequest, type Publication } from '../src/assignment.js';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const key = randomBytes(32);
let dir: string;
let server: Awaited<ReturnType<typeof startServer>> | undefined;
let pg: StartedPostgreSqlContainer | undefined;
let db: Client;
let rpc: RunnerClient;
let journal: string;
let authority: LocalAssignmentAuthority;
const oldSource = process.env.HOLDFAST_SCHEMA5_SOURCE ??
  join(homedir(), 'Desktop', 'holdfast-data', 'test-fixtures', 'b990e5aaeddd6509de6e6c4c98c798eb7aef6110', 'runner');
const canBuildOld = existsSync(join(oldSource, 'cmd', 'holdfast-runner', 'main.go'));
let schemaFive = process.env.HOLDFAST_SCHEMA5_RUNNER;

function fixtureSourceDigest() {
  const content = createHash('sha256').update('before').digest('hex');
  return createHash('sha256').update('4:note:' + content + ':false\n').digest('hex');
}

async function startServer(folder: string, binary = join(dir, 'server'), privatePool = false) {
  const child = spawn(
    binary,
    privatePool ? ['-test.run=^TestDisposableCampaignPool$'] : ['-config', join(folder, 'config.json')], {
    stdio: 'ignore',
    env: {
      ...process.env,
      ...(privatePool ? { HOLDFAST_TEST_POOL_ROOT: folder } : {}),
      FORGE_METRICS_LISTEN: '127.0.0.1:0',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: ''
    }
  });
  const exit = new Promise<void>((resolve, reject) => {
    child.once('exit', () => resolve());
    child.once('error', reject);
  });
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exit;
  };
  try {
    for (let n = 0; n < 200; n++) {
      if (child.exitCode !== null || child.signalCode !== null) throw Error('private runner exited');
      const socketPath = join(folder, 'rpc'), socket = await stat(socketPath).catch(() => null);
      if (socket?.isSocket()) {
        const client = connectRunner(
          { socketPath: join(folder, 'rpc'), protoPath: join(root, 'runner/proto/runner/v1/runner.proto') });
        return {
          client,
          async close() {
            client.close();
            await close();
          },
          async kill() {
            client.close();
            child.kill('SIGKILL');
            await exit;
            const remaining = await stat(socketPath).catch(() => null);
            if (remaining?.ino === socket.ino && remaining.dev === socket.dev) await rm(socketPath);
          }
        };
      }
      await wait(25);
    }
    throw Error('private runner startup timeout');
  } catch (error) {
    await close();
    throw error;
  }
}

async function configure(folder: string) {
  await mkdir(join(folder, 'source'));
  await writeFile(join(folder, 'source', 'note'), 'before');
  await writeFile(join(folder, 'key'), key, { mode: 0o600 });
  await writeFile(join(folder, 'config.json'), JSON.stringify({
    root_dir: join(folder, 'work'),
    journal_path: join(folder, 'journal'),
    artifact_root: join(folder, 'blobs'),
    signing_key_file: join(folder, 'key'),
    sources: { source: join(folder, 'source') },
    profiles: { profile: { id: 'profile' } },
    server: { unix_socket: join(folder, 'rpc') },
    allow_test_backend: true,
  }));
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hf-b12-'));
  await configure(dir);
  await execute(
    'go', ['build', '-o', join(dir, 'server'), './cmd/holdfast-runner'], { cwd: join(root, 'runner') });
  if (!schemaFive && canBuildOld) {
    schemaFive = join(dir, 'schema-five-server');
    await execute(
      'go', ['build', '-mod=readonly', '-o', schemaFive, './cmd/holdfast-runner'], { cwd: oldSource });
  }
  server = await startServer(dir);
  rpc = server.client;
  pg = await new PostgreSqlContainer('pgvector/pgvector:0.8.1-pg17')
    .withName('hfdev-b1-2-assignment-' + randomUUID())
    .withResourcesQuota({ memory: 512 * 1024 * 1024, cpu: 1 })
    .start();
  db = new Client({ connectionString: pg.getConnectionUri() });
  await db.connect();
  const migrations = join(root, 'packages/db/migrations');
  for (const file of (await readdir(migrations)).filter(v => v.endsWith('.up.sql')).sort())
    await db.query(await readFile(join(migrations, file), 'utf8'));
  await installSessionSchema(pg.getConnectionUri());
  journal = await readJournalIdentity(join(dir, 'journal'));
  authority = new LocalAssignmentAuthority(join(dir, 'journal'), journal, key);
}, 180_000);

afterAll(async () => {
  try {
    await db?.end();
  } finally {
    try {
      await pg?.stop();
    } finally {
      await server?.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }
});

test('ordinary adoption verifies the completed transfer before advancing its predecessor lease', async () => {
  const b = { tenantId: 'tenant', runId: 'run', workspaceId: 'ordinary', epoch: 1 };
  const executor = new RunnerExecutor(
    { client: rpc, signingKey: key, leases: sqlLeaseStore(db), runner: 'local', policyVersion: 'v1' });
  const prepared = await executor.prepareWorkspace(b, 'source', 'profile');
  const req: AssignmentRequest = {
    assignmentId: randomUUID(),
    receiverId: randomUUID(),
    binding: { ...b, epoch: 2 },
    runner: 'local',
    journalId: journal,
    sourceId: 'source',
    profileId: 'profile',
    sourceDigest: prepared.baselineSha256,
    expectedPriorEpoch: 1
  };
  let alter = true;
  let calls = 0;
  const transport = {
    prepareWorkspace: rpc.prepareWorkspace,
    async adoptWorkspace(...args: Parameters<RunnerClient['adoptWorkspace']>) {
      calls++;
      const receipt = await rpc.adoptWorkspace(...args);
      return alter ?
        { ...receipt, workspace: { ...receipt.workspace, revision: receipt.workspace.revision + 1 } } :
        receipt;
    }
  };
  const coordinator = new AssignmentCoordinator(db, transport, authority, 'test-tenure');
  await coordinator.schedule(req, 'adopt');
  await expect(coordinator.publish(req)).rejects.toThrow(/receipt/);
  const state = async () =>
    (await db.query(
      'SELECT l.epoch,a.phase,(SELECT count(*)::int FROM executor_assignment_outbox WHERE assignment_id=a.id) AS deliveries ' +
      'FROM executor_assignments a JOIN workspace_leases l ON l.workspace_id=a.workspace_id WHERE a.id=$1',
      [req.assignmentId]))
      .rows[0];
  expect(await state()).toEqual({ epoch: 1, phase: 'scheduled', deliveries: 0 });
  const proof = await authority.completedOrdinary({ ...req, mode: 'adopt', tenure: 'test-tenure' });
  expect(proof?.workspace).toMatchObject({ epoch: 2, revision: 1 });
  expect(calls).toBe(1);
  alter = false;
  const delivery = await coordinator.publish(req);
  expect(delivery.receipt).toEqual(proof);
  expect(await state()).toEqual({ epoch: 2, phase: 'published', deliveries: 1 });
  expect(await coordinator.publish(req)).toEqual(delivery);
  expect(calls).toBe(2);
});

test(
  'an adjacent adoption and a birth-epoch cleanup can have the same receipt but only the former publishes',
  async () => {
    const replies = [];
    for (const prior of [1, 2]) {
      const folder = await mkdtemp(join(dir, 'history-'));
      await configure(folder);
      const schema = 'history_' + prior;
      await db.query('CREATE SCHEMA ' + schema);
      async function connect() {
        const conn = new Client({ connectionString: pg!.getConnectionUri() });
        await conn.connect();
        await conn.query('SET search_path TO ' + schema);
        return conn;
      }
      let connection = await connect(), engine = await startServer(folder);
      const b = { tenantId: 'tenant', runId: 'run', workspaceId: 'history', epoch: 1 },
        target = { ...b, epoch: 2 };
      try {
        await connection.query(
          await readFile(join(root, 'packages/db/migrations/0006_workspaces.up.sql'), 'utf8'));
        await installAssignmentSchema(connection);
        const local = await readJournalIdentity(join(folder, 'journal'));
        const signing = new LocalAssignmentAuthority(join(folder, 'journal'), local, key);
        const leases = sqlLeaseStore(connection);
        const ordinary = new RunnerExecutor(
          { client: engine.client, leases, signingKey: key, runner: 'local', policyVersion: 'v1' });
        const digest = (await readFile(join(folder, 'source', 'note')));
        const fileHash = createHash('sha256').update(digest).digest('hex');
        const sourceDigest = createHash('sha256').update('4:note:' + fileHash + ':false\n').digest('hex');
        const req: AssignmentRequest = {
          assignmentId: randomUUID(),
          receiverId: randomUUID(),
          binding: target,
          runner: 'local',
          journalId: local,
          sourceId: 'source',
          profileId: 'profile',
          sourceDigest,
          expectedPriorEpoch: 1
        };
        const entries: string[] = [];
        const transport = {
          async prepareWorkspace(...args: Parameters<RunnerClient['prepareWorkspace']>) {
            entries.push('prepare');
            return engine.client.prepareWorkspace(...args);
          },
          async adoptWorkspace(...args: Parameters<RunnerClient['adoptWorkspace']>) {
            entries.push('adopt');
            return engine.client.adoptWorkspace(...args);
          }
        };
        const tenure = 'enrolled-history';
        const coordinator = () => new AssignmentCoordinator(connection, transport, signing, tenure);
        if (prior === 1)
          expect((await ordinary.prepareWorkspace(b, 'source', 'profile')).baselineSha256).toBe(sourceDigest);
        else
          await leases.insert({ ...b, runner: 'local', leaseUntil: new Date(Date.now() + 180_000) });
        await coordinator().schedule(req, 'adopt');
        if (prior === 2) {
          // A previous lease writer advanced before this scheduler obtained control.
          // Import at T, then perform the runner's legal first cleanup at its birth epoch.
          expect(await leases.advance(b.workspaceId, 2, new Date(Date.now() + 180_000), 'local')).toBe(true);
        }
        await ordinary.prepareWorkspace(target, 'source', 'profile');
        const until = (await leases.get(b.workspaceId))!.leaseUntil;
        const wire = await signing.issue({ ...req, mode: 'adopt', tenure }, until);
        const actual = await engine.client.adoptWorkspace(wire);
        const bytes = await readFile(join(folder, 'blobs', actual.receipt.objectKey));
        expect([createHash('sha256').update(bytes).digest('hex'), bytes.length]).toEqual([
          actual.receipt.sha256, actual.receipt.byteSize
        ]);
        replies.push(actual);
        const lease = async () =>
          (await connection.query(
            'SELECT epoch,lease_until::text FROM workspace_leases WHERE workspace_id=$1', [b.workspaceId]))
            .rows[0];
        const before = await lease();
        const proof = await signing.completedOrdinary({ ...req, mode: 'adopt', tenure });
        expect(proof).toEqual(prior === 1 ? { kind: 'adopted', ...actual } : null);
        for (let n = 0; n < 2; n++) {
          await engine.close();
          await connection.end();
          engine = await startServer(folder);
          connection = await connect();
          if (prior === 2) {
            await expect(coordinator().publish(req)).rejects.toThrow(/predecessor/);
            expect(await lease()).toEqual(before);
          } else
            expect((await coordinator().publish(req)).receipt).toEqual(proof);
        }
        expect(entries).toEqual(prior === 1 ? ['adopt'] : []);
        const state = await connection.query(
          'SELECT phase,(SELECT count(*)::int FROM executor_assignment_outbox) AS count FROM executor_assignments');
        expect(state.rows).toEqual([
          { phase: prior === 1 ? 'published' : 'scheduled', count: prior === 1 ? 1 : 0 }
        ]);
      } finally {
        await engine.close();
        await connection.end();
      }
    }
    expect(replies[0]).toEqual(replies[1]);
  },
  120_000);

test(
  'a dropped prepare reply records a transport entry, and a lost delivery ACK only redelivers the committed receipt',
  async () => {
    const target = { tenantId: 'tenant', runId: 'run', workspaceId: 'lost-prepare', epoch: 1 };
    const sourceDigest = fixtureSourceDigest();
    const req: AssignmentRequest = {
      assignmentId: randomUUID().toUpperCase(),
      receiverId: randomUUID(),
      binding: target,
      runner: 'local',
      journalId: journal,
      sourceId: 'source',
      profileId: 'profile',
      sourceDigest,
      expectedPriorEpoch: null
    };
    const entries: string[] = [], successful: string[] = [];
    let lose = true;
    const wire = {
      async prepareWorkspace(...args: Parameters<RunnerClient['prepareWorkspace']>) {
        entries.push('prepare');
        const r = await rpc.prepareWorkspace(...args);
        if (lose) throw Error('simulated lost reply');
        successful.push('prepare');
        return r;
      },
      async adoptWorkspace(): Promise<never> {
        entries.push('adopt');
        throw Error('unexpected adopt');
      }
    };
    const make = (c: Client) => new AssignmentCoordinator(c, wire, authority, 'stable-delivery');
    await make(db).schedule(req, 'prepare');
    await expect(make(db).publish(req)).rejects.toThrow('lost reply');
    expect(entries).toEqual(['prepare']);
    expect(successful).toEqual([]);
    expect(
      (await db.query('SELECT 1 FROM executor_assignment_outbox WHERE assignment_id=$1', [req.assignmentId]))
        .rowCount)
      .toBe(0);
    lose = false;
    const receiver = new AssignmentReceiver(req, 'prepare');
    let first: ReturnType<typeof receiver.install> | undefined;
    await expect(make(db).deliver(req, async p => {
      first = receiver.install(p);
      throw Error('lost ACK');
    })).rejects.toThrow('lost ACK');
    expect(
      (await db.query(
        'SELECT acknowledged_at FROM executor_assignment_outbox WHERE assignment_id=$1', [req.assignmentId]))
        .rows)
      .toEqual([{ acknowledged_at: null }]);
    const beforeAck = [...entries];
    const fresh = new Client({ connectionString: pg!.getConnectionUri() });
    await fresh.connect();
    try {
      const retry = { ...req, assignmentId: req.assignmentId.toLowerCase() };
      await make(fresh).schedule(retry, 'prepare');
      await make(fresh).deliver(retry, async p => {
        expect(receiver.install(p)).toBe(first);
        return { assignmentId: req.assignmentId, receiverId: req.receiverId };
      });
    } finally {
      await fresh.end();
    }
    expect(entries).toEqual(beforeAck);
    expect(successful).toEqual(['prepare']);
    expect(
      (await db.query(
        'SELECT acknowledged_at IS NOT NULL AS acknowledged FROM executor_assignment_outbox WHERE assignment_id=$1',
        [req.assignmentId]))
        .rows)
      .toEqual([{ acknowledged: true }]);
  });


test(
  'new supervisor tenure requires a fresh delivery ACK from the original incarnation and fences the old signer',
  async () => {
    const url = pg!.getConnectionUri(),
      binding = { tenantId: 'tenant', runId: 'run', workspaceId: 'supervised', epoch: 1 };
    const sourceDigest = fixtureSourceDigest();
    const req: AssignmentRequest = {
      binding,
      assignmentId: randomUUID(),
      receiverId: randomUUID(),
      runner: 'local',
      journalId: journal,
      expectedPriorEpoch: null,
      sourceId: 'source',
      profileId: 'profile',
      sourceDigest
    };
    const entries: string[] = [];
    const transport = {
      async prepareWorkspace(...args: Parameters<RunnerClient['prepareWorkspace']>) {
        entries.push('prepare');
        return rpc.prepareWorkspace(...args);
      },
      adoptWorkspace: rpc.adoptWorkspace
    };
    const receiver = new AssignmentReceiver(req, 'prepare');
    const original = await SupervisorLease.acquire(url, 'local', journal);
    const first = new AssignmentCoordinator(db, transport, authority, 'stable-incarnation', original);
    let handle: ReturnType<typeof receiver.install> | undefined;
    try {
      await first.schedule(req, 'prepare');
      await expect(first.deliver(req, async p => {
        handle = receiver.install(p);
        throw Error('lost ACK');
      })).rejects.toThrow('lost ACK');
    } finally {
      await original.close();
    }
    const stale = assignedLeaseStore(db, handle!, original);
    const next = await SupervisorLease.acquire(url, 'local', journal);
    try {
      const signer = assignedLeaseStore(db, handle!, next);
      const expiry = new Date(Date.now() + 120_000);
      const before = await sqlLeaseStore(db).get(binding.workspaceId);
      expect(await signer.renew(binding.workspaceId, 1, expiry)).toBe(false);
      expect(await sqlLeaseStore(db).get(binding.workspaceId)).toEqual(before);
      const restarted = new AssignmentCoordinator(db, transport, authority, 'stable-incarnation', next);
      await expect(
        restarted.deliver(req, async () => ({ assignmentId: req.assignmentId, receiverId: randomUUID() })))
        .rejects.toThrow(/acknowledgement/);
      expect(await signer.renew(binding.workspaceId, 1, expiry)).toBe(false);
      await restarted.deliver(req, async p => {
        expect(receiver.install(p)).toBe(handle);
        return { assignmentId: req.assignmentId, receiverId: req.receiverId };
      });
      expect(entries).toEqual(['prepare']);
      // The bound live receiver must recover even when a long outage outlasted
      // the last wire credential. Only its current supervisor can renew it.
      await db.query(
        "UPDATE workspace_leases SET lease_until=clock_timestamp()-interval '10 minutes' WHERE workspace_id=$1",
        [binding.workspaceId]);
      expect(await signer.renew(binding.workspaceId, 1, expiry)).toBe(true);
      expect(await stale.renew(binding.workspaceId, 1, new Date(expiry.getTime() + 20_000))).toBe(false);
      expect((await sqlLeaseStore(db).get(binding.workspaceId))?.leaseUntil).toEqual(expiry);
    } finally {
      await next.close();
    }
  });

test.each([
  'historical-receipt', 'absent', 'live-unknown'
])('cold evidence after a failed adoption resolves %s only under the current supervisor', async mode => {
  const folder = await mkdtemp(join(dir, 'evidence-'));
  await configure(folder);
  let engine = await startServer(folder);
  const localJournal = await readJournalIdentity(join(folder, 'journal'));
  const localAuthority = new LocalAssignmentAuthority(join(folder, 'journal'), localJournal, key);
  const url = pg!.getConnectionUri(), runId = randomUUID();
  const b = {
    tenantId: 'investigation',
    runId: 'wire-' + runId,
    workspaceId: 'evidence-' + runId,
    epoch: mode === 'live-unknown' ? 3 : 1
  };
  const assignment: AssignmentRequest = {
    binding: b,
    assignmentId: randomUUID(),
    receiverId: randomUUID(),
    runner: 'local',
    journalId: localJournal,
    expectedPriorEpoch: null,
    sourceId: 'source',
    profileId: 'profile',
    sourceDigest: fixtureSourceDigest(),
  };
  const keyForRun = hash(runId), live = mode === 'live-unknown';
  const oldClient = new Client({ connectionString: url });
  await oldClient.connect();
  let leader = await SupervisorLease.acquire(url, 'local', localJournal);
  let admitted: Operation | undefined, starts = 0;
  const blocked = async (): Promise<never> => {
    throw Error('unexpected execution path');
  };
  const stopped: Executor = {
    startOperation: blocked,
    inspectOperation: blocked,
    cancelOperation: blocked,
    releaseWorkspace: blocked,
    prepareWorkspace: blocked,
    readArtifact: blocked
  };
  const lease = async () =>
    (await db.query(
      'SELECT epoch, lease_until::text FROM workspace_leases WHERE workspace_id=$1', [b.workspaceId]))
      .rows[0];
  const claim = async () =>
    (await db.query('SELECT status, result_json FROM actions WHERE action_key=$1', ['rc:' + keyForRun]))
      .rows[0];
  const inspectDisk = async () => JSON.parse(
    (await execute(
      'python3',
      [
        '-IB', '-c',
        "import json,sqlite3,sys; from pathlib import Path; con=sqlite3.connect(Path(sys.argv[1]).as_uri()+'?mode=ro',uri=True); print(json.dumps(con.execute('SELECT epoch,adopting FROM workspaces WHERE id=?',(sys.argv[2],)).fetchone()))",
        join(folder, 'journal'), b.workspaceId
      ]))
      .stdout);
  try {
    const first = new AssignmentCoordinator(db, engine.client, localAuthority, 'operator', leader);
    const receiver = new AssignmentReceiver(assignment, 'prepare');
    await first.schedule(assignment, 'prepare');
    const owner = receiver.install(await first.publish(assignment));
    await first.deliver(assignment, async p => {
      expect(receiver.install(p)).toBe(owner);
      return { assignmentId: owner.assignmentId, receiverId: owner.receiverId };
    });
    const oldStore = assignedLeaseStore(oldClient, owner, leader);
    const leased = new RunnerExecutor(
      { client: engine.client, runner: 'local', policyVersion: 'one', signingKey: key, leases: oldStore });
    const work = join(folder, 'work', 'workspaces', b.workspaceId);
    // The second atomic replacement meets an existing temporary file. The first
    // has already reached disk, so ordinary file execution leaves a genuine UNKNOWN.
    if (live) await writeFile(join(work, '.forge-' + keyForRun + '-1'), 'occupied');
    const cut: Executor = {
      ...stopped,
      async startOperation(r) {
        starts++;
        if (mode !== 'absent') {
          admitted = await leased.startOperation(r);
          const expected = live ? 'UNKNOWN' : 'SUCCEEDED';
          const end = Date.now() + 5000;
          while (admitted.status !== expected && Date.now() < end) {
            await wait(15);
            admitted = (await leased.inspectOperation(b, keyForRun))!;
          }
          expect(admitted.status).toBe(expected);
        }
        throw new ExecutorError('runner_start_uncertain', 'lost transport');
      }
    };
    await db.query(
      "INSERT INTO runs(id,tenant_id,status,budget_json) VALUES($1,$2,'RUNNING',$3)",
      [runId, b.tenantId, { used: { toolCalls: 0, modelCalls: 0 }, pending: [], messages: [] }]);
    await registerDirectRun(db, runId, owner);
    const args = live ? {
      files: [
        {
          path: 'note',
          expected_sha256: createHash('sha256').update('before').digest('hex'),
          content: 'first effect'
        },
        { path: 'second', expected_sha256: 'absent', content: 'unreachable' },
      ]
    } :
      { path: 'note' };
    const sent = await submitOperation(
      {
        runId,
        actionKey: keyForRun,
        binding: b,
        toolKind: live ? 'apply_patch' : 'read_file',
        args,
        expectedRevision: 1,
        timeoutMs: 30_000
      },
      { db, executor: cut, owners: new Map([[b.workspaceId, owner]]), policyVersion: 'one' });
    expect(sent).toMatchObject({ outcome: 'pending', reason: 'start_uncertain' });
    if (live) {
      expect(await readFile(join(work, 'note'), 'utf8')).toBe('first effect');
      expect(existsSync(join(work, 'second'))).toBe(false);
    } else
      await leased.releaseWorkspace(b);
    await leader.close();
    await engine.close();
    engine = await startServer(folder);
    leader = await SupervisorLease.acquire(url, 'local', localJournal);
    const replacement: AssignmentRequest = {
      ...assignment,
      receiverId: randomUUID(),
      assignmentId: randomUUID(),
      expectedPriorEpoch: b.epoch,
      binding: { ...b, epoch: b.epoch + 1 }
    };
    const coordinator = new AssignmentCoordinator(db, engine.client, localAuthority, 'operator', leader);
    await coordinator.schedule(replacement, 'adopt');
    await expect(coordinator.publish(replacement)).rejects.toBeTruthy();
    await db.query(
      "UPDATE workspace_leases SET lease_until=clock_timestamp()-interval '1 hour' WHERE workspace_id=$1",
      [b.workspaceId]);
    const before = await claim(), original = await lease(), epochs: number[] = [];
    expect(original.epoch).toBe(b.epoch);
    if (live) expect(await inspectDisk()).toEqual([b.epoch + 1, 1]);
    expect(await oldStore.renew(b.workspaceId, b.epoch, new Date(Date.now() + 60_000))).toBe(false);
    const reader = () => investigationReader(
      url, leader, {
      async inspectOperation(wire, id) {
        epochs.push(wire.epoch);
        expect(id).toBe(keyForRun);
        return engine.client.inspectOperation(wire, id);
      }
    },
      key);
    const deps = { db, owners: new Map(), executor: stopped, policyVersion: 'one' };
    if (live) {
      const fabricated = investigationReader(
        url, leader, {
        async inspectOperation(wire, id) {
          const actual = await engine.client.inspectOperation(wire, id);
          return { ...actual, request: { ...actual.request!, epoch: b.epoch - 1 } };
        }
      },
        key);
      const [unproved] = await recoverRun(runId, { ...deps, facts: fabricated });
      expect(unproved).toMatchObject({ outcome: 'pending' });
      expect(await claim()).toEqual(before);
    }
    const stale = reader();
    const [rejected] = await recoverRun(runId, {
      ...deps,
      facts: {
        async inspect(body, attempt) {
          const fact = await stale.inspect(body, attempt);
          expect(fact.kind).not.toBe('unavailable');
          await leader.close();
          leader = await SupervisorLease.acquire(url, 'local', localJournal);
          return fact;
        }
      }
    });
    expect(rejected).toMatchObject({ outcome: 'pending', reason: 'investigation fenced' });
    expect(await claim()).toEqual(before);
    expect(await lease()).toEqual(original);
    const fresh = { ...deps, facts: reader() };
    const [result] = await recoverRun(runId, fresh);
    if (mode === 'historical-receipt')
      expect(result).toMatchObject({ outcome: 'receipt', status: 'SUCCEEDED', operation: admitted });
    else if (live) {
      expect(result).toMatchObject(
        { outcome: 'manual', status: 'UNKNOWN', operation: { operationId: keyForRun, status: 'UNKNOWN' } });
      expect(result!.reason).toBeTruthy();
      expect(result!.reason).toBe(result!.operation!.error!.message);
    } else
      expect(result).toMatchObject(
        { outcome: 'manual', reason: 'workspace_retired', status: 'UNKNOWN', operation: null });
    const calls = live ? [4, 4] : [2, 1, 2, 1];
    expect(epochs).toEqual(calls);
    expect(await recoverRun(runId, fresh)).toEqual([result]);
    expect(epochs).toEqual(calls);
    expect(starts).toBe(1);
    expect(await lease()).toEqual(original);
    const events = (await db.query('SELECT type FROM run_events WHERE run_id=$1 ORDER BY seq', [runId])).rows;
    expect(events.map(e => e.type)).toEqual(mode === 'historical-receipt' ? [] : [
      'reconciliation', 'waiting_approval'
    ]);
    expect(
      (await db.query('SELECT phase FROM executor_assignments WHERE id=$1', [replacement.assignmentId])).rows)
      .toEqual([{ phase: 'scheduled' }]);
  } finally {
    await leader.close();
    await oldClient.end();
    await engine.close();
  }
});

test.skipIf(
  !schemaFive &&
  !canBuildOld)('schema-five same-epoch cleanup stays fenced across prepare retries after migration', async () => {
    const folder = await mkdtemp(join(dir, 'legacy-birth-'));
    await configure(folder);
    let engine = await startServer(folder, schemaFive);
    const b =
      { tenantId: 'birth', runId: 'wire-' + randomUUID(), workspaceId: 'birth-' + randomUUID(), epoch: 1 };
    const leases = sqlLeaseStore(db), journalPath = join(folder, 'journal');
    const executor = () => new RunnerExecutor(
      { client: engine.client, runner: 'local', policyVersion: 'v1', signingKey: key, leases });
    const signed = (epoch: number) => {
      const at = new Date(), scope = { ...b, epoch };
      return {
        ...scope,
        capabilityGrant: mintGrant(
          {
            ...scope,
            permissions: ['adopt'],
            issuedAt: formatGoTime(at),
            expiresAt: formatGoTime(new Date(at.getTime() + 60_000))
          },
          key)
      };
    };
    // Inspect records including artifact pins without projecting away mutable fields.
    const contents = async () => JSON.parse(
      (await execute(
        'python3',
        [
          '-IB', '-c',
          "import hashlib,json,sqlite3,sys; from pathlib import Path; db=sqlite3.connect(Path(sys.argv[1]).as_uri()+'?mode=ro',uri=True); " +
          "print(json.dumps({t:[len(r),hashlib.sha256(repr(r).encode()).hexdigest()] for t in ('workspaces','operations','workspace_transfers','runner_artifacts') for r in [db.execute('SELECT * FROM '+t+' ORDER BY rowid').fetchall()]}))",
          journalPath
        ]))
        .stdout);
    try {
      const prepared = await executor().prepareWorkspace(b, 'source', 'profile');
      const oldCleanup = await engine.client.adoptWorkspace(signed(1));
      expect(oldCleanup.workspace).toMatchObject({ epoch: 1, revision: 1 });
      const id = hash(randomUUID()), old = executor();
      let changed = await old.startOperation({
        binding: b,
        operationId: id,
        expectedRevision: 1,
        toolKind: 'apply_patch',
        args: {
          files: [{
            path: 'note',
            expected_sha256: createHash('sha256').update('before').digest('hex'),
            content: 'after'
          }]
        },
        deadlineMs: Date.now() + 30_000
      });
      const end = Date.now() + 5000;
      while (changed.status !== 'SUCCEEDED' && Date.now() < end) {
        await wait(10);
        changed = (await old.inspectOperation(b, id))!;
      }
      expect(changed).toMatchObject({ status: 'SUCCEEDED', afterRevision: 2 });
      await engine.close();
      engine = await startServer(folder);
      const original = await contents();
      expect(original.workspace_transfers[0]).toBe(0);
      expect(original.operations[0]).toBe(1);
      expect(original.runner_artifacts[0]).toBeGreaterThan(0);
      for (const retry of [false, true]) {
        if (retry)
          expect(await executor().prepareWorkspace(b, 'source', 'profile')).toMatchObject({ revision: 2 });
        await expect(engine.client.adoptWorkspace(signed(1))).rejects.toMatchObject({ reason: 'lease_fenced' });
        expect(await contents()).toEqual(original);
        expect(await readFile(join(folder, 'work', 'workspaces', b.workspaceId, 'note'), 'utf8')).toBe('after');
      }
      const local = await readJournalIdentity(journalPath);
      const req: AssignmentRequest = {
        binding: { ...b, epoch: 2 },
        expectedPriorEpoch: 1,
        runner: 'local',
        journalId: local,
        sourceId: 'source',
        profileId: 'profile',
        sourceDigest: prepared.baselineSha256,
        assignmentId: randomUUID(),
        receiverId: randomUUID()
      };
      const coordinator = new AssignmentCoordinator(
        db, engine.client, new LocalAssignmentAuthority(journalPath, local, key), 'adjacent');
      await coordinator.schedule(req, 'adopt');
      const publication = await coordinator.publish(req);
      expect(publication).toMatchObject({ mode: 'adopt', receipt: { workspace: { epoch: 2, revision: 2 } } });
      expect({ kind: 'adopted', ...await engine.client.adoptWorkspace(signed(2)) }).toEqual(publication.receipt);
      expect((await contents()).workspace_transfers[0]).toBe(1);
    } finally {
      await engine.close();
    }
  });

test.skipIf(!schemaFive && !canBuildOld)
  .each([1, 2147483645, 2147483646, 2147483647])(
    'a genuine version-five adopt with a lost reply at predecessor %i has one durable upgrade decision',
    async prior => {
      const folder = await mkdtemp(join(dir, 'legacy-'));
      await configure(folder);
      let engine = await startServer(folder, schemaFive), closed = false;
      const id = randomUUID(),
        b = { tenantId: 'legacy', runId: 'wire-' + id, workspaceId: 'old-' + id, epoch: prior };
      try {
        const store = sqlLeaseStore(db);
        const legacy = new RunnerExecutor(
          { client: engine.client, leases: store, runner: 'local', signingKey: key, policyVersion: 'v1' });
        const prepared = await legacy.prepareWorkspace(b, 'source', 'profile');
        const journalPath = join(folder, 'journal'), local = await readJournalIdentity(journalPath);
        const signing = new LocalAssignmentAuthority(
          journalPath, local, key, { sources: ['source'], profiles: ['profile'] }),
          middle = { ...b, epoch: prior + 1 };
        let oldEntries = 0, oldCommits = 0;
        const lost = {
          ...engine.client,
          async adoptWorkspace(wire: RunnerBinding) {
            oldEntries++;
            const reply = await engine.client.adoptWorkspace(wire);
            expect(reply.workspace.epoch).toBe(prior + 1);
            oldCommits++;
            throw Error('lost v5 reply');
          }
        };
        if (prior < 2147483647) {
          const old = new RunnerExecutor(
            { client: lost, leases: store, runner: 'local', signingKey: key, policyVersion: 'v1' });
          await expect(old.prepareWorkspace(middle, 'source', 'profile')).rejects.toThrow('lost v5 reply');
        } else {
          // A v5 issuer could sign M above PostgreSQL's int4 range. The message
          // is lost before any PG update, just as for an in-range transition.
          const now = new Date();
          const grant = mintGrant(
            {
              ...middle,
              permissions: ['adopt'],
              issuedAt: formatGoTime(now),
              expiresAt: formatGoTime(new Date(now.getTime() + 50_000))
            },
            key);
          await expect(lost.adoptWorkspace({ ...middle, capabilityGrant: grant }))
            .rejects.toThrow('lost v5 reply');
        }
        expect([oldEntries, oldCommits]).toEqual([1, 1]);
        expect((await store.get(b.workspaceId))!.epoch).toBe(prior);
        await engine.close();
        closed = true;
        engine = await startServer(folder);
        closed = false;
        expect(await readJournalIdentity(journalPath)).toBe(local);
        const staleOrdinary = new RunnerExecutor(
          { client: engine.client, leases: store, runner: 'local', signingKey: key, policyVersion: 'v1' });
        await expect(staleOrdinary.prepareWorkspace(middle, 'source', 'profile')).rejects.toBeTruthy();
        const target: AssignmentRequest = {
          assignmentId: randomUUID(),
          receiverId: randomUUID(),
          binding: { ...b, epoch: prior + 2 },
          expectedPriorEpoch: prior,
          sourceId: 'source',
          profileId: 'profile',
          sourceDigest: prepared.baselineSha256,
          runner: 'local',
          journalId: local
        };
        const entries: string[] = [], replies: RunnerStopReceipt[] = [];
        let drop = true;
        const trace = {
          prepareWorkspace: async (...args: Parameters<RunnerClient['prepareWorkspace']>) => {
            entries.push('prepare');
            return engine.client.prepareWorkspace(...args);
          },
          adoptWorkspace: async (wire: RunnerBinding) => {
            entries.push('adopt');
            const answer = await engine.client.adoptWorkspace(wire);
            if (drop) throw Error('after runner commit');
            replies.push(answer);
            return answer;
          }
        };
        const coordinator = (conn: Client) => new AssignmentCoordinator(conn, trace, signing, 'upgrade');
        const exact = async () =>
          (await db.query(
            'SELECT epoch,lease_until::text FROM workspace_leases WHERE workspace_id=$1', [b.workspaceId]))
            .rows[0];
        const before = await exact();
        for (const altered of [{ sourceId: 'wrong' }, { profileId: 'wrong' }, { sourceDigest: 'c'.repeat(64) }, {
          journalId: 'd'.repeat(64)
        }]) {
          await expect(
            coordinator(db).schedule({ ...target, ...altered, assignmentId: randomUUID() }, 'legacy-successor'))
            .rejects.toMatchObject({ code: 'lease_fenced' });
        }
        expect((await db.query('SELECT 1 FROM executor_assignments WHERE workspace_id=$1', [b.workspaceId]))
          .rowCount)
          .toBe(0);
        expect(await exact()).toEqual(before);
        expect(entries).toEqual([]);
        const pinned = async () => (await db.query(
          'SELECT evidence FROM executor_legacy_enrollments WHERE assignment_id=$1',
          [target.assignmentId]))
          .rows[0]
          ?.evidence;
        if (prior > 2147483645) {
          const decisionTrace = join(folder, 'decision.trace');
          await writeFile(decisionTrace, '');
          for (const cut of ['inside_decision', 'after_decision']) {
            const worker =
              assignmentChild(target, 'legacy-successor', folder, decisionTrace, 'upgrade', 'coordinator', cut);
            try {
              expect(await worker.exit).toEqual({ code: null, signal: 'SIGKILL' });
            } finally {
              await worker.stop();
            }
            const rows =
              await db.query('SELECT phase FROM executor_assignments WHERE id=$1', [target.assignmentId]);
            expect(rows.rows).toEqual(cut === 'inside_decision' ? [] : [{ phase: 'exhausted' }]);
            expect(await exact()).toEqual(before);
          }
          expect(await readFile(decisionTrace, 'utf8')).toBe('');
          for (let i = 0; i < 2; i++) {
            const fresh = new Client({ connectionString: pg!.getConnectionUri() });
            await fresh.connect();
            try {
              await expect(coordinator(fresh).schedule(target, 'legacy-successor')).rejects.toMatchObject({
                code: 'lease_epoch_exhausted'
              });
              await expect(coordinator(fresh).publish(target)).rejects.toMatchObject({
                code: 'lease_epoch_exhausted'
              });
            } finally {
              await fresh.end();
            }
          }
          expect(entries).toEqual([]);
          expect(await exact()).toEqual(before);
          expect(await pinned())
            .toMatchObject({ observedEpoch: String(prior + 1), journalId: local, workspaceId: b.workspaceId });
          const decision = await db.query(
            'SELECT target,phase,revoked FROM executor_assignments WHERE workspace_id=$1', [b.workspaceId]);
          expect(decision.rows).toEqual([{ target: null, phase: 'exhausted', revoked: false }]);
          return;
        }
        const first = coordinator(db);
        await first.schedule(target, 'legacy-successor');
        expect(await pinned())
          .toMatchObject({ observedEpoch: String(prior + 1), journalId: local, workspaceId: b.workspaceId });
        const competing = {
          ...target,
          assignmentId: randomUUID(),
          receiverId: randomUUID(),
          binding: { ...b, epoch: prior + 1 }
        };
        await expect(first.schedule(competing, 'adopt')).rejects.toMatchObject({ code: 'lease_fenced' });
        expect((await exact()).epoch).toBe(prior);
        expect(entries).toEqual([]);
        await expect(first.publish(target)).rejects.toThrow('after runner commit');
        expect(entries).toEqual(['adopt']);
        expect(replies).toEqual([]);
        expect((await exact()).epoch).toBe(prior);
        expect((await db.query(
          'SELECT 1 FROM executor_assignment_outbox WHERE assignment_id=$1', [target.assignmentId]))
          .rowCount)
          .toBe(0);
        await engine.close();
        closed = true;
        engine = await startServer(folder);
        closed = false;
        drop = false;
        const fresh = new Client({ connectionString: pg!.getConnectionUri() });
        await fresh.connect();
        try {
          const next = coordinator(fresh), receiver = new AssignmentReceiver(target, 'legacy-successor');
          const pub = await next.publish(target);
          expect(pub.receipt).toEqual({ kind: 'adopted', ...replies[0] });
          const handle = receiver.install(pub);
          expect(handle.binding.epoch).toBe(prior + 2);
          await next.deliver(target, async p => {
            expect(receiver.install(p)).toBe(handle);
            return { assignmentId: target.assignmentId, receiverId: target.receiverId };
          });
          expect((await exact()).epoch).toBe(prior + 2);
          expect(entries).toEqual(['adopt', 'adopt']);
          expect(replies).toHaveLength(1);
        } finally {
          await fresh.end();
        }
      } finally {
        if (!closed) await engine.close();
      }
    },
    90_000);

function assignmentChild(
  request: AssignmentRequest, mode: Publication['mode'], folder: string, trace: string, tenure: string,
  role: 'receiver' | 'coordinator', cut: string) {
  const p = spawn(process.execPath, ['--import', 'tsx', 'test/assignmentWorker.ts'], {
    cwd: join(root, 'packages/executor'),
    env: { ...process.env, HF_TEST_DB: pg!.getConnectionUri() },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  });
  let errors = '';
  p.stderr!.on('data', c => errors += c);
  const inbox: Record<string, any>[] = [];
  const readers: Array<(message: Record<string, any>) => void> = [];
  p.on('message', (message: Record<string, any>) => {
    const resolve = readers.shift();
    if (resolve)
      resolve(message);
    else
      inbox.push(message);
  });
  const exit = new Promise<{ code: number | null; signal: string | null }>(
    resolve => p.once('exit', (code, signal) => resolve({ code, signal })));
  const next = () => inbox.length ? Promise.resolve(inbox.shift()!) : Promise.race([
    new Promise<Record<string, any>>(resolve => readers.push(resolve)), exit.then(() => {
      if (inbox.length) return inbox.shift()!;
      throw Error('fixture child closed: ' + errors);
    })
  ]);
  p.send({
    role,
    cut,
    mode,
    request,
    tenure,
    journalPath: join(folder, 'journal'),
    keyPath: join(folder, 'key'),
    endpoint: join(folder, 'rpc'),
    protoPath: join(root, 'runner/proto/runner/v1/runner.proto'),
    trace
  });
  const stop = async () => {
    if (p.exitCode === null && p.signalCode === null) p.kill('SIGTERM');
    await exit;
  };
  return { p, next, exit, stop };
}

test('one scheduled prepare recovers a real partially imported slot after both processes die', async () => {
  const folder = await mkdtemp(join(dir, 'assigned-import-'));
  await configure(folder);
  for (const slot of ['left', 'right']) await mkdir(join(folder, slot));
  await writeFile(join(folder, 'test-key'), key, { mode: 0o600 });
  const binary = join(folder, 'pool.test');
  await execute('go', ['test', '-c', '-o', binary, './cmd/holdfast-runner'], { cwd: join(root, 'runner') });
  let engine = await startServer(folder, binary, true);
  const workspaceId = 'import-' + randomUUID(), tenantId = 'partial-import';
  const request: AssignmentRequest = {
    binding: { tenantId, runId: 'wire-' + randomUUID(), workspaceId, epoch: 1 },
    runner: 'local',
    journalId: await readJournalIdentity(join(folder, 'journal')),
    expectedPriorEpoch: null,
    sourceId: 'source',
    profileId: 'profile',
    sourceDigest: fixtureSourceDigest(),
    assignmentId: randomUUID(),
    receiverId: randomUUID()
  };
  const trace = join(folder, 'requests'), marker = join(folder, 'hold-import');
  await writeFile(trace, '');
  await writeFile(marker, workspaceId);
  const ledger = async () => JSON.parse(
    (await execute(
      'python3',
      [
        '-IB', '-c',
        "import json,sqlite3,sys; from pathlib import Path; db=sqlite3.connect(Path(sys.argv[1]).as_uri()+'?mode=ro',uri=True); " +
        "print(json.dumps([db.execute('SELECT slot_id,tenant_id,run_id FROM volume_leases WHERE workspace_id=? AND released=0',(sys.argv[2],)).fetchall(),db.execute('SELECT epoch,revision FROM workspaces WHERE id=?',(sys.argv[2],)).fetchall()]))",
        join(folder, 'journal'), workspaceId
      ]))
      .stdout);
  const schedule = async () =>
    (await db.query(
      "SELECT phase,request,(SELECT count(*)::int FROM executor_assignment_outbox WHERE assignment_id=a.id) AS publications FROM executor_assignments a WHERE a.id=$1",
      [request.assignmentId]))
      .rows[0];
  const launch = (req = request) =>
    assignmentChild(req, 'prepare', folder, trace, 'same-receiver', 'coordinator', '');
  const first = launch();
  try {
    const end = Date.now() + 10_000;
    while (!existsSync(join(folder, 'inside-import'))) {
      if (Date.now() > end) throw Error('prepare never reached its physical import barrier');
      await wait(15);
    }
    const [leased, workspaces] = await ledger();
    expect(leased).toHaveLength(1);
    expect(leased[0].slice(1)).toEqual([tenantId, request.binding.runId]);
    expect(workspaces).toEqual([]);
    expect(await readFile(join(folder, 'inside-import'), 'utf8')).toBe(workspaceId);
    expect(await schedule()).toEqual({ phase: 'scheduled', request, publications: 0 });
    first.p.kill('SIGKILL');
    expect(await first.exit).toEqual({ code: null, signal: 'SIGKILL' });
    await engine.kill();
    // The partial slot and control-plane appointment survive their originating processes.
    expect(await ledger()).toEqual([leased, []]);
    await rm(marker);
    engine = await startServer(folder, binary, true);
    const wrong = launch({ ...request, receiverId: randomUUID() });
    try {
      expect((await wrong.exit).code).toBe(1);
    } finally {
      await wrong.stop();
    }
    const next = launch(),
      peer = assignmentChild(request, 'prepare', folder, trace, 'same-receiver', 'receiver', '');
    try {
      expect(await peer.next()).toEqual({ kind: 'ready' });
      const message = await next.next();
      expect(message.publication).toMatchObject({
        assignment: request,
        mode: 'prepare',
        receipt: { kind: 'prepared', workspace: { epoch: 1, revision: 1 } }
      });
      peer.p.send(message.publication);
      const ack = await peer.next();
      expect(ack).toMatchObject(
        { installs: 1, assignmentId: request.assignmentId, receiverId: request.receiverId });
      next.p.send(ack);
      expect(await next.next()).toEqual({ kind: 'done' });
      expect(await next.exit).toEqual({ code: 0, signal: null });
    } finally {
      await next.stop();
      await peer.stop();
    }
    expect(await ledger()).toEqual([leased, [[1, 1]]]);
    expect(await schedule()).toEqual({ phase: 'published', request, publications: 1 });
    const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(x => JSON.parse(x));
    expect(calls.filter(r => r.stage === 'entry').map(r => r.method)).toEqual(['prepare', 'prepare']);
    expect(calls.filter(r => r.stage === 'reply')).toHaveLength(1);
  } finally {
    await first.stop();
    await rm(marker, { force: true });
    await engine.close();
  }
}, 90_000);

test.each<Publication['mode']>([
  'prepare', 'adopt', ...(schemaFive || canBuildOld ? ['legacy-successor' as const] : [])
])('a real receiver survives %s coordinator crashes and repeats the same ACK', async mode => {
  const folder = mode === 'legacy-successor' ? await mkdtemp(join(dir, 'special-crash-')) : dir;
  let isolated: Awaited<ReturnType<typeof startServer>> | undefined;
  const b = {
    tenantId: 'crash',
    runId: 'run',
    workspaceId: mode + '-' + randomUUID(),
    epoch: mode === 'prepare' ? 1 :
      mode === 'adopt' ? 2 :
        3
  };
  try {
    if (mode === 'legacy-successor') {
      await configure(folder);
      isolated = await startServer(folder, schemaFive);
      const original = isolated.client;
      const executor = new RunnerExecutor({
        runner: 'local',
        client: {
          ...original,
          async adoptWorkspace(binding) {
            await original.adoptWorkspace(binding);
            throw Error('lost historical success');
          }
        },
        leases: sqlLeaseStore(db),
        signingKey: key,
        policyVersion: 'v1'
      });
      await executor.prepareWorkspace({ ...b, epoch: 1 }, 'source', 'profile');
      await expect(executor.prepareWorkspace({ ...b, epoch: 2 }, 'source', 'profile'))
        .rejects.toThrow('lost historical success');
      await isolated.close();
      isolated = await startServer(folder);
    } else if (mode === 'adopt') {
      const ordinary = new RunnerExecutor(
        { runner: 'local', client: rpc, leases: sqlLeaseStore(db), signingKey: key, policyVersion: 'v1' });
      await ordinary.prepareWorkspace({ ...b, epoch: 1 }, 'source', 'profile');
    }
    const request: AssignmentRequest = {
      binding: b,
      runner: 'local',
      assignmentId: randomUUID(),
      receiverId: randomUUID(),
      journalId: await readJournalIdentity(join(folder, 'journal')),
      sourceId: 'source',
      profileId: 'profile',
      sourceDigest: fixtureSourceDigest(),
      expectedPriorEpoch: mode === 'prepare' ? null : 1
    };
    const trace = join(dir, b.workspaceId + '.trace');
    await writeFile(trace, '', { mode: 0o600 });
    const records = async () =>
      (await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const state = async () =>
      (await db.query(
        'SELECT phase,(SELECT count(*)::int FROM executor_assignment_outbox WHERE assignment_id=a.id) AS count ' +
        'FROM executor_assignments a WHERE id=$1',
        [request.assignmentId]))
        .rows[0];
    const child = (role: 'receiver' | 'coordinator', cut: string) =>
      assignmentChild(request, mode, folder, trace, 'enrolled-receiver', role, cut);
    for (const cut of ['after_schedule', 'after_lease', 'after_rpc', 'inside_publish']) {
      const worker = child('coordinator', cut);
      try {
        expect(await worker.exit).toEqual({ code: null, signal: 'SIGKILL' });
      } finally {
        await worker.stop();
      }
      expect(await state()).toEqual({ phase: 'scheduled', count: 0 });
      const lease = await sqlLeaseStore(db).get(b.workspaceId);
      expect(lease?.epoch ?? null).toBe(mode === 'prepare' && cut === 'after_schedule' ? null : 1);
      const entries = (await records()).filter(x => x.stage === 'entry');
      expect(entries.length).toBe(cut === 'after_rpc' ? 1 : cut === 'inside_publish' ? 2 : 0);
      if (isolated) {
        await isolated.close();
        isolated = await startServer(folder);
        const old = new RunnerExecutor({
          runner: 'local',
          client: isolated.client,
          leases: sqlLeaseStore(db),
          signingKey: key,
          policyVersion: 'v1'
        });
        await expect(old.prepareWorkspace({ ...b, epoch: 2 }, 'source', 'profile')).rejects.toBeTruthy();
      }
    }
    const peer = child('receiver', '');
    try {
      expect(await peer.next()).toEqual({ kind: 'ready' });
      const first = child('coordinator', '');
      let saved: Publication;
      try {
        const message = await first.next();
        expect(message.kind).toBe('delivery');
        saved = message.publication;
        peer.p.send(saved);
        const lost = await peer.next();
        expect(lost).toEqual(
          { kind: 'ack', receiverId: request.receiverId, assignmentId: request.assignmentId, installs: 1 });
        first.p.kill('SIGKILL');
        expect(await first.exit).toEqual({ code: null, signal: 'SIGKILL' });
      } finally {
        await first.stop();
      }
      expect(await state()).toEqual({ phase: 'published', count: 1 });
      expect((await db.query(
        'SELECT acknowledged_at FROM executor_assignment_outbox WHERE assignment_id=$1',
        [request.assignmentId]))
        .rows[0]
        .acknowledged_at)
        .toBeNull();
      const before = await records();
      expect(before.filter(r => r.stage === 'entry').map(r => r.method))
        .toEqual(Array(3).fill(mode === 'prepare' ? 'prepare' : 'adopt'));
      for (const r of before.filter(r => r.stage === 'reply')) expect(r.receipt).toEqual(saved!.receipt);
      const second = child('coordinator', '');
      try {
        const message = await second.next();
        expect(message.publication).toEqual(saved!);
        const corrupt = structuredClone(saved!);
        if (corrupt.receipt.kind === 'adopted')
          corrupt.receipt.receipt.byteSize++;
        else
          corrupt.receipt.workspace.revision++;
        peer.p.send(corrupt);
        expect(await peer.next()).toEqual({ kind: 'conflict', installs: 1 });
        const wrong = structuredClone(saved!);
        wrong.assignment.receiverId = randomUUID();
        peer.p.send(wrong);
        expect(await peer.next()).toEqual({ kind: 'conflict', installs: 1 });
        function reverse(value: unknown): unknown {
          return value && typeof value === 'object' && !Array.isArray(value) ?
            Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverse(v)])) :
            value;
        }
        peer.p.send(reverse(message.publication) as object);
        const ack = await peer.next();
        expect(ack).toMatchObject({ kind: 'ack', installs: 1 });
        second.p.send(ack);
        expect(await second.next()).toEqual({ kind: 'done' });
        expect(await second.exit).toEqual({ code: 0, signal: null });
        expect(await records()).toEqual(before);
        expect(
          (await db.query(
            'SELECT acknowledged_at IS NOT NULL AS ok FROM executor_assignment_outbox WHERE assignment_id=$1',
            [request.assignmentId]))
            .rows[0]
            .ok)
          .toBe(true);
      } finally {
        await second.stop();
      }
    } finally {
      await peer.stop();
    }
  } finally {
    await isolated?.close();
  }
}, 90_000);
