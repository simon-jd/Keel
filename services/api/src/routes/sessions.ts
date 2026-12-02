import { createRequire } from 'node:module';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { Message, ModelClient } from 'models/types';
import type { Pool as PgPool } from '../../../../packages/runtime/node_modules/@types/pg/index.d.ts';
import { loadAgentDefinitions, type AgentDefinition } from '../../../../packages/agents/src/definitions.js';
import { subagentExtension, type SpawnDeps } from '../../../../packages/agents/src/spawn.js';
import { createPostgresArtifactStore, type ArtifactStore } from '../../../../packages/context/src/artifacts.js';
import { createEvidenceRegistry, type HoldfastEvidenceRegistry } from '../../../../packages/context/src/evidence.js';
import { cancelUnsettledChildren, publishedWorkloadProfiles, recoverWaitingEvent, sessionEventStore, waitingSequence, withChildSlot, childSessionProfile, childWorkloadBindings, composeSessionWorkload, type SessionWorkload, type SessionWorkloadFactory, type SessionWorkloadInput } from '../../../../workloads/common/session.js';
import { kernelScope } from '../../../../packages/executor/src/reconcileContext.js';
import { activeEntry } from '../../../../packages/executor/src/reconcileStore.js';
import { guardHooks } from '../../../../packages/hooks/src/builtin/guard.js';
import { JSON_REPAIR_HOOK, jsonRepairHook } from '../../../../packages/hooks/src/builtin/jsonRepair.js';
import type { McpClientPool } from '../../../../packages/mcp-servers/common/src/clientPool.js';
import { createRuntimeTool, type BridgeOptions } from '../../../../packages/mcp-servers/common/src/bridge.js';
import { cancelSessionTasks } from '../../../../packages/mcp-servers/common/src/tasks/client.js';
import { actionKey, canonical, hash } from '../../../../packages/runtime/src/actions.js';
import { cancelFrame } from '../../../../packages/runtime/src/frames.js';
import type { Hook } from '../../../../packages/runtime/src/hooks.js';
import { createHarness, loadProfile, type HarnessExtension, type LegacyLoopDeps, type SessionState } from '../../../../packages/runtime/src/kernel.js';
import { runAgent } from '../../../../packages/runtime/src/loop.js';
import type { Profile } from '../../../../packages/runtime/src/profiles.js';
import { listEventsAfter, readRunView, stampRunAgent, PostgresStore, type RunSession, type RunView } from '../../../../packages/runtime/src/store.js';
import type { Tool } from '../../../../packages/runtime/src/tools.js';
import type { Approval, Budget, Checkpoint, RunResult, Task } from '../../../../packages/runtime/src/types.js';
import { loadSkills, type Skill } from '../../../../packages/skills/src/loader.js';
import { skillsExtension } from '../../../../packages/skills/src/tools.js';
import { toolSearchExtension } from '../../../../packages/skills/src/toolSearch.js';

const requirePg = createRequire(import.meta.url);
const PgPoolCtor = requirePg('../../../../packages/runtime/node_modules/pg/lib/index.js').Pool as new (config: { connectionString: string }) => PgPool;
const evidenceRegistries = new Map<string, { registry: HoldfastEvidenceRegistry; pool: PgPool }>();

const GUARD_MODES = ['none', 'capability', 'taint', 'plan', 'all', 'provenance', 'all-prov'] as const;
type GuardMode = (typeof GUARD_MODES)[number];
const startSchema = z.object({
  agent: z.string().min(1).max(64),
  input: z.string().min(1).max(1_000_000),
  profile: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  background: z.boolean().default(false),
}).strict();
const resumeSchema = z.object({ input: z.string().min(1).max(1_000_000) }).strict();
const ROW_WAIT_MS = 2000;
const CANCEL_RACE_MS = 2000;

type SessionMcp = {
  rpc(server: string, method: string, params: Record<string, unknown>, schema?: unknown, signal?: AbortSignal): Promise<unknown>;
};
type StartOutcome = { status: 503; body: { error: 'STORE_ERROR'; runId?: string } } | { status: 200; body: { runId: string } } | { status: 400; body: { error: 'INVALID_INPUT'; reason: string } } | { status: 409; body: { error: 'RUN_BUSY' | 'CONFLICT' } };
type ChildReservation = { parentRunId: string; agent: string; grant: Budget; depth: number; rootTrustedText: string };
type ResumeAdmission = { snapshot: Pick<RunView, 'tenantId' | 'budgetJson'>; subagent?: ChildReservation; store: PostgresStore; executorStage: boolean; approvals: readonly Approval[]; guardApprovals: readonly Approval[] };
type Live = { controller: AbortController; done: Promise<unknown> };
type Held = Checkpoint & { subagent?: ChildReservation; task?: Task; approvals?: Approval[]; guardApprovals?: Approval[] };

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function evidenceRegistryFor(connectionString: string): HoldfastEvidenceRegistry {
  const found = evidenceRegistries.get(connectionString);
  if (found) return found.registry;
  const pool = new PgPoolCtor({ connectionString });
  pool.on('error', () => undefined);
  const registry = createEvidenceRegistry(pool);
  evidenceRegistries.set(connectionString, { registry, pool });
  return registry;
}

