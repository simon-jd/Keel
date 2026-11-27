import { createHash } from 'node:crypto';
import type { Executor, Operation, OperationRequest, OpStatus, ToolKind, WorkspaceBinding } from './types.js';

// Section 0.8: the same operation id and request runs once; a different request conflicts;
// expectedRevision must match; a workspace has one active operation. crashNextResponse()
// commits that operation and then throws, so a lost response is recovered with inspect.

/** Admission and execution failures. Admission failures are thrown and leave no new operation. */
export class ExecutorError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ExecutorError';
    this.code = code;
  }
}

export type FakeExecutorOptions = {
  /** Initial workspace files, copied into each prepareWorkspace. */
  files?: Readonly<Record<string, string>>;
  /** Replaces the built-in tools. Invoked once per admitted operation, not on replay. */
  execute?(req: OperationRequest, ctx: { readonly signal: AbortSignal }): Promise<unknown> | unknown;
};

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const TOOLS = new Set<ToolKind>(['list_files', 'read_file', 'search_code', 'apply_patch', 'run_command', 'get_diff', 'hash_files', 'verify']);

type Stored = {
  identity: string;
  operationId: string;
  status: OpStatus;
  afterRevision: number | undefined;
  beforeSha256: string | undefined;
  afterSha256: string | undefined;
  result: unknown;
  receiptRef: string | undefined;
  error: { code: string; message: string } | undefined;
  abort: AbortController;
  /** True while finish() is still running the body; that call frees the slot when it returns. */
  inFlight: boolean;
};

type Workspace = {
  binding: WorkspaceBinding;
  sourceId: string;
  profileId: string;
  revision: number;
  baselineSha256: string;
  released: boolean;
  activeOperationId: string | null;
  files: Map<string, Uint8Array>;
  baseline: Map<string, Uint8Array>;
  operations: Map<string, Stored>;
  artifacts: Map<string, Uint8Array>;
};

export class FakeExecutor implements Executor {
  private readonly workspaces = new Map<string, Workspace>();
  private readonly byId = new Map<string, { ws: Workspace; stored: Stored }>();
  private readonly initialFiles: Map<string, Uint8Array>;
  private crashNext = false;

  constructor(private readonly options: FakeExecutorOptions = {}) {
    this.initialFiles = filesFrom(options.files);
  }

  /** The next newly admitted operation is stored, then startOperation throws CRASH. */
  crashNextResponse(): void { this.crashNext = true; }

  async prepareWorkspace(b: WorkspaceBinding, sourceId: string, profileId: string): Promise<{ revision: number; baselineSha256: string }> {
    validateBinding(b);
    if (typeof sourceId !== 'string' || sourceId.length < 1 || sourceId.length > 256) throw new ExecutorError('INVALID', 'sourceId is invalid');
    if (typeof profileId !== 'string' || profileId.length < 1 || profileId.length > 256) throw new ExecutorError('INVALID', 'profileId is invalid');
    const existing = this.workspaces.get(b.workspaceId);
    if (existing) {
      assertOwns(existing, b);
      if (existing.binding.epoch !== b.epoch || existing.released) throw new ExecutorError('FENCED', 'workspace epoch is not current');
      if (existing.sourceId !== sourceId || existing.profileId !== profileId) throw new ExecutorError('CONFLICT', 'workspace was prepared with a different source or profile');
      return { revision: existing.revision, baselineSha256: existing.baselineSha256 };
    }
    const baseline = cloneFiles(this.initialFiles);
    const baselineSha256 = treeHash(baseline);
    this.workspaces.set(b.workspaceId, {
      binding: { tenantId: b.tenantId, runId: b.runId, workspaceId: b.workspaceId, epoch: b.epoch },
      sourceId, profileId, revision: 1, baselineSha256, released: false, activeOperationId: null,
      files: cloneFiles(baseline), baseline, operations: new Map(), artifacts: new Map(),
    });
    return { revision: 1, baselineSha256 };
  }

  async startOperation(r: OperationRequest): Promise<Operation> {
    const admitted = this.admit(r);
    if (admitted.replay) return admitted.operation;
    return this.finish(admitted.ws, admitted.stored, r);
  }

