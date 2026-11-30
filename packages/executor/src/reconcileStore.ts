import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { actionKey, canonical, hash } from 'runtime/actions';
import { cancelFrame } from 'runtime/frames';
import { PostgresStore, type EventInput, type RunSession } from 'runtime/store';
import type { Approval, Checkpoint, RunResult } from 'runtime/types';
import { publishedLineage, type AssignmentRequest } from './assignment.js';
import { transaction } from './database.js';
import { checkOriginal, sender } from './claims.js';
import { ExecutorError } from './fake.js';
import { reconcileFailpoint } from './failpoints.js';
import { kernelScope, validAuthorizationSource, type AuthorizationSource, type Enrollment, type KernelScope, type PaidBinding } from './reconcileContext.js';
import type { Client } from 'pg';
import type { ToolRecovery } from './reconcileTypes.js';
import { facadeConnectionString, withClient } from './sessionSchema.js';

// Only the authenticated session composition creates entries. Its callbacks read
// current policy/decisions while the kernel owns the ordinary run lock.
export interface KernelEntry {
  runId: string;
  tenantId: string;
  recipe: string;
  digest: string;
  signal: AbortSignal;
  enter(session: RunSession, enrollment: Enrollment): Promise<void>;
  authorization(binding: Approval, effectiveArgs: unknown, prior?: AuthorizationSource):
    Promise<AuthorizationSource | null>;
  staging?: { id: string; expectedGeneration: string; entered?: boolean; failure?: string };
  approvals?: Approval[];
}
export const activeEntry = new AsyncLocalStorage<KernelEntry>();
// A mounted C1 route creates its UUID internally. The authenticated wrapper
// supplies a single-use resolver for that route's actual first run ID.
export const mountedEntry = new AsyncLocalStorage<(id: string) => Promise<KernelEntry>>();

type ManagedCheckpoint = Checkpoint & {
  executorPauseGeneration?: string;
  executorDeliveryKey?: string;
  executorReload?: { key: string; generation: string };
  executorStage?: string;
};
const refuse = (message: string): never => {
  throw new ExecutorError('ACTION_UNKNOWN', message);
};
const asResult = (result: unknown): Partial<RunResult> | undefined =>
  typeof result === 'object' && result !== null ? result as Partial<RunResult> : undefined;

class ReloadUnsettledCall extends Error {}

export class ReconcileStore extends PostgresStore {
  private readonly physical: PostgresStore;
  constructor(physicalUrl: string, private readonly adapters: ReadonlyMap<string, ToolRecovery>) {
    super(facadeConnectionString(physicalUrl));
    this.physical = new PostgresStore(physicalUrl);
  }

