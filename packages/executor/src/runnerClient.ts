import { createHash } from 'node:crypto';
import { activeTraceparent } from 'tracing/span';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import type { OpStatus, ToolKind } from './types.js';

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_RPC_MS = 30_000;
const MAX_DEADLINE_MS = 10 * 60 * 1000;
const MAX_MESSAGE = 8 * 1024 * 1024;
const MAX_ARGS = 256 * 1024;
const MAX_GRANT = 8192;
// runnerclient.Client.GetArtifact rejects refs above 64<<20 before the RPC.
const MAX_ARTIFACT = 64 * 1024 * 1024;

const TOOL_TO_PROTO: Record<ToolKind, string> = {
  list_files: 'TOOL_KIND_LIST_FILES',
  read_file: 'TOOL_KIND_READ_FILE',
  search_code: 'TOOL_KIND_SEARCH_CODE',
  apply_patch: 'TOOL_KIND_APPLY_PATCH',
  run_command: 'TOOL_KIND_RUN_COMMAND',
  get_diff: 'TOOL_KIND_GET_DIFF',
  hash_files: 'TOOL_KIND_HASH_FILES',
  verify: 'TOOL_KIND_VERIFY',
};

const STATUS_NAME: Record<string, OpStatus> = {
  OPERATION_STATUS_PREPARED: 'PREPARED',
  OPERATION_STATUS_RUNNING: 'RUNNING',
  OPERATION_STATUS_SUCCEEDED: 'SUCCEEDED',
  OPERATION_STATUS_FAILED: 'FAILED',
  OPERATION_STATUS_CANCELLED: 'CANCELLED',
  OPERATION_STATUS_UNKNOWN: 'UNKNOWN',
  '1': 'PREPARED',
  '2': 'RUNNING',
  '3': 'SUCCEEDED',
  '4': 'FAILED',
  '5': 'CANCELLED',
  '6': 'UNKNOWN',
};

export class RunnerError extends Error {
  readonly reason: string;
  readonly domain: string;
  readonly grpcCode: number;
  constructor(reason: string, message: string, grpcCode = 0, domain = 'holdfast.runner') {
    super(message);
    this.name = 'RunnerError';
    this.reason = reason;
    this.domain = domain;
    this.grpcCode = grpcCode;
  }
}

export interface RunnerBinding {
  tenantId: string;
  runId: string;
  workspaceId: string;
  epoch: number;
  capabilityGrant: string;
}

export interface RunnerArtifactRef {
  tenantId: string;
  runId: string;
  kind: string;
  objectKey: string;
  sha256: string;
  byteSize: number;
}

export interface RunnerWorkspace {
  tenantId: string;
  runId: string;
  id: string;
  sourceId: string;
  profileId: string;
  epoch: number;
  revision: number;
  activeOperationId: string;
  adopting: boolean;
  released: boolean;
  baselineSha256: string;
  stopped: boolean;
}

export interface RunnerOperation {
  request?: {tenantId:string;runId:string;workspaceId:string;epoch:number;expectedRevision:number;toolKind:string;
    argsSha256:string;canonicalArgsJson:Uint8Array;policyVersion:string;deadlineMs:number};
  operationId: string;
  status: OpStatus;
  jobId: string;
  beforeSha256: string;
  expectedAfterSha256: string;
  afterSha256: string;
  afterRevision: number;
  resultJson: Uint8Array;
  resultTruncated: boolean;
  error: string;
  cancelRequested: boolean;
  receipt: RunnerArtifactRef;
}

export interface RunnerStopReceipt {
  workspace: RunnerWorkspace;
  noActiveOperations: boolean;
  receipt: RunnerArtifactRef;
}

export interface RunnerSnapshot {
  workspace: RunnerWorkspace;
  sha256: string;
  artifact: RunnerArtifactRef;
}

export interface RunnerRelease {
  workspaceId: string;
  released: boolean;
}

export interface RunnerStartRequest {
  binding: RunnerBinding;
  operationId: string;
  expectedRevision: number;
  toolKind: ToolKind;
  canonicalArgsJson: Uint8Array;
  argsSha256: string;
  policyVersion: string;
  deadline: Date;
}

