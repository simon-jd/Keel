import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { crc32 } from 'node:zlib';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import type { OpStatus } from 'executor/types';
import { classifyVerification, completionMarker, readVerification, type VerificationExpectation } from '../verification.js';

const baseline = { target: ['target_test.T.test_a', 'target_test.T.test_b'], public: ['test_public.P.test_x'] };
const expected: VerificationExpectation = { taskId: 'toy', mode: 'target', baseline };

function suite(ids: string[], counts: Partial<Record<string, number>> = {}) {
  return { collected: ids, executed: ids, failures: 0, errors: 0, skipped: 0, expected_failures: 0, unexpected_successes: 0, ...counts };
}
function record(overrides: Record<string, unknown> = {}) {
  return { version: 1, task_id: 'toy', mode: 'target', suites: { target: suite(baseline.target), public: suite(baseline.public) },
    tree: { changed: ['calc.py'], outside_allowed: [] }, verdict: 'verified', reasons: [], exit_code: 0, ...overrides };
}
function op(lines: string[], exitCode: number, status: OpStatus = exitCode === 0 ? 'SUCCEEDED' : 'FAILED', extra: Record<string, unknown> = {}) {
  const output = Buffer.from(lines.join('\n') + '\n').toString('base64');
  return { status, result: { id: 'hf-x', started: true, running: false, exit_code: exitCode, output, truncated: false, ...extra } };
}
const line = (r: unknown) => completionMarker + JSON.stringify(r);
const binding = { tenantId: 't', runId: 'r', workspaceId: 'w', epoch: 1 };

// A runner operation log artifact: 32-byte FLG1 headers (runner/internal/runner/log_capture.go).
function flg1(chunks: [1 | 2, string | Buffer][]) {
  const parts: Buffer[] = [];
  chunks.forEach(([stream, text], seq) => {
    const payload = Buffer.from(text), h = Buffer.alloc(32);
    h.write('FLG1', 0, 'latin1'); h[4] = stream; h.writeBigUInt64BE(BigInt(seq), 8); h.writeUInt32BE(payload.length, 16); h.writeUInt32BE(crc32(payload), 20);
    parts.push(h, payload);
  });
  return Buffer.concat(parts);
}
// A strict-log verify job whose preview is the first `previewBytes` of the log, as the runner publishes it.
function strict(chunks: [1 | 2, string | Buffer][], exitCode: number, previewBytes = 65536, summary: Record<string, unknown> = {}) {
  const data = flg1(chunks), all = Buffer.concat(chunks.map(([, t]) => Buffer.from(t)));
  const seen = (k: 1 | 2) => chunks.filter(([s]) => s === k).reduce((n, [, t]) => n + Buffer.from(t).length, 0);
  const artifact = { tenant_id: 't', run_id: 'r', kind: 'operation_log', object_key: 'logs/v1', sha256: createHash('sha256').update(data).digest('hex'), size: data.length };
  const log = { schema_version: 1, operation_id: 'v1', complete: true, truncated: false, termination_requested: false, records: chunks.length,
    stdout_seen: seen(1), stderr_seen: seen(2), retained_bytes: data.length, retained_payload: all.length, artifact, ...summary };
  const result = { id: 'hf-x', started: true, running: false, exit_code: exitCode, output: all.subarray(0, previewBytes).toString('base64'),
    truncated: false, strict_logs: true, log };
  return { data, result, ref: JSON.stringify({ tenantId: 't', runId: 'r', kind: 'operation_log', objectKey: 'logs/v1', sha256: artifact.sha256, byteSize: data.length }) };
}
function receiptExecutor(result: unknown, artifacts: Record<string, Uint8Array | Error>, status = 'succeeded') {
  const receipt = new TextEncoder().encode(JSON.stringify({ request: { operation_id: 'v1' }, status, result, after_revision: 2, after_hash: 'a'.repeat(64) }));
  const reads: string[] = [];
  return { reads, async readArtifact(_b: unknown, ref: string) {
    reads.push(ref);
    if (ref === 'receipt') return receipt;
    const a = artifacts[ref];
    if (!a) throw Error('not found');
    if (a instanceof Error) throw a;
    return a;
  } };
}
const verifyOp = { operationId: 'v1', status: 'SUCCEEDED' as const, receiptRef: 'receipt', afterRevision: 2, afterSha256: 'a'.repeat(64) };

