import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import type { Operation, OperationRequest, WorkspaceBinding } from 'executor/types';
import { fileContent, finalOutcome, type FinalReadExecutor } from '../study/finalRead.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const binding: WorkspaceBinding = {
  tenantId: 'write-staleness', runId: '11111111-1111-4111-8111-111111111111', workspaceId: 'ws-1', epoch: 1,
};
const path = 'limiter.py';
const content = 'def admit(window):\n    return True\n';
const fileSha = createHash('sha256').update(content).digest('hex');
const afterHash = 'ab'.repeat(32);
const readResult = { path, sha256: fileSha, content, start_line: 1 };

function receiptBytes(operationId: string, result: unknown, operationIdInReceipt = operationId): Uint8Array {
  return Buffer.from(JSON.stringify({
    request: { operation_id: operationIdInReceipt },
    status: 'succeeded',
    after_revision: 7,
    after_hash: afterHash,
    result,
  }));
}

function succeeded(operationId: string, fields: { result?: unknown; receiptRef?: string }): Operation {
  const op: Operation = { operationId, status: 'SUCCEEDED', afterRevision: 7, afterSha256: afterHash };
  if (fields.result !== undefined) op.result = fields.result;
  if (fields.receiptRef !== undefined) op.receiptRef = fields.receiptRef;
  return op;
}

test('fileContent polls a running read and returns the receipt body', async () => {
  let operationId = '';
  let polls = 0;
  const waits: number[] = [];
  const artifactReads: string[] = [];
  let startedAt = 0;
  const executor: FinalReadExecutor = {
    async prepareWorkspace(got, sourceId, profileId) {
      expect(got).toEqual(binding);
      expect(sourceId).toBe('source-1');
      expect(profileId).toBe('profile-1');
      return { revision: 4 };
    },
    async startOperation(request: OperationRequest) {
      operationId = request.operationId;
      startedAt = request.deadlineMs;
      expect(request.toolKind).toBe('read_file');
      expect(request.args).toEqual({ path });
      expect(request.expectedRevision).toBe(4);
      expect(request.binding).toEqual(binding);
      return { operationId: request.operationId, status: 'RUNNING' };
    },
    async inspectOperation(_got, id) {
      expect(id).toBe(operationId);
      polls += 1;
      if (polls === 1) return { operationId: id, status: 'RUNNING' };
      return succeeded(id, { receiptRef: 'receipt-1' });
    },
    async readArtifact(_got, ref) {
      artifactReads.push(ref);
      return receiptBytes(operationId, readResult);
    },
  };
  const now = () => 5_000;
  const got = await fileContent(executor, binding, 'source-1', 'profile-1', path, {
    now,
    sleep: async (ms) => { waits.push(ms); },
  });
  expect(got).toBe(content);
  expect(waits).toEqual([100, 100]);
  expect(polls).toBe(2);
  expect(artifactReads).toEqual(['receipt-1']);
  expect(startedAt).toBe(5_000 + 60_000);
});

test('fileContent returns an inline succeeded result without reading the receipt', async () => {
  let artifacts = 0;
  let polls = 0;
  const executor: FinalReadExecutor = {
    async prepareWorkspace() { return { revision: 1 }; },
    async startOperation(request) {
      return succeeded(request.operationId, { result: readResult, receiptRef: 'do-not-read' });
    },
    async inspectOperation() { polls += 1; return null; },
    async readArtifact() { artifacts += 1; throw new Error('readArtifact'); },
  };
  await expect(fileContent(executor, binding, 'source-1', 'profile-1', path)).resolves.toBe(content);
  expect(artifacts).toBe(0);
  expect(polls).toBe(0);
});

test('fileContent keeps polling a prepared read', async () => {
  let polls = 0;
  const executor: FinalReadExecutor = {
    async prepareWorkspace() { return { revision: 2 }; },
    async startOperation(request) {
      return { operationId: request.operationId, status: 'PREPARED' };
    },
    async inspectOperation(_got, id) {
      polls += 1;
      return succeeded(id, { result: readResult });
    },
    async readArtifact() { throw new Error('readArtifact'); },
  };
  const waits: number[] = [];
  await expect(fileContent(executor, binding, 'source-1', 'profile-1', path, {
    sleep: async (ms) => { waits.push(ms); },
  })).resolves.toBe(content);
  expect(polls).toBe(1);
  expect(waits).toEqual([100]);
});