  override async withRun<T>(id: string, work: (session: RunSession) => Promise<T>): Promise<T | undefined> {
    const entry = activeEntry.getStore() ?? await mountedEntry.getStore()?.(id);
    return this.physical.withRun(id, async session => {
      if (!entry || entry.runId !== id) return work(session);
      entry.signal.throwIfAborted();
      if (entry.staging) {
        const stage = entry.staging, run = await session.load();
        const cp = run?.budgetJson as ManagedCheckpoint | undefined;
        // The mounted route takes this lock separately to stage, drive, and
        // sometimes restore its snapshot. Only its own still-current stage
        // can authorize a later pass. A superseding pause or cancel wins.
        if (
          run?.status !== 'NEEDS_APPROVAL' || !cp ||
          (cp.executorStage !== stage.id &&
            (stage.entered || !stage.expectedGeneration ||
              cp.executorPauseGeneration !== stage.expectedGeneration)))
          return undefined;
        stage.entered = true;
      }
      return withClient(this.physical.connectionString, async db => {
        const result = await db.query<Enrollment>(
          'SELECT * FROM public.executor_enrollments WHERE run_id=$1 AND tenant_id=$2', [id, entry.tenantId]);
        const enrollment = result.rows[0];
        if (
          !enrollment || enrollment.recipe !== entry.recipe || enrollment.digest !== entry.digest ||
          enrollment.task.tenantId !== entry.tenantId)
          return refuse('executor enrollment mismatch');
        await entry.enter(session, enrollment);
        const inherited = cancelFrame.getStore();
        const signals = [entry.signal, session.signal];
        if (inherited) signals.push(inherited);
        const scope: KernelScope = {
          runId: id,
          session,
          signal: AbortSignal.any(signals),
          db,
          enrollment,
          adapters: this.adapters,
          pinned: new Map(),
          async revalidate(pin) {
            entry.signal.throwIfAborted();
            session.signal.throwIfAborted();
            if (pin.runId !== id || pin.recipeDigest !== enrollment.digest || pin.tenantId !== entry.tenantId)
              return false;
            const run = await session.load();
            const call = (run?.budgetJson as Checkpoint | undefined)?.pending[0];
            if (
              !call || call.id !== pin.callId ||
              actionKey(id, call.seq, call.name, call.args) !== pin.actionKey)
              return false;
            const source = await entry.authorization(approvalOf(pin), call.args, pin.source);
            return source !== null && canonical(source) === canonical(pin.source);
          }
        };
        this.wrapSession(session, entry, scope);
        return kernelScope.run(scope, async () => {
          const consumed = new Set<string>();
          for (; ;) {
            delete scope.delivered;
            let value: T;
            try {
              value = await work(session);
            } catch (error) {
              if (error instanceof ReloadUnsettledCall) continue;
              throw error;
            }
            const delivered = scope.delivered as KernelScope['delivered'];
            const pause = asResult(value);
            if (
              entry.staging &&
              (pause?.errorCode === 'RUN_INPUT_MISMATCH' || pause?.errorCode === 'STORE_ERROR'))
              entry.staging.failure = pause.errorCode;
            if (
              !delivered || consumed.has(delivered.key) || entry.signal.aborted || session.signal.aborted ||
              pause?.status !== 'NEEDS_APPROVAL' || pause.errorCode !== 'ACTION_UNKNOWN' ||
              pause.approval?.actionKey !== delivered.key)
              return value;
            const run = await session.load();
            const cp = run?.budgetJson as ManagedCheckpoint | undefined;
            const lead = cp?.pending[0];
            if (
              !lead || run?.status !== 'RUNNING' || cp?.result ||
              cp?.executorReload?.generation !== delivered.generation ||
              cp.executorReload.key !== delivered.key ||
              actionKey(id, lead.seq, lead.name, lead.args) !== delivered.key ||
              (await session.action(delivered.key))?.status !== 'SUCCEEDED')
              return value;
            const pin = await paidBinding(scope, delivered.key);
            if (!await scope.revalidate(pin)) return value;
            consumed.add(delivered.key);
          }
        });
      });
    });
  }