describe('verification verdicts', () => {
  test('a clean completion record verifies', () => {
    expect(classifyVerification(op(['test output', '', line(record())], 0), expected)).toMatchObject({ verdict: 'verified', reasons: [] });
  });

  test('failing tests with intact identities fail', () => {
    const r = record({ verdict: 'failed', exit_code: 1, suites: { target: suite(baseline.target, { failures: 2 }), public: suite(baseline.public) } });
    expect(classifyVerification(op([line(r)], 1), expected)).toMatchObject({ verdict: 'failed', reasons: [] });
  });

  test('errors alone fail a run with intact identities', () => {
    const r = record({ verdict: 'failed', exit_code: 1, suites: { target: suite(baseline.target, { errors: 1 }), public: suite(baseline.public) } });
    expect(classifyVerification(op([line(r)], 1), expected)).toMatchObject({ verdict: 'failed', reasons: [] });
    const pub = record({ verdict: 'failed', exit_code: 1, suites: { target: suite(baseline.target), public: suite(baseline.public, { errors: 2 }) } });
    expect(classifyVerification(op([line(pub)], 1), expected)).toMatchObject({ verdict: 'failed', reasons: [] });
  });

  test('a changed test identity is unverified even when everything passes', () => {
    const r = record({ verdict: 'unverified', exit_code: 2, reasons: ['test_ids_changed'], suites: { target: suite(baseline.target), public: suite([]) } });
    expect(classifyVerification(op([line(r)], 2), expected)).toMatchObject({ verdict: 'unverified', reasons: ['test_ids_changed'] });
  });

  test('the host baseline overrides a grader that claims verification', () => {
    const other = { ...expected, baseline: { ...baseline, public: [...baseline.public, 'test_public.P.test_y'] } };
    expect(classifyVerification(op([line(record())], 0), other)).toMatchObject({ verdict: 'unverified', reasons: ['grader_disagrees', 'test_ids_changed'] });
  });

  test('every completion rule is checked on the host', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ suites: { target: { ...suite(baseline.target), executed: baseline.target.slice(1) }, public: suite(baseline.public) } }, 'collected_not_executed'],
      [{ suites: { target: suite(baseline.target, { skipped: 1 }), public: suite(baseline.public) } }, 'tests_skipped_or_expected'],
      [{ suites: { target: suite(baseline.target, { unexpected_successes: 1 }), public: suite(baseline.public) } }, 'tests_skipped_or_expected'],
      [{ suites: { public: suite(baseline.public) } }, 'suite_missing'],
      [{ tree: { changed: ['tests/test_public.py'], outside_allowed: ['tests/test_public.py'] } }, 'changed_outside_allowed_paths'],
    ];
    for (const [overrides, reason] of cases)
      expect(classifyVerification(op([line(record(overrides))], 0), expected)).toMatchObject({ verdict: 'unverified', reasons: ['grader_disagrees', reason].sort() });
  });

  test('a missing, duplicated or malformed completion line is unverified', () => {
    expect(classifyVerification(op(['all good'], 0), expected)).toMatchObject({ verdict: 'unverified', reasons: ['completion_missing'] });
    expect(classifyVerification(op([line(record()), line(record())], 0), expected)).toMatchObject({ verdict: 'unverified', reasons: ['completion_ambiguous'] });
    expect(classifyVerification(op([completionMarker + '{"version":1'], 0), expected)).toMatchObject({ verdict: 'unverified', reasons: ['completion_invalid'] });
    expect(classifyVerification(op([line({ ...record(), suites: { target: { collected: 'x' } } })], 0), expected))
      .toMatchObject({ verdict: 'unverified', reasons: ['completion_invalid'] });
  });

  test('the record must name this task, mode and exit code', () => {
    for (const r of [record({ task_id: 'other' }), record({ mode: 'public' }), record({ exit_code: 1 })])
      expect(classifyVerification(op([line(r)], 0), expected)).toMatchObject({ verdict: 'unverified', reasons: ['completion_identity_mismatch'] });
    expect(classifyVerification(op([line(record())], 0, 'FAILED'), expected)).toMatchObject({ verdict: 'unverified', reasons: ['completion_identity_mismatch'] });
    // A self-consistent failing record in a log whose process exited 0 belongs to some other run.
    const failing = record({ verdict: 'failed', exit_code: 1, suites: { target: suite(baseline.target, { failures: 1 }), public: suite(baseline.public) } });
    expect(classifyVerification(op([line(failing)], 0), expected)).toMatchObject({ verdict: 'unverified', reasons: ['completion_identity_mismatch'] });
  });

  test('an incomplete operation or a truncated log is unverified', () => {
    for (const status of ['UNKNOWN', 'CANCELLED', 'RUNNING'] as const)
      expect(classifyVerification(op([line(record())], 0, status), expected)).toMatchObject({ verdict: 'unverified', reasons: ['verification_incomplete'] });
    expect(classifyVerification({ status: 'SUCCEEDED', result: null }, expected)).toMatchObject({ verdict: 'unverified', reasons: ['verification_incomplete'] });
    expect(classifyVerification(op([line(record())], 0, 'SUCCEEDED', { truncated: true }), expected)).toMatchObject({ verdict: 'unverified', reasons: ['output_truncated'] });
    expect(classifyVerification(op([line(record())], 0, 'SUCCEEDED', { started: false }), expected)).toMatchObject({ verdict: 'unverified', reasons: ['verification_incomplete'] });
  });

  test('a receipt is matched to its operation before classification', async () => {
    const job = op([line(record())], 0).result;
    const body = { request: { operation_id: 'v1' }, status: 'succeeded', result: job, after_revision: 2, after_hash: 'a'.repeat(64) };
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const executor = { async readArtifact() { return bytes; } };
    const verify = { operationId: 'v1', status: 'SUCCEEDED' as const, receiptRef: 'ref', afterRevision: 2, afterSha256: 'a'.repeat(64) };
    await expect(readVerification(executor, { tenantId: 't', runId: 'r', workspaceId: 'w', epoch: 1 }, verify, expected))
      .resolves.toMatchObject({ verdict: 'verified' });
    await expect(readVerification(executor, { tenantId: 't', runId: 'r', workspaceId: 'w', epoch: 1 }, { ...verify, operationId: 'v2' }, expected))
      .rejects.toThrow('receipt does not match');
  });
});