export async function closeSessionPools(): Promise<void> {
  await Promise.all([...evidenceRegistries.values()].map(entry => entry.pool.end()));
}

function presented(status: string, result: RunResult | undefined): string {
  if (result?.errorCode === 'CANCELLED') return 'CANCELLED';
  if (status === 'NEEDS_APPROVAL' || result?.status === 'NEEDS_APPROVAL') return 'WAITING_APPROVAL';
  return status;
}

function viewBody(view: RunView): { status: string; usage: { modelCalls: number; toolCalls: number }; result?: { output?: string; errorCode?: string } } {
  const stored = view.budgetJson.result;
  const body: { status: string; usage: { modelCalls: number; toolCalls: number }; result?: { output?: string; errorCode?: string } } = {
    status: presented(view.status, stored),
    usage: { modelCalls: view.budgetJson.used.modelCalls, toolCalls: view.budgetJson.used.toolCalls },
  };
  if (stored && (stored.output !== undefined || stored.errorCode !== undefined)) {
    body.result = {
      ...(stored.output !== undefined ? { output: stored.output } : {}),
      ...(stored.errorCode !== undefined ? { errorCode: stored.errorCode } : {}),
    };
  }
  return body;
}

function sessionProfile(loaded: Profile & { sha256: string }, askHook: Hook | undefined): Profile {
  if (!askHook) return loaded;
  return {
    name: loaded.name,
    hooks: [askHook.name, ...loaded.hooks],
    context: loaded.context,
    offload: loaded.offload,
    subagents: loaded.subagents,
    skills: loaded.skills,
    toolLoading: loaded.toolLoading,
    systemPrompt: loaded.systemPrompt,
    promptLayout: loaded.promptLayout,
    budget: { modelCalls: loaded.budget.modelCalls, toolCalls: loaded.budget.toolCalls },
  };
}

function guardModeOf(hooks: readonly string[]): GuardMode | undefined {
  return GUARD_MODES.find(name => hooks.includes(name));
}

function allowHook(name: GuardMode): Hook {
  return { name, events: ['PreTool', 'PostTool'], async run() { return { kind: 'allow' }; } };
}

function approvalFor(tenantId: string, runId: string, call: { name: string; args: unknown; seq: number }): Approval {
  return { tenantId, runId, tool: call.name, actionKey: actionKey(runId, call.seq, call.name, call.args), argsHash: hash(call.args) };
}

function guardApproval(tenantId: string, runId: string, call: { name: string; args: unknown }): Approval {
  // A new guard starts its dispatch counter at 0. The paused call is that engine's first PreTool.
  return { tenantId, runId, tool: call.name, actionKey: actionKey(runId, 0, call.name, call.args), argsHash: hash(call.args) };
}