  async inspectOperation(b: WorkspaceBinding, operationId: string): Promise<Operation | null> {
    validateBinding(b);
    checkId(operationId, 'operationId');
    const ws = this.workspaces.get(b.workspaceId);
    if (!ws) return null;
    if (ws.binding.tenantId !== b.tenantId || ws.binding.runId !== b.runId) throw new ExecutorError('FORBIDDEN', 'workspace binding does not match');
    if (b.epoch < ws.binding.epoch) throw new ExecutorError('FENCED', 'epoch is older than the workspace');
    const stored = ws.operations.get(operationId);
    return stored ? view(stored) : null;
  }

  async cancelOperation(b: WorkspaceBinding, operationId: string): Promise<Operation> {
    const ws = this.workspaceFor(b);
    checkId(operationId, 'operationId');
    const stored = ws.operations.get(operationId);
    if (!stored) throw new ExecutorError('NOT_FOUND', 'operation not found');
    if (stored.status === 'RUNNING' || stored.status === 'PREPARED') {
      const hash = treeHash(ws.files);
      stored.status = 'CANCELLED';
      stored.error = { code: 'CANCELLED', message: 'operation cancelled' };
      stored.beforeSha256 = hash;
      stored.afterSha256 = hash;
      stored.afterRevision = ws.revision;
      putReceipt(ws, stored);
      stored.abort.abort();
      // A body still in finish keeps the slot until that call returns. A body that left by a
      // CRASH while RUNNING has nobody to free it, so cancel frees it here.
      if (!stored.inFlight) this.releaseSlot(ws, stored.operationId);
    }
    return view(stored);
  }

  async readArtifact(b: WorkspaceBinding, ref: string): Promise<Uint8Array> {
    validateBinding(b);
    if (typeof ref !== 'string' || ref.length < 1) throw new ExecutorError('INVALID', 'artifact ref is empty');
    const ws = this.workspaces.get(b.workspaceId);
    if (!ws || ws.binding.tenantId !== b.tenantId || ws.binding.runId !== b.runId) throw new ExecutorError('NOT_FOUND', 'artifact not found');
    if (b.epoch < ws.binding.epoch) throw new ExecutorError('FENCED', 'epoch is older than the workspace');
    const bytes = ws.artifacts.get(ref);
    if (!bytes) throw new ExecutorError('NOT_FOUND', 'artifact not found');
    return new Uint8Array(bytes);
  }

  async releaseWorkspace(b: WorkspaceBinding): Promise<void> {
    validateBinding(b);
    const ws = this.workspaces.get(b.workspaceId);
    if (!ws) throw new ExecutorError('NOT_FOUND', 'workspace not found');
    assertOwns(ws, b);
    if (b.epoch !== ws.binding.epoch) throw new ExecutorError('FENCED', 'epoch does not match the workspace');
    if (ws.released) return;
    if (ws.activeOperationId) throw new ExecutorError('ACTIVE_OPERATION', 'cannot release a workspace with an active operation');
    ws.released = true;
  }

  private admit(r: OperationRequest): { replay: true; operation: Operation } | { replay: false; ws: Workspace; stored: Stored } {
    validateRequest(r);
    const identity = requestIdentity(r);
    const existing = this.byId.get(r.operationId);
    if (existing) {
      if (existing.stored.identity !== identity) throw new ExecutorError('CONFLICT', 'operation id was already used with a different request');
      if (existing.ws.binding.epoch !== r.binding.epoch || existing.ws.released) throw new ExecutorError('FENCED', 'workspace epoch is not current');
      return { replay: true, operation: view(existing.stored) };
    }
    const ws = this.workspaceFor(r.binding);
    if (r.deadlineMs <= Date.now()) throw new ExecutorError('INVALID', 'deadline has passed');
    if (ws.activeOperationId) throw new ExecutorError('ACTIVE_OPERATION', 'workspace already has an active operation');
    if (r.expectedRevision !== ws.revision) throw new ExecutorError('REVISION_MISMATCH', `expected revision ${r.expectedRevision}, workspace is at ${ws.revision}`);
    const stored: Stored = {
      identity, operationId: r.operationId, status: 'RUNNING', abort: new AbortController(), inFlight: true,
      afterRevision: undefined, beforeSha256: undefined, afterSha256: undefined, result: undefined, receiptRef: undefined, error: undefined,
    };
    ws.operations.set(r.operationId, stored);
    this.byId.set(r.operationId, { ws, stored });
    ws.activeOperationId = r.operationId;
    return { replay: false, ws, stored };
  }