export interface RunnerClient {
  prepareWorkspace(binding: RunnerBinding, sourceId: string, profileId: string): Promise<RunnerWorkspace>;
  adoptWorkspace(binding: RunnerBinding): Promise<RunnerStopReceipt>;
  startOperation(request: RunnerStartRequest): Promise<RunnerOperation>;
  inspectOperation(binding: RunnerBinding, operationId: string): Promise<RunnerOperation>;
  cancelOperation(binding: RunnerBinding, operationId: string): Promise<RunnerOperation>;
  stopWorkspace(binding: RunnerBinding): Promise<RunnerStopReceipt>;
  sealSnapshot(binding: RunnerBinding): Promise<RunnerSnapshot>;
  releaseWorkspace(binding: RunnerBinding): Promise<RunnerRelease>;
  getArtifact(binding: RunnerBinding, ref: RunnerArtifactRef): Promise<Uint8Array>;
  close(): void;
}

type UnaryCallback = (err: grpc.ServiceError | null, res?: unknown) => void;
type UnaryCall = (this: RawClient, req: unknown, options: { deadline: Date }, cb: UnaryCallback) => void;
type UnaryTracedCall = (this: RawClient, req: unknown, metadata: grpc.Metadata, options: { deadline: Date }, cb: UnaryCallback) => void;
type Unary = UnaryCall & UnaryTracedCall;

interface ChunkStream {
  on(event: 'data', cb: (chunk: { data?: Uint8Array }) => void): void;
  on(event: 'error', cb: (err: grpc.ServiceError) => void): void;
  on(event: 'end', cb: () => void): void;
  cancel(): void;
}

interface RawClient {
  prepareWorkspace: Unary;
  adoptWorkspace: Unary;
  startOperation: Unary;
  inspectOperation: Unary;
  cancelOperation: Unary;
  stopWorkspace: Unary;
  sealSnapshot: Unary;
  releaseWorkspace: Unary;
  getArtifact(req: unknown, options: { deadline: Date }): ChunkStream;
  close(): void;
}

class ProtoReader {
  private p = 0;
  constructor(private readonly b: Buffer) {}
  get done(): boolean { return this.p >= this.b.length; }
  varint(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (this.p >= this.b.length) throw new Error('truncated protobuf');
      const byte = this.b[this.p]!;
      this.p += 1;
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
      if (shift > 28) throw new Error('varint too long');
    }
  }
  bytes(n: number): Buffer {
    if (n < 0 || this.p + n > this.b.length) throw new Error('truncated protobuf');
    const out = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return out;
  }
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.bytes(8);
    else if (wire === 2) this.bytes(this.varint());
    else if (wire === 5) this.bytes(4);
    else throw new Error('unsupported protobuf wire type');
  }
}

interface ErrorInfo { reason: string; domain: string }

function parseErrorInfo(buf: Buffer): ErrorInfo {
  const r = new ProtoReader(buf);
  let reason = '';
  let domain = '';
  while (!r.done) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) reason = r.bytes(r.varint()).toString('utf8');
    else if (field === 2 && wire === 2) domain = r.bytes(r.varint()).toString('utf8');
    else r.skip(wire);
  }
  return { reason, domain };
}

function parseAny(buf: Buffer): ErrorInfo | undefined {
  const r = new ProtoReader(buf);
  let typeUrl = '';
  let value: Buffer | undefined;
  while (!r.done) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) typeUrl = r.bytes(r.varint()).toString('utf8');
    else if (field === 2 && wire === 2) value = r.bytes(r.varint());
    else r.skip(wire);
  }
  if (!value || !typeUrl.endsWith('google.rpc.ErrorInfo')) return undefined;
  return parseErrorInfo(value);
}

function parseStatusDetails(buf: Buffer): ErrorInfo[] {
  const r = new ProtoReader(buf);
  const infos: ErrorInfo[] = [];
  while (!r.done) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 3 && wire === 2) {
      const info = parseAny(r.bytes(r.varint()));
      if (info) infos.push(info);
    } else r.skip(wire);
  }
  return infos;
}

function errorInfos(err: grpc.ServiceError): ErrorInfo[] {
  const values = err.metadata?.get('grpc-status-details-bin') ?? [];
  const infos: ErrorInfo[] = [];
  for (const value of values) {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value, 'base64');
    infos.push(...parseStatusDetails(buf));
  }
  return infos;
}

function statusMessage(err: grpc.ServiceError): string {
  return typeof err.details === 'string' && err.details.length > 0 ? err.details : err.message;
}

