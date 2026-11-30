import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { readJournalIdentity } from '../assignment.js';
import { mintGrant } from '../grant.js';
import { connectRunner, RunnerError } from '../runnerClient.js';
import { formatGoTime } from '../runnerExecutor.js';
import { binding, type Configuration } from './matrixCommon.js';

/** Private local operator only. The controller verifies the original journal,
 * lease and active operation before calling this inspection/cleanup entry. */
export async function repair(cfg: Configuration, mode: string, id?: string) {
  const c = cfg.cell, b = binding(c);
  const deployment = JSON.parse(await readFile(join(cfg.deploy, 'var/local/runner.json'), 'utf8'));
  if (
    await readJournalIdentity(deployment.journal_path) !== cfg.journal ||
    deployment.docker_host !== 'unix:///run/user/1000/holdfast-runner-docker.sock')
    throw Error('repair enrollment changed');
  const rpc = connectRunner({
    socketPath: deployment.server.unix_socket,
    protoPath: fileURLToPath(new URL('../../../../runner/proto/runner/v1/runner.proto', import.meta.url))
  });
  const signer = await readFile(deployment.signing_key_file);
  const wire = (permission: string) => {
    const now = new Date(), until = new Date(now.getTime() + 20000);
    return {
      ...b,
      capabilityGrant: mintGrant(
        {
          ...b,
          cleanupId: c.assignment,
          purpose: 'cleanup',
          permissions: [permission],
          issuedAt: formatGoTime(now),
          expiresAt: formatGoTime(until)
        },
        signer)
    };
  };
  try {
    if (mode === 'repair-observe') {
      if (!id || !['', '-a2', '-a3'].some(s => id === c.operation_id + s))
        throw Error('foreign active operation');
      let op = await rpc.inspectOperation(wire('inspect'), id);
      const end = Date.now() + 120_000;
      while (['PREPARED', 'RUNNING'].includes(op.status) && Date.now() < end) {
        await sleep(200);
        op = await rpc.inspectOperation(wire('inspect'), id);
      }
      if (op.status === 'UNKNOWN' && op.error === 'sandbox_job_not_found') {
        try {
          op = await rpc.cancelOperation(wire('cancel'), id);
        } catch (error) {
          if (!(error instanceof RunnerError) || error.reason !== 'reconciliation_required') throw error;
        }
      }
      return { id: op.operationId, status: op.status, error: op.error, receipt: op.receipt.sha256 };
    }
    if (mode !== 'repair-release') throw Error('unknown repair command');
    const stop = await rpc.stopWorkspace(wire('cancel'));
    if (stop.workspace.id !== b.workspaceId || !stop.noActiveOperations) throw Error('cannot prove quiescence');
    const seal = await rpc.sealSnapshot(wire('snapshot'));
    if (seal.workspace.id !== b.workspaceId || !/^[0-9a-f]{64}$/.test(seal.sha256))
      throw Error('cannot verify seal');
    const released = await rpc.releaseWorkspace(wire('release'));
    if (released.workspaceId !== b.workspaceId || !released.released) throw Error('cannot prove release');
    return released;
  } finally {
    rpc.close();
  }
}