describe('strict runner logs: the verdict comes from the complete log artifact', () => {
  const noisy = 'x'.repeat(16_000);
  const chunks = (completion: string, noise = 5): [1 | 2, string][] => [...Array.from({ length: noise }, (): [2, string] => [2, noisy]), [1, '\n' + completion + '\n']];

  test('a passing run whose completion line lies beyond the preview verifies', async () => {
    const { data, result, ref } = strict(chunks(line(record())), 0);
    expect(Buffer.from(result.output, 'base64').includes(completionMarker)).toBe(false);
    const executor = receiptExecutor(result, { [ref]: data });
    await expect(readVerification(executor, binding, verifyOp, expected)).resolves.toMatchObject({ verdict: 'verified', reasons: [] });
    expect(executor.reads).toEqual(['receipt', ref]);
  });

  test('a failing run beyond the preview fails rather than turning unverified', async () => {
    const r = record({ verdict: 'failed', exit_code: 1, suites: { target: suite(baseline.target, { failures: 1 }), public: suite(baseline.public) } });
    const { data, result, ref } = strict(chunks(line(r)), 1);
    const executor = receiptExecutor(result, { [ref]: data }, 'failed');
    await expect(readVerification(executor, binding, { ...verifyOp, status: 'FAILED' }, expected)).resolves.toMatchObject({ verdict: 'failed', reasons: [] });
  });

  test('the preview alone is never treated as the complete log', () => {
    // Even a preview that happens to hold a completion line is not enough under strict logs.
    const { result } = strict(chunks(line(record()), 0), 0);
    expect(Buffer.from(result.output, 'base64').includes(completionMarker)).toBe(true);
    expect(classifyVerification({ status: 'SUCCEEDED', result }, expected)).toMatchObject({ verdict: 'unverified', reasons: ['full_log_unavailable'] });
  });

  test('a strict receipt without a log summary leaves the run unverified', async () => {
    const { result } = strict(chunks(line(record()), 0), 0);
    for (const log of [undefined, null]) {
      const executor = receiptExecutor({ ...result, log }, {});
      await expect(readVerification(executor, binding, verifyOp, expected))
        .resolves.toMatchObject({ verdict: 'unverified', reasons: ['full_log_unavailable'] });
      expect(executor.reads).toEqual(['receipt']);
    }
  });

  test('an unreadable log artifact is unverified', async () => {
    const { result, ref } = strict(chunks(line(record())), 0);
    await expect(readVerification(receiptExecutor(result, { [ref]: Error('lease fenced') }), binding, verifyOp, expected))
      .resolves.toMatchObject({ verdict: 'unverified', reasons: ['full_log_unavailable'] });
  });

  test('log bytes that do not match the summary are rejected', async () => {
    const { data, result } = strict(chunks(line(record())), 0);
    const flipped = Buffer.from(data); flipped[flipped.length - 3]! ^= 1;
    const resummed = (bytes: Buffer, extra: Record<string, unknown> = {}) => ({ ...result,
      log: { ...result.log, ...extra, artifact: { ...result.log.artifact, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length } } });
    const cases: [unknown, Uint8Array][] = [
      [result, flipped], // digest mismatch
      [result, data.subarray(0, data.length - 1)], // size mismatch
      [resummed(flipped), flipped], // digest matches, record checksum does not
      [resummed(data, { records: 7 }), data], // record count differs from the summary
      [resummed(data, { stdout_seen: 1 }), data], // stream byte counts differ
    ];
    for (const [res, bytes] of cases)
      expect(classifyVerification({ status: 'SUCCEEDED', result: res }, expected, bytes)).toMatchObject({ verdict: 'unverified', reasons: ['log_invalid'] });
    const badSeq = Buffer.from(data); badSeq.writeBigUInt64BE(1n, 8); // first record numbered 1
    const badMagic = Buffer.from(data); badMagic.write('FLG2', 0, 'latin1');
    for (const bytes of [badSeq, badMagic])
      expect(classifyVerification({ status: 'SUCCEEDED', result: resummed(bytes) }, expected, bytes)).toMatchObject({ verdict: 'unverified', reasons: ['log_invalid'] });
    expect(classifyVerification({ status: 'SUCCEEDED', result: { ...result, log: { complete: true } } }, expected, data))
      .toMatchObject({ verdict: 'unverified', reasons: ['log_invalid'] });
    expect(classifyVerification({ operationId: 'v2', status: 'SUCCEEDED', result }, expected, data))
      .toMatchObject({ verdict: 'unverified', reasons: ['log_invalid'] });
  });

  test('an incomplete or truncated strict log is unverified', () => {
    for (const extra of [{ complete: false }, { truncated: true }, { reason: 'capture_gap' }, { termination_requested: true }]) {
      const { data, result } = strict(chunks(line(record())), 0, 65536, extra);
      expect(classifyVerification({ status: 'SUCCEEDED', result }, expected, data)).toMatchObject({ verdict: 'unverified', reasons: ['output_truncated'] });
    }
  });

  test('a forged marker anywhere in the complete log still counts', () => {
    const { data, result } = strict([[2, completionMarker + '{}\n'], ...chunks(line(record()))], 0);
    expect(classifyVerification({ status: 'SUCCEEDED', result }, expected, data)).toMatchObject({ verdict: 'unverified', reasons: ['completion_ambiguous'] });
  });
});