  private wrapSession(session: RunSession, entry: KernelEntry, scope: KernelScope) {
    const enrollment = scope.enrollment;
    const mark = session.markAction.bind(session);
    session.markAction = async (key, status, result) => {
      if (status === 'FAILED' && scope.deliveryKey === key) {
        // A pure tool normally fails locally. Its managed dispatch can still
        // have a runner receipt. Re-enter the kernel at the paid UNKNOWN row
        // to pause normally without another send, charge or SessionEnd hook.
        await mark(key, 'UNKNOWN');
        throw new ReloadUnsettledCall();
      }
      await mark(key, status, result);
      if (status === 'SUCCEEDED' && scope.deliveryKey === key) delete scope.deliveryKey;
    };
    const reserve = session.reserveAction.bind(session);
    session.reserveAction = async (cp, key, tool, argsHash, step, extras) => {
      const adapter = this.adapters.get(tool);
      if (!adapter) return reserve(cp, key, tool, argsHash, step, extras);
      const call = cp.pending[0];
      if (
        !call || call.name !== tool || call.seq !== step.seq || hash(call.args) !== argsHash ||
        actionKey(scope.runId, call.seq, tool, call.args) !== key || step.kind !== 'tool' ||
        step.status !== 'PENDING' ||
        canonical(step.payload) !== canonical({ id: call.id, name: tool, args: call.args }))
        refuse('invalid paid reservation');
      const approval:
        Approval = { tenantId: enrollment.tenant_id, runId: scope.runId, tool, argsHash, actionKey: key };
      const source = await entry.authorization(approval, call!.args);
      if (!validAuthorizationSource(source)) return refuse('executor reservation lacks current authority');
      const request = await adapter.pinIntent(scope.runId, key, call!.args, scope.signal);
      checkOriginal(request);
      const expected = { tool, argsHash, adapterVersion: adapter.adapterVersion };
      const owner = adapter.deps.owners.get(request.binding.workspaceId);
      if (
        !owner || request.runId !== scope.runId || request.actionKey !== key ||
        request.binding.tenantId !== approval.tenantId ||
        canonical(request.toolBinding ?? null) !== canonical(expected) ||
        canonical(owner.binding) !== canonical(request.binding))
        return refuse('invalid executor binding');
      const pin: PaidBinding = {
        ...approval,
        seq: call!.seq,
        callId: call!.id,
        recipe: enrollment.recipe,
        recipeDigest: enrollment.digest,
        assignmentId: owner.assignmentId,
        protocol: 'claim-before-send/v1',
        adapterVersion: adapter.adapterVersion,
        source,
        request
      };
      // Hold the lease and publication rows stable until the kernel commits the
      // charge and pin together on its own connection.
      await transaction(scope.db, async () => {
        const journal = await sender(scope.db, owner, enrollment);
        const origin = await publishedLineage(scope.db, enrollment.assignment_id, owner.assignmentId, request.binding, true);
        if (!origin || origin.journalId !== journal || origin.runner !== owner.runner)
          return refuse('unproven executor assignment');
        await reserve(cp, key, tool, argsHash, step, {
          ...extras, events: [...(extras?.events ?? []), { type: 'executor_reservation', payload: pin }]
        });
      });
      scope.pinned.set(key, structuredClone(request));
      reconcileFailpoint('after_paid_reservation', key);
    };

    const capture = async (cp: ManagedCheckpoint, status: string, existing: EventInput[] = []) => {
      const events = [...existing], result = cp.result, key = result?.approval?.actionKey;
      const delivered = scope.delivered;
      delete cp.executorDeliveryKey;
      if (
        delivered && delivered.key === key && result?.errorCode === 'ACTION_UNKNOWN' &&
        (await session.action(delivered.key))?.status === 'SUCCEEDED') {
        cp.executorReload = { ...delivered };
        delete cp.executorPauseGeneration;
        delete cp.result;
        return { status: 'RUNNING', events };
      }
      delete cp.executorReload;
      if (status === 'NEEDS_APPROVAL' && result?.status === 'NEEDS_APPROVAL') {
        cp.executorPauseGeneration = randomUUID();
        delete cp.executorStage;
        events.push({
          type: 'waiting_approval',
          payload: {
            generation: cp.executorPauseGeneration,
            errorCode: result.errorCode,
            ...(key ? { actionKey: key } : {})
          }
        });
      } else if (status === 'NEEDS_APPROVAL' && !result && entry.staging) {
        const old = (await session.load())?.budgetJson as ManagedCheckpoint | undefined;
        if (old?.executorStage !== entry.staging.id) {
          if (!old?.executorPauseGeneration || old.executorPauseGeneration !== entry.staging.expectedGeneration)
            refuse('resume generation changed');
          const ask = old!.pending.find(c => c.hooked === 'ask' && cp.pending.some(p => p.id === c.id));
          const approval = old!.result?.approval ??
            (ask ? {
              tenantId: enrollment.tenant_id,
              runId: scope.runId,
              tool: ask.name,
              argsHash: hash(ask.args),
              actionKey: actionKey(scope.runId, ask.seq, ask.name, ask.args)
            } :
              undefined);
          events.push({
            type: 'resume_accepted',
            payload: {
              requestId: entry.staging.id,
              generation: entry.staging.expectedGeneration,
              ...(approval ? { approval } : {})
            }
          });
        }
        delete cp.executorPauseGeneration;
        cp.executorStage = entry.staging.id;
      } else {
        delete cp.executorPauseGeneration;
        delete cp.executorStage;
      }
      return { status, events };
    };
    const save = session.save.bind(session), create = session.createHarnessRun.bind(session);
    session.save = async (checkpoint, status = 'RUNNING', step, extras) => {
      const cp = structuredClone(checkpoint);
      const saved = await capture(cp, status, extras?.events);
      if (step?.kind === 'tool' && step.status === 'SUCCEEDED') {
        const result = step.payload as { name: string; id: string };
        const presentation = this.adapters.get(result.name)?.presentationEvents;
        const message = cp.messages.at(-1);
        if (presentation && message?.role === 'tool' && message.toolCallId === result.id) {
          saved.events.push(...await presentation(scope.runId, step.seq, result.id, message.content));
        }
      }
      await save(cp, saved.status, step, { ...extras, events: saved.events });
      if (saved.status === 'RUNNING' && step?.kind === 'tool' && step.status === 'SUCCEEDED') {
        const payload = step.payload as {
          name?: string;
          args?: unknown
        };
        if (payload.name && this.adapters.has(payload.name))
          reconcileFailpoint(
            'after_tool_step_commit', actionKey(scope.runId, step.seq, payload.name, payload.args));
      }
    };
    session.createHarnessRun = async (tenant, checkpoint, info, status, extras) => {
      const cp = structuredClone(checkpoint);
      const saved = await capture(cp, status, extras.events);
      await create(tenant, cp, info, saved.status, { ...extras, events: saved.events });
    };
  }
}

