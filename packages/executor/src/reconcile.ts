import type { Client } from 'pg';
import { publishedLineage, type AssignmentRequest, type WorkspaceOwner } from './assignment.js';
import type { Checkpoint } from 'runtime/types';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson, fitsJsonb } from './canonicalJson.js';
import { exclusively, transaction, withLock } from './database.js';
import { attempt, claimSendPermit, checkOriginal, display, isClosed, loadRun, LostAuthority, readClaim, repairManual, sender, waiting, writeClaim, type Claim, type RunState, type Status } from './claims.js';
import { ExecutorError } from './fake.js';
import { reconcileFailpoint } from './failpoints.js';
import { randomUUID } from 'node:crypto';
import { actionKey, canonical } from 'runtime/actions';
import { readClosedPaid } from './closedPaid.js';
import { kernelScope } from './reconcileContext.js';
import { paidBinding } from './reconcileStore.js';
import type { ToolRecovery } from './reconcileTypes.js';
export { ReconcileStore } from './reconcileStore.js';
import { decide, materializeArgs, MARGIN_MS, MAX_ATTEMPTS, POLL_MS, reconcileKey, type InvestigationFact, type ReconcileBody, type ReconcileDeps, type ReconcileOutcome, type SubmitRequest } from './reconcileTypes.js';
import type { Operation } from './types.js';
export * from './reconcileTypes.js';

function faultCode(error: unknown): string {
  return error instanceof ExecutorError ? error.code : 'unclassified';
}
const now = (d: ReconcileDeps) => d.now?.() ?? new Date();
function checkAbort(d: ReconcileDeps): void {
  if (d.signal?.aborted) throw new ExecutorError('cancelled', 'reconciliation aborted');
}
function matches(row: Claim, run: RunState, req: SubmitRequest): boolean {
  const { binding, original, toolBinding } = row.result_json;
  return row.run_id === run.id && req.runId === run.id && run.tenant_id === binding.tenantId &&
    req.binding.tenantId === binding.tenantId && req.binding.runId === binding.runId &&
    req.binding.workspaceId === binding.workspaceId && req.toolKind === original.toolKind &&
    canonicalJson(req.args) === canonicalJson(original.args) &&
    req.operationIdToken === original.operationIdToken &&
    canonicalJson(req.toolBinding ?? null) === canonicalJson(toolBinding ?? null);
}
/** Register a direct job at the trusted scheduler, before handing work to a worker. */
export async function registerDirectRun(db: Client, runId: string, owner: WorkspaceOwner): Promise<void> {
  const registered = await exclusively(
    db,
    () => withLock(
      db, runId,
      () => transaction(db, async () => {
        const run = await loadRun(db, runId, true);
        if (isClosed(run) || run.status !== 'RUNNING') throw new LostAuthority('scheduler run is closed');
        await sender(db, owner, run);
        if ((await db.query('SELECT 1 FROM executor_enrollments WHERE run_id=$1', [runId])).rowCount)
          throw new LostAuthority('run belongs to an enrolled kernel');
        const saved = await db.query(
          'INSERT INTO executor_direct_runs(run_id,tenant_id,assignment_id) VALUES($1,$2,$3) ' +
          'ON CONFLICT(run_id) DO UPDATE SET run_id=EXCLUDED.run_id WHERE executor_direct_runs.tenant_id=EXCLUDED.tenant_id ' +
          'AND executor_direct_runs.assignment_id=EXCLUDED.assignment_id RETURNING run_id',
          [runId, run.tenant_id, owner.assignmentId]);
        if (saved.rowCount !== 1) throw new LostAuthority('scheduler binding mismatch');
        return true;
      })));
  if (!registered) throw new LostAuthority('scheduler run is busy');
}

async function directRegistration(
  db: Client, run: RunState, binding: { tenantId: string; runId: string; workspaceId: string; runner: string },
  journal: string) {
  const saved = await db.query<{ request: AssignmentRequest }>(
    'SELECT a.request FROM executor_direct_runs d ' +
    'JOIN executor_assignments a ON a.id=d.assignment_id WHERE d.tenant_id=$1 AND d.run_id=$2 ' +
    'AND NOT EXISTS(SELECT 1 FROM executor_enrollments n WHERE n.run_id=d.run_id)',
    [run.tenant_id, run.id]);
  const req = saved.rows[0]?.request;
  return req?.runner === binding.runner && req.journalId === journal &&
    req.binding.tenantId === binding.tenantId && req.binding.runId === binding.runId &&
    req.binding.workspaceId === binding.workspaceId;
}

