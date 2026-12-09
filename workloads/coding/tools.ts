import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { HoldfastEvidenceRegistry } from 'context/evidence';
import { fitsJsonb } from 'executor/canonicalJson';
import { ExecutorError } from 'executor/fake';
import { lookupReconcile, reservedToolIntent, submitFromTool, type ReconcileDeps, type ToolRecovery } from 'executor/reconcile';
import type { Operation, ToolKind } from 'executor/types';
import { actionKey, hash } from 'runtime/actions';
import { currentToolCall } from 'runtime/evidenceChannel';
import type { Hook, PreToolPayload } from 'runtime/hooks';
import type { HarnessExtension } from 'runtime/kernel';
import type { Approval } from 'runtime/types';
import { defineTool, type ToolContext } from 'runtime/tools';
import { annotateActiveSpan } from 'tracing/span';
import { z } from 'zod';
import { isInstalledOwner } from '../../packages/executor/src/assignment.js';
import { cancelFrame } from 'runtime/frames';
import { rereadBeforeWrite, type Study } from '../common/rereadBeforeWrite.js';
import { createCommandApproval, type CommandPolicy } from './autoApprove.js';
import { CodingEvidence, digest, relativePath, rereadPreview } from './evidence.js';

export const UNCHANGED_NEXT = 'The workspace has not changed since this verification. Change the candidate before calling finish again.';
const empty = z.object({}).strict();
const read = z.object({ path: relativePath, start_line: z.number().int().positive().optional(), end_line: z.number().int().positive().optional() }).strict();
const readResult = z.object({ path: relativePath, sha256: digest, content: z.string() });
const search = z.object({ query: z.string().min(1), max_results: z.number().int().min(1).max(200).optional() }).strict();
const edit = z.object({ path: relativePath, expected_sha256: z.union([digest, z.literal('absent')]),
  content: z.string().optional(), delete: z.boolean().optional(), executable: z.boolean().optional() }).strict()
  .refine(e => (e.delete === true) !== (e.content !== undefined), 'supply content or delete');
const patch = z.object({ files: z.array(edit).min(1).max(20) }).strict();
const command = z.object({ command: z.array(z.string()).min(1) }).strict();

const changes = z.object({ workspace_hash: digest, base_hash: digest, files: z.array(z.object({
  path: relativePath, before_sha256: digest.optional(), after_sha256: digest.optional(),
  before: z.string().default(''), after: z.string().default(''), deleted: z.boolean().default(false),
  before_executable: z.boolean(), after_executable: z.boolean(),
})) });

// Validate the actual downloadable artifact. The inline RPC result may be
// omitted for large receipts. Go JSON strings cannot carry arbitrary file bytes.
function replayable(result: unknown, baseline: string, verified: string): boolean {
  if (z.object({ diff: z.literal('') }).strict().safeParse(result).success) return baseline === verified;
  const parsed = changes.safeParse(result);
  if (!parsed.success || parsed.data.base_hash !== baseline || parsed.data.workspace_hash !== verified) return false;
  const paths = new Set<string>();
  const sum = (s: string) => createHash('sha256').update(s).digest('hex');
  for (const file of parsed.data.files) {
    // The wire encoding also replaces undecodable path bytes with U+FFFD.
    if (file.path.includes('\ufffd') || paths.has(file.path)) return false;
    paths.add(file.path);
    if (file.before_sha256) {
      if (sum(file.before) !== file.before_sha256) return false;
    } else if (file.before !== '' || file.before_executable) return false;
    if (file.deleted) {
      if (!file.before_sha256 || file.after_sha256 || file.after !== '' || file.after_executable) return false;
    } else if (sum(file.after) !== file.after_sha256) return false;
  }
  return parsed.data.files.length > 0 || baseline === verified;
}

export interface CodingConfig extends CommandPolicy {
  reconciliation: ReconcileDeps;
  sourceId: string;
  registry: HoldfastEvidenceRegistry;
  refreshEvidence?: boolean;
  verifyTarget?: boolean;
  writeStaleness?: Study;
  /** Coding-ablation profile E3: a reviewer inspects the candidate before finish is admitted. */
  reviewer?: FinishReviewer;
}