export function approvalOf(pin: PaidBinding): Approval {
  const { tenantId, runId, actionKey, tool, argsHash } = pin;
  return { tenantId, runId, actionKey, tool, argsHash };
}

interface ReservationEvidence {
  pin: PaidBinding;
  step: { id: string; name: string; args: unknown };
  tool: string;
  args_hash: string;
}

/** Both discovery and the live lookup validate the original host enrollment
 * against independent action, step and workspace records. */
export async function paidAssignment(
  db: Client, evidence: ReservationEvidence, n: Enrollment, key: string, adapter?: ToolRecovery): Promise<AssignmentRequest | undefined> {
  const { pin, step, tool, args_hash } = evidence;
  if (
    !pin?.request?.binding || !validAuthorizationSource(pin.source) || !step || !adapter ||
    pin.protocol !== 'claim-before-send/v1' || pin.runId !== n.run_id || pin.tenantId !== n.tenant_id ||
    pin.recipe !== n.recipe || pin.recipeDigest !== n.digest ||
    pin.actionKey !== key || pin.tool !== tool || adapter.adapterVersion !== pin.adapterVersion ||
    pin.callId !== step.id || step.name !== tool || hash(step.args) !== args_hash ||
    pin.argsHash !== args_hash || actionKey(n.run_id, pin.seq, tool, step.args) !== key ||
    pin.request.runId !== n.run_id || pin.request.actionKey !== key ||
    pin.request.binding.tenantId !== n.tenant_id ||
    canonical(pin.request.toolBinding ?? null) !==
    canonical({ tool, argsHash: args_hash, adapterVersion: pin.adapterVersion }))
    return;
  try {
    checkOriginal(pin.request);
  } catch (error) {
    if (error instanceof ExecutorError) return;
    throw error;
  }
  return publishedLineage(db, n.assignment_id, pin.assignmentId, pin.request.binding);
}

export async function paidBinding(scope: KernelScope, key: string): Promise<PaidBinding & { sourceDigest: string }> {
  const rows = await scope.db.query<ReservationEvidence>(
    "SELECT v.payload_json AS pin,s.payload_json AS step,a.tool,a.args_hash FROM public.run_events v " +
    "JOIN public.steps s ON s.run_id=v.run_id AND s.seq::text=v.payload_json->>'seq' AND s.kind='tool' " +
    "JOIN public.actions a ON a.run_id=v.run_id AND a.action_key=$2 " +
    "WHERE v.run_id=$1 AND v.type='executor_reservation' AND v.payload_json->>'actionKey'=$2",
    [scope.runId, key]);
  if (rows.rowCount !== 1) return refuse('missing or ambiguous paid binding');
  const evidence = rows.rows[0]!;
  const assignment = await paidAssignment(scope.db, evidence, scope.enrollment, key, scope.adapters.get(evidence.tool));
  if (!assignment)
    return refuse('contradictory paid binding');
  return { ...evidence.pin, sourceDigest: assignment.sourceDigest };
}