// A cold host may take time to build tools. Keep the proposed approval private
// until the kernel owns the same lock that protects its first read and write.
function approvalStore(store: PostgresStore, id: string, original: ResumeAdmission['snapshot'], staged: Held, executorStage: boolean,
  askedActions: ReadonlyMap<string, boolean>): PostgresStore {
  const snapshot = original.budgetJson;
  async function stage(session: RunSession) {
    const current = await session.load();
    if (current?.status !== 'NEEDS_APPROVAL' || current.tenantId !== original.tenantId || canonical(current.budgetJson) !== canonical(snapshot)) return false;
    for (const [key, paid] of askedActions) {
      if (((await session.action(key))?.status === 'SUCCEEDED') !== paid) return false;
    }
    if (canonical(staged) !== canonical(snapshot)) await session.save(staged, 'NEEDS_APPROVAL');
    return true;
  }
  return {
    connectionString: store.connectionString,
    async withRun<T>(runId: string, work: (session: RunSession) => Promise<T>) {
      if (runId !== id) return store.withRun(runId, work);
      // The mounted store records an audited generation on save, then checks
      // its authorization again on the kernel's separate acquisition.
      if (executorStage) {
        const accepted = await store.withRun(id, async session => {
          const entry = activeEntry.getStore();
          const scope = kernelScope.getStore();
          if (scope?.session !== session || scope.runId !== id || entry?.runId !== id || !entry.staging?.entered) return undefined;
          if (!await stage(session)) return undefined;
          const checkpoint = (await session.load())?.budgetJson as (Held & { executorStage?: string }) | undefined;
          return checkpoint?.executorStage === entry.staging.id ? checkpoint : undefined;
        });
        if (!accepted) return undefined;
        const result = await store.withRun(id, work);
        if (result === undefined) {
          await store.withRun(id, async session => {
            const current = await session.load();
            if (current?.status === 'NEEDS_APPROVAL' && canonical(current.budgetJson) === canonical(accepted) &&
              canonical(accepted) !== canonical(snapshot)) await session.save(snapshot, 'NEEDS_APPROVAL');
          });
        }
        return result;
      }
      return store.withRun(runId, async session => {
        if (!await stage(session)) return undefined;
        try { return await work(session); }
        finally {
          // A fingerprint rejection leaves the staged row untouched. A new
          // pause, a paid tool step, or a terminal result belongs to the kernel.
          const after = await session.load();
          if (after?.status === 'NEEDS_APPROVAL' && canonical(after.budgetJson) === canonical(staged)) {
            await session.save(snapshot, 'NEEDS_APPROVAL');
          }
        }
      });
    },
  };
}

