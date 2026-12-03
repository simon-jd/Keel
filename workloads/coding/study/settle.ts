// Settle one study workspace over the runner socket. The parent is the study
// driver or `study_runner.py recover`; this process stays in that process group.
// Grants are minted from runner.json and are never printed.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mintGrant } from 'executor/grant';
import { connectRunner, RunnerError, type RunnerBinding } from 'executor/runnerClient';
import { formatGoTime } from 'executor/runnerExecutor';

interface SettleRequest {
  action: 'inspect' | 'stop' | 'release';
  workspace_id: string;
  tenant_id: string;
  run_id: string;
  epoch: number;
  operation_ids: readonly string[];
}

const STATUS: Record<string, string> = {
  PREPARED: 'prepared',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  UNKNOWN: 'unknown',
};

function usage(): never {
  process.stderr.write('usage: settle.ts <socket> <runner.json>\n');
  process.exit(2);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function wire(req: SettleRequest, permission: string, key: Uint8Array, cleanupId: string): RunnerBinding {
  const now = new Date();
  const binding = {
    tenantId: req.tenant_id,
    runId: req.run_id,
    workspaceId: req.workspace_id,
    epoch: req.epoch,
  };
  return {
    ...binding,
    capabilityGrant: mintGrant({
      ...binding,
      purpose: 'cleanup',
      cleanupId,
      permissions: [permission],
      issuedAt: formatGoTime(now),
      expiresAt: formatGoTime(new Date(now.getTime() + 30_000)),
    }, key),
  };
}

function redact(error: unknown): string {
  const message = error instanceof RunnerError
    ? error.reason
    : error instanceof Error ? error.message : 'settle failed';
  return message.replace(/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted]');
}

async function main(): Promise<void> {
  const socket = process.argv[2];
  const runnerJson = process.argv[3];
  if (!socket || !runnerJson || process.argv.length !== 4) usage();
  const req = JSON.parse(await readStdin()) as SettleRequest;
  if (req.action !== 'inspect' && req.action !== 'stop' && req.action !== 'release') {
    process.stderr.write('unknown action\n');
    process.exit(2);
  }
  const cfg = JSON.parse(await readFile(runnerJson, 'utf8')) as { signing_key_file: string };
  const rawKey = await readFile(cfg.signing_key_file);
  const key = new Uint8Array(rawKey);
  rawKey.fill(0);
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const client = connectRunner({
    socketPath: socket,
    protoPath: join(root, 'runner/proto/runner/v1/runner.proto'),
  });
  const cleanupId = req.operation_ids[0] ?? req.workspace_id;
  try {
    if (req.action === 'inspect') {
      const operations: { operation_id: string; status: string; error: string }[] = [];
      for (const id of req.operation_ids) {
        const op = await client.inspectOperation(wire(req, 'inspect', key, id), id);
        operations.push({
          operation_id: op.operationId,
          status: STATUS[op.status] ?? op.status.toLowerCase(),
          error: op.error,
        });
      }
      process.stdout.write(JSON.stringify({ operations }) + '\n');
      return;
    }
    if (req.action === 'stop') {
      const stopped = await client.stopWorkspace(wire(req, 'cancel', key, cleanupId));
      process.stdout.write(JSON.stringify({
        workspace_id: stopped.workspace.id,
        no_active_operations: stopped.noActiveOperations,
      }) + '\n');
      return;
    }
    const released = await client.releaseWorkspace(wire(req, 'release', key, cleanupId));
    process.stdout.write(JSON.stringify({
      workspace_id: released.workspaceId,
      released: released.released,
    }) + '\n');
  } finally {
    key.fill(0);
    client.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(redact(error) + '\n');
  process.exitCode = 1;
});