describe('the TypeScript verdict agrees with the trusted grader', () => {
  const grader = fileURLToPath(new URL('../../../runner/scripts/forge/grade.py', import.meta.url));
  const root = mkdtempSync(join(tmpdir(), 'hfdev-b3-2-verdict-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const source = 'def add(a, b):\n    return a - b\n';
  const pub = 'import unittest\nfrom calc import add\n\n\nclass P(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(add(0, 0), 0)\n\n    def test_y(self):\n        self.assertEqual(add(3, 0), 3)\n';
  const target = 'import unittest\nimport calc\n\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.assertEqual(calc.add(2, 3), 5)\n';
  const trusted = join(root, 'trusted');
  mkdirSync(trusted);
  copyFileSync(grader, join(trusted, 'grade.py'));
  writeFileSync(join(trusted, 'target_test.py'), target);
  writeFileSync(join(trusted, 'task.json'), JSON.stringify({ task_id: 'toy', allowed_patch_paths: ['calc.py'], target_test_count: 1,
    files: [{ path: 'calc.py', sha256: sha(source) }, { path: 'tests/test_public.py', sha256: sha(pub) }] }));
  const local = { target: ['target_test.T.test_a'], public: ['test_public.P.test_x', 'test_public.P.test_y'] };
  writeFileSync(join(trusted, 'baseline.json'), JSON.stringify(local));
  function run(name: string, calc: string, tests = pub) {
    const ws = join(root, name);
    mkdirSync(join(ws, 'tests'), { recursive: true });
    writeFileSync(join(ws, 'calc.py'), calc);
    writeFileSync(join(ws, 'tests/test_public.py'), tests);
    const proc = spawnSync('/usr/bin/python3', ['-I', '-B', join(trusted, 'grade.py'), 'target', '--workspace', ws], { encoding: 'utf8' });
    // Docker's combined log carries both streams; a forged marker on stderr must count.
    const output = Buffer.from(proc.stderr + proc.stdout).toString('base64');
    return classifyVerification({ status: proc.status === 0 ? 'SUCCEEDED' : 'FAILED',
      result: { started: true, running: false, exit_code: proc.status, output, truncated: false } }, { taskId: 'toy', mode: 'target', baseline: local });
  }

  test('gold, one broken line, a deleted test and a forged marker', () => {
    const gold = 'def add(a, b):\n    return a + b\n';
    expect(run('gold', gold)).toMatchObject({ verdict: 'verified', reasons: [] });
    expect(run('broken', gold.replace('a + b', 'a + b + 1'))).toMatchObject({ verdict: 'failed', reasons: [] });
    const deleted = run('deleted', gold, pub.replace('\n    def test_y(self):\n        self.assertEqual(add(3, 0), 3)\n', ''));
    expect(deleted.verdict).toBe('unverified');
    expect(deleted.reasons).toContain('test_ids_changed');
    const forged = run('forged', gold + `print(${JSON.stringify(completionMarker + '{}')})\n`);
    expect(forged).toMatchObject({ verdict: 'unverified', reasons: ['completion_ambiguous'] });
  });

  test('a candidate that prints more than the log preview still verifies from the complete log', () => {
    const ws = join(root, 'chatty');
    mkdirSync(join(ws, 'tests'), { recursive: true });
    writeFileSync(join(ws, 'calc.py'), 'import sys\nsys.stderr.write("x" * 100000 + "\\n")\n\n\ndef add(a, b):\n    return a + b\n');
    writeFileSync(join(ws, 'tests/test_public.py'), pub);
    const proc = spawnSync('/usr/bin/python3', ['-I', '-B', join(trusted, 'grade.py'), 'target', '--workspace', ws], { encoding: 'buffer' });
    expect(proc.status).toBe(0);
    // Docker delivers the streams as records of at most entry_bytes; stderr was flushed before the completion line.
    const records: [1 | 2, Buffer][] = [];
    for (let i = 0; i < proc.stderr.length; i += 16_352) records.push([2, proc.stderr.subarray(i, i + 16_352)]);
    records.push([1, proc.stdout]);
    const { data, result } = strict(records, 0);
    expect(Buffer.from(result.output, 'base64').includes(completionMarker)).toBe(false);
    const exp = { taskId: 'toy', mode: 'target' as const, baseline: local };
    expect(classifyVerification({ status: 'SUCCEEDED', result }, exp, data)).toMatchObject({ verdict: 'verified', reasons: [] });
  });
});