// Publish the diagnostic and the next pause together under the mounted run lock.
// Competing requests may retire the same stage before this caller takes the lock.
async function diagnoseMountedMismatch(store: PostgresStore, id: string, snapshot: ResumeAdmission['snapshot']) {
  await store.withRun(id, async session => {
    const stage = activeEntry.getStore()?.staging;
    const scope = kernelScope.getStore();
    const row = await session.load();
    if (!stage || scope?.session !== session || row?.status !== 'NEEDS_APPROVAL' ||
        row.tenantId !== snapshot.tenantId) return;
    const cp = row.budgetJson as Held & { executorStage?: string };
    const call = cp.pending[0];
    if (!call) return;
    const approval = approvalFor(row.tenantId, id, call);
    if (cp.executorStage) {
      if (cp.executorStage !== stage.id || cp.result) return;
      const accepted = await scope.db.query(
        "SELECT 1 FROM run_events WHERE run_id=$1 AND type='resume_accepted' AND payload_json->>'requestId'=$2",
        [id, stage.id]);
      if (accepted.rowCount !== 1) return;
      cp.result = { status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN', budget: cp.used, approval };
    } else if (!cp.result || canonical(cp) !== canonical(snapshot.budgetJson)) return;
    await session.save(cp, 'NEEDS_APPROVAL', undefined, { events: [
      { type: 'executor_diagnostic', payload: { reason: 'RUN_INPUT_MISMATCH', actionKey: approval.actionKey } },
    ] });
  });
}

// Child tasks carry their narrowed capabilities in their own checkpoint.
function sessionSearch(tools: Tool[]): HarnessExtension {
  const catalogs = new Map<string, HarnessExtension>();
  function catalog(state: SessionState) {
    const names = (state.checkpoint as Held).task?.capabilities ?? [];
    const key = JSON.stringify(names);
    let found = catalogs.get(key);
    if (!found) {
      found = toolSearchExtension(tools.filter(tool => names.includes(tool.name)).map(tool => tool.definition));
      catalogs.set(key, found);
    }
    return found;
  }
  return {
    name: 'tool-search',
    systemPromptSection: state => catalog(state).systemPromptSection!(state),
    internalTools: state => catalog(state).internalTools!(state),
    prepareContext: state => catalog(state).prepareContext!(state),
  };
}

function sessionGuard(mode: GuardMode, tools: Tool[], trustedText: string, tenantId: string, runId?: string,
  approvals: readonly Approval[] = []): HarnessExtension {
  if (!tools.length) return { name: 'guard', hooks: [allowHook(mode)] };
  const names = tools.map(tool => tool.name);
  const specs = Object.fromEntries(tools.map(tool => [tool.name, { sideEffect: tool.sideEffect }]));
  const build = (id?: string) => guardHooks(mode, {
    taskHash: hash(trustedText), trustedText, capabilities: names, plan: names, tools: specs,
    tenantId, runId: id, approvals: [...approvals],
  } as Parameters<typeof guardHooks>[1]);
  let hooks = build(runId);
  if (runId) return { name: 'guard', hooks };
  // Spawn constructs each guard before allocating the child UUID.
  let bound = false;
  return { name: 'guard', hooks: hooks.map((hook, index) => ({ ...hook, run(ctx, payload) {
    if (!bound) { hooks = build(ctx.runId); bound = true; }
    return hooks[index]!.run(ctx, payload);
  } })) };
}

/** Background sessions, SSE replay, ask/resume and cancel. C0 stays on runAgent. */
export function createSessionsApp(options: {
  model: ModelClient;
  token: string;
  store: PostgresStore;
  tenantId?: string;
  modelName?: string;
  /** Host-side root limit. Children always use their durable reservation. */
  rootLoopBudget?: Budget;
  tools?: Tool[];
  bridges?: BridgeOptions[];
  mcp?: SessionMcp;
  askHook?: Hook;
  workload?: SessionWorkloadFactory;
}) {
  if (options.token.length < 32) throw new Error('INVALID_API_CONFIGURATION');
  const tenantId = options.tenantId ?? 'holdfast';
  const modelName = options.modelName ?? 'local';
  const rootLoopBudget = options.rootLoopBudget && Object.freeze({ ...options.rootLoopBudget });
  const skillRoot = fileURLToPath(new URL('../../../../skills/', import.meta.url));
  const agentRoot = fileURLToPath(new URL('../../../../agents/', import.meta.url));
  const artifacts: ArtifactStore = createPostgresArtifactStore(options.store.connectionString);
  let skillsLoaded: Promise<Skill[]> | undefined;
  let agentsLoaded: Promise<AgentDefinition[]> | undefined;
  // Reading a proposed approval from the mounted SQL facade must not enter
  // the executor's single-use write stage. All writes go through options.store.
  const eventStore = sessionEventStore(options.store);
  const previewStore = new PostgresStore(options.store.connectionString);
  const inflight = new Map<string, Live>();
  const app = new Hono();
  app.onError((_error, c) => c.json({ error: 'INTERNAL_ERROR' }, 500));
  app.notFound(c => c.json({ error: 'NOT_FOUND' }, 404));
  app.use('*', async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const actual = Buffer.from(header);
    const wanted = Buffer.from(`Bearer ${options.token}`);
    if (actual.length !== wanted.length || !timingSafeEqual(actual, wanted)) return c.json({ error: 'UNAUTHORIZED' }, 401);
    await next();
  });
  app.use('*', bodyLimit({ maxSize: 1_000_000, onError: c => c.json({ error: 'BODY_LIMIT' }, 413) }));

  async function skills(): Promise<Skill[]> {
    skillsLoaded ??= loadSkills([skillRoot]);
    try { return await skillsLoaded; }
    catch (error) { skillsLoaded = undefined; throw error; }
  }

  async function agents(): Promise<AgentDefinition[]> {
    agentsLoaded ??= loadAgentDefinitions(agentRoot);
    try { return await agentsLoaded; }
    catch (error) { agentsLoaded = undefined; throw error; }
  }

  async function extensionsFor(input: SessionWorkloadInput, workload: SessionWorkload,
    trustedText: string, guardApprovals: readonly Approval[], reservation?: ChildReservation): Promise<HarnessExtension[]> {
    const { profile } = input;
    const { tools } = workload;
    const common: HarnessExtension[] = [];
    if (options.askHook) common.push({ name: 'approval', hooks: [options.askHook] });
    if (profile.hooks.includes(JSON_REPAIR_HOOK)) common.push({ name: 'json-repair', hooks: [jsonRepairHook()] });
    if (profile.toolLoading === 'on_demand') common.push(sessionSearch(tools));
    if (profile.skills) common.push(skillsExtension(await skills()));
    const extensions = [...common, ...workload.extensions];
    const mode = guardModeOf(profile.hooks);
    if (mode) extensions.push(sessionGuard(mode, tools, trustedText, tenantId, input.runId, guardApprovals));
    if (profile.subagents) {
      const definitions = await agents();
      if (reservation) {
        const agent = definitions.find(item => item.name === reservation.agent);
        if (!agent || !tools.every(tool => agent.tools.includes(tool.name))) throw Error('INVALID_CHILD_WORKLOAD');
        extensions.push({ name: 'agent-definition', systemPromptSection: () => agent.systemPrompt });
      }
      const child = childWorkloadBindings({
        store: eventStore, input, parent: workload, artifacts, model: options.model,
        shared: common, definitions, factory: options.workload,
      });
      const childExtensions = [...common, ...child.extensions];
      const deps: SpawnDeps = {
        store: child.store, model: options.model, tools: child.tools, definitions, profile,
        extensions: childExtensions,
        ...(mode ? { childGuard: ({ trustedText, capabilities }) =>
          sessionGuard(mode, tools.filter(tool => capabilities.includes(tool.name)), trustedText, tenantId) } : {}),
        hooks: profile.hooks.flatMap(name => childExtensions.flatMap(extension => extension.hooks ?? []).filter(hook => hook.name === name)),
        rootTrustedText: trustedText, artifacts, loop: true, nestingLevel: reservation ? reservation.depth + 1 : 0,
        capabilities: tools.map(tool => tool.name), tenantId,
      };
      extensions.push(subagentExtension(deps));
    }
    return extensions;
  }

  async function stopHooks(parent: RunSession): Promise<Hook[]> {
    const ask = options.askHook;
    const hooks = ask?.events.includes('SubagentStop') ? [ask] : [];
    const view = await readRunView(options.store.connectionString, parent.runId);
    if (!view?.profile) throw Error('INVALID_CHILD_RESERVATION');
    // Only a configured factory or a registered workload can add lifecycle hooks.
    if (!options.workload && !publishedWorkloadProfiles.includes(view.profile)) return hooks;
    const cp = view.budgetJson as Held;
    const published = sessionProfile(await loadProfile(view.profile), ask);
    const profile = cp.subagent ? childSessionProfile(published, cp.subagent.grant) : published;
    const input: SessionWorkloadInput = {
      runId: parent.runId, tenantId: view.tenantId, profile, tools: [...(options.tools ?? [])],
      approvals: structuredClone(cp.approvals ?? []), signal: parent.signal,
      ...(cp.subagent && cp.task ? { capabilities: cp.task.capabilities } : {}),
      evidence: () => evidenceRegistryFor(options.store.connectionString),
    };
    const workload = await composeSessionWorkload(input, artifacts, options.model, options.workload);
    const registered = [...hooks, ...workload.extensions.flatMap(ext => ext.hooks ?? [])];
    return profile.hooks.flatMap(name => registered.filter(hook => hook.name === name && hook.events.includes('SubagentStop')));
  }

  async function startFailure(runId: string, reason: 'STORE_ERROR' | 'INVALID_INPUT'): Promise<StartOutcome> {
    // A durable row is the admission boundary. Its last successful checkpoint
    // may precede the error, including when a terminal save fails after a model call.
    try {
      const view = await readRunView(options.store.connectionString, runId);
      if (view?.status === 'NEEDS_APPROVAL' && reason === 'STORE_ERROR') return { status: 503, body: { error: 'STORE_ERROR', runId } };
      if (view) return { status: 200, body: { runId } };
    } catch {
      return { status: 503, body: { error: 'STORE_ERROR', runId } };
    }
    if (reason === 'STORE_ERROR') return { status: 503, body: { error: reason } };
    return { status: 400, body: { error: 'INVALID_INPUT', reason } };
  }

  async function drive(runId: string, controller: AbortController, profileName: string, task: Task, agent: string,
    resume?: ResumeAdmission): Promise<StartOutcome> {
    const store = resume ? sessionEventStore(resume.store) : eventStore;
    const approvals = resume?.approvals ?? [];
    let enteredKernel = false;
    try {
      let result: RunResult;
      const loaded = await loadProfile(profileName);
      const published = sessionProfile(loaded, options.askHook);
      const reservation = resume?.subagent;
      const profile = reservation ? childSessionProfile(published, reservation.grant) : published;
      if (profileName === 'C0') {
        const tools = (options.bridges ?? []).map(bridge => createRuntimeTool(bridge));
        const runnable = { ...task, capabilities: tools.map(tool => tool.name) };
        const deps: LegacyLoopDeps = {
          store, model: options.model, tools, signal: controller.signal, approvals, budget: rootLoopBudget ?? loaded.budget,
          ...(rootLoopBudget && { comparisonProfile: loaded }),
          ...(resume && { resumeFingerprint: resume.snapshot.budgetJson.fingerprint }),
        };
        enteredKernel = true;
        result = await runAgent(runId, runnable, deps);
      } else {
        const input: SessionWorkloadInput = {
          runId, tenantId, profile, tools: [...(options.tools ?? [])], approvals: structuredClone(approvals), signal: controller.signal,
          ...(reservation ? { capabilities: task.capabilities } : {}),
          evidence: () => evidenceRegistryFor(options.store.connectionString),
        };
        const workload = await composeSessionWorkload(input, artifacts, options.model, options.workload);
        const tools = workload.tools;
        const runnable = { ...task, capabilities: tools.map(tool => tool.name) };
        const extensions = await extensionsFor(input, workload, reservation?.rootTrustedText ?? task.input, resume?.guardApprovals ?? [], reservation);
        const harness = createHarness({ profile, store, model: options.model, tools, extensions, approvals: () => approvals,
          ...(resume && { resumeSnapshot: resume.snapshot }),
          ...(!reservation && rootLoopBudget ? { loopBudget: rootLoopBudget } : {}) });
        enteredKernel = true;
        result = await cancelFrame.run(controller.signal, () => resume ? harness.resume(runId) : harness.run(runId, runnable));
      }
      if (result.errorCode === 'RUN_BUSY') return { status: 409, body: { error: 'RUN_BUSY' } };
      if (result.errorCode === 'RUN_INPUT_MISMATCH') {
        if (resume?.executorStage) {
          try { await diagnoseMountedMismatch(options.store, runId, resume.snapshot); }
          catch { console.error('Failed to record the resume fingerprint mismatch for run', runId); }
        }
        return { status: 409, body: { error: 'CONFLICT' } };
      }
      if (result.errorCode === 'INVALID_INPUT' || result.errorCode === 'STORE_ERROR') {
        if (!resume) return startFailure(runId, result.errorCode);
        const view = await readRunView(options.store.connectionString, runId);
        const executorWillDiagnose = resume?.executorStage && view && 'executorStage' in view.budgetJson;
        if (view?.budgetJson.result?.errorCode !== result.errorCode && !executorWillDiagnose) {
          return { status: 400, body: { error: 'INVALID_INPUT', reason: result.errorCode } };
        }
      }
      return { status: 200, body: { runId } };
    } catch (error) {
      if (!resume && enteredKernel) return startFailure(runId, 'STORE_ERROR');
      const reason = error instanceof Error && error.message !== '' ? error.message : 'INVALID_INPUT';
      return { status: 400, body: { error: 'INVALID_INPUT', reason } };
    } finally {
      await stampRunAgent(options.store.connectionString, runId, agent).catch(() => undefined);
    }
  }

  function track(runId: string, controller: AbortController, work: Promise<StartOutcome>): Promise<StartOutcome> {
    const done = work.finally(() => { if (inflight.get(runId)?.done === done) inflight.delete(runId); });
    inflight.set(runId, { controller, done });
    return done;
  }

  async function readVisible(id: string): Promise<RunView | undefined> {
    const started = Date.now();
    for (;;) {
      const view = await readRunView(options.store.connectionString, id);
      if (view || !inflight.has(id) || Date.now() - started >= ROW_WAIT_MS) return view;
      await delay(25);
    }
  }

  app.post('/v1/sessions', async c => {
    let raw: unknown;
    try { raw = await c.req.json(); }
    catch { return c.json({ error: 'INVALID_INPUT' }, 400); }
    const parsed = startSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: 'INVALID_INPUT' }, 400);
    const runId = randomUUID();
    const controller = new AbortController();
    const task: Task = { tenantId, input: parsed.data.input, model: modelName, capabilities: [] };
    const done = track(runId, controller, drive(runId, controller, parsed.data.profile, task, parsed.data.agent));
    if (parsed.data.background) {
      void done.catch(() => undefined);
      return c.json({ runId });
    }
    const outcome = await done;
    return c.json(outcome.body, outcome.status);
  });

  app.get('/v1/sessions/:id', async c => {
    const id = c.req.param('id').toLowerCase();
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'NOT_FOUND' }, 404);
    const view = await readVisible(id);
    if (!view) return c.json({ error: 'NOT_FOUND' }, 404);
    return c.json(viewBody(view));
  });

  app.get('/v1/sessions/:id/events', async c => {
    const id = c.req.param('id').toLowerCase();
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'NOT_FOUND' }, 404);
    const header = c.req.header('last-event-id');
    let cursor = 0;
    if (header !== undefined && header !== '') {
      if (!/^\d+$/.test(header)) return c.json({ error: 'INVALID_INPUT' }, 400);
      cursor = Number(header);
      if (!Number.isSafeInteger(cursor)) return c.json({ error: 'INVALID_INPUT' }, 400);
    }
    const existing = await readVisible(id);
    if (!existing) return c.json({ error: 'NOT_FOUND' }, 404);
    return streamSSE(c, async stream => {
      for (;;) {
        if (stream.aborted) return;
        const events = await listEventsAfter(options.store.connectionString, id, cursor);
        for (const event of events) {
          await stream.writeSSE({ data: JSON.stringify({ seq: event.seq, type: event.type, payload: event.payload }), id: String(event.seq), event: event.type });
          cursor = event.seq;
        }
        const view = await readRunView(options.store.connectionString, id);
        const status = view ? presented(view.status, view.budgetJson.result) : undefined;
        if (status === 'WAITING_APPROVAL') {
          const prior = await listEventsAfter(options.store.connectionString, id, 0);
          const seq = view && waitingSequence(view.budgetJson, prior);
          if (seq === undefined && view?.budgetJson.result?.status === 'NEEDS_APPROVAL') {
            try {
              await previewStore.withRun(id, async session => {
                const row = await session.load();
                if (row?.status === 'NEEDS_APPROVAL') await recoverWaitingEvent(session, row.budgetJson as Held);
              });
            } catch {
              await stream.writeSSE({ event: 'error', data: JSON.stringify({ error: 'STORE_ERROR' }) });
              return;
            }
          }
          if (seq === undefined || seq > cursor) {
            await stream.sleep(25);
            continue;
          }
        }
        if (!view || (status !== 'RUNNING' && status !== 'RESERVED')) {
          const rest = await listEventsAfter(options.store.connectionString, id, cursor);
          if (rest.length === 0) return;
          continue;
        }
        await stream.sleep(25);
      }
    });
  });

  app.post('/v1/sessions/:id/resume', async c => {
    const id = c.req.param('id').toLowerCase();
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'NOT_FOUND' }, 404);
    let raw: unknown;
    try { raw = await c.req.json(); }
    catch { return c.json({ error: 'INVALID_INPUT' }, 400); }
    const parsed = resumeSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: 'INVALID_INPUT' }, 400);
    const view = await readRunView(options.store.connectionString, id);
    if (!view) return c.json({ error: 'NOT_FOUND' }, 404);
    if (presented(view.status, view.budgetJson.result) !== 'WAITING_APPROVAL') return c.json({ error: 'CONFLICT' }, 409);
    if (inflight.has(id)) return c.json({ error: 'RUN_BUSY' }, 409);
    const controller = new AbortController();
    const done = track(id, controller, (async (): Promise<StartOutcome> => {
      const executorStage = 'executorPauseGeneration' in view.budgetJson || 'executorStage' in view.budgetJson;
      if (executorStage) {
        const entry = activeEntry.getStore();
        if (entry?.runId !== id || !entry.staging) return { status: 409, body: { error: 'CONFLICT' } };
      }
      const reader = executorStage ? previewStore : options.store;
      const prepared = await reader.withRun(id, async session => {
        const loaded = await session.load();
        if (loaded?.status !== 'NEEDS_APPROVAL' || canonical(loaded.budgetJson) !== canonical(view.budgetJson)) return undefined;
        const checkpoint = loaded.budgetJson as Held;
        await recoverWaitingEvent(session, checkpoint);
        const askedActions = new Map<string, boolean>();
        const snapshot = structuredClone(checkpoint);
        const queued = Array.isArray(checkpoint.queuedInput) ? checkpoint.queuedInput : [];
        // Only this handler saves NEEDS_APPROVAL without a result: an earlier resume committed its approvals and
        // input here, then its process died before the kernel took the run. Reuse those approvals.
        const committed = checkpoint.result === undefined;
        let approvals = checkpoint.approvals ?? [];
        let guardApprovals = checkpoint.guardApprovals ?? [];
        if (committed) {
          if (queued.at(-1) !== parsed.data.input) {
            checkpoint.queuedInput = [...queued, parsed.data.input];
          }
        } else {
          let completedAskId: string | undefined;
          const kept = [];
          for (const call of checkpoint.pending) {
            if (call.hooked !== 'ask') { kept.push(call); continue; }
            const key = actionKey(id, call.seq, call.name, call.args);
            const row = await session.action(key);
            askedActions.set(key, row?.status === 'SUCCEEDED');
            if (row?.status === 'SUCCEEDED') {
              const toolMessage: Message = { role: 'tool', content: canonical(row.resultJson), toolCallId: call.id };
              checkpoint.messages.push(toolMessage);
              completedAskId ??= call.id;
              continue;
            }
            delete call.hooked;
            kept.push(call);
          }
          checkpoint.pending = kept;
          const binding = snapshot.result?.approval;
          const asked = snapshot.pending.find(call => call.hooked === 'ask' && call.id !== completedAskId);
          if (binding) {
            approvals = [binding];
            guardApprovals = [];
          } else if (asked) {
            const live = checkpoint.pending.find(call => call.id === asked.id) ?? asked;
            approvals = [approvalFor(loaded.tenantId, id, live)];
            guardApprovals = [guardApproval(tenantId, id, live)];
          } else {
            approvals = [];
            guardApprovals = [];
          }
          checkpoint.approvals = approvals;
          checkpoint.guardApprovals = guardApprovals;
          // The kernel moves this into the transcript once every call of the open group has its tool result.
          checkpoint.queuedInput = [...queued, parsed.data.input];
          delete checkpoint.result;
        }
        const first = checkpoint.messages.find(message => message.role === 'user')?.content;
        const task: Task = checkpoint.task ?? {
          tenantId: loaded.tenantId,
          input: typeof first === 'string' && first.length > 0 ? first : parsed.data.input,
          model: modelName,
          capabilities: [],
        };
        const original = { tenantId: loaded.tenantId, budgetJson: snapshot };
        const store = approvalStore(options.store, id, original, checkpoint, executorStage, askedActions);
        const subagent = checkpoint.subagent;
        return { task, resume: { snapshot: original, approvals, guardApprovals, executorStage, store, ...(subagent ? { subagent } : {}) } };
      });
      if (!prepared) return { status: 409, body: { error: 'RUN_BUSY' } };
      const run = () => drive(id, controller, view.profile ?? 'C0', prepared.task, view.agent ?? '', prepared.resume);
      if (!prepared.resume.subagent) return run();
      const parentId = prepared.resume.subagent.parentRunId;
      if (!z.uuid().safeParse(parentId).success) return { status: 409, body: { error: 'CONFLICT' } };
      return await withChildSlot(options.store, parentId, run) ?? { status: 409, body: { error: 'RUN_BUSY' } };
    })());
    const outcome = await done;
    return c.json(outcome.body, outcome.status);
  });

  app.post('/v1/sessions/:id/cancel', async c => {
    const id = c.req.param('id').toLowerCase();
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'NOT_FOUND' }, 404);
    const live = inflight.get(id);
    const view = await readRunView(options.store.connectionString, id);
    if (!live && !view) return c.json({ error: 'NOT_FOUND' }, 404);
    live?.controller.abort();
    if (live && !view) await Promise.race([live.done.catch(() => undefined), delay(CANCEL_RACE_MS)]);
    // A local factory can observe abort before it ever enters the kernel.
    // Close a surviving pause under the same lock used by cold admission.
    if (!live || view) {
      const cancel = () => options.store.withRun(id, async session => {
        const loaded = await session.load();
        if (!loaded) return 'missing' as const;
        const checkpoint = loaded.budgetJson as Checkpoint;
        if (!await cancelUnsettledChildren(options.store, session, artifacts, stopHooks)) return 'busy' as const;
        if (loaded.status === 'NEEDS_APPROVAL') await recoverWaitingEvent(session, checkpoint);
        const waiting = loaded.status === 'NEEDS_APPROVAL' || checkpoint.result?.status === 'NEEDS_APPROVAL';
        const settled = loaded.status === 'DONE' || loaded.status === 'FAILED' || loaded.status === 'BUDGET_EXCEEDED';
        if ((settled && !waiting) || checkpoint.result?.errorCode === 'CANCELLED') return 'kept' as const;
        const budget = await session.budget();
        if (budget) checkpoint.used = budget.used;
        checkpoint.result = { status: 'FAILED', errorCode: 'CANCELLED', budget: { modelCalls: checkpoint.used.modelCalls, toolCalls: checkpoint.used.toolCalls } };
        await session.save(checkpoint, 'FAILED');
        return 'cancelled' as const;
      });
      let wrote = await cancel();
      if (wrote === undefined && live) {
        await live.done.catch(() => undefined);
        wrote = await cancel();
      }
      if (wrote === undefined || wrote === 'busy') return c.json({ error: 'RUN_BUSY' }, 409);
      if (wrote === 'missing') return c.json({ error: 'NOT_FOUND' }, 404);
    }
    if (options.mcp) await cancelSessionTasks(options.store.connectionString, options.mcp as McpClientPool, id, AbortSignal.timeout(5000));
    const after = await readRunView(options.store.connectionString, id);
    if (!after) return c.json({ runId: id, status: live ? 'CANCELLED' : 'NOT_FOUND' }, live ? 200 : 404);
    return c.json({ runId: id, status: presented(after.status, after.budgetJson.result) });
  });

  return app;
}