  private workspaceFor(b: WorkspaceBinding): Workspace {
    validateBinding(b);
    const ws = this.workspaces.get(b.workspaceId);
    if (!ws) throw new ExecutorError('NOT_FOUND', 'workspace not found');
    assertOwns(ws, b);
    if (b.epoch !== ws.binding.epoch || ws.released) throw new ExecutorError('FENCED', 'workspace epoch is not current');
    return ws;
  }

  private async finish(ws: Workspace, stored: Stored, r: OperationRequest): Promise<Operation> {
    try {
      return await this.settle(ws, stored, r);
    } finally {
      stored.inFlight = false;
    }
  }

  private async settle(ws: Workspace, stored: Stored, r: OperationRequest): Promise<Operation> {
    const beforeHash = treeHash(ws.files);
    try {
      const executed = await this.run(r, stored.abort.signal, ws);
      if (stored.status !== 'RUNNING') {
        this.releaseSlot(ws, stored.operationId);
        return view(stored);
      }
      this.publishSuccess(ws, stored, executed, beforeHash);
    } catch (e) {
      if (e instanceof ExecutorError && e.code === 'CRASH') {
        // Cancel already stored CANCELLED and left the slot held until this body left.
        if (stored.status !== 'RUNNING') this.releaseSlot(ws, stored.operationId);
        throw e;
      }
      if (stored.status !== 'RUNNING') {
        this.releaseSlot(ws, stored.operationId);
        return view(stored);
      }
      publishFailure(ws, stored, e, beforeHash);
      return view(stored);
    }
    if (this.crashNext) {
      this.crashNext = false;
      throw new ExecutorError('CRASH', 'simulated crash after the operation was stored');
    }
    return view(stored);
  }

  private async run(r: OperationRequest, signal: AbortSignal, ws: Workspace): Promise<{ result: unknown; files: Map<string, Uint8Array> }> {
    const execute = this.options.execute;
    if (execute) return { result: await execute(r, { signal }), files: ws.files };
    const draft = cloneFiles(ws.files);
    return { result: runTool(r.toolKind, r.args, draft, ws.baseline, ws.baselineSha256), files: draft };
  }

  private publishSuccess(ws: Workspace, stored: Stored, executed: { result: unknown; files: Map<string, Uint8Array> }, beforeHash: string): void {
    const result = executed.result === undefined ? undefined : structuredClone(executed.result);
    const afterHash = treeHash(executed.files);
    const changed = afterHash !== beforeHash;
    const afterRevision = changed ? ws.revision + 1 : ws.revision;
    // Receipt bytes are built before any commit. A throw here leaves the operation RUNNING
    // so finish records FAILED and frees the slot instead of reporting success.
    const bytes = receiptBytes({
      operationId: stored.operationId, status: 'SUCCEEDED', afterRevision,
      beforeSha256: beforeHash, afterSha256: afterHash, result, error: undefined,
    });
    const ref = sha256(bytes);
    if (changed) {
      ws.files = executed.files;
      ws.revision = afterRevision;
    }
    stored.status = 'SUCCEEDED';
    stored.beforeSha256 = beforeHash;
    stored.afterSha256 = afterHash;
    stored.afterRevision = afterRevision;
    stored.result = result;
    ws.artifacts.set(ref, bytes);
    stored.receiptRef = ref;
    this.releaseSlot(ws, stored.operationId);
  }

  private releaseSlot(ws: Workspace, operationId: string): void {
    if (ws.activeOperationId === operationId) ws.activeOperationId = null;
  }
}

