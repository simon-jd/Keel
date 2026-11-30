import { open, readFile, rename, mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectRunner, type RunnerBinding, type RunnerArtifactRef } from '../runnerClient.js';
import { mintGrant } from '../grant.js';
import { formatGoTime } from '../runnerExecutor.js';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const deploy = '/home/postedism/Desktop/holdfast-data/runner-deploy';
const manifest = [
  ['slot-002', 'b11wsb0b78a1961ca0d20', 'b11late952041fdf415'],
  ['slot-003', 'b11ws074839ce9f33cdd6', 'b11stale4c57153dc71f'],
  ['slot-004', 'b11ws8bd37ebbe3fb76d7', 'b11late5eb8d04bf22e'],
] as const;
interface Row {
  slot_id: string;
  workspace_id: string;
  operation_id: string;
  tenant_id: string;
  run_id: string;
  epoch: number;
  active_operation: string;
  status: string;
  error: string;
  job_id: string;
  dispatch_started: number;
  docker_start_intent: number;
  cancel_requested: number;
  released: number;
  result: { never_started?: boolean; container_absent?: boolean };
  receipt: { sha256?: string }
}
interface Snapshot {
  journal: string;
  free: number;
  occupied: Record<string, string>;
  rows: Row[]
}
interface Saved {
  manifest: typeof manifest;
  before: Snapshot;
  after?: Snapshot;
  items: Record<string, {
    phase: string;
    receipt?: RunnerArtifactRef
  }
  >
}
async function observe(ids?: readonly [string, string, string]): Promise<Snapshot> {
  const args = ['-IB', join(root, 'bench/cross-plane-faults/free_slots.py'), '--stuck'];
  if (ids) args.push('--workspace-operation', ids[1], ids[2]);
  return JSON.parse((await exec('/usr/bin/python3', args)).stdout) as Snapshot;
}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
async function save(path: string, data: Saved): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.tmp', file = await open(temp, 'w', 0o600);
  try {
    await file.writeFile(JSON.stringify(data, null, 2) + '\n');
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temp, path);
  const dir = await open(dirname(path), 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  check(!args.length || args.length === 1 && args[0] === '--apply', 'usage: settleStuckSlots [--apply]');
  const current = await observe();
  if (!args.length) {
    console.log(JSON.stringify(current));
    return;
  }
  const path = join(root, 'docs/evidence/cross-plane-faults/slot-recovery.json');
  const cfg = JSON.parse(await readFile(join(deploy, 'var/local/runner.json'), 'utf8'));
  check(cfg.docker_host === 'unix:///run/user/1000/holdfast-runner-docker.sock', 'unexpected Docker host');
  let saved: Saved;
  try {
    saved = JSON.parse(await readFile(path, 'utf8')) as Saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    saved = { manifest, before: current, items: {} };
    for (const [slot, workspace] of manifest)
      check(current.occupied[slot] === workspace, 'manifest lease is missing before first recovery');
    await save(path, saved);
  }
  check(
    saved.before.journal === current.journal && JSON.stringify(saved.manifest) === JSON.stringify(manifest),
    'recovery journal changed');
  const key = await readFile(cfg.signing_key_file);
  const client = connectRunner(
    { socketPath: cfg.server.unix_socket, protoPath: join(root, 'runner/proto/runner/v1/runner.proto') });
  try {
    for (const ids of manifest) {
      const [slot, workspace, operation] = ids;
      const snapshot = await observe(ids), row = snapshot.rows.find(r => r.operation_id === operation);
      check(
        snapshot.journal === current.journal && row?.slot_id === slot && row.workspace_id === workspace,
        'operation identity changed');
      const first = saved.before.rows.find(r => r.operation_id === operation);
      check(
        first && first.tenant_id === row.tenant_id && first.run_id === row.run_id &&
        first.epoch === row.epoch && first.job_id === row.job_id && first.active_operation === operation &&
        first.status === 'unknown' && first.error === 'sandbox_job_not_found' &&
        first.cancel_requested === 1 && first.dispatch_started === 1 && first.docker_start_intent === 0,
        'unproven original dispatch gap');
      const wire = (permission: string): RunnerBinding => {
        const now = new Date(),
          binding =
            { tenantId: row.tenant_id, runId: row.run_id, workspaceId: workspace, epoch: row.epoch };
        return {
          ...binding,
          capabilityGrant: mintGrant(
            {
              ...binding,
              purpose: 'cleanup',
              cleanupId: operation,
              permissions: [permission],
              issuedAt: formatGoTime(now),
              expiresAt: formatGoTime(new Date(now.getTime() + 30_000))
            },
            key)
        };
      };
      const mark = async (phase: string, receipt?: RunnerArtifactRef) => {
        saved.items[operation] = { ...saved.items[operation], phase, ...(receipt ? { receipt } : {}) };
        await save(path, saved);
      };
      if (!row.released) {
        check(snapshot.occupied[slot] === workspace, 'unreleased manifest lease changed slot');
        if (row.status === 'unknown') {
          check(
            row.active_operation === operation && row.dispatch_started === 1 && !row.docker_start_intent &&
            row.cancel_requested === 1 && row.error === 'sandbox_job_not_found',
            'incident no longer qualifies');
          const found = await exec(
            'docker',
            ['--host', cfg.docker_host, 'ps', '-aq', '--no-trunc', '--filter', 'name=^/' + row.job_id + '$']);
          check(!found.stdout.trim(), 'matching container still exists');
        } else
          check(
            row.status === 'cancelled' && row.result.never_started === true &&
            row.result.container_absent === true,
            'inconsistent terminal state');
        await mark('inspecting');
        const op = await client.inspectOperation(wire('inspect'), operation);
        const facts = JSON.parse(Buffer.from(op.resultJson).toString('utf8'));
        check(
          op.operationId === operation && op.status === 'CANCELLED' && facts.never_started === true &&
          facts.container_absent === true && op.receipt.kind === 'operation_receipt' &&
          /^[a-f0-9]{64}$/.test(op.receipt.sha256),
          'missing durable dispatch proof');
        await mark('stopping', op.receipt);
        const stopped = await client.stopWorkspace(wire('cancel'));
        check(stopped.workspace.id === workspace && stopped.noActiveOperations, 'stop failed');
        await mark('sealing', op.receipt);
        const sealed = await client.sealSnapshot(wire('snapshot'));
        check(sealed.workspace.id === workspace && sealed.sha256.length === 64, 'snapshot missing');
        await mark('releasing', op.receipt);
        const released = await client.releaseWorkspace(wire('release'));
        check(released.workspaceId === workspace && released.released, 'release failed');
      }
      const final = await observe(ids), original = final.rows.find(r => r.operation_id === operation);
      check(
        original?.released && original.status === 'cancelled' && original.result.never_started === true &&
        original.result.container_absent === true &&
        saved.items[operation]?.receipt?.sha256 === original.receipt.sha256,
        'cannot verify recovered lease');
      await mark('released');
    }
    saved.after = await observe();
    check(saved.after.occupied['slot-001'] === saved.before.occupied['slot-001'], 'sentinel lease changed');
    await save(path, saved);
    console.log(JSON.stringify({ before: saved.before.free, after: saved.after.free }));
  } finally {
    key.fill(0);
    client.close();
  }
}
// Have a synchronous parent hold and freshly verify the real pool lock, including
// when invoked manually. The child performs only the predeclared manifest repair.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--apply') {
    const fd = process.env.HOLDFAST_POOL_FD;
    check(fd && /^\d+$/.test(fd), 'run --apply via runner/scripts/with-pool-lock.sh and node --import tsx');
    const descriptor = Number(fd);
    // execFile closes inherited descriptors by default. Explicitly delegate this
    // one open-file description to the verifying syscall in a synchronous child.
    const { spawnSync } = await import('node:child_process');
    const verify = spawnSync(
      '/usr/bin/python3',
      [
        '-IB', '-c',
        "import os,fcntl,sys; assert os.path.samestat(os.fstat(3),os.stat(sys.argv[1])); fcntl.flock(3,fcntl.LOCK_EX|fcntl.LOCK_NB)",
        join(deploy, 'pool.lock')
      ],
      { stdio: ['ignore', 'ignore', 'pipe', descriptor] });
    check(verify.status === 0, 'exclusive pool descriptor failed verification');
  }
  await main();
}
