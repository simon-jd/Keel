import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Executor, Operation, WorkspaceBinding } from 'executor/types';

/**
 * Evaluator-side reading of a runner `verify` operation for a Forge fixture.
 *
 * The fixture's trusted grader (runner/scripts/forge/grade.py) prints exactly one
 * completion line. This module never trusts that line's verdict: it checks the
 * operation and log, then recomputes the verdict from the recorded suites and the
 * operator's baseline test identities, following Forge's verifier rules.
 *
 * - verified: every collected test ran and passed, the test identities equal the
 *   baseline, and nothing outside the task's allowed paths changed;
 * - failed: the same complete run, but a test failed or raised;
 * - unverified: anything that prevents that judgement, including a changed test
 *   identity (a deleted test), skips, a missing or duplicated completion line, a
 *   truncated or unreadable log or an operation without a terminal process result.
 *
 * Under the runner's strict log policy `result.output` is only a bounded preview
 * of the log, and the completion line is printed last. The verdict is therefore
 * computed from the complete `operation_log` artifact named by `result.log`, never
 * from the preview.
 */
export const completionMarker = 'HOLDFAST_TEST_COMPLETION=';

export type Verdict = 'verified' | 'failed' | 'unverified';
export type VerifyMode = 'target' | 'public';
export interface VerificationExpectation {
  taskId: string;
  mode: VerifyMode;
  baseline: { target: string[]; public: string[] };
}
export interface Classification {
  verdict: Verdict; reasons: string[]; record?: CompletionRecord; exitCode?: number;
  /** The complete log artifact the verdict was read from (strict log policy). */
  log?: { sha256: string; bytes: number };
}

const count = z.number().int().nonnegative();
const suite = z.object({ collected: z.array(z.string()), executed: z.array(z.string()), failures: count, errors: count,
  skipped: count, expected_failures: count, unexpected_successes: count }).strict();
const completion = z.object({
  version: z.literal(1), task_id: z.string(), mode: z.enum(['target', 'public']),
  suites: z.object({ target: suite.optional(), public: suite.optional() }).strict(),
  tree: z.object({ changed: z.array(z.string()), outside_allowed: z.array(z.string()) }).strict(),
  verdict: z.enum(['verified', 'failed', 'unverified']), reasons: z.array(z.string()), exit_code: z.number().int(),
}).strict();
export type CompletionRecord = z.infer<typeof completion>;
const job = z.object({ started: z.boolean(), running: z.boolean().optional(), exit_code: z.number().int(),
  output: z.string().optional(), truncated: z.boolean().optional(), strict_logs: z.boolean().optional(), log: z.unknown().optional() }).passthrough();
const logArtifact = z.object({ tenant_id: z.string().min(1), run_id: z.string().min(1), kind: z.literal('operation_log'),
  object_key: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/), size: count }).passthrough();
const logSummary = z.object({ operation_id: z.string(), complete: z.boolean(), truncated: z.boolean(), reason: z.string().optional(),
  termination_requested: z.boolean().optional(), records: count, stdout_seen: count, stderr_seen: count, retained_bytes: count,
  artifact: logArtifact }).passthrough();
type LogSummary = z.infer<typeof logSummary>;

/** Record framing of a runner operation log (runner/internal/runner/log_capture.go). */
const logHeaderBytes = 32;
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Decodes a complete operation log artifact into the combined stdout/stderr text in
 * capture order. Returns undefined unless the bytes match the summary's artifact
 * digest and size and every record is well framed, in sequence and checksummed,
 * with record and per-stream byte counts equal to the summary.
 */
export function decodeOperationLog(data: Uint8Array, summary: LogSummary): Buffer | undefined {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length !== summary.artifact.size || bytes.length !== summary.retained_bytes ||
    createHash('sha256').update(bytes).digest('hex') !== summary.artifact.sha256) return undefined;
  const parts: Buffer[] = [];
  let offset = 0, records = 0, stdout = 0, stderr = 0;
  while (offset < bytes.length) {
    if (bytes.length - offset < logHeaderBytes) return undefined;
    const h = bytes.subarray(offset, offset + logHeaderBytes);
    const stream = h[4]!, n = h.readUInt32BE(16);
    if (h.toString('latin1', 0, 4) !== 'FLG1' || (stream !== 1 && stream !== 2) || h.readUIntBE(5, 3) !== 0 ||
      h.readBigUInt64BE(8) !== BigInt(records) || h.readBigUInt64BE(24) !== 0n || n < 1 || n > bytes.length - offset - logHeaderBytes) return undefined;
    const payload = bytes.subarray(offset + logHeaderBytes, offset + logHeaderBytes + n);
    if (crc32(payload) !== h.readUInt32BE(20)) return undefined;
    if (stream === 1) stdout += n; else stderr += n;
    parts.push(payload);
    records++;
    offset += logHeaderBytes + n;
  }
  if (records !== summary.records || stdout !== summary.stdout_seen || stderr !== summary.stderr_seen) return undefined;
  return Buffer.concat(parts);
}

/** The executor artifact ref for a log summary's artifact (same shape as receipt refs). */
export function logArtifactRef(summary: LogSummary): string {
  const a = summary.artifact;
  return JSON.stringify({ tenantId: a.tenant_id, runId: a.run_id, kind: a.kind, objectKey: a.object_key, sha256: a.sha256, byteSize: a.size });
}

const suitesFor: Record<VerifyMode, ('target' | 'public')[]> = { target: ['target', 'public'], public: ['public'] };
const exitFor: Record<Verdict, number> = { verified: 0, failed: 1, unverified: 2 };
const sorted = (items: Iterable<string>) => [...items].sort();
const same = (a: string[], b: string[]) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const unverified = (reasons: string[], extra: Partial<Classification> = {}): Classification =>
  ({ verdict: 'unverified', reasons: sorted(new Set(reasons)), ...extra });

