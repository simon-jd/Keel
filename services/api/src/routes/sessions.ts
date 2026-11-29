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
import { contextExtension } from '../../../../packages/context/src/tools.js';
import { guardHooks } from '../../../../packages/hooks/src/builtin/guard.js';
import { JSON_REPAIR_HOOK, jsonRepairHook } from '../../../../packages/hooks/src/builtin/jsonRepair.js';
import type { McpClientPool } from '../../../../packages/mcp-servers/common/src/clientPool.js';
import { createRuntimeTool, type BridgeOptions } from '../../../../packages/mcp-servers/common/src/bridge.js';
import { cancelSessionTasks } from '../../../../packages/mcp-servers/common/src/tasks/client.js';
import { actionKey, canonical, hash } from '../../../../packages/runtime/src/actions.js';
import { cancelFrame } from '../../../../packages/runtime/src/frames.js';
import type { Hook } from '../../../../packages/runtime/src/hooks.js';
import { createHarness, loadProfile, type HarnessExtension } from '../../../../packages/runtime/src/kernel.js';
import { runAgent } from '../../../../packages/runtime/src/loop.js';
import type { Profile } from '../../../../packages/runtime/src/profiles.js';
import { appendRunEvent, listEventsAfter, readRunView, stampRunAgent, type PostgresStore, type RunView } from '../../../../packages/runtime/src/store.js';
import type { Tool } from '../../../../packages/runtime/src/tools.js';
import type { Approval, Checkpoint, RunResult, Task } from '../../../../packages/runtime/src/types.js';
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
type StartOutcome = { status: 200; body: { runId: string } } | { status: 400; body: { error: 'INVALID_INPUT'; reason: string } } | { status: 409; body: { error: 'RUN_BUSY' | 'CONFLICT' } };
type Live = { controller: AbortController; done: Promise<unknown> };
type Held = Checkpoint & { task?: Task; approvals?: Approval[]; guardApprovals?: Approval[] };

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

