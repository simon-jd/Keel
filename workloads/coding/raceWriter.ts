import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { argsSha256, canonicalJson } from 'executor/canonicalJson';
import { connectRunner, RunnerError, type RunnerOperation } from 'executor/runnerClient';
import { hash } from 'runtime/actions';
import { runnerIntent, type RunnerJob } from '../common/race.js';
import { relativePath } from './evidence.js';

async function main() {
  let input = '';
  for await (const buffer of process.stdin) input += buffer.toString();
  const job = JSON.parse(input) as RunnerJob & {
    resource: string; inspectOnly?: boolean; originalEpoch?: number; legacyJobHash?: string;
  };
  const { binding, socketPath, sourceId, profileId, path, suffix, resource, inspectOnly } = job;
  // The standalone race.py entry point starts a fresh job in its caller's
  // epoch. A legacy recovery must first authenticate its historical read.
  let originalEpoch = job.originalEpoch ?? (job.legacyJobHash || inspectOnly ? undefined : binding.epoch);
  relativePath.parse(path);
  if (resource !== 'file://' + binding.workspaceId + '/' + path.split('/').map(encodeURIComponent).join('/') ||
      typeof suffix !== 'string' || !suffix) throw Error('race target mismatch');
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const identity = sha(JSON.stringify([binding.tenantId, binding.runId, resource, suffix]));
  const wire = connectRunner({ socketPath, protoPath: fileURLToPath(new URL('../../runner/proto/runner/v1/runner.proto', import.meta.url)) });
  try {
    async function perform(kind: 'read_file' | 'apply_patch', args: unknown) {
      const id = 'competitor-' + kind + '-' + identity;
      let op: RunnerOperation;
      try { op = await wire.inspectOperation(binding, id); }
      catch (e) {
        if (inspectOnly || originalEpoch === undefined || !(e instanceof RunnerError) || e.reason !== 'not_found') throw e;
        const workspace = await wire.prepareWorkspace(binding, sourceId, profileId);
        op = await wire.startOperation({ binding, operationId: id, expectedRevision: workspace.revision, toolKind: kind,
          canonicalArgsJson: Buffer.from(canonicalJson(args)), argsSha256: argsSha256(args),
          policyVersion: 'write-staleness-competitor', deadline: new Date(Date.now() + 20000) });
      }
      const deadline = Date.now() + 20000;
      while (['PREPARED', 'RUNNING'].includes(op.status) && Date.now() < deadline) {
        await sleep(20);
        op = await wire.inspectOperation(binding, id);
      }
      const req = op.request;
      if (op.operationId !== id || op.status !== 'SUCCEEDED' || op.receipt.kind !== 'operation_receipt' ||
          !req || req.toolKind !== kind || req.policyVersion !== 'write-staleness-competitor' ||
          req.workspaceId !== binding.workspaceId || req.tenantId !== binding.tenantId || req.runId !== binding.runId ||
          req.argsSha256 !== argsSha256(args) || !Buffer.from(req.canonicalArgsJson).equals(Buffer.from(canonicalJson(args))) ||
          req.epoch < (originalEpoch ?? 1) || req.epoch > binding.epoch)
        throw Error('competitor operation did not complete with the requested arguments');
      // Always download through the current grant. getArtifact verifies the
      // bytes against the immutable reference, including for a former owner.
      const receipt = JSON.parse(Buffer.from(await wire.getArtifact(binding, op.receipt)).toString('utf8'));
      const recorded = receipt.request;
      if (receipt.status !== 'succeeded' || receipt.after_revision !== op.afterRevision ||
          recorded.operation_id !== id || recorded.epoch !== req.epoch || recorded.workspace_id !== req.workspaceId ||
          recorded.tenant_id !== req.tenantId || recorded.run_id !== req.runId || recorded.kind !== kind ||
          recorded.policy_version !== req.policyVersion || recorded.args_hash !== req.argsSha256 ||
          canonicalJson(recorded.args) !== canonicalJson(args)) throw Error('competitor receipt mismatch');
      if (job.legacyJobHash && originalEpoch === undefined) {
        if (hash(runnerIntent(job, req.epoch)) !== job.legacyJobHash) throw Error('historical runner intent mismatch');
        originalEpoch = req.epoch;
      }
      return { op, result: receipt.result };
    }
    const { result: value } = await perform('read_file', { path });
    if (value.path !== path || typeof value.content !== 'string' || sha(value.content) !== value.sha256)
      throw Error('incomplete file observation');
    const content = value.content + suffix;
    const { op } = await perform('apply_patch', { files: [{ path, expected_sha256: value.sha256, content }] });
    process.stdout.write(JSON.stringify({ actor: 'competitor', resource, before: value.sha256, after: sha(content),
      operationId: op.operationId, revision: op.afterRevision, receiptSha256: op.receipt.sha256 }));
  } finally { wire.close(); }
}
main().catch(error => {
  process.stderr.write(error instanceof RunnerError ? error.reason : 'competing edit failed');
  process.exitCode = 1;
});