async function reserve(
  req: SubmitRequest, run: RunState, d: ReconcileDeps, live: boolean, paidAssignment?: string
): Promise<Claim> {
  checkOriginal(req);
  const owner = d.owners.get(req.binding.workspaceId);
  if (!owner || (!paidAssignment && canonicalJson(owner.binding) !== canonicalJson(req.binding)))
    throw new LostAuthority('unassigned workspace');
  if (
    (run.status !== 'RUNNING' && !(live && run.status === 'NEEDS_APPROVAL')) || isClosed(run) ||
    (!live && (req.toolBinding || run.budget_json.pending?.length))) {
    throw new LostAuthority('run does not authorize dispatch');
  }
  const body = await transaction(d.db, async () => {
    const journalId = await sender(d.db, owner, run);
    if (paidAssignment) {
      const original = await publishedLineage(d.db, paidAssignment, owner.assignmentId, owner.binding, true);
      if (!original || original.journalId !== journalId || original.runner !== owner.runner ||
          canonical(original.binding) !== canonical(req.binding)) throw new LostAuthority('unproven paid assignment');
    }
    if (!live && !await directRegistration(d.db, run, { ...owner.binding, runner: owner.runner }, journalId))
      throw new LostAuthority('scheduler binding mismatch');
    const b: ReconcileBody = {
      v: 1,
      rev: 1,
      binding: {
        tenantId: req.binding.tenantId,
        runId: req.binding.runId,
        workspaceId: req.binding.workspaceId,
        runner: owner.runner,
        journalId,
        initialAssignmentId: paidAssignment ?? owner.assignmentId
      },
      ...(req.toolBinding ? { toolBinding: req.toolBinding } : {}),
      original: {
        policyVersion: d.policyVersion,
        toolKind: req.toolKind,
        args: req.args,
        expectedRevision: req.expectedRevision,
        timeoutMs: req.timeoutMs,
        ...(req.operationIdToken ? { operationIdToken: req.operationIdToken } : {})
      },
      attempts:
        [attempt(req.actionKey, 1, owner.binding.epoch, req.expectedRevision, req.timeoutMs, now(d))],
      resent: false
    };
    const inserted = await d.db.query(
      "INSERT INTO actions(action_key,run_id,tool,args_hash,status,result_json) VALUES($1,$2,'reconcile','reconcile','PENDING',$3) ON CONFLICT DO NOTHING",
      [reconcileKey(req.actionKey), req.runId, b]);
    if (inserted.rowCount !== 1) throw new LostAuthority('reconcile_raced');
    return b;
  });
  reconcileFailpoint('after_pending_commit', req.actionKey);
  return {
    action_key: reconcileKey(req.actionKey),
    run_id: run.id,
    tool: 'reconcile',
    args_hash: 'reconcile',
    status: 'PENDING',
    result_json: body
  };
}