test('fileContent throws when the final read does not succeed', async () => {
  const executor: FinalReadExecutor = {
    async prepareWorkspace() { return { revision: 1 }; },
    async startOperation(request) {
      return { operationId: request.operationId, status: 'FAILED', result: readResult };
    },
    async inspectOperation() { return null; },
    async readArtifact() { throw new Error('readArtifact'); },
  };
  await expect(fileContent(executor, binding, 'source-1', 'profile-1', path)).rejects.toThrow('final read FAILED');
});

test('fileContent throws when a cancelled read finishes', async () => {
  const executor: FinalReadExecutor = {
    async prepareWorkspace() { return { revision: 1 }; },
    async startOperation(request) {
      return { operationId: request.operationId, status: 'CANCELLED', result: readResult };
    },
    async inspectOperation() { return null; },
    async readArtifact() { throw new Error('readArtifact'); },
  };
  await expect(fileContent(executor, binding, 'source-1', 'profile-1', path)).rejects.toThrow('final read CANCELLED');
});

test('fileContent throws when the content hash does not match', async () => {
  const executor: FinalReadExecutor = {
    async prepareWorkspace() { return { revision: 1 }; },
    async startOperation(request) {
      return succeeded(request.operationId, { result: { ...readResult, sha256: 'cd'.repeat(32) } });
    },
    async inspectOperation() { return null; },
    async readArtifact() { throw new Error('readArtifact'); },
  };
  await expect(fileContent(executor, binding, 'source-1', 'profile-1', path)).rejects.toThrow('incomplete re-read');
});

test('fileContent throws when the receipt names another path', async () => {
  const other = 'other.py';
  const executor: FinalReadExecutor = {
    async prepareWorkspace() { return { revision: 1 }; },
    async startOperation(request) {
      return succeeded(request.operationId, { result: { ...readResult, path: other } });
    },
    async inspectOperation() { return null; },
    async readArtifact() { throw new Error('readArtifact'); },
  };
  await expect(fileContent(executor, binding, 'source-1', 'profile-1', path)).rejects.toThrow('incomplete re-read');
});

test('fileContent throws when the receipt belongs to another operation', async () => {
  const executor: FinalReadExecutor = {
    async prepareWorkspace() { return { revision: 1 }; },
    async startOperation(request) {
      return succeeded(request.operationId, { receiptRef: 'receipt-1' });
    },
    async inspectOperation() { return null; },
    async readArtifact(_got, _ref) {
      return receiptBytes('started-later', readResult, 'other-operation');
    },
  };
  await expect(fileContent(executor, binding, 'source-1', 'profile-1', path)).rejects.toThrow('receipt does not match the recorded operation');
});

test('fileContent throws on an unknown operation', async () => {
  let polls = 0;
  const executor: FinalReadExecutor = {
    async prepareWorkspace() { return { revision: 1 }; },
    async startOperation(request) {
      return { operationId: request.operationId, status: 'RUNNING' };
    },
    async inspectOperation(_got, id) {
      polls += 1;
      return { operationId: id, status: 'UNKNOWN', result: readResult };
    },
    async readArtifact() { throw new Error('readArtifact'); },
  };
  await expect(fileContent(executor, binding, 'source-1', 'profile-1', path, {
    sleep: async () => undefined,
  })).rejects.toThrow('ACTION_UNKNOWN');
  expect(polls).toBe(1);
});

test('fileContent throws when the polled operation disappears', async () => {
  const executor: FinalReadExecutor = {
    async prepareWorkspace() { return { revision: 1 }; },
    async startOperation(request) {
      return { operationId: request.operationId, status: 'RUNNING' };
    },
    async inspectOperation() { return null; },
    async readArtifact() { throw new Error('readArtifact'); },
  };
  await expect(fileContent(executor, binding, 'source-1', 'profile-1', path, {
    sleep: async () => undefined,
  })).rejects.toThrow('ACTION_UNKNOWN');
});