function publishFailure(ws: Workspace, stored: Stored, e: unknown, beforeHash: string): void {
  stored.status = 'FAILED';
  stored.beforeSha256 = beforeHash;
  stored.afterSha256 = beforeHash;
  stored.afterRevision = ws.revision;
  stored.error = toError(e);
  try {
    putReceipt(ws, stored);
  } finally {
    if (ws.activeOperationId === stored.operationId) ws.activeOperationId = null;
  }
}

function view(stored: Stored): Operation {
  const op: Operation = { operationId: stored.operationId, status: stored.status };
  if (stored.afterRevision !== undefined) op.afterRevision = stored.afterRevision;
  if (stored.beforeSha256 !== undefined) op.beforeSha256 = stored.beforeSha256;
  if (stored.afterSha256 !== undefined) op.afterSha256 = stored.afterSha256;
  if (stored.result !== undefined) op.result = structuredClone(stored.result);
  if (stored.receiptRef !== undefined) op.receiptRef = stored.receiptRef;
  if (stored.error) op.error = { code: stored.error.code, message: stored.error.message };
  return op;
}

function putReceipt(ws: Workspace, stored: Stored): void {
  const bytes = receiptBytes(stored);
  const ref = sha256(bytes);
  ws.artifacts.set(ref, bytes);
  stored.receiptRef = ref;
}

function receiptBytes(fields: {
  operationId: string;
  status: OpStatus;
  afterRevision: number | undefined;
  beforeSha256: string | undefined;
  afterSha256: string | undefined;
  result: unknown;
  error: { code: string; message: string } | undefined;
}): Uint8Array {
  const payload = stableJson({
    operationId: fields.operationId,
    status: fields.status,
    afterRevision: fields.afterRevision ?? null,
    beforeSha256: fields.beforeSha256 ?? null,
    afterSha256: fields.afterSha256 ?? null,
    result: fields.result === undefined ? null : fields.result,
    error: fields.error ?? null,
  });
  return new TextEncoder().encode(payload);
}

function assertOwns(ws: Workspace, b: WorkspaceBinding): void {
  if (ws.binding.tenantId !== b.tenantId || ws.binding.runId !== b.runId) throw new ExecutorError('FORBIDDEN', 'workspace binding does not match');
}

function validateBinding(b: WorkspaceBinding): void {
  checkId(b.tenantId, 'tenantId');
  checkId(b.runId, 'runId');
  checkId(b.workspaceId, 'workspaceId');
  if (!Number.isInteger(b.epoch) || b.epoch < 1) throw new ExecutorError('INVALID', 'epoch must be a positive integer');
}

function validateRequest(r: OperationRequest): void {
  validateBinding(r.binding);
  checkId(r.operationId, 'operationId');
  if (!Number.isInteger(r.expectedRevision) || r.expectedRevision < 1) throw new ExecutorError('INVALID', 'expectedRevision must be a positive integer');
  if (!TOOLS.has(r.toolKind)) throw new ExecutorError('INVALID', 'unknown toolKind');
  if (!Number.isFinite(r.deadlineMs)) throw new ExecutorError('INVALID', 'deadlineMs must be finite');
  assertJson(r.args, 'args');
}

function checkId(value: string, field: string): void {
  if (typeof value !== 'string' || !ID.test(value)) throw new ExecutorError('INVALID', `${field} must match [A-Za-z0-9_-]{1,128}`);
}

function requestIdentity(r: OperationRequest): string {
  return stableJson({
    tenantId: r.binding.tenantId, runId: r.binding.runId, workspaceId: r.binding.workspaceId, epoch: r.binding.epoch,
    operationId: r.operationId, expectedRevision: r.expectedRevision, toolKind: r.toolKind, args: r.args, deadlineMs: r.deadlineMs,
  });
}

function filesFrom(record: Readonly<Record<string, string>> | undefined): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  if (!record) return files;
  const encoder = new TextEncoder();
  for (const path of Object.keys(record).sort()) {
    checkPath(path);
    const text = record[path];
    if (typeof text !== 'string') throw new ExecutorError('INVALID', `initial file ${path} must be a string`);
    files.set(path, encoder.encode(text));
  }
  return files;
}