async function drive(
  row: Claim, run: RunState, d: ReconcileDeps, fresh: boolean, live: boolean): Promise<ReconcileOutcome> {
  const key = row.action_key.slice(3), b = row.result_json.binding, owner = d.owners.get(b.workspaceId);
  if (row.run_id !== run.id || b.tenantId !== run.tenant_id)
    throw new ExecutorError('invalid_argument', 'claim belongs to another run');
  if (row.result_json.attempts.at(-1)!.phase === 'settled') {
    if (!live && row.result_json.outcome === 'manual') await repairManual(d.db, row);
    return display(row);
  }
  const canSend = !isClosed(run) &&
    (live ||
      (run.status === 'RUNNING' && !row.result_json.toolBinding && !run.budget_json.pending?.length &&
        await directRegistration(d.db, run, b, b.journalId)));
  // validClaim has already checked every earlier link's immutable never-started
  // receipt. A final unsent reservation therefore has no possible external effect.
  if (isClosed(run) && row.result_json.attempts.at(-1)!.sends === 0) {
    const next = structuredClone(row.result_json);
    next.outcome = 'receipt';
    next.reason = 'session_closed_before_send';
    next.attempts.at(-1)!.phase = 'settled';
    await writeClaim(d.db, row, next, 'FAILED', async () => {
      const locked = await loadRun(d.db, run.id, true);
      if (!isClosed(locked) || locked.tenant_id !== b.tenantId)
        throw new LostAuthority('run disposition changed');
    }, false);
    return display(row);
  }
  let fact: Exclude<InvestigationFact, { kind: 'unavailable' }> | undefined;
  const authorized = async () => {
    if (fact) {
      // Producer and tenure are trusted host registrations. Recheck their lease
      // in the same transaction as the settled fact.
      const proof = await d.db.query(
        'SELECT 1 FROM executor_investigations i JOIN executor_deployments leader ON leader.journal=i.journal AND leader.tenure::text=i.tenure ' +
        'WHERE i.id=$1 AND i.tenure=$2 AND i.journal=$3 ' +
        'AND run_id=$4 AND action_key=$5 AND operation_id=$6 AND epoch=$7 AND valid_until>clock_timestamp() FOR SHARE',
        [
          fact.requestId, fact.tenure, b.journalId, run.id, key, row.result_json.attempts.at(-1)!.operationId,
          fact.epoch
        ]);
      if (!proof.rowCount) throw new LostAuthority('investigation fenced');
    } else {
      if (
        !owner || owner.runner !== b.runner || owner.binding.runId !== b.runId ||
        owner.binding.epoch < row.result_json.attempts.at(-1)!.epoch)
        throw new LostAuthority('stale sender');
      await sender(d.db, owner, run, b.journalId);
    }
  };
  const mutate = async (status: Status, update: (next: ReconcileBody) => void) => {
    const next = structuredClone(row.result_json);
    update(next);
    await writeClaim(d.db, row, next, status, authorized, live);
  };
  async function settle(
    kind: 'receipt' | 'resent' | 'manual', reason?: string, op?: Operation, diagnostic?: string) {
    const status = kind === 'manual' ? 'UNKNOWN' : op?.status === 'SUCCEEDED' ? 'SUCCEEDED' : 'FAILED';
    await mutate(status, n => {
      n.outcome = kind;
      if (reason)
        n.reason = reason;
      else
        delete n.reason;
      if (diagnostic)
        n.runnerError = diagnostic;
      else
        delete n.runnerError;
      if (op) {
        // The immutable receipt retains the original bytes when PostgreSQL
        // cannot represent the optional inline result.
        const terminal = { ...op };
        if (terminal.receiptRef && !fitsJsonb(terminal.result)) delete terminal.result;
        n.operation = terminal;
        n.attempts.at(-1)!.terminal = terminal;
        n.attempts.at(-1)!.runnerStatus = op.status;
      }
      n.attempts.at(-1)!.phase = 'settled';
    });
    return display(row);
  }
  const pending = async (reason: string) => {
    await mutate('UNKNOWN', n => {
      n.outcome = 'pending';
      n.reason = reason;
    });
    return display(row);
  };
  let op: Operation | null = null, send = fresh, proofRequested = false, finalInspect = false;
  let observedAt = 0;
  const sent = new Set<string>();
  for (; ;) {
    const body = row.result_json, a = body.attempts.at(-1)!;
    if (!send && !finalInspect) {
      checkAbort(d);
      observedAt = now(d).getTime();
      try {
        fact = undefined;
        await authorized();
      } catch (error) {
        if (!(error instanceof LostAuthority)) throw error;
        checkAbort(d);
        const evidence = await d.facts?.inspect(body, a);
        if (!evidence || evidence.kind === 'unavailable') return waiting(key, 'lease_fenced', row);
        fact = evidence;
        if (evidence.kind === 'retired-absent') return settle('manual', 'workspace_retired');
        op = evidence.operation;
      }
      if (!fact) {
        try {
          checkAbort(d);
          op = await d.executor.inspectOperation(owner!.binding, a.operationId);
        } catch (error) {
          if (faultCode(error) === 'workspace_retired') return settle('manual', 'workspace_retired');
          return waiting(key, faultCode(error), row);
        }
      }
    }
    finalInspect = false;
    if (op && op.operationId !== a.operationId) return waiting(key, 'runner_identity_mismatch', row);
    const action = send ? { kind: 'resend-same' as const } : decide(op, now(d).getTime(), a);
    send = false;
    if (action.kind === 'receipt') {
      if (!op?.receiptRef) return waiting(key, 'missing_terminal_receipt', row);
      reconcileFailpoint(
        'after_reply_before_succeeded',
        JSON.stringify({ operationId: a.operationId, status: op!.status, receipt: op!.receiptRef }));
      return settle(body.resent ? 'resent' : 'receipt', undefined, op!);
    }
    if (action.kind === 'manual') return settle('manual', action.reason, op ?? undefined, op?.error?.message);
    if (action.kind === 'wait') return waiting(key, action.reason, row);
    if (action.kind === 'resend-new-attempt') {
      if (!op?.receiptRef) return waiting(key, 'missing_never_started_receipt', row);
      if (isClosed(run)) return settle('receipt', 'session_closed_before_send', op);
      if (a.n >= MAX_ATTEMPTS) return settle('manual', 'attempts_exhausted', op);
      const terminal = op;
      await mutate('PENDING', n => {
        const previous = n.attempts.at(-1)!;
        Object.assign(
          previous, { phase: 'settled', runnerStatus: 'CANCELLED', proof: 'never_started', terminal });
        n.attempts.push(attempt(
          key, previous.n + 1, owner?.binding.epoch ?? a.epoch, terminal.afterRevision ?? a.expectedRevision,
          n.original.timeoutMs, now(d)));
        n.resent = true;
        delete n.reason;
        delete n.outcome;
      });
      reconcileFailpoint('after_attempt_reserved', row.result_json.attempts.at(-1)!.operationId);
      proofRequested = false;
      fresh = false;
      op = null;
      continue;
    }
    if (action.kind === 'poll' || action.kind === 'cancel-for-proof') {
      const seen = op!;
      if (a.runnerStatus !== seen.status)
        await mutate('UNKNOWN', n => {
          n.attempts.at(-1)!.runnerStatus = seen.status;
        });
      if (action.kind === 'poll') {
        checkAbort(d);
        try {
          if (d.sleep)
            await d.sleep(POLL_MS);
          else
            await delay(POLL_MS, undefined, { signal: d.signal });
        } catch (error) {
          checkAbort(d);
          throw error;
        }
        continue;
      }
      if (fact || !canSend || proofRequested || !['run_command', 'verify'].includes(body.original.toolKind)) {
        return settle('manual', seen.error?.message || 'runner_unknown', seen, seen.error?.message);
      }
      proofRequested = true;
      checkAbort(d);
      await authorized();
      try {
        checkAbort(d);
        op = await d.executor.cancelOperation(owner!.binding, a.operationId);
      } catch (error) {
        if (faultCode(error) === 'reconciliation_required')
          return settle('manual', 'reconciliation_required', seen, seen.error?.message);
        return waiting(key, faultCode(error), row);
      }
      finalInspect = true;
      continue;
    }
    if (isClosed(run)) {
      if (a.sends === 0 || action.kind === 'renew-window-same' && observedAt > a.deadlineMs + MARGIN_MS)
        return settle('receipt', 'session_closed_before_send');
      return waiting(key, 'session_closed', row);
    }
    if (!canSend || fact || body.original.policyVersion !== d.policyVersion)
      return waiting(key, 'dispatch_not_authorized', row);
    if (sent.has(a.operationId)) return waiting(key, 'start_uncertain', row);
    if (action.kind === 'renew-window-same' && observedAt <= a.deadlineMs + MARGIN_MS) continue;
    checkAbort(d);
    const permit = async () => {
      if (!live || !body.toolBinding) return;
      const scope = kernelScope.getStore();
      if (!scope || !await scope.revalidate(await paidBinding(scope, key)))
        throw new LostAuthority('dispatch_not_authorized');
    };
    await permit();
    const authorizeSend = async () => {
      if (!live) {
        const current = await loadRun(d.db, run.id, true);
        if (current.status !== 'RUNNING' || current.budget_json.result || current.budget_json.pending?.length ||
          !await directRegistration(d.db, current, b, b.journalId))
          throw new LostAuthority('dispatch_not_authorized');
      }
      await authorized();
    };
    await claimSendPermit(d.db, row, authorizeSend, {
      epoch: owner!.binding.epoch,
      time: now(d),
      renewWindow: action.kind === 'renew-window-same',
      replay: !fresh,
      live,
    });
    checkAbort(d);
    const current = row.result_json.attempts.at(-1)!;
    await permit();
    sent.add(current.operationId);
    try {
      checkAbort(d);
      op = await d.executor.startOperation({
        binding: owner!.binding,
        operationId: current.operationId,
        expectedRevision: current.expectedRevision,
        toolKind: body.original.toolKind,
        args: materializeArgs(body.original, current.operationId),
        deadlineMs: current.deadlineMs
      });
    } catch (error) {
      const code = faultCode(error);
      if (code === 'conflict') return settle('manual', 'runner_conflict', undefined, code);
      if (code !== 'invalid_argument')
        return pending(code === 'runner_start_uncertain' ? 'start_uncertain' : code);
      checkAbort(d);
      await authorized();
      try {
        checkAbort(d);
        op = await d.executor.inspectOperation(owner!.binding, current.operationId);
      } catch (inspectError) {
        if (faultCode(inspectError) === 'workspace_retired') return settle('manual', 'workspace_retired');
        return pending(faultCode(inspectError));
      }
      if (!op) {
        if (current.sends === 1 && now(d).getTime() < current.deadlineMs)
          return settle('receipt', 'invalid_argument');
        return pending('start_uncertain');
      }
    }
    finalInspect = true;
  }
}