test('fileContent throws when the poll deadline passes', async () => {
  let time = 10_000;
  let polls = 0;
  const waits: number[] = [];
  const executor: FinalReadExecutor = {
    async prepareWorkspace() { return { revision: 1 }; },
    async startOperation(request) {
      return { operationId: request.operationId, status: 'RUNNING' };
    },
    async inspectOperation(_got, id) {
      polls += 1;
      return { operationId: id, status: 'RUNNING' };
    },
    async readArtifact() { throw new Error('readArtifact'); },
  };
  await expect(fileContent(executor, binding, 'source-1', 'profile-1', path, {
    now: () => time,
    timeoutMs: 150,
    sleep: async (ms) => { waits.push(ms); time += ms; },
  })).rejects.toThrow('ACTION_UNKNOWN');
  expect(polls).toBeGreaterThan(0);
  expect(waits.length).toBeGreaterThan(0);
  expect(waits.length).toBeLessThan(5);
  expect(waits.every(ms => ms === 100)).toBe(true);
}, 2_000);

test('fileContent rejects a receipt that is not valid utf-8', async () => {
  // A non-fatal decoder turns the 0xff byte into U+FFFD and would return this text.
  const visible = 'hello\ufffd';
  const digest = createHash('sha256').update(visible).digest('hex');
  let operationId = '';
  const executor: FinalReadExecutor = {
    async prepareWorkspace() { return { revision: 1 }; },
    async startOperation(request) {
      operationId = request.operationId;
      return succeeded(operationId, { receiptRef: 'receipt-1' });
    },
    async inspectOperation() { return null; },
    async readArtifact() {
      const encoded = Buffer.from(JSON.stringify({
        request: { operation_id: operationId },
        status: 'succeeded',
        after_revision: 7,
        after_hash: afterHash,
        result: { path, sha256: digest, content: 'helloX' },
      }));
      const at = encoded.lastIndexOf(0x58);
      expect(at).toBeGreaterThan(0);
      encoded[at] = 0xff;
      const replaced = JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(encoded)) as { result: { content: string } };
      expect(replaced.result.content).toBe(visible);
      return encoded;
    },
  };
  await expect(fileContent(executor, binding, 'source-1', 'profile-1', path)).rejects.toThrow(/utf-8/);
});

test('finalOutcome marks a read error and leaves a clean or SIGTERM outcome unchanged', () => {
  const completed = { status: 'completed' as const, terminal: 'finish', cause: null, exit: 0 };
  expect(finalOutcome(completed, new Error('incomplete re-read'))).toEqual({
    status: 'error', terminal: 'finish', cause: 'FINAL_READ_FAILED', exit: 0,
  });
  const budget = { status: 'completed' as const, terminal: 'budget_model', cause: null, exit: 0 };
  expect(finalOutcome(budget, 'ACTION_UNKNOWN')).toEqual({
    status: 'error', terminal: 'budget_model', cause: 'FINAL_READ_FAILED', exit: 0,
  });
  expect(finalOutcome(completed, null)).toBe(completed);
  const sigterm = { status: 'error' as const, terminal: 'timeout', cause: 'trial host received SIGTERM', exit: 1 };
  expect(finalOutcome(sigterm, new Error('incomplete re-read'))).toBe(sigterm);
  expect(finalOutcome(sigterm, null)).toBe(sigterm);
});

test('finalOutcome keeps an existing error cause when the final read fails', () => {
  const mapped = { status: 'error' as const, terminal: 'error', cause: 'approval loop did not settle', exit: 1 };
  expect(finalOutcome(mapped, new Error('incomplete re-read'))).toBe(mapped);
});

test('the coding host logs a final read failure instead of dropping the file', () => {
  const source = readFileSync(join(root, 'workloads/coding/study/codingTrial.ts'), 'utf8');
  expect(source).toContain('finalOutcome(');
  expect(source).toContain('process.stderr.write');
  expect(source).not.toContain('catch { content = null; }');
  expect(source).not.toContain('catch { verification = \'unverified\'; }');
});
