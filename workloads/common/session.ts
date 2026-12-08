import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ModelClient } from '../../packages/models/src/types.js';
import type { ArtifactStore } from '../../packages/context/src/artifacts.js';
import type { HoldfastEvidenceRegistry } from '../../packages/context/src/evidence.js';
import { contextExtension, type CompactionRequest } from '../../packages/context/src/tools.js';
import { OFFLOAD_LIMITS, offloadToolResult } from '../../packages/context/src/offload.js';
import type { SpawnResult } from '../../packages/agents/src/spawn.js';
import { runHooks, type Hook } from '../../packages/runtime/src/hooks.js';
import { settleChild } from '../../packages/agents/src/budget.js';
import { kernelScope } from '../../packages/executor/src/reconcileContext.js';
import { withClient } from '../../packages/executor/src/sessionSchema.js';
import type { AgentDefinition } from '../../packages/agents/src/definitions.js';
import { buildStableSystem, hookEvents, type HarnessCheckpoint, type HarnessExtension } from '../../packages/runtime/src/kernel.js';
import type { Profile } from '../../packages/runtime/src/profiles.js';
import { cancelFrame } from '../../packages/runtime/src/frames.js';
import { canonical } from '../../packages/runtime/src/actions.js';
import type { PostgresStore, RunSession } from '../../packages/runtime/src/store.js';
import type { Approval, Budget, Checkpoint } from '../../packages/runtime/src/types.js';
import type { Tool, ToolContext } from '../../packages/runtime/src/tools.js';
import { saasSessionWorkload, writeStalenessProfiles } from './saasStaleness.js';

export const publishedWorkloadProfiles = [
  ...writeStalenessProfiles,
  'C3-compact-dyn', 'C3-reset-dyn', 'C4-compact-dyn', 'C4-reset-dyn',
];

export interface SessionWorkloadInput {
  runId: string;
  tenantId: string;
  profile: Profile;
  /** Trusted inputs before a workload renames or wraps its tools. */
  tools: Tool[];
  /** Published names granted to this child by the spawning kernel. */
  capabilities?: readonly string[];
  approvals: readonly Approval[];
  signal: AbortSignal;
  evidence(): HoldfastEvidenceRegistry;
}

export interface SessionWorkload {
  tools: Tool[];
  extensions: HarnessExtension[];
  /** Timing iii only. Compose passes it to context. Without a factory, child bindings drop it; with one, the factory rebuilds it per child (W profiles have no subagents). */
  compaction?: CompactionRequest;
}

/** In-process host configuration, rebuilt from the saved profile for each resume. */
export type SessionWorkloadFactory = (input: SessionWorkloadInput) => SessionWorkload | Promise<SessionWorkload>;

export async function composeSessionWorkload(
  input: SessionWorkloadInput, artifacts: ArtifactStore, model: ModelClient, factory?: SessionWorkloadFactory,
): Promise<SessionWorkload> {
  const { profile, capabilities } = input;
  const study = writeStalenessProfiles.includes(profile.name);
  const bind = factory ?? (study ? saasSessionWorkload : undefined);
  const workload = bind ? await bind(input) : { tools: input.tools, extensions: [] };
  const tools = capabilities ? workload.tools.filter(tool => capabilities.includes(tool.name)) : workload.tools;
  if (!profile.offload && profile.context === 'none') return { tools, extensions: workload.extensions };

  // Even the W0 control needs observation IDs for identifying a citing summary.
  const wantsEvidence = study || profile.hooks.includes('evidence-stale-view') || profile.hooks.includes('evidence-precondition');
  const context = contextExtension({
    store: artifacts, mode: profile.context, offload: profile.offload,
    ...(wantsEvidence ? { evidence: input.evidence() } : {}),
    ...(workload.compaction ? { requestCompaction: workload.compaction } : {}),
  }, model);
  return { tools, extensions: [context, ...workload.extensions] };
}

export function childSessionProfile(parent: Profile, grant: Budget): Profile {
  // A published file digest describes the root. Spawn fingerprints the derived fields.
  const { sha256: _digest, ...fields } = parent as Profile & { sha256?: string };
  return { ...fields, systemPrompt: true, budget: grant };
}