/** Read-only workspace access for a finish reviewer. Results use the model-facing rendering. */
export type ReviewTool = 'list_files' | 'read_file' | 'search_code' | 'get_diff';
export interface ReviewWorkspace {
  call(tool: ReviewTool, args: unknown, signal: AbortSignal): Promise<unknown>;
}
/**
 * Runs while a finish intent is pinned, before verification is charged. A null
 * result admits finish. Any other value is the review: that finish call becomes a
 * read-only diff observation and returns the review to the coder as its result.
 */
export interface FinishReviewer {
  /** Pinned in the recipe digest: agent definition, budgets and invocation limit. */
  identity: unknown;
  review(input: { actionKey: string; workspace: ReviewWorkspace; signal: AbortSignal }): Promise<unknown | null>;
}

/** One instance belongs to one prepared workspace and kernel run. */
export function createCodingWorkload(config: CodingConfig) {
  const { reconciliation, sessionId, sourceId, profileId, registry, refreshEvidence = true, verifyTarget = false } = config;
  const { executor } = reconciliation;
  const binding = structuredClone(config.binding);
  const approval = createCommandApproval(config);
  const study = config.writeStaleness;
  if (study && (!refreshEvidence || config.mode !== 'evaluation' || reconciliation.policyVersion !== 'write-staleness-v1' || !/^W[0-3]$/.test(study.profile.name)))
    throw Error('write-staleness requires its evaluation policy');
  const staleView = study ? study.profile.hooks.includes('evidence-stale-view') : refreshEvidence;
  const fileUri = (path: string) => 'file://' + binding.workspaceId + '/' + path.split('/').map(encodeURIComponent).join('/');
  function patchArgs(args: unknown) {
    const edits = patch.parse(args);
    if (!study || study.profile.hooks.includes('evidence-precondition')) return edits;
    return { files: edits.files.map(edit => ({ ...edit, expected_sha256: '*' })) };
  }
  function checkOwner() {
    const owner = reconciliation.owners.get(binding.workspaceId);
    if (!owner || !isInstalledOwner(owner) || hash(owner.binding) !== hash(binding))
      throw Error('unassigned coding workspace');
  }

  async function receiptResult(op: Operation, signal: AbortSignal): Promise<unknown> {
    if (!op.receiptRef) throw Error('missing operation receipt');
    signal.throwIfAborted();
    // RunnerExecutor checks the downloaded length and SHA-256 against this ref.
    const bytes = await executor.readArtifact(binding, op.receiptRef);
    signal.throwIfAborted();
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const operationId = body.request?.operation_id ?? body.operationId;
    if (operationId !== op.operationId || body.status?.toUpperCase() !== op.status ||
      (body.after_revision ?? body.afterRevision ?? undefined) !== op.afterRevision ||
      (body.after_hash ?? body.afterSha256 ?? undefined) !== op.afterSha256)
      throw Error('receipt does not match the recorded operation');
    return body.result ?? null;
  }

  async function withResult(op: Operation, signal: AbortSignal): Promise<Operation> {
    if (op.result !== undefined || !op.receiptRef) return op;
    return { ...op, result: await receiptResult(op, signal) };
  }

  async function operation(toolKind: 'list_files' | 'read_file' | 'search_code' | 'get_diff' | 'hash_files', args: unknown, signal: AbortSignal,
    id: string = randomUUID(), pinnedRevision?: number): Promise<Operation> {
    if (reconciliation.signal) signal = AbortSignal.any([reconciliation.signal, signal]);
    signal.throwIfAborted();
    const deadlineMs = Date.now() + 60000;
    let op = pinnedRevision === undefined ? null : await executor.inspectOperation(binding, id);
    if (!op) {
      checkOwner();
      signal.throwIfAborted();
      const revision = pinnedRevision ?? (await executor.prepareWorkspace(binding, sourceId, profileId)).revision;
      signal.throwIfAborted();
      op = await executor.startOperation({ binding, toolKind, args, expectedRevision: revision, operationId: id, deadlineMs });
    }
    while (true) {
      signal.throwIfAborted();
      if (op.operationId !== id) throw Error('runner operation identity changed');
      if (op.status === 'SUCCEEDED' || op.status === 'FAILED' || op.status === 'CANCELLED') return op;
      if (op.status === 'UNKNOWN' || Date.now() >= deadlineMs) throw Error('ACTION_UNKNOWN');
      await sleep(100, undefined, { signal });
      signal.throwIfAborted();
      const observed = await executor.inspectOperation(binding, id);
      if (!observed) throw Error('ACTION_UNKNOWN');
      op = observed;
    }
  }

  const evidence = new CodingEvidence(registry, sessionId, binding.workspaceId,
    async (paths, signal) => withResult(await operation('hash_files', { paths }, signal), signal),
    async (path, signal) => withResult(await operation('read_file', { path }, signal), signal));
  // Reviewer reads never enter the session's evidence registry and are not tool
  // calls of the coding loop. A pending review is kept per finish action key.
  const reviewArgs: Record<ReviewTool, z.ZodType> = { list_files: empty, read_file: read, search_code: search, get_diff: empty };
  const reviews = new Map<string, unknown>();
  // The runner reserves log capacity for every verify and run_command of a run
  // (at most 32). A finish on a workspace revision that already has a completed
  // verification repeats that verification through a read-only observation
  // instead of charging another verify. Kept per finish action key, like reviews.
  let lastVerification: { revision: number; verification: unknown } | null = null;
  const repeats = new Map<string, unknown>();
  const reviewWorkspace: ReviewWorkspace = {
    async call(tool, args, signal) {
      const schema = Object.hasOwn(reviewArgs, tool) ? reviewArgs[tool] : undefined;
      const parsed = schema?.safeParse(args);
      if (!parsed?.success) return { status: 'FAILED', error: 'invalid_argument' };
      return render(tool, await withResult(await operation(tool, parsed.data, signal), signal));
    },
  };
  async function submitted() {
    const { rowCount } = await reconciliation.db.query(
      "SELECT 1 FROM actions WHERE run_id=$1 AND tool='finish' AND status='SUCCEEDED' " +
      "AND result_json->'verification'->>'status'='SUCCEEDED' LIMIT 1", [sessionId]);
    return rowCount === 1;
  }
  async function refresh(signal: AbortSignal, sealed = false) {
    try { await evidence.refresh(signal); }
    catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof ExecutorError) || !['lease_fenced', 'workspace_retired', 'FENCED'].includes(error.code) ||
        !(sealed || await submitted())) throw error;
      // Retired workspaces cannot supply current evidence. The submission itself
      // is immutable, so withhold live excerpts and let the model consume it.
      await evidence.retire();
    }
  }
  const mutatesOrFinishes = (name: string) => ['apply_patch', 'run_command', 'finish'].includes(name);
  const commandHook: Hook = { ...approval.hook, async run(ctx, raw) {
    const { name, internal } = raw as PreToolPayload;
    if (!internal && mutatesOrFinishes(name) && await submitted())
      return { kind: 'deny', reason: 'workspace already submitted for delivery' };
    return approval.hook.run(ctx, raw);
  } };
  async function observeFile(path: string, signal: AbortSignal) {
    const resource = fileUri(path);
    const file = await withResult(await operation('read_file', { path }, signal), signal);
    if (file.status === 'SUCCEEDED') {
      const row = readResult.parse(file.result);
      if (row.path !== path || createHash('sha256').update(row.content).digest('hex') !== row.sha256) throw Error('incomplete re-read');
      const bytes = Buffer.from(row.content);
      // Bound what enters the model context. The immutable receipt retains
      // the complete re-read, including files with non-displayable characters.
      const excerpt = rereadPreview(bytes);
      const text = excerpt.toString('utf8');
      const value = { content: text.replaceAll('\0', '\\0'), ...(text.includes('\0') ? { content_base64: excerpt.toString('base64') } : {}),
        truncated: excerpt.length < bytes.length, receipt: file.receiptRef ?? null, lines: text.split('\n').length, bytes: excerpt.length };
      return { resource, version: row.sha256, value };
    }
    const hashes = await withResult(await operation('hash_files', { paths: [path] }, signal), signal);
    const row = z.object({ files: z.tuple([z.object({ path: relativePath, missing: z.literal(true) })]) }).parse(hashes.result);
    if (hashes.status !== 'SUCCEEDED' || row.files[0].path !== path) throw Error('unconfirmed missing file');
    return { resource, version: 'absent' };
  }
  const studyGuard = study && rereadBeforeWrite({ ...study, runId: sessionId, registry, commandHook,
    async readsTarget(call) {
      if (call.name === 'read_file') return fileUri(read.parse(call.args).path) === study.race.resource;
      if (call.name !== 'search_code') return false;
      // Use the runner's own search order, result limit and authenticated
      // excerpts. This preflight never enters the model's evidence registry.
      const args = search.parse(call.args);
      const signal = cancelFrame.getStore() ?? AbortSignal.timeout(12000);
      const op = await withResult(await operation('search_code', args, signal), signal);
      return evidence.searchReadsTarget(study.race.resource, args, op, signal);
    },
    async targets(call) {
      if (call.name !== 'apply_patch') return [];
      return patch.parse(call.args).files.map(f => ({ resource: fileUri(f.path), expected: f.expected_sha256 }));
    },
    async observe({ resource }) {
      const path = decodeURIComponent(resource.slice(('file://' + binding.workspaceId + '/').length));
      const signal = cancelFrame.getStore() ?? AbortSignal.timeout(12000);
      return observeFile(path, signal);
    },
  });
  type Name = Exclude<ToolKind, 'verify' | 'hash_files'> | 'finish';
  function managed(name: Name): ToolRecovery {
    const adapterVersion = 'coding-' + name + '-v1';
    const adapter: ToolRecovery = {
      tool: name, adapterVersion, deps: reconciliation,
      async pinIntent(runId, key, args, signal) {
        if (reconciliation.signal) signal = AbortSignal.any([reconciliation.signal, signal]);
        if (runId !== sessionId) throw Error('coding session mismatch');
        checkOwner();
        if (mutatesOrFinishes(name) && await submitted()) throw Error('workspace already submitted');
        let kind: ToolKind = name === 'finish' ? 'verify' : name;
        let effective = name === 'finish' ? { target: verifyTarget } : args;
        if (name === 'apply_patch') {
          // Reject a stale edit with a read-only observation. Pin that decision
          // before the charge so recovery can never turn rejection into a write.
          const edits = patch.parse(args).files;
          const uris = edits.map(f => fileUri(f.path));
          const stale = studyGuard
            ? (await studyGuard.beforeDispatch(key, uris)).changed.map(o => edits[uris.indexOf(o.resource)]!.path)
            : await evidence.conflicting(edits, signal, refreshEvidence);
          if (stale.length) { kind = 'hash_files'; effective = { paths: stale }; }
          else if (study) effective = patchArgs(args);
        }
        if (name === 'finish' && config.reviewer) {
          // E3: the reviewer sees the candidate before any verification is charged.
          // A review turns this finish into a read-only diff observation.
          const review = await config.reviewer.review({ actionKey: key, workspace: reviewWorkspace, signal });
          signal.throwIfAborted();
          if (review !== null && review !== undefined) { reviews.set(key, review); kind = 'get_diff'; effective = {}; }
        }
        signal.throwIfAborted();
        const { revision } = await executor.prepareWorkspace(binding, sourceId, profileId);
        if (name === 'finish' && kind === 'verify' && lastVerification !== null && lastVerification.revision === revision) {
          // Unchanged since the last completed verification: the same tree would be
          // verified again. Pin a read-only observation and repeat the verdict.
          repeats.set(key, lastVerification.verification); kind = 'get_diff'; effective = {};
        }
        return { runId, binding, actionKey: key, expectedRevision: revision, timeoutMs: 60000,
          toolKind: kind, args: effective, toolBinding: { tool: name, argsHash: hash(args), adapterVersion } };
      },
      async fromPending(runId, key, args) {
        const { request } = await reservedToolIntent(key, adapter);
        if (runId !== sessionId || request.runId !== runId || request.toolBinding?.argsHash !== hash(args) ||
          request.binding.workspaceId !== binding.workspaceId || request.binding.runId !== binding.runId ||
          request.binding.tenantId !== binding.tenantId) throw Error('coding intent changed');
        const expectedKind = name === 'finish' ? 'verify' : name;
        const expectedArgs = name === 'finish' ? { target: verifyTarget } : study && name === 'apply_patch' ? patchArgs(args) : args;
        if (name === 'apply_patch' && request.toolKind === 'hash_files') {
          const edits = new Set(patch.parse(args).files.map(f => f.path));
          const { paths } = z.object({ paths: z.array(relativePath).min(1) }).strict().parse(request.args);
          if (!paths.every(path => edits.has(path))) throw Error('patch observation changed');
        } else if (name === 'finish' && request.toolKind === 'get_diff') {
          if (!(reviews.has(key) || repeats.has(key)) || hash(request.args) !== hash({})) throw Error('finish review changed');
        } else if (request.toolKind !== expectedKind || hash(request.args) !== hash(expectedArgs)) {
          throw Error('coding operation changed');
        }
        return request;
      },
      ...((name === 'read_file' || name === 'search_code' || (studyGuard && name === 'apply_patch')) && refreshEvidence
        ? { presentationEvents: evidence.presentationEvents.bind(evidence) } : {}),
      async render(outcome) {
        const { request, signal, seq, callId, sourceDigest } = await reservedToolIntent(outcome.actionKey, adapter);
        if (outcome.status === 'FAILED' && outcome.outcome === 'receipt' && !outcome.operation &&
          outcome.reason === 'invalid_argument') {
          if (staleView) await evidence.refresh(signal);
          return { status: 'FAILED', error: outcome.reason };
        }
        if (!outcome.operation || !['receipt', 'resent'].includes(outcome.outcome)) {
          if (staleView && outcome.reason === 'runner_conflict') await evidence.refresh(signal, 'precondition_failed');
          throw Error('ACTION_UNKNOWN');
        }
        if (name === 'apply_patch' && request.toolKind === 'hash_files') {
          if (outcome.operation.status !== 'SUCCEEDED') throw Error('file precondition observation failed');
          if (staleView) await evidence.refresh(signal, 'precondition_failed');
          if (studyGuard) {
            const { paths } = z.object({ paths: z.array(relativePath) }).parse(request.args);
            const observations = [];
            for (const path of paths) observations.push(await observeFile(path, signal));
            const result = { error: 'REREAD_CHANGED', observations };
            await registry.sink({ runId: sessionId, seq, tool: name, toolCallId: callId, contentHash: hash(result), writes: [],
              items: observations.flatMap(({ resource, version, value }) => {
                if (!value) return [];
                const excerpt = value.content_base64 ? Buffer.from(value.content_base64, 'base64') : Buffer.from(value.content);
                const range = '#L1-L' + value.lines;
                return [{ resourceUri: resource + range, version: version + ':' + createHash('sha256').update(excerpt).digest('hex') }];
              }) });
            return result;
          }
          return { error: 'PRECONDITION_FAILED', paths: z.object({ paths: z.array(relativePath) }).parse(request.args).paths };
        }
        if (name === 'finish' && request.toolKind === 'get_diff' && repeats.has(outcome.actionKey)) {
          if (outcome.operation.status !== 'SUCCEEDED') throw Error('finish repeat observation failed');
          if (staleView) await refresh(signal);
          return { error: 'CANDIDATE_UNCHANGED', verification: repeats.get(outcome.actionKey), next: UNCHANGED_NEXT };
        }
        if (name === 'finish' && request.toolKind === 'get_diff') {
          const review = reviews.get(outcome.actionKey);
          if (review === undefined) throw Error('finish review unavailable');
          if (outcome.operation.status !== 'SUCCEEDED') throw Error('finish review observation failed');
          if (staleView) await refresh(signal);
          return { error: 'REVIEW_REQUIRED', review };
        }
        if (name === 'finish') {
          const result = await submission(outcome.actionKey, outcome.operation, sourceDigest, signal);
          const verified = outcome.operation;
          if ('verification' in result && (verified.status === 'SUCCEEDED' || verified.status === 'FAILED') &&
            Number.isSafeInteger(verified.afterRevision) && verified.receiptRef)
            lastVerification = { revision: verified.afterRevision!, verification: result.verification };
          if (staleView) await refresh(signal, Boolean(result.submission));
          return result;
        }
        const op = await withResult(outcome.operation, signal);
        if (studyGuard && name === 'apply_patch' && op.status === 'FAILED' &&
          z.object({ error: z.literal('PRECONDITION_FAILED') }).safeParse(op.result).success) {
          await evidence.refresh(signal, 'precondition_failed');
          return { error: 'PRECONDITION_FAILED' };
        }
        const result = refreshEvidence && op.status === 'SUCCEEDED' && (name === 'read_file' || name === 'search_code')
          ? await evidence.capture({ runId: sessionId, seq, toolCallId: callId, tool: name }, request.args, op, signal)
          : render(name, op);
        if (staleView) await refresh(signal);
        return result;
      }
    };
    return adapter;
  }
  // Delivery names an immutable diff receipt at the verified revision. A later
  // workspace owner or an external edit cannot change that receipt's candidate.
  async function submission(key: string, verify: Operation, baseline: string, signal: AbortSignal) {
    const verification = { status: verify.status, operationId: verify.operationId,
      workspaceSha256: verify.afterSha256 ?? null, receipt: verify.receiptRef ?? null };
    if (verify.status !== 'SUCCEEDED') return { verification };
    const sha256 = digest.parse(verify.afterSha256);
    if (!verify.receiptRef || !verify.afterRevision) throw Error('incomplete verification receipt');
    const id = 'submission-' + key;
    let candidate: Operation;
    try {
      candidate = await operation('get_diff', {}, signal, id, verify.afterRevision);
    } catch (error) {
      // A revision conflict has no separate wire code. Prove the missing
      // snapshot and changed revision before reporting a definitive rejection.
      if (!(error instanceof ExecutorError) || !['conflict', 'REVISION_MISMATCH'].includes(error.code)) throw error;
      signal.throwIfAborted();
      if (await executor.inspectOperation(binding, id)) throw error;
      signal.throwIfAborted();
      if ((await executor.prepareWorkspace(binding, sourceId, profileId)).revision === verify.afterRevision) throw error;
      return { error: 'SUBMISSION_CHANGED', verifiedSha256: sha256 };
    }
    if (candidate.status !== 'SUCCEEDED' || !candidate.receiptRef || candidate.afterSha256 !== sha256 ||
      candidate.afterRevision !== verify.afterRevision) return { error: 'SUBMISSION_CHANGED', verifiedSha256: sha256 };
    const diff = await receiptResult(candidate, signal);
    if (!replayable(diff, baseline, sha256)) return { error: 'SUBMISSION_UNREPRESENTABLE', verifiedSha256: sha256 };
    return { verification, submission: { workspaceSha256: sha256, operationId: id, receipt: candidate.receiptRef } };
  }

  async function execute(adapter: ToolRecovery, args: unknown, ctx: ToolContext) {
    const name = adapter.tool;
    const scope = currentToolCall();
    if (!scope || ctx.tenantId !== binding.tenantId || scope.runId !== sessionId || ctx.runId !== sessionId ||
      scope.tool !== name || ctx.tool !== name || hash(args) !== ctx.argsHash || actionKey(ctx.runId, scope.seq, name, args) !== ctx.actionKey)
      throw Error('tool call does not belong to this coding workspace');
    const { request } = await reservedToolIntent(ctx.actionKey, adapter);
    const outcome = await submitFromTool(request, { ...reconciliation, signal: ctx.signal });
    if (/^[A-Za-z0-9_-]{1,128}$/.test(outcome.operationId)) annotateActiveSpan({ 'holdfast.operation_id': outcome.operationId });
    return adapter.render(outcome);
  }
  function render(name: Name, op: Operation) {
    let result = op.result ?? null;
    if (name === 'run_command' && result && typeof result === 'object' && 'output' in result && typeof result.output === 'string') {
      const bytes = Buffer.from(result.output, 'base64'), text = bytes.toString('utf8');
      // JSONB cannot store U+0000. Preserve the recorded bytes whenever the
      // readable preview has escaped a separator or replaced invalid UTF-8.
      const binary = text.includes('\0') || !Buffer.from(text).equals(bytes);
      result = { ...result, ...(binary ? { output_base64: result.output } : {}), output: text.replaceAll('\0', '\\0') };
    }
    const safe = fitsJsonb(result);
    if (name === 'get_diff' || !safe) {
      // Escaped JSON preserves binary separators and small diffs keep their
      // ordinary structured form. The receipt remains the complete payload.
      const bytes = Buffer.from(JSON.stringify(result));
      const limit = 16384;
      if (!safe || bytes.length > limit) {
        let end = Math.min(limit, bytes.length);
        while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
        result = { preview: bytes.subarray(0, end).toString('utf8'), truncated: end < bytes.length, receipt: op.receiptRef };
      }
    }
    if (op.status !== 'SUCCEEDED') return { status: op.status, error: op.error?.message ?? op.status, result };
    return result;
  }

  function tool(name: Name, description: string, schema: z.ZodType, sideEffect = false, traceKind?: 'verify') {
    const recovery = managed(name);
    const tool = defineTool({ name, description, schema, sideEffect, ...(traceKind ? { traceKind } : {}), run: (args, ctx) => execute(recovery, args, ctx),
      lookup: key => lookupReconcile(key, recovery) });
    return { tool, recovery };
  }
  const registered = [
    tool('list_files', 'List files in the prepared workspace.', empty),
    tool('read_file', 'Read an inclusive line range and the SHA-256 of the whole file. Both start_line and end_line are optional; omitting them reads the whole file. An end_line past the last line is clamped to the last line. The result\'s end_line and total_lines show whether the read is partial.', read),
    tool('search_code', 'Find literal text and matching line numbers in the workspace.', search),
    tool('apply_patch', 'Replace or delete whole files with matching hashes. Use absent for a new file.', patch, true),
    tool('run_command', 'Run an argument vector in the workspace sandbox.', command, true),
    tool('get_diff', 'Compare the current workspace files with their baseline.', empty),
    tool('finish', 'Submit the current workspace for independent runner verification.', empty, true, 'verify'),
  ];
  const extension: HarnessExtension = { name: 'coding', hooks: studyGuard ? studyGuard.extension.hooks! : [commandHook], async prepareContext(state) {
    const ids = (state.checkpoint as { artifactIds?: { tenantId: string; runId: string } }).artifactIds;
    if (ids?.runId !== sessionId || ids.tenantId !== binding.tenantId) throw Error('coding context binding mismatch');
    if (!staleView) return state;
    const signal = (state as { abortSignal: AbortSignal } & typeof state).abortSignal;
    await refresh(signal);
    return registry.applyToContext(state);
  } };
  const tools = registered.map(pair => pair.tool);
  const readNames = new Set(tools.filter(tool => !tool.sideEffect).map(tool => tool.name));
  function allowsRead(a: Approval, args: unknown) {
    return a.runId === sessionId && a.tenantId === binding.tenantId && readNames.has(a.tool) && a.argsHash === hash(args);
  }
  return { tools, extension, studyContext: studyGuard && { name: 'write-staleness-context', prepareContext: studyGuard.extension.prepareContext! }, adapters: registered, approvals: approval.approvals, allowsCommand: approval.allowsCommand, allowsRead };
}