// Same mapping as runnerclient.fromRPC: a holdfast.runner ErrorInfo wins;
// a detail from any other domain is not a runner error.
function decodeError(err: grpc.ServiceError): Error {
  for (const info of errorInfos(err)) {
    if (info.domain === 'holdfast.runner') return new RunnerError(info.reason, statusMessage(err), err.code, info.domain);
  }
  const message = statusMessage(err);
  switch (err.code) {
    case grpc.status.CANCELLED:
      return new RunnerError('cancelled', message, err.code);
    case grpc.status.DEADLINE_EXCEEDED:
      return new RunnerError('deadline_exceeded', message, err.code);
    case grpc.status.UNAVAILABLE:
      return new RunnerError('runner_unavailable', message, err.code);
    case grpc.status.RESOURCE_EXHAUSTED:
      return new RunnerError('capacity_exhausted', message, err.code);
    case grpc.status.INVALID_ARGUMENT:
      return new RunnerError('invalid_argument', message, err.code);
    default:
      return err;
  }
}

function requireId(value: string, field: string): void {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new RunnerError('invalid_argument', `${field} must match [A-Za-z0-9_-]{1,128}`);
  }
}

function requireBinding(b: RunnerBinding): void {
  requireId(b.tenantId, 'tenantId');
  requireId(b.runId, 'runId');
  requireId(b.workspaceId, 'workspaceId');
  if (!Number.isSafeInteger(b.epoch) || b.epoch < 1) throw new RunnerError('invalid_argument', 'epoch must be a positive integer');
  if (typeof b.capabilityGrant !== 'string' || b.capabilityGrant.length > MAX_GRANT) {
    throw new RunnerError('invalid_argument', 'capability grant is invalid');
  }
}

function bindingMsg(b: RunnerBinding): unknown {
  return {
    tenantId: { value: b.tenantId },
    runId: { value: b.runId },
    workspaceId: { value: b.workspaceId },
    epoch: b.epoch,
    capabilityGrant: b.capabilityGrant,
  };
}

function idMsg(value: string): unknown {
  return { value };
}

function asRecord(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new RunnerError('invalid_argument', `${what} is not an object`);
  return v as Record<string, unknown>;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asInt(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v)) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function asBytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return new Uint8Array(v);
  if (typeof v === 'string' && v.length > 0) return Buffer.from(v, 'base64');
  return new Uint8Array();
}

function idValue(v: unknown): string {
  if (typeof v !== 'object' || v === null) return '';
  const value = (v as { value?: unknown }).value;
  return typeof value === 'string' ? value : '';
}

function mapArtifact(v: unknown): RunnerArtifactRef {
  const rec = typeof v === 'object' && v !== null ? v as Record<string, unknown> : {};
  return {
    tenantId: idValue(rec['tenantId']),
    runId: idValue(rec['runId']),
    kind: str(rec['kind']),
    objectKey: str(rec['objectKey']),
    sha256: str(rec['sha256']),
    byteSize: asInt(rec['byteSize']),
  };
}

function mapWorkspace(v: unknown): RunnerWorkspace {
  const rec = asRecord(v, 'workspace');
  return {
    tenantId: idValue(rec['tenantId']),
    runId: idValue(rec['runId']),
    id: idValue(rec['id']),
    sourceId: str(rec['sourceId']),
    profileId: str(rec['profileId']),
    epoch: asInt(rec['epoch']),
    revision: asInt(rec['revision']),
    activeOperationId: idValue(rec['activeOperationId']),
    adopting: rec['adopting'] === true,
    released: rec['released'] === true,
    baselineSha256: str(rec['baselineSha256']),
    stopped: rec['stopped'] === true,
  };
}

function mapOperation(v: unknown): RunnerOperation {
  const rec = asRecord(v, 'operation');
  const request = asRecord(rec['request'] ?? {}, 'operation.request');
  const binding = asRecord(request.binding ?? {}, 'operation.request.binding');
  const deadline = asRecord(request.deadline ?? {}, 'operation.request.deadline');
  const original = {tenantId:idValue(binding.tenantId),runId:idValue(binding.runId),workspaceId:idValue(binding.workspaceId),
    epoch:asInt(binding.epoch),expectedRevision:asInt(request.expectedRevision),toolKind:Object.keys(TOOL_TO_PROTO)
      .find(kind=>TOOL_TO_PROTO[kind as ToolKind]===request.toolKind) ?? '',argsSha256:str(request.argsSha256),
    canonicalArgsJson:asBytes(request.canonicalArgsJson),policyVersion:str(request.policyVersion),
    deadlineMs:asInt(deadline.seconds)*1000+asInt(deadline.nanos)/1e6};
  return {
    ...(original.tenantId ? {request:original} : {}),
    operationId: idValue(request['operationId']),
    status: STATUS_NAME[String(rec['status'] ?? '')] ?? 'UNKNOWN',
    jobId: str(rec['jobId']),
    beforeSha256: str(rec['beforeSha256']),
    expectedAfterSha256: str(rec['expectedAfterSha256']),
    afterSha256: str(rec['afterSha256']),
    afterRevision: asInt(rec['afterRevision']),
    resultJson: asBytes(rec['resultJson']),
    resultTruncated: rec['resultTruncated'] === true,
    error: str(rec['error']),
    cancelRequested: rec['cancelRequested'] === true,
    receipt: mapArtifact(rec['receipt']),
  };
}