async function submit(
  req: SubmitRequest, d: ReconcileDeps, live: boolean, paidAssignment?: string): Promise<ReconcileOutcome> {
  reconcileKey(req.actionKey);
  checkAbort(d);
  return exclusively(d.db, async () => {
    const work = async () => withLock(d.db, 'holdfast-reconcile:' + req.actionKey, async () => {
      const run = await loadRun(d.db, req.runId);
      let row = await readClaim(d.db, req.actionKey);
      try {
        if (row && !matches(row, run, req)) return waiting(req.actionKey, 'request_mismatch');
        const fresh = !row;
        row ??= await reserve(req, run, d, live, paidAssignment);
        return await drive(row, run, d, fresh && !paidAssignment, live);
      } catch (error) {
        if (error instanceof LostAuthority) return waiting(req.actionKey, error.message, row);
        throw error;
      }
    });
    return (live ? await work() : await withLock(d.db, req.runId, work)) ?? waiting(req.actionKey, 'busy');
  });
}
export function submitOperation(req: SubmitRequest, d: ReconcileDeps): Promise<ReconcileOutcome> {
  return submit(req, d, false);
}
export async function submitFromTool(req: SubmitRequest, d: ReconcileDeps): Promise<ReconcileOutcome> {
  const scope = kernelScope.getStore(), pin = scope?.pinned.get(req.actionKey);
  if (scope?.runId !== req.runId || !pin || canonicalJson(pin) !== canonicalJson(req))
    throw new ExecutorError('ACTION_UNKNOWN', 'no authorized paid tool binding');
  const signal = d.signal ? AbortSignal.any([scope.signal, d.signal]) : scope.signal;
  const outcome = await submit(req, { ...d, db: scope.db, signal }, true);
  scope.deliveryKey = req.actionKey;
  return outcome;
}
export async function recoverRun(runId: string, d: ReconcileDeps): Promise<ReconcileOutcome[]> {
  checkAbort(d);
  return exclusively(
    d.db,
    async () =>
      await withLock(d.db, runId, async () => {
        const run = await loadRun(d.db, runId);
        const rows = await d.db.query(
          "SELECT action_key FROM actions WHERE run_id=$1 AND tool='reconcile' AND args_hash='reconcile' ORDER BY action_key",
          [runId]);
        const outcomes: ReconcileOutcome[] = isClosed(run) ? await readClosedPaid(d.db, run.id) : [];
        for (const { action_key: id } of rows.rows) {
          const key = String(id).slice(3);
          const result = await withLock(d.db, 'holdfast-reconcile:' + key, async () => {
            const row = await readClaim(d.db, key);
            if (!row) throw new Error('reconcile claim disappeared');
            try {
              return await drive(row, await loadRun(d.db, runId), d, false, false);
            } catch (error) {
              if (error instanceof LostAuthority) return waiting(key, error.message, row);
              throw error;
            }
          });
          outcomes.push(result ?? waiting(key, 'busy'));
        }
        return outcomes;
      }) ?? []);
}

