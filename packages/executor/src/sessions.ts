import { randomUUID, timingSafeEqual } from 'node:crypto';
import { actionKey, canonical, hash } from 'runtime/actions';
import { type PostgresStore } from 'runtime/store';
import type { Tool } from 'runtime/tools';
import type { Approval, Checkpoint, Task } from 'runtime/types';
import { SessionHost, type ExecutorHostConfig } from './reconcileHost.js';
import { activeEntry, mountedEntry, type KernelEntry } from './reconcileStore.js';
import type { Enrollment } from './reconcileContext.js';
import { withClient } from './sessionSchema.js';

type SessionRoutes = {
  fetch(request: Request): Response | Promise<Response>
};
type Staged = Checkpoint & {
  executorPauseGeneration?: string;
  executorStage?: string;
  approvals?: Approval[];
  guardApprovals?: Approval[]
};
const json = (status: number, body: unknown) => Response.json(body, { status });
const missing = () => json(404, { error: 'NOT_FOUND' });
const conflict = () => json(409, { error: 'CONFLICT' });
const invalid = () => json(400, { error: 'INVALID_INPUT' });
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const known = (obj: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(obj).every(k => keys.includes(k));

async function body(req: Request): Promise<Record<string, unknown>> {
  const stream = req.clone().body;
  if (!stream || Number(req.headers.get('content-length') ?? '0') > 1_000_000) throw Error('invalid');
  const chunks: Uint8Array[] = [], reader = stream.getReader();
  let size = 0;
  try {
    for (; ;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1_000_000) {
        void reader.cancel();
        throw Error('invalid');
      }
      chunks.push(value);
    }
    const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof result !== 'object' || result === null || Array.isArray(result)) throw Error('invalid');
    return result as Record<string, unknown>;
  } finally {
    reader.releaseLock();
  }
}