function mapStop(v: unknown): RunnerStopReceipt {
  const rec = asRecord(v, 'stop');
  return { workspace: mapWorkspace(rec['workspace']), noActiveOperations: rec['noActiveOperations'] === true, receipt: mapArtifact(rec['receipt']) };
}

function mapSnapshot(v: unknown): RunnerSnapshot {
  const rec = asRecord(v, 'snapshot');
  return { workspace: mapWorkspace(rec['workspace']), sha256: str(rec['sha256']), artifact: mapArtifact(rec['artifact']) };
}

function mapRelease(v: unknown): RunnerRelease {
  const rec = asRecord(v, 'release');
  return { workspaceId: idValue(rec['workspaceId']), released: rec['released'] === true };
}

function timestamp(d: Date): { seconds: string; nanos: number } {
  const ms = d.getTime();
  if (!Number.isFinite(ms)) throw new RunnerError('invalid_argument', 'deadline is invalid');
  if (ms - Date.now() > MAX_DEADLINE_MS) throw new RunnerError('invalid_argument', 'deadline exceeds 10 minutes');
  const seconds = Math.trunc(ms / 1000);
  const nanos = Math.round((ms - seconds * 1000) * 1_000_000);
  return { seconds: String(seconds), nanos: nanos < 0 ? 0 : nanos };
}

function loadService(protoPath: string): grpc.ServiceClientConstructor {
  const def = protoLoader.loadSync(protoPath, { keepCase: false, longs: String, enums: String, defaults: true, oneofs: true });
  const loaded = grpc.loadPackageDefinition(def) as {
    holdfast?: { runner?: { v1?: { RunnerService?: grpc.ServiceClientConstructor } } };
  };
  const ctor = loaded.holdfast?.runner?.v1?.RunnerService;
  if (!ctor) throw new RunnerError('invalid_argument', 'runner proto has no RunnerService');
  return ctor;
}