function cloneFiles(files: Map<string, Uint8Array>): Map<string, Uint8Array> {
  const copy = new Map<string, Uint8Array>();
  for (const [path, bytes] of files) copy.set(path, new Uint8Array(bytes));
  return copy;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** sha256 over sorted path, NUL, bytes, NUL. An empty tree is the sha256 of no bytes. */
function treeHash(files: Map<string, Uint8Array>): string {
  const hash = createHash('sha256');
  for (const path of [...files.keys()].sort()) {
    hash.update(path);
    hash.update('\0');
    const body = files.get(path);
    if (!body) throw new ExecutorError('FAILED', `missing file bytes: ${path}`);
    hash.update(body);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function runTool(kind: ToolKind, args: unknown, files: Map<string, Uint8Array>, baseline: Map<string, Uint8Array>, baselineSha256: string): unknown {
  switch (kind) {
    case 'list_files': return listFiles(files, args);
    case 'read_file': return readFile(files, args);
    case 'search_code': return searchCode(files, args);
    case 'apply_patch': return applyPatch(files, args);
    case 'run_command': return runCommand(args);
    case 'get_diff': return getDiff(baseline, files);
    case 'hash_files': return hashFiles(files, args);
    case 'verify': return verifyTree(files, args, baselineSha256);
    default: throw new ExecutorError('INVALID', 'unknown toolKind');
  }
}

function listFiles(files: Map<string, Uint8Array>, args: unknown): { files: string[] } {
  const rec = asRecord(args, 'list_files args');
  const dir = rec.dir;
  if (dir !== undefined && typeof dir !== 'string') throw new ExecutorError('INVALID', 'list_files dir must be a string');
  if (typeof dir === 'string' && dir.length > 0) checkPath(dir);
  const prefix = typeof dir === 'string' && dir.length > 0 ? `${dir}/` : '';
  const names = [...files.keys()].filter((path) => prefix === '' || path === dir || path.startsWith(prefix)).sort();
  return { files: names };
}

function readFile(files: Map<string, Uint8Array>, args: unknown): { path: string; text: string } {
  const rec = asRecord(args, 'read_file args');
  if (typeof rec.path !== 'string') throw new ExecutorError('INVALID', 'read_file path must be a string');
  checkPath(rec.path);
  const bytes = files.get(rec.path);
  if (!bytes) throw new ExecutorError('NOT_FOUND', `no such file: ${rec.path}`);
  try {
    return { path: rec.path, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    throw new ExecutorError('INVALID', `file is not utf-8: ${rec.path}`);
  }
}

function searchCode(files: Map<string, Uint8Array>, args: unknown): { matches: { path: string; line: number; text: string }[] } {
  const rec = asRecord(args, 'search_code args');
  if (typeof rec.query !== 'string' || rec.query.length === 0) throw new ExecutorError('INVALID', 'search_code query must be a non-empty string');
  const query = rec.query;
  const matches: { path: string; line: number; text: string }[] = [];
  for (const path of [...files.keys()].sort()) {
    const bytes = files.get(path);
    if (!bytes) continue;
    const lines = new TextDecoder('utf-8', { fatal: false }).decode(bytes).split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const text = lines[i];
      if (text !== undefined && text.includes(query)) matches.push({ path, line: i + 1, text });
    }
  }
  return { matches };
}

function applyPatch(files: Map<string, Uint8Array>, args: unknown): { wrote: string[]; deleted: string[] } {
  const rec = asRecord(args, 'apply_patch args');
  const wrote: string[] = [];
  const deleted: string[] = [];
  if (rec.files !== undefined) {
    const entries = asRecord(rec.files, 'apply_patch files');
    for (const path of Object.keys(entries).sort()) {
      checkPath(path);
      const text = entries[path];
      if (typeof text !== 'string') throw new ExecutorError('INVALID', `apply_patch file ${path} must be a string`);
      files.set(path, new TextEncoder().encode(text));
      wrote.push(path);
    }
  }
  if (rec.deletes !== undefined) {
    if (!Array.isArray(rec.deletes)) throw new ExecutorError('INVALID', 'apply_patch deletes must be a string array');
    for (const path of rec.deletes) {
      if (typeof path !== 'string') throw new ExecutorError('INVALID', 'apply_patch deletes must be a string array');
      checkPath(path);
      files.delete(path);
      deleted.push(path);
    }
  }
  if (wrote.length === 0 && deleted.length === 0) throw new ExecutorError('INVALID', 'apply_patch changes nothing');
  return { wrote, deleted };
}

function runCommand(args: unknown): never {
  const rec = asRecord(args, 'run_command args');
  if (!Array.isArray(rec.argv) || rec.argv.some((part) => typeof part !== 'string')) throw new ExecutorError('INVALID', 'run_command argv must be a string array');
  throw new ExecutorError('NOT_SUPPORTED', 'FakeExecutor does not spawn processes');
}

function getDiff(baseline: Map<string, Uint8Array>, current: Map<string, Uint8Array>): { diff: string } {
  const paths = new Set([...baseline.keys(), ...current.keys()]);
  const lines: string[] = [];
  for (const path of [...paths].sort()) {
    const before = baseline.get(path);
    const after = current.get(path);
    if (before && after && bytesEqual(before, after)) continue;
    if (before === undefined && after) lines.push(`added ${path}`);
    else if (before && after === undefined) lines.push(`removed ${path}`);
    else lines.push(`modified ${path}`);
  }
  return { diff: lines.join('\n') };
}

function hashFiles(files: Map<string, Uint8Array>, args: unknown): { files: { path: string; sha256: string }[] } {
  const rec = asRecord(args, 'hash_files args');
  let paths: string[];
  if (rec.paths === undefined) paths = [...files.keys()].sort();
  else if (!Array.isArray(rec.paths)) throw new ExecutorError('INVALID', 'hash_files paths must be a string array');
  else {
    paths = [];
    for (const path of rec.paths) {
      if (typeof path !== 'string') throw new ExecutorError('INVALID', 'hash_files paths must be a string array');
      checkPath(path);
      paths.push(path);
    }
  }
  return {
    files: paths.map((path) => {
      const body = files.get(path);
      if (!body) throw new ExecutorError('NOT_FOUND', `no such file: ${path}`);
      return { path, sha256: sha256(body) };
    }),
  };
}

function verifyTree(files: Map<string, Uint8Array>, args: unknown, baselineSha256: string): { ok: true; sha256: string } {
  const rec = asRecord(args, 'verify args');
  const expected = rec.expectedSha256 === undefined ? baselineSha256 : rec.expectedSha256;
  if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) throw new ExecutorError('INVALID', 'verify expectedSha256 must be 64 hex characters');
  const digest = treeHash(files);
  if (digest !== expected) throw new ExecutorError('VERIFY_FAILED', `tree hash ${digest} does not match`);
  return { ok: true, sha256: digest };
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ExecutorError('INVALID', `${what} must be an object`);
  return value as Record<string, unknown>;
}

function checkPath(path: string): void {
  if (path.length === 0 || path.length > 4096 || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    throw new ExecutorError('INVALID', `path is outside the workspace: ${path}`);
  }
  for (const segment of path.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') throw new ExecutorError('INVALID', `path is outside the workspace: ${path}`);
  }
}

function assertJson(value: unknown, path: string): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ExecutorError('INVALID', `${path} is not JSON`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertJson(item, `${path}[${i}]`));
    return;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (child !== undefined) assertJson(child, `${path}.${key}`);
    }
    return;
  }
  throw new ExecutorError('INVALID', `${path} is not JSON`);
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (value !== null && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) {
      const child = src[key];
      if (child !== undefined) out[key] = normalize(child);
    }
    return out;
  }
  return value;
}

function stableJson(value: unknown): string {
  try {
    const encoded = JSON.stringify(normalize(value));
    if (typeof encoded !== 'string') throw new ExecutorError('INVALID', 'request is not JSON');
    return encoded;
  } catch (e) {
    if (e instanceof ExecutorError) throw e;
    throw new ExecutorError('INVALID', 'request is not JSON');
  }
}

function toError(e: unknown): { code: string; message: string } {
  if (e instanceof ExecutorError) return { code: e.code, message: e.message };
  if (e instanceof Error) return { code: 'FAILED', message: e.message };
  return { code: 'FAILED', message: 'execution failed' };
}