/**
 * Classifies a verify operation. When the job carries a strict-log summary
 * (`result.log`), `fullLog` must be the bytes of the artifact it names; the
 * preview in `result.output` is then ignored.
 */
export function classifyVerification(op: Pick<Operation, 'status' | 'result'> & { operationId?: string }, expected: VerificationExpectation,
  fullLog?: Uint8Array): Classification {
  if (op.status !== 'SUCCEEDED' && op.status !== 'FAILED') return unverified(['verification_incomplete']);
  const parsedJob = job.safeParse(op.result);
  if (!parsedJob.success || !parsedJob.data.started || parsedJob.data.running) return unverified(['verification_incomplete']);
  const { exit_code: exitCode, output = '', truncated, strict_logs: strictLogs, log } = parsedJob.data;
  if (truncated) return unverified(['output_truncated'], { exitCode });
  let text: Buffer;
  if (log === undefined || log === null) {
    if (strictLogs) return unverified(['full_log_unavailable'], { exitCode });
    text = Buffer.from(output, 'base64');
  } else {
    const summary = logSummary.safeParse(log);
    if (!summary.success || (op.operationId !== undefined && summary.data.operation_id !== op.operationId)) return unverified(['log_invalid'], { exitCode });
    const s = summary.data;
    if (!s.complete || s.truncated || s.reason || s.termination_requested) return unverified(['output_truncated'], { exitCode });
    if (fullLog === undefined) return unverified(['full_log_unavailable'], { exitCode });
    const decoded = decodeOperationLog(fullLog, s);
    if (!decoded) return unverified(['log_invalid'], { exitCode });
    text = decoded;
  }
  const rows = text.toString('utf8').split('\n')
    .map(row => row.replace(/\r$/, '')).filter(row => row.startsWith(completionMarker));
  if (rows.length !== 1) return unverified([rows.length ? 'completion_ambiguous' : 'completion_missing'], { exitCode });
  let raw: unknown;
  try { raw = JSON.parse(rows[0]!.slice(completionMarker.length)); } catch { return unverified(['completion_invalid'], { exitCode }); }
  const parsed = completion.safeParse(raw);
  if (!parsed.success) return unverified(['completion_invalid'], { exitCode });
  const record = parsed.data;
  if (record.task_id !== expected.taskId || record.mode !== expected.mode || record.exit_code !== exitCode ||
    record.exit_code !== exitFor[record.verdict] || op.status !== (exitCode === 0 ? 'SUCCEEDED' : 'FAILED'))
    return unverified(['completion_identity_mismatch'], { record, exitCode });
  const reasons = new Set<string>();
  let failed = false;
  if (record.tree.outside_allowed.length) reasons.add('changed_outside_allowed_paths');
  for (const kind of suitesFor[expected.mode]) {
    const s = record.suites[kind];
    if (!s) { reasons.add('suite_missing'); continue; }
    if (!same(s.collected, expected.baseline[kind])) reasons.add('test_ids_changed');
    if (!same(s.collected, s.executed)) reasons.add('collected_not_executed');
    if (s.skipped || s.expected_failures || s.unexpected_successes) reasons.add('tests_skipped_or_expected');
    failed ||= Boolean(s.failures || s.errors);
  }
  const verdict: Verdict = reasons.size ? 'unverified' : failed ? 'failed' : 'verified';
  if (verdict !== record.verdict || !same([...reasons], record.reasons)) return unverified([...reasons, 'grader_disagrees'], { record, exitCode });
  return { verdict, reasons: sorted(reasons), record, exitCode };
}

/**
 * Downloads the verify receipt, checks that it belongs to `verify`, downloads the
 * complete log artifact the receipt names (strict log policy), then classifies.
 * A log artifact that cannot be read leaves the result unverified.
 */
export async function readVerification(executor: Pick<Executor, 'readArtifact'>, binding: WorkspaceBinding, verify: Operation,
  expected: VerificationExpectation): Promise<Classification> {
  let result = verify.result;
  if (verify.receiptRef) {
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await executor.readArtifact(binding, verify.receiptRef)));
    if ((body.request?.operation_id ?? body.operationId) !== verify.operationId || body.status?.toUpperCase() !== verify.status ||
      (body.after_revision ?? body.afterRevision ?? undefined) !== verify.afterRevision ||
      (body.after_hash ?? body.afterSha256 ?? undefined) !== verify.afterSha256)
      throw Error('verification receipt does not match its operation');
    result = body.result;
  }
  const op = { operationId: verify.operationId, status: verify.status, result };
  const summary = logSummary.safeParse((result as { log?: unknown } | null | undefined)?.log);
  if (!summary.success) return classifyVerification(op, expected);
  let fullLog: Uint8Array | undefined;
  try { fullLog = await executor.readArtifact(binding, logArtifactRef(summary.data)); } catch { fullLog = undefined; }
  const a = summary.data.artifact;
  return { ...classifyVerification(op, expected, fullLog), log: { sha256: a.sha256, bytes: a.size } };
}

/** Reads a fixture's operator-owned expectation from its trusted test directory. */
export async function forgeExpectation(trustedDir: string, mode: VerifyMode): Promise<VerificationExpectation> {
  const task = z.object({ task_id: z.string() }).passthrough().parse(JSON.parse(await readFile(join(trustedDir, 'task.json'), 'utf8')));
  const baseline = z.object({ target: z.array(z.string()), public: z.array(z.string()) }).strict()
    .parse(JSON.parse(await readFile(join(trustedDir, 'baseline.json'), 'utf8')));
  return { taskId: task.task_id, mode, baseline };
}