/** Return the committed intent, including its original workspace revision, only
 * to the adapter handling this enrolled kernel call. */
export async function reservedToolIntent(key: string, adapter: ToolRecovery) {
  const scope = kernelScope.getStore();
  if (!scope || scope.adapters.get(adapter.tool) !== adapter)
    throw new ExecutorError('ACTION_UNKNOWN', 'no enrolled tool adapter');
  const pin = await paidBinding(scope, key);
  if (pin.tool !== adapter.tool || !await scope.revalidate(pin))
    throw new ExecutorError('ACTION_UNKNOWN', 'tool reservation is no longer authorized');
  const signal = adapter.deps.signal ? AbortSignal.any([scope.signal, adapter.deps.signal]) : scope.signal;
  return { request: pin.request, signal, callId: pin.callId, seq: pin.seq, sourceDigest: pin.sourceDigest };
}

/** Called only by the enrolled tool's authorized kernel lookup. A paid call must
 * never return the kernel's generic done sentinel or reserve another unit. */
export async function lookupReconcile(key: string, adapter: ToolRecovery): Promise<'done' | 'absent'> {
  const scope = kernelScope.getStore();
  if (!scope || scope.adapters.get(adapter.tool) !== adapter)
    throw new ExecutorError('ACTION_UNKNOWN', 'unbound executor lookup');
  if (scope.deliveryKey === key)
    throw new ExecutorError('ACTION_UNKNOWN', 'dispatch requires later reconciliation');
  const pin = await paidBinding(scope, key);
  const run = await scope.session.load();
  const call = (run?.budgetJson as Checkpoint | undefined)?.pending[0];
  const bare = await scope.session.action(key);
  if (
    !run || run.tenantId !== pin.tenantId || !call || call.name !== adapter.tool || call.id !== pin.callId ||
    actionKey(scope.runId, call.seq, call.name, call.args) !== key || !bare ||
    !['PENDING', 'UNKNOWN'].includes(bare.status) || !await scope.revalidate(pin))
    throw new ExecutorError('ACTION_UNKNOWN', 'paid action cannot be replayed');
  // Use the execution-time pin. The workspace's current revision can already
  // reflect the external side effect that we are trying to recover.
  const db = scope.db;
  const existing = await exclusively(db, () => readClaim(db, key));
  if (!existing) {
    const reconstructed = await adapter.fromPending(scope.runId, key, call.args);
    const original = pin.request.binding;
    const installed = adapter.deps.owners.get(original.workspaceId)?.binding;
    if ((canonical(reconstructed.binding) !== canonical(original) && canonical(reconstructed.binding) !== canonical(installed ?? null)) ||
        canonical({ ...reconstructed, binding: original }) !== canonical(pin.request))
      throw new ExecutorError('ACTION_UNKNOWN', 'executor intent changed');
  }
  scope.pinned.set(key, pin.request);
  const signal = adapter.deps.signal ? AbortSignal.any([scope.signal, adapter.deps.signal]) : scope.signal;
  const outcome = await submit(pin.request, { ...adapter.deps, db, signal }, true, pin.assignmentId);
  if (outcome.outcome !== 'receipt' && outcome.outcome !== 'resent')
    throw new ExecutorError('ACTION_UNKNOWN', outcome.reason ?? 'unsettled executor intent');
  const settled = await exclusively(db, () => readClaim(db, key));
  if (!settled || canonical(display(settled)) !== canonical(outcome))
    throw new ExecutorError('ACTION_UNKNOWN', 'missing settled receipt');
  scope.deliveryKey = key;
  const rendered = canonical(await adapter.render(outcome) ?? null);
  const generation = randomUUID();
  await exclusively(
    db,
    () => transaction(db, async () => {
      if (!await scope.revalidate(pin)) throw new LostAuthority('delivery authorization changed');
      const handoff = await db.query(
        "UPDATE actions AS a SET status='SUCCEEDED',result_json=$5::jsonb,updated_at=clock_timestamp() " +
        "FROM actions AS rc WHERE a.run_id=$1 AND a.action_key=$2 AND a.tool=$3 AND a.args_hash=$4 AND " +
        "(a.status IN ('PENDING','UNKNOWN') OR (a.status='SUCCEEDED' AND a.result_json=$5::jsonb)) " +
        "AND rc.run_id=a.run_id AND rc.action_key='rc:'||a.action_key AND rc.status IN ('SUCCEEDED','FAILED') " +
        "AND rc.result_json->>'rev'=$6 AND rc.tool='reconcile' AND rc.args_hash='reconcile'",
        [scope.runId, key, adapter.tool, pin.argsHash, rendered, String(settled.result_json.rev)]);
      if (handoff.rowCount !== 1) throw new LostAuthority('paid result handoff lost');
    }));
  reconcileFailpoint('after_paid_handoff', key);
  scope.delivered = { key, generation };
  throw new ExecutorError('ACTION_UNKNOWN', 'reload committed tool result');
}

export { openExecutorHost, createExecutorSessions } from './reconcileHost.js';