// A reservation can be cancelled before an asynchronous factory returns. Only
// the lock holder may write the terminal row. Late factory results are discarded.
async function prepareUntilCancelled(input: SessionWorkloadInput, artifacts: ArtifactStore, model: ModelClient, factory: SessionWorkloadFactory) {
  const { signal } = input;
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); });
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([cancelled, composeSessionWorkload(input, artifacts, model, factory)]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

type PauseCheckpoint = Checkpoint & { waitingId?: string; executorPauseGeneration?: string };
type EventList = Awaited<ReturnType<RunSession['listEvents']>>;

export function waitingSequence(cp: PauseCheckpoint, events: EventList): number | undefined {
  if (cp.executorPauseGeneration || cp.waitingId) {
    return events.find(event => {
      if (event.type !== 'waiting_approval') return false;
      const payload = event.payload as { generation?: string; waitingId?: string } | null;
      return cp.executorPauseGeneration ? payload?.generation === cp.executorPauseGeneration : payload?.waitingId === cp.waitingId;
    })?.seq;
  }
  // Older hosts published an untagged event after saving the checkpoint.
  const last = events.at(-1);
  return last?.type === 'waiting_approval' ? last.seq : undefined;
}

// The caller holds the run lock. The saved checkpoint is the outbox if the
// event store failed or the process died between the two writes.
export async function recoverWaitingEvent(session: RunSession, cp: PauseCheckpoint): Promise<void> {
  if (cp.result?.status !== 'NEEDS_APPROVAL' || cp.executorPauseGeneration) return;
  if (waitingSequence(cp, await session.listEvents()) !== undefined) return;
  await session.appendEvent('waiting_approval', {
    errorCode: cp.result.errorCode ?? 'APPROVAL_REQUIRED', ...(cp.waitingId ? { waitingId: cp.waitingId } : {}),
  });
}

export function sessionEventStore(store: PostgresStore): PostgresStore {
  return {
    connectionString: store.connectionString,
    withRun<T>(id: string, work: (session: RunSession) => Promise<T>) {
      return store.withRun(id, async session => {
        // The mounted executor writes its own indexed generation atomically.
        if (kernelScope.getStore()?.session === session) return work(session);
        const prior = await session.load();
        if (prior?.status === 'NEEDS_APPROVAL') await recoverWaitingEvent(session, prior.budgetJson as PauseCheckpoint);
        const save = session.save;
        session.save = async (cp, status, step, extras) => {
          if (status !== 'NEEDS_APPROVAL' || cp.result?.status !== 'NEEDS_APPROVAL') return save.call(session, cp, status, step, extras);
          const waitingId = randomUUID();
          const paused: PauseCheckpoint = { ...cp, waitingId };
          await save.call(session, paused, status, step, extras);
          await session.appendEvent('waiting_approval', { waitingId, errorCode: cp.result.errorCode ?? 'APPROVAL_REQUIRED' });
        };
        try { return await work(session); }
        finally { session.save = save; }
      });
    },
  };
}

// Cold child resumes share the advisory-lock namespace used by spawnAgent.
// A busy client can retry without having staged an approval or consumed input.
export async function withChildSlot<T>(store: PostgresStore, parentId: string, work: () => Promise<T>): Promise<T | undefined> {
  return withClient(store.connectionString, async db => {
    for (let index = 0; index < 3; index++) {
      const lock = await db.query<{ held: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held',
        [`holdfast-subagent:${parentId}:${index}`]);
      if (lock.rows[0]?.held) return work();
    }
    return undefined;
  });
}

type ChildCheckpoint = HarnessCheckpoint & { subagent: { grant: Budget; parentRunId: string; spawnKey: string } };
type StopHooks = (parent: RunSession) => Promise<Hook[]>;

async function childOutcome(cp: ChildCheckpoint, status: string, artifacts: ArtifactStore, tenantId: string): Promise<SpawnResult> {
  const resultStatus = status === 'DONE' ? 'succeeded' : status === 'BUDGET_EXCEEDED' ? 'budget_exhausted' : 'failed';
  const text = status === 'DONE' ? cp.result?.output ?? '' : status === 'BUDGET_EXCEEDED' ? 'child budget exhausted' :
    `child failed: ${cp.result?.errorCode ?? 'FAILED'}`;
  const output = await offloadToolResult(text, OFFLOAD_LIMITS, artifacts, { tenantId, runId: cp.subagent.parentRunId });
  const usage = { input: 0, output: 0 };
  for (const delivery of cp.deliveries) {
    usage.input += delivery.accounting?.usage?.input ?? 0;
    usage.output += delivery.accounting?.usage?.output ?? 0;
  }
  return { status: resultStatus, result: output.contextText, artifacts: output.ref ? [output.ref.sha256] : [], usage };
}

// Hold each ancestor's run lock while settling its descendants bottom-up.
// Settlement charges the child's durable usage and records the stop trail in
// the same transaction. A retry discovers only the remaining spawn keys.
export async function cancelUnsettledChildren(store: PostgresStore, parent: RunSession,
  artifacts: ArtifactStore, stopHooks: StopHooks): Promise<boolean> {
  const parentRunId = parent.runId;
  return withClient(store.connectionString, async db => {
    const children = await db.query<{ id: string; spawn_key: string }>(
      `SELECT r.id, r.spawn_key FROM runs r WHERE r.parent_run_id=$1
       AND NOT EXISTS (SELECT 1 FROM run_events e WHERE e.run_id=$1 AND e.type='subagent_settled'
         AND e.payload_json->>'spawnKey'=r.spawn_key) ORDER BY r.id`, [parentRunId]);
    if (!children.rows.length) return true;
    const hooks = await stopHooks(parent);
    for (const { id, spawn_key: spawnKey } of children.rows) {
      const settled = await store.withRun(id, async session => {
        const row = await session.load();
        const cp = row?.budgetJson as ChildCheckpoint | undefined;
        const [parentKey, seqText] = spawnKey.split(':');
        const seq = Number(seqText);
        if (!row || !cp || cp.subagent?.parentRunId !== parentRunId || cp.subagent.spawnKey !== spawnKey ||
          parentKey !== parentRunId || !seqText || !Number.isSafeInteger(seq) || seq < 0) throw Error('INVALID_CHILD_RESERVATION');
        if (!await cancelUnsettledChildren(store, session, artifacts, stopHooks)) return false;
        if (row.status === 'NEEDS_APPROVAL') await recoverWaitingEvent(session, cp);
        let status = row.status;
        if (status !== 'DONE' && status !== 'FAILED' && status !== 'BUDGET_EXCEEDED') {
          const budget = await session.budget();
          if (budget) cp.used = budget.used;
          status = 'FAILED';
          cp.result = { status: 'FAILED', errorCode: 'CANCELLED', budget: { ...cp.used } };
          await session.save(cp, status);
        }
        const result = await childOutcome(cp, status, artifacts, row.tenantId);
        const trail = await runHooks(hooks, {
          runId: parentRunId, tenantId: row.tenantId, seq, event: 'SubagentStop',
          state: { checkpoint: { version: 1, fingerprint: '', limits: { modelCalls: 0, toolCalls: 0 },
            used: { modelCalls: 0, toolCalls: 0 }, messages: [], pending: [], nextSeq: 0, corrections: 0, deliveries: [] },
            plan: [], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] } },
        }, { result });
        await settleChild(db, { parentRunId, childRunId: id, spawnKey, grant: cp.subagent.grant, force: false,
          result, stop: hookEvents('SubagentStop', seq, trail) });
        return true;
      });
      if (!settled) return false;
    }
    return true;
  });
}