export function connectRunner(o: { socketPath: string; protoPath: string; deadlineMs?: number }): RunnerClient {
  if (!o.socketPath.startsWith('/')) throw new RunnerError('invalid_argument', 'socketPath must be absolute');
  const deadlineMs = o.deadlineMs ?? 15_000;
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > MAX_RPC_MS) {
    throw new RunnerError('invalid_argument', 'deadlineMs must be 1..30000');
  }
  const Ctor = loadService(o.protoPath);
  const raw = new Ctor(`unix://${o.socketPath}`, grpc.credentials.createInsecure(), {
    'grpc.max_send_message_length': MAX_MESSAGE,
    'grpc.max_receive_message_length': MAX_MESSAGE,
    'grpc.enable_retries': 0,
    'grpc.enable_http_proxy': 0,
  }) as unknown as RawClient;
  const options = (): { deadline: Date } => ({ deadline: new Date(Date.now() + deadlineMs) });

  function unary(fn: Unary, req: unknown, traced = false): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const done: UnaryCallback = (err, res) => {
        if (err) reject(decodeError(err));
        else resolve(res);
      };
      const parent = traced ? activeTraceparent() : undefined;
      if (parent) {
        const metadata = new grpc.Metadata();
        metadata.set('traceparent', parent);
        const tracedCall: UnaryTracedCall = fn;
        tracedCall.call(raw, req, metadata, options(), done);
      } else {
        const plain: UnaryCall = fn;
        plain.call(raw, req, options(), done);
      }
    });
  }

  return {
    async prepareWorkspace(binding, sourceId, profileId) {
      requireBinding(binding);
      if (typeof sourceId !== 'string' || typeof profileId !== 'string') throw new RunnerError('invalid_argument', 'sourceId and profileId must be strings');
      return mapWorkspace(await unary(raw.prepareWorkspace, { binding: bindingMsg(binding), sourceId, profileId }));
    },
    async adoptWorkspace(binding) {
      requireBinding(binding);
      return mapStop(await unary(raw.adoptWorkspace, { binding: bindingMsg(binding) }));
    },
    async startOperation(request) {
      requireBinding(request.binding);
      requireId(request.operationId, 'operationId');
      const toolKind = TOOL_TO_PROTO[request.toolKind];
      if (!toolKind) throw new RunnerError('invalid_argument', 'unknown toolKind');
      if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0) {
        throw new RunnerError('invalid_argument', 'expectedRevision must be a non-negative integer');
      }
      if (!(request.canonicalArgsJson instanceof Uint8Array) || request.canonicalArgsJson.byteLength < 1 || request.canonicalArgsJson.byteLength > MAX_ARGS) {
        throw new RunnerError('invalid_argument', 'canonical args must be 1..262144 bytes');
      }
      if (!/^[0-9a-f]{64}$/.test(request.argsSha256)) throw new RunnerError('invalid_argument', 'argsSha256 must be 64 lowercase hex characters');
      if (typeof request.policyVersion !== 'string') throw new RunnerError('invalid_argument', 'policyVersion must be a string');
      const req = {
        binding: bindingMsg(request.binding),
        operationId: idMsg(request.operationId),
        expectedRevision: request.expectedRevision,
        toolKind,
        canonicalArgsJson: Buffer.from(request.canonicalArgsJson),
        argsSha256: request.argsSha256,
        policyVersion: request.policyVersion,
        deadline: timestamp(request.deadline),
      };
      return mapOperation(await unary(raw.startOperation, req, true));
    },
    async inspectOperation(binding, operationId) {
      requireBinding(binding);
      requireId(operationId, 'operationId');
      return mapOperation(await unary(raw.inspectOperation, { binding: bindingMsg(binding), operationId: idMsg(operationId) }, true));
    },
    async cancelOperation(binding, operationId) {
      requireBinding(binding);
      requireId(operationId, 'operationId');
      return mapOperation(await unary(raw.cancelOperation, { binding: bindingMsg(binding), operationId: idMsg(operationId) }, true));
    },
    async stopWorkspace(binding) {
      requireBinding(binding);
      return mapStop(await unary(raw.stopWorkspace, { binding: bindingMsg(binding) }));
    },
    async sealSnapshot(binding) {
      requireBinding(binding);
      return mapSnapshot(await unary(raw.sealSnapshot, { binding: bindingMsg(binding) }));
    },
    async releaseWorkspace(binding) {
      requireBinding(binding);
      return mapRelease(await unary(raw.releaseWorkspace, { binding: bindingMsg(binding) }));
    },
    async getArtifact(binding, ref) {
      requireBinding(binding);
      requireId(ref.tenantId, 'ref.tenantId');
      requireId(ref.runId, 'ref.runId');
      if (!/^[0-9a-f]{64}$/.test(ref.sha256)) throw new RunnerError('invalid_argument', 'artifact sha256 must be 64 lowercase hex characters');
      if (!Number.isSafeInteger(ref.byteSize) || ref.byteSize < 0 || ref.byteSize > MAX_ARTIFACT) {
        throw new RunnerError('invalid_argument', 'artifact byteSize is invalid');
      }
      const stream = raw.getArtifact({
        binding: bindingMsg(binding),
        ref: {
          tenantId: idMsg(ref.tenantId),
          runId: idMsg(ref.runId),
          kind: ref.kind,
          objectKey: ref.objectKey,
          sha256: ref.sha256,
          byteSize: ref.byteSize,
        },
      }, options());
      const chunks: Buffer[] = [];
      const hash = createHash('sha256');
      let got = 0;
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (err: Error): void => {
          if (settled) return;
          settled = true;
          try { stream.cancel(); } catch { /* the stream may already be closed */ }
          reject(err);
        };
        stream.on('error', (err) => {
          if (settled) return;
          settled = true;
          reject(decodeError(err));
        });
        stream.on('data', (chunk) => {
          if (settled || !chunk.data || chunk.data.byteLength === 0) return;
          const data = Buffer.from(chunk.data);
          if (got + data.length > ref.byteSize) {
            fail(new RunnerError('conflict', 'artifact stream exceeds the granted ref'));
            return;
          }
          hash.update(data);
          got += data.length;
          chunks.push(data);
        });
        stream.on('end', () => {
          if (settled) return;
          settled = true;
          if (got !== ref.byteSize || hash.digest('hex') !== ref.sha256) {
            reject(new RunnerError('conflict', 'artifact stream does not match the granted ref'));
            return;
          }
          resolve();
        });
      });
      return Buffer.concat(chunks);
    },
    close() { raw.close(); },
  };
}