export async function createExecutorSessions(
  config: ExecutorHostConfig, mount: (store: PostgresStore, tools: Tool[]) => SessionRoutes):
  Promise<{ app: SessionRoutes; close(): Promise<void> }> {
  if (!config.tenantId || !config.sessionToken || !config.recipes.size) throw Error('missing session identity');
  const host = new SessionHost(config);
  try {
    await host.start();
  } catch (error) {
    await host.close();
    throw error;
  }
  return composeSessions(host, mount);
}
export function composeSessions(
  host: SessionHost, mount: (store: PostgresStore, tools: Tool[]) => SessionRoutes) {
  const config = host.config;
  const managed = mount(host.store, [...host.tools]), ordinary = mount(host.store, []);
  const bearer = Buffer.from('Bearer ' + config.sessionToken);
  async function allowed(id: string) {
    return withClient(config.connectionString, async db => {
      const row = await db.query<{ tenant_id: string; status: string; budget_json: Staged }>(
        'SELECT tenant_id,status,budget_json FROM runs WHERE id=$1 AND tenant_id=$2', [id, config.tenantId]);
      const registration = await db.query<Enrollment>(
        'SELECT * FROM executor_enrollments WHERE run_id=$1 AND tenant_id=$2', [id, config.tenantId]);
      return { run: row.rows[0], n: registration.rows[0] };
    });
  }
  const fetch = async (req: Request): Promise<Response> => {
    const presented = Buffer.from(req.headers.get('authorization') ?? '');
    if (presented.length !== bearer.length || !timingSafeEqual(presented, bearer))
      return json(401, { error: 'UNAUTHORIZED' });
    const path = new URL(req.url).pathname;
    if (path === '/v1/sessions' && req.method === 'POST') {
      let value: Record<string, unknown>;
      try {
        value = await body(req);
      } catch {
        return invalid();
      }
      const { agent, profile, input, background = false } = value;
      if (
        !known(value, ['agent', 'profile', 'input', 'background']) || typeof agent !== 'string' || !agent ||
        agent.length > 64 || typeof profile !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(profile) || typeof input !== 'string' || !input ||
        input.length > 1_000_000 || typeof background !== 'boolean')
        return invalid();
      const selected =
        [...config.recipes].filter(([, r]) => r.http?.profile === profile && r.http.agent === agent);
      if (selected.length !== 1) return json(403, { error: 'FORBIDDEN' });
      const [name, recipe] = selected[0]!, http = recipe.http!;
      const task:
        Task = { input, model: http.model, tenantId: config.tenantId, capabilities: [...http.capabilities] };
      if (profile === 'C0') {
        const id = randomUUID();
        const n = await host.enroll(id, task, name);
        const done = host.drive(n, 'start', background ? new AbortController().signal : req.signal);
        if (background)
          void done.catch(() => { });
        else {
          const result = await done;
          if (result.errorCode === 'RUN_BUSY') return json(409, { error: 'RUN_BUSY' });
          if (result.errorCode === 'RUN_INPUT_MISMATCH' || result.errorCode === 'INVALID_INPUT')
            return invalid();
        }
        return json(200, { runId: id });
      }
      if (canonical(task.capabilities) !== canonical(host.tools.map(t => t.name))) return conflict();
      let registered: Promise<KernelEntry> | undefined, runId: string | undefined;
      return mountedEntry.run(async id => {
        if (runId && id !== runId) throw Error('unexpected run on session creation');
        runId = id;
        registered ??= host.enroll(id, task, name).then(n => host.entry(n, req.signal));
        return registered;
      }, () => managed.fetch(req));
    }
    const match = /^\/v1\/sessions\/([^/]+)(?:\/(events|cancel|resume))?$/.exec(path);
    if (!match || !uuid.test(match[1]!)) return missing();
    const id = match[1]!, command = match[2];
    const { run, n } = await allowed(id);
    if (!run && !n) return missing();
    if (!n) return ordinary.fetch(req);
    if (n.tenant_id !== config.tenantId || !config.recipes.has(n.recipe)) return missing();
    if (req.method === 'GET' && (!command || command === 'events')) return managed.fetch(req);
    if (req.method === 'POST' && command === 'cancel') {
      await host.abort(id);
      return managed.fetch(req);
    }
    if (req.method !== 'POST' || command !== 'resume') return missing();
    let data: Record<string, unknown>;
    try {
      data = await body(req);
    } catch {
      return invalid();
    }
    if (
      !known(data, ['input']) || typeof data.input !== 'string' || !data.input ||
      data.input.length > 1_000_000)
      return invalid();
    const text = data.input;
    if (
      !run || run.status !== 'NEEDS_APPROVAL' ||
      !run.budget_json.executorPauseGeneration && !run.budget_json.executorStage)
      return conflict();
    const recipe = config.recipes.get(n.recipe)!;
    if (recipe.digest !== n.digest || recipe.mayDrive && !await recipe.mayDrive(id, n.task)) return conflict();
    const entry = host.entry(n, req.signal), old = run.budget_json;
    if (old.executorStage && old.queuedInput?.at(-1) !== text) return conflict();
    entry.staging = {
      id: old.executorStage ?? randomUUID(),
      expectedGeneration: old.executorPauseGeneration ?? ''
    };
    // Scheduled recipes have their own bound harness. Only HTTP-mounted profiles
    // can resume through the harness constructed by the mounted route.
    if (recipe.http && recipe.http.profile !== 'C0') {
      const response = await activeEntry.run(entry, () => managed.fetch(req));
      if (
        response.ok &&
        await host.diagnoseStaged(n, entry.staging.id, entry.staging.failure ?? 'kernel_no_progress'))
        return conflict();
      return response;
    }
    const staged = await activeEntry.run(entry, () => host.store.withRun(id, async session => {
      const current = await session.load();
      const cp = current?.budgetJson as Staged | undefined;
      if (
        current?.status !== 'NEEDS_APPROVAL' || !cp ||
        cp.executorPauseGeneration !== old.executorPauseGeneration || cp.executorStage !== old.executorStage)
        return false;
      const previous = cp.result, call = cp.pending[0];
      let completedStep: Parameters<typeof session.save>[2];
      if (previous && previous.status !== 'NEEDS_APPROVAL') return false;
      if (previous) {
        const requested = previous.approval;
        if (
          requested &&
          (!call || requested.actionKey !== actionKey(id, call.seq, call.name, call.args) ||
            requested.argsHash !== hash(call.args) || requested.tenantId !== n.tenant_id ||
            requested.runId !== id || requested.tool !== call.name))
          return false;
        if (call?.hooked === 'ask') {
          const paid = await session.action(actionKey(id, call.seq, call.name, call.args));
          if (paid?.status === 'SUCCEEDED') {
            // Acknowledge an already completed PostTool ask without rerunning
            // the action or presenting the same confirmation a second time.
            cp.messages.push({ role: 'tool', toolCallId: call.id, content: canonical(paid.resultJson) });
            cp.pending.shift();
            completedStep = { seq: call.seq, kind: 'tool', status: 'SUCCEEDED',
              payload: { id: call.id, name: call.name, args: call.args, result: paid.resultJson } };
          } else delete call.hooked;
        }
        cp.approvals = requested ? [requested] : [];
        delete cp.result;
      }
      if (previous || cp.queuedInput?.at(-1) !== text) cp.queuedInput = [...(cp.queuedInput ?? []), text];
      await session.save(cp, 'NEEDS_APPROVAL', completedStep);
      return true;
    }));
    if (!staged) return conflict();
    const result = await host.resumeStaged(n, entry.staging.id, req.signal);
    if (result.errorCode === 'RUN_BUSY') return json(409, { error: 'RUN_BUSY' });
    if (result.errorCode === 'RUN_INPUT_MISMATCH' || result.errorCode === 'STORE_ERROR') return conflict();
    return json(200, { runId: id });
  };
  return { app: { fetch }, close: () => host.close() };
}