// The spawn kernel narrows external tool definitions before it reserves a child
// row. Once it owns that row, bind implementations to the child's context.
export function childWorkloadBindings(options: {
  store: PostgresStore; input: SessionWorkloadInput; parent: SessionWorkload; artifacts: ArtifactStore; model: ModelClient;
  shared: readonly HarnessExtension[]; definitions: readonly AgentDefinition[]; factory?: SessionWorkloadFactory | undefined;
}): SessionWorkload & { store: PostgresStore } {
  const { store, input, parent, artifacts, model, shared, definitions, factory } = options;
  if (!factory) {
    const { compaction: dropped, ...rest } = parent;
    void dropped;
    return { ...rest, store };
  }
  const running = new AsyncLocalStorage<SessionWorkload>();
  const boundStore: PostgresStore = {
    connectionString: store.connectionString,
    withRun<T>(id: string, work: (session: RunSession) => Promise<T>) {
      return store.withRun(id, async session => {
        const row = await session.load();
        const cp = row?.budgetJson as (HarnessCheckpoint & { subagent?: { agent: string }; workloadPromptBound?: boolean }) | undefined;
        if (!row || !cp?.task || row.tenantId !== input.tenantId) throw Error('INVALID_CHILD_WORKLOAD');
        const names = cp.task.capabilities;
        const profile = childSessionProfile(input.profile, cp.limits);
        const inherited = cancelFrame.getStore();
        const signal = AbortSignal.any([session.signal, input.signal, ...(inherited ? [inherited] : [])]);
        let child: SessionWorkload;
        try {
          child = await prepareUntilCancelled({
            ...input, runId: id, profile, capabilities: names, approvals: [], signal,
          }, artifacts, model, factory);
        } catch (error) {
          if (signal.aborted && row.status === 'RESERVED') {
            cp.result = { status: 'FAILED', errorCode: 'CANCELLED', budget: { ...cp.used } };
            await session.save(cp, 'FAILED');
          }
          throw error;
        }
        for (const name of names) {
          const expected = parent.tools.find(tool => tool.name === name);
          const matches = child.tools.filter(tool => tool.name === name);
          const actual = matches[0];
          if (!expected || matches.length !== 1 || !actual || actual.sideEffect !== expected.sideEffect ||
            canonical(actual.definition) !== canonical(expected.definition) || !!actual.lookup !== !!expected.lookup) {
            throw Error('INVALID_CHILD_WORKLOAD');
          }
        }
        const shape = (ext: HarnessExtension) => [ext.name, (ext.hooks ?? []).map(h => [h.name, h.events, h.timeoutMs ?? null]),
          !!ext.prepareContext, !!ext.internalTools, !!ext.systemPromptSection];
        if (canonical(child.extensions.map(shape)) !== canonical(parent.extensions.map(shape))) throw Error('INVALID_CHILD_WORKLOAD');
        if (row.status === 'RESERVED' && !cp.workloadPromptBound && child.extensions.some(ext => ext.systemPromptSection)) {
          const agent = definitions.find(def => def.name === cp.subagent?.agent);
          if (!agent) throw Error('INVALID_CHILD_WORKLOAD');
          // The UUID did not exist when spawn wrote the reservation. Complete
          // the stable prompt exactly once, before the first model delivery.
          const agentPrompt = { name: 'agent-definition', systemPromptSection: () => agent.systemPrompt };
          cp.stableSystem = buildStableSystem([...shared, ...child.extensions, agentPrompt], { checkpoint: cp, ...cp.session });
          cp.workloadPromptBound = true;
          await session.save(cp, row.status);
        }
        return running.run(child, () => work(session));
      });
    },
  };
  function toolFor(name: string): Tool {
    const tool = running.getStore()?.tools.find(tool => tool.name === name);
    if (!tool) throw Error('UNBOUND_CHILD_TOOL');
    return tool;
  }
  const tools = parent.tools.map(tool => ({
    ...tool,
    get schema() { return toolFor(tool.name).schema; },
    run: (args: unknown, ctx: ToolContext) => toolFor(tool.name).run(args, ctx),
    ...(tool.lookup ? { lookup: (key: string) => toolFor(tool.name).lookup!(key) } : {}),
  }));
  const extensions = parent.extensions.map((ext, index): HarnessExtension => {
    // Spawn probes the catalog and runs admission hooks in the spawning frame
    // before a child UUID exists. Runtime callbacks use the locked child row.
    const current = () => running.getStore()?.extensions[index] ?? ext;
    return {
      name: ext.name,
      ...(ext.hooks ? { hooks: ext.hooks.map((hook, i) => ({
        ...hook, run: (ctx, payload) => current().hooks![i]!.run(ctx, payload),
      })) } : {}),
      ...(ext.internalTools ? { internalTools: state => current().internalTools!(state) } : {}),
      ...(ext.prepareContext ? { prepareContext: state => current().prepareContext!(state) } : {}),
      // The reservation contains only the shared and agent-definition sections.
      ...(ext.systemPromptSection ? { systemPromptSection: () => '' } : {}),
    };
  });
  return { tools, extensions, store: boundStore };
}
