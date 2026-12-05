import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Operation, OperationRequest, WorkspaceBinding } from 'executor/types';
import { z } from 'zod';
import { digest, relativePath } from '../evidence.js';

const readResult = z.object({ path: relativePath, sha256: digest, content: z.string() });
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

export interface FinalReadExecutor {
  prepareWorkspace(binding: WorkspaceBinding, sourceId: string, profileId: string): Promise<{ revision: number }>;
  startOperation(request: OperationRequest): Promise<Operation>;
  inspectOperation(binding: WorkspaceBinding, operationId: string): Promise<Operation | null>;
  readArtifact(binding: WorkspaceBinding, ref: string): Promise<Uint8Array>;
}

export interface FinalReadOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

export interface MappedOutcome {
  status: 'completed' | 'error';
  terminal: string;
  cause: string | null;
  exit: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

// Same receipt checks as tools.ts receiptResult. A bad UTF-8 download is fatal.
async function receiptResult(executor: FinalReadExecutor, binding: WorkspaceBinding, op: Operation): Promise<unknown> {
  if (!op.receiptRef) throw new Error('missing operation receipt');
  const bytes = await executor.readArtifact(binding, op.receiptRef);
  const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const body = record(parsed);
  const request = record(body?.request);
  const operationId = request?.operation_id ?? body?.operationId;
  const rawStatus = body?.status;
  const status = typeof rawStatus === 'string' ? rawStatus.toUpperCase() : undefined;
  const afterRevision = body?.after_revision ?? body?.afterRevision ?? undefined;
  const afterHash = body?.after_hash ?? body?.afterSha256 ?? undefined;
  if (operationId !== op.operationId || status !== op.status
    || afterRevision !== op.afterRevision || afterHash !== op.afterSha256) {
    throw new Error('receipt does not match the recorded operation');
  }
  return body?.result ?? null;
}

export async function fileContent(
  executor: FinalReadExecutor,
  binding: WorkspaceBinding,
  sourceId: string,
  profileId: string,
  path: string,
  options: FinalReadOptions = {},
): Promise<string> {
  const now = options.now ?? Date.now;
  const pause = options.sleep ?? ((ms: number) => delay(ms));
  const deadlineMs = now() + (options.timeoutMs ?? 60_000);
  const id = randomUUID();
  const prepared = await executor.prepareWorkspace(binding, sourceId, profileId);
  let op = await executor.startOperation({
    binding, operationId: id, expectedRevision: prepared.revision,
    toolKind: 'read_file', args: { path }, deadlineMs,
  });
  // PREPARED and RUNNING are not the file. Poll until the operation is terminal,
  // on the same 100 ms / 60 s rule as tools.ts operation().
  while (!TERMINAL.has(op.status)) {
    if (op.operationId !== id) throw new Error('runner operation identity changed');
    if (op.status === 'UNKNOWN' || now() >= deadlineMs) throw new Error('ACTION_UNKNOWN');
    await pause(100);
    const observed = await executor.inspectOperation(binding, id);
    if (!observed) throw new Error('ACTION_UNKNOWN');
    op = observed;
  }
  if (op.operationId !== id) throw new Error('runner operation identity changed');
  if (op.status !== 'SUCCEEDED') throw new Error('final read ' + op.status);
  const result = op.result !== undefined ? op.result : await receiptResult(executor, binding, op);
  const row = readResult.parse(result);
  if (row.path !== path || createHash('sha256').update(row.content).digest('hex') !== row.sha256) {
    throw new Error('incomplete re-read');
  }
  return row.content;
}

// A final read that throws must not be scored as a completed file without the suffix.
// An outcome that is already an error keeps its cause; only a completed row is rewritten.
export function finalOutcome(mapped: MappedOutcome, readError: unknown): MappedOutcome {
  if (mapped.status !== 'completed' || readError == null) return mapped;
  return { status: 'error', terminal: mapped.terminal, cause: 'FINAL_READ_FAILED', exit: mapped.exit };
}