/** Background sessions, SSE replay, ask/resume and cancel. C0 stays on runAgent. */
export function createSessionsApp(options: {
  model: ModelClient;
  token: string;
  store: PostgresStore;
  tenantId?: string;
  modelName?: string;
  tools?: Tool[];
  bridges?: BridgeOptions[];
  mcp?: SessionMcp;
  askHook?: Hook;
}) {
  if (options.token.length < 32) throw new Error('INVALID_API_CONFIGURATION');
  const tenantId = options.tenantId ?? 'holdfast';
  const modelName = options.modelName ?? 'local';
  const skillRoot = fileURLToPath(new URL('../../../../skills/', import.meta.url));
  const agentRoot = fileURLToPath(new URL('../../../../agents/', import.meta.url));
  const artifacts: ArtifactStore = createPostgresArtifactStore(options.store.connectionString);
  let skillsLoaded: Promise<Skill[]> | undefined;
  let agentsLoaded: Promise<AgentDefinition[]> | undefined;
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

  function externalTools(profileName: string): Tool[] {
    if (profileName === 'C0') return (options.bridges ?? []).map(bridge => createRuntimeTool(bridge));
    return [...(options.tools ?? [])];
  }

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

  async function extensionsFor(profile: Profile, tools: Tool[], input: string, runId: string, guardApprovals: readonly Approval[] = []): Promise<HarnessExtension[]> {
    const extensions: HarnessExtension[] = [];
    if (options.askHook) extensions.push({ name: 'approval', hooks: [options.askHook] });
    if (profile.hooks.includes(JSON_REPAIR_HOOK)) extensions.push({ name: 'json-repair', hooks: [jsonRepairHook()] });
    const mode = guardModeOf(profile.hooks);
    if (mode) {
      if (tools.length === 0) extensions.push({ name: 'guard', hooks: [allowHook(mode)] });
      else {
        const names = tools.map(tool => tool.name);
        const toolMap: Record<string, { sideEffect: boolean }> = {};
        for (const tool of tools) toolMap[tool.name] = { sideEffect: tool.sideEffect };
        extensions.push({
          name: 'guard',
          hooks: guardHooks(mode, {
            taskHash: hash(input),
            capabilities: names,
            plan: names,
            tools: toolMap,
            trustedText: input,
            tenantId,
            runId,
            ...(guardApprovals.length > 0 ? { approvals: [...guardApprovals] } : {}),
          } as Parameters<typeof guardHooks>[1]),
        });
      }
    }
    if (profile.offload || profile.context !== 'none') {
      const wantsEvidence = profile.hooks.includes('evidence-stale-view') || profile.hooks.includes('evidence-precondition');
      extensions.push(contextExtension({
        store: artifacts,
        mode: profile.context,
        offload: profile.offload,
        ...(wantsEvidence ? { evidence: evidenceRegistryFor(options.store.connectionString) } : {}),
      }, options.model));
    }
    if (profile.skills) extensions.push(skillsExtension(await skills()));
    if (profile.toolLoading === 'on_demand') {
      extensions.push(toolSearchExtension(tools.map(tool => ({
        name: tool.definition.name,
        description: tool.definition.description,
        parameters: tool.definition.parameters,
      }))));
    }
    if (profile.subagents) {
      const deps: SpawnDeps = {
        store: options.store,
        model: options.model,
        tools,
        definitions: await agents(),
        profile,
        extensions,
        rootTrustedText: input,
        artifacts,
        loop: true,
        nestingLevel: 0,
        capabilities: tools.map(tool => tool.name),
        tenantId,
      };
      extensions.push(subagentExtension(deps));
    }
    return extensions;
  }

  async function noteApproval(runId: string, result: RunResult): Promise<void> {
    if (result.status !== 'NEEDS_APPROVAL') return;
    await appendRunEvent(options.store.connectionString, runId, 'waiting_approval', { errorCode: result.errorCode ?? 'APPROVAL_REQUIRED' });
  }

  async function drive(runId: string, controller: AbortController, profileName: string, task: Task, resume: boolean, agent: string, approvals: readonly Approval[] = [], guardApprovals: readonly Approval[] = []): Promise<{ outcome: StartOutcome; result?: RunResult; entered: boolean }> {
    let result: RunResult | undefined;
    let entered = false;
    try {
      const loaded = await loadProfile(profileName);
      const profile = sessionProfile(loaded, options.askHook);
      const tools = externalTools(profileName);
      const runnable: Task = { ...task, capabilities: tools.map(tool => tool.name) };
      if (profileName === 'C0') {
        result = await runAgent(runId, runnable, { store: options.store, model: options.model, tools, signal: controller.signal, budget: loaded.budget, approvals });
      } else {
        const extensions = await extensionsFor(profile, tools, task.input, runId, guardApprovals);
        const harness = createHarness({ profile, store: options.store, model: options.model, tools, extensions, approvals: () => approvals });
        result = await cancelFrame.run(controller.signal, () => resume ? harness.resume(runId) : harness.run(runId, runnable));
      }
      entered = result.errorCode !== 'RUN_BUSY';
      if (entered) await noteApproval(runId, result);
      return { outcome: { status: 200, body: { runId } }, result, entered };
    } catch (error) {
      const reason = error instanceof Error && error.message !== '' ? error.message : 'INVALID_INPUT';
      return { outcome: { status: 400, body: { error: 'INVALID_INPUT', reason } }, ...(result ? { result } : {}), entered };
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
    const done = track(runId, controller, drive(runId, controller, parsed.data.profile, task, false, parsed.data.agent).then(driven => driven.outcome));
    if (parsed.data.background) {
      void done.catch(() => undefined);
      return c.json({ runId });
    }
    const outcome = await done;
    return c.json(outcome.body, outcome.status);
  });

  app.get('/v1/sessions/:id', async c => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'NOT_FOUND' }, 404);
    const view = await readVisible(id);
    if (!view) return c.json({ error: 'NOT_FOUND' }, 404);
    return c.json(viewBody(view));
  });

  app.get('/v1/sessions/:id/events', async c => {
    const id = c.req.param('id');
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
          let latestWaiting = 0;
          let maxSeq = 0;
          for (const event of prior) {
            if (event.seq > maxSeq) maxSeq = event.seq;
            if (event.type === 'waiting_approval' && event.seq > latestWaiting) latestWaiting = event.seq;
          }
          const currentPauseVisible = latestWaiting > 0 && latestWaiting === maxSeq && latestWaiting <= cursor;
          if (!currentPauseVisible) {
            await stream.sleep(25);
            continue;
          }
        }
        if (!view || status !== 'RUNNING') {
          const rest = await listEventsAfter(options.store.connectionString, id, cursor);
          if (rest.length === 0) return;
          continue;
        }
        await stream.sleep(25);
      }
    });
  });

  app.post('/v1/sessions/:id/resume', async c => {
    const id = c.req.param('id');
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
      const prepared = await options.store.withRun(id, async session => {
        const loaded = await session.load();
        if (!loaded) return undefined;
        const checkpoint = loaded.budgetJson as Held;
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
            await session.save(checkpoint, 'NEEDS_APPROVAL');
          }
        } else {
          let completedAskId: string | undefined;
          const kept = [];
          for (const call of checkpoint.pending) {
            if (call.hooked !== 'ask') { kept.push(call); continue; }
            const row = await session.action(actionKey(id, call.seq, call.name, call.args));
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
          await session.save(checkpoint, 'NEEDS_APPROVAL');
        }
        const first = checkpoint.messages.find(message => message.role === 'user')?.content;
        const task: Task = checkpoint.task ?? {
          tenantId: loaded.tenantId,
          input: typeof first === 'string' && first.length > 0 ? first : parsed.data.input,
          model: modelName,
          capabilities: [],
        };
        return { task, agent: view.agent ?? '', approvals, guardApprovals, snapshot };
      });
      if (!prepared) return { status: 409, body: { error: 'RUN_BUSY' } };
      const driven = await drive(id, controller, view.profile ?? 'C0', prepared.task, true, prepared.agent, prepared.approvals, prepared.guardApprovals);
      if (!driven.entered) {
        await options.store.withRun(id, async session => { await session.save(prepared.snapshot, 'NEEDS_APPROVAL'); });
        if (driven.result?.errorCode === 'RUN_BUSY') return { status: 409, body: { error: 'RUN_BUSY' } };
      }
      return driven.outcome;
    })());
    const outcome = await done;
    return c.json(outcome.body, outcome.status);
  });

  app.post('/v1/sessions/:id/cancel', async c => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'NOT_FOUND' }, 404);
    const live = inflight.get(id);
    const view = await readRunView(options.store.connectionString, id);
    if (!live && !view) return c.json({ error: 'NOT_FOUND' }, 404);
    if (live) {
      live.controller.abort();
      const stopped = live.done.catch(() => undefined);
      if (view) await stopped;
      else await Promise.race([stopped, delay(CANCEL_RACE_MS)]);
    } else {
      const wrote = await options.store.withRun(id, async session => {
        const loaded = await session.load();
        if (!loaded) return 'missing' as const;
        const checkpoint = loaded.budgetJson as Checkpoint;
        const waiting = loaded.status === 'NEEDS_APPROVAL' || checkpoint.result?.status === 'NEEDS_APPROVAL';
        const settled = loaded.status === 'DONE' || loaded.status === 'FAILED' || loaded.status === 'BUDGET_EXCEEDED';
        if ((settled && !waiting) || checkpoint.result?.errorCode === 'CANCELLED') return 'kept' as const;
        checkpoint.result = { status: 'FAILED', errorCode: 'CANCELLED', budget: { modelCalls: checkpoint.used.modelCalls, toolCalls: checkpoint.used.toolCalls } };
        await session.save(checkpoint, 'FAILED');
        return 'cancelled' as const;
      });
      if (wrote === undefined) return c.json({ error: 'RUN_BUSY' }, 409);
      if (wrote === 'missing') return c.json({ error: 'NOT_FOUND' }, 404);
    }
    if (options.mcp) await cancelSessionTasks(options.store.connectionString, options.mcp as McpClientPool, id, AbortSignal.timeout(5000));
    const after = await readRunView(options.store.connectionString, id);
    if (!after) return c.json({ runId: id, status: live ? 'CANCELLED' : 'NOT_FOUND' }, live ? 200 : 404);
    return c.json({ runId: id, status: presented(after.status, after.budgetJson.result) });
  });

  return app;
}
