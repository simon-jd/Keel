import { randomUUID } from 'node:crypto';
import { writeSync } from 'node:fs';
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import type { Pool } from 'pg';
import { z } from 'zod';
import { canonical, hash } from 'runtime/actions';
import type { Approval } from 'runtime/types';
import type { ApprovalAuthority } from '../approval.js';
import type { ActionJournal, AuthorizationSource } from '../journal.js';
import type { TokenCipher } from 'oauth';
import { mcpRequestContext } from './requestContext.js';
import {
  cancelTaskParamsSchema, emptyResultSchema, taskHandleSchema,
  type TaskHandle, type TaskStatus,
} from './protocol.js';
import {
  TaskStore, effectUnknownMs, leaseDisabled, ownerFenceOn, reclaimSideEffect,
  type TaskPayload, type TaskRow,
} from './store.js';

export interface TaskServerDeps {
  pool: Pool;
  cipher: TokenCipher;
  journal: ActionJournal;
  serverName: string;
}

export interface TaskRunContext {
  tenantId: string;
  taskId: string;
  actionKey?: string;
  signal: AbortSignal;
  inputResponses: Record<string, unknown>;
  requestInput(requests: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/** Effect gate and the stored provider receipt. Tool callbacks see TaskRunContext only. */
export interface TaskEffectContext extends TaskRunContext {
  phase: 'claimed' | 'calling' | 'posted';
  posted: unknown;
  beginCall(): Promise<void>;
  commitPosted(body: unknown): Promise<void>;
  failDefinite(code: string): Promise<never>;
  failPosted(code: string): Promise<never>;
  abandonAmbiguous(): Promise<never>;
}

export interface TaskCreate {
  tenantId: string;
  tool: string;
  args: Record<string, unknown>;
  argsHash: string;
  sideEffect: boolean;
  actionKey?: string;
  binding?: Approval;
  authorization?: AuthorizationSource;
  ttlMs: number;
  pollIntervalMs: number;
  run(ctx: TaskRunContext): Promise<unknown>;
}

export interface TaskServer {
  create(input: TaskCreate): Promise<TaskHandle>;
  get(tenantId: string, taskId: string): Promise<TaskHandle>;
  update(tenantId: string, taskId: string, inputResponses: Record<string, unknown>): Promise<Record<string, never>>;
  cancel(tenantId: string, taskId: string): Promise<Record<string, never>>;
  counters(): { toolsCall: Record<string, number>; tasksGet: number; runStarts: number; fencedWrites: number };
  close(): Promise<void>;
}

export interface TaskToolSpec {
  name: string;
  description: string;
  schema: z.ZodObject;
  scopes: readonly string[];
  sideEffect: boolean;
  server: TaskServer;
  ttlMs(args: Record<string, unknown>): number;
  pollIntervalMs: number;
  authority?: ApprovalAuthority;
  run(args: Record<string, unknown>, ctx: TaskRunContext): Promise<unknown>;
}

const taskLogLines: string[] = [];
export const taskLog = taskLogLines;
export function resetTaskLog(): void {
  taskLogLines.length = 0;
}

export function taskMarker(name: string): void {
  const line = `FAILPOINT ${name}`;
  taskLogLines.push(line);
  try { writeSync(1, `${line}\n`); } catch { /* a closed stdout must not hide the in-process log */ }
}

export function activeFailpoint(): string | undefined {
  const name = process.env['HOLDFAST_FAILPOINT'];
  if (!name) return undefined;
  if (name === 'task_reply_drop') return name;
  return process.env['HOLDFAST_TASK_TEST'] === '1' ? name : undefined;
}

let replyDropUsed = false;
function consumeReplyDrop(): boolean {
  if (activeFailpoint() !== 'task_reply_drop' || replyDropUsed) return false;
  replyDropUsed = true;
  return true;
}

export class TaskControl extends Error {
  constructor(readonly kind: 'stand-down' | 'ambiguous' | 'finished' | 'injected', message = kind) {
    super(message);
    this.name = 'TaskControl';
  }
}

interface LiveRun {
  taskId: string;
  owner: string;
  generation: number;
  ac: AbortController;
  renewing: boolean;
  timer: ReturnType<typeof setInterval>;
}

const methodsRegistered = new WeakSet<object>();

function tenantOf(ctx: { http?: { authInfo?: { extra?: Record<string, unknown> } } }): string {
  const stored = mcpRequestContext.getStore()?.authInfo?.extra?.['tenantId'];
  const direct = ctx.http?.authInfo?.extra?.['tenantId'];
  const tenant = typeof direct === 'string' ? direct : stored;
  if (typeof tenant !== 'string') throw new Error('TOOL_DENIED');
  return tenant;
}

function publicToolError(error: unknown): string {
  const safe = new Set([
    'APPROVAL_REQUIRED', 'TOOL_DENIED', 'SCOPE_MISSING', 'IDENTITY_MISMATCH',
    'REPOSITORY_DENIED', 'ACTION_UNKNOWN', 'BINDING_MISMATCH', 'PROVIDER_UNAVAILABLE',
    'PROVIDER_REJECTED', 'STORE_ERROR', 'TASK_NOT_FOUND', 'TASK_INPUT_LATE',
  ]);
  return error instanceof Error && safe.has(error.message) ? error.message : 'TOOL_ERROR';
}

class TaskServerImpl implements TaskServer {
  readonly serverName: string;
  private readonly store: TaskStore;
  private readonly journal: ActionJournal;
  private readonly specs = new Map<string, TaskToolSpec>();
  private readonly runs = new Set<LiveRun>();
  private readonly started = new Set<string>();
  private toolsCall: Record<string, number> = {};
  private tasksGet = 0;
  private runStarts = 0;
  private fencedWrites = 0;
  private closed = false;

  constructor(deps: TaskServerDeps) {
    this.serverName = deps.serverName;
    this.store = new TaskStore(deps.pool, deps.cipher);
    this.journal = deps.journal;
  }

  remember(spec: TaskToolSpec): void {
    this.specs.set(spec.name, spec);
  }

  noteToolCall(name: string): void {
    this.toolsCall[name] = (this.toolsCall[name] ?? 0) + 1;
  }

  counters(): { toolsCall: Record<string, number>; tasksGet: number; runStarts: number; fencedWrites: number } {
    return { toolsCall: { ...this.toolsCall }, tasksGet: this.tasksGet, runStarts: this.runStarts, fencedWrites: this.fencedWrites };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const run of this.runs) {
      clearInterval(run.timer);
      run.ac.abort();
    }
    this.runs.clear();
  }

  async create(input: TaskCreate): Promise<TaskHandle> {
    await this.expireTtl();
    let taskId: string = randomUUID();
    if (input.sideEffect) {
      if (!input.binding || !input.actionKey || !input.authorization) throw new Error('APPROVAL_REQUIRED');
      const state = await this.journal.reserve(input.binding, input.args, { taskId }, input.authorization);
      if (state !== 'acquired') {
        const record = await this.journal.read(input.tenantId, input.actionKey);
        const evidence = record?.evidence as { taskId?: unknown } | undefined;
        if (!record || typeof evidence?.taskId !== 'string') throw new Error('ACTION_UNKNOWN');
        taskId = evidence.taskId;
      }
      if (activeFailpoint() === 'after_reserve') {
        taskMarker('after_reserve');
        await new Promise<void>(() => {});
      }
    }
    const payload: TaskPayload = {
      args: input.args, inputRequests: {}, inputResponses: {}, pollIntervalMs: input.pollIntervalMs,
    };
    const inserted = await this.store.insert({
      taskId, tenantId: input.tenantId, serverName: this.serverName, tool: input.tool,
      actionKey: input.sideEffect ? input.actionKey ?? null : null,
      argsHash: input.argsHash, payload: this.store.encode(input.tenantId, taskId, payload), ttlMs: input.ttlMs,
    });
    const id = inserted ?? (input.actionKey ? await this.store.byAction(input.tenantId, input.actionKey) : undefined);
    if (!id) throw new Error('STORE_ERROR');
    const owner = randomUUID();
    const claimed = await this.store.claim(id, owner);
    if (claimed) {
      this.started.add(id);
      void this.enter(id, input, 'claimed', owner).catch(() => undefined);
    }
    return this.handle(id);
  }

  tookStart(taskId: string): boolean {
    return this.started.delete(taskId);
  }

  async get(tenantId: string, taskId: string): Promise<TaskHandle> {
    this.tasksGet += 1;
    await this.expireTtl();
    const row = await this.store.readTenant(tenantId, taskId);
    if (!row) throw new Error('TASK_NOT_FOUND');
    const active = row.status === 'working' || row.status === 'input_required';
    const expired = row.lease_expired;
    if (expired && active && row.effect === 'calling' && row.action_key) {
      if (reclaimSideEffect()) {
        const owner = randomUUID();
        if (await this.store.reclaimSide(taskId, tenantId, owner)) void this.reenter(taskId, 'claimed').catch(() => undefined);
      } else {
        const payload = this.store.decode(row.tenant_id, row.task_id, row.payload);
        return this.toHandle(row, payload, { status: 'working', statusMessage: 'EFFECT_UNKNOWN' });
      }
    } else if (expired && active && row.effect === 'calling' && row.action_key === null) {
      const owner = randomUUID();
      if (await this.store.reclaimReadonly(taskId, tenantId, owner)) void this.reenter(taskId, 'claimed').catch(() => undefined);
    } else if (expired && active && (row.effect === 'claimed' || row.effect === 'posted')) {
      const owner = randomUUID();
      const won = await this.store.takeover(taskId, tenantId, owner);
      if (won) void this.reenter(taskId, won.effect === 'posted' ? 'posted' : 'claimed').catch(() => undefined);
    }
    const fresh = await this.store.readTenant(tenantId, taskId);
    if (!fresh) throw new Error('TASK_NOT_FOUND');
    return this.toHandle(fresh, this.store.decode(fresh.tenant_id, fresh.task_id, fresh.payload));
  }

  async update(tenantId: string, taskId: string, inputResponses: Record<string, unknown>): Promise<Record<string, never>> {
    return this.store.withLockedRow(tenantId, taskId, async (client, row) => {
      if (!row) throw new Error('TASK_NOT_FOUND');
      if (row.status === 'cancelled') return {};
      if (row.status !== 'input_required' && row.status !== 'working') return {};
      const payload = this.store.decode(row.tenant_id, row.task_id, row.payload);
      for (const [id, value] of Object.entries(inputResponses)) {
        if (!Object.prototype.hasOwnProperty.call(payload.inputRequests, id)) continue;
        if (Object.prototype.hasOwnProperty.call(payload.inputResponses, id)) continue;
        payload.inputResponses[id] = value;
      }
      const done = Object.keys(payload.inputRequests).every((id) => Object.prototype.hasOwnProperty.call(payload.inputResponses, id));
      const status: TaskStatus = done ? 'working' : 'input_required';
      await client.query(
        `UPDATE mcp_task_server SET payload = $2, status = $3, updated_at = now() WHERE task_id = $1`,
        [taskId, this.store.encode(row.tenant_id, row.task_id, payload), status],
      );
      return {};
    });
  }

  async cancel(tenantId: string, taskId: string): Promise<Record<string, never>> {
    const updated = await this.store.cancel(taskId, tenantId);
    if (updated === 0) {
      const row = await this.store.readTenant(tenantId, taskId);
      if (!row) throw new Error('TASK_NOT_FOUND');
      return {};
    }
    for (const run of this.runs) if (run.taskId === taskId) run.ac.abort();
    return {};
  }

  private async expireTtl(): Promise<void> {
    for (const candidate of await this.store.ttlCandidates()) {
      const bytes = this.store.encodeResult(candidate.tenant_id, candidate.task_id, { code: 'TTL_EXPIRED' });
      await this.store.expire(candidate.task_id, bytes);
    }
  }

  private async reenter(taskId: string, effect: 'claimed' | 'posted'): Promise<void> {
    const row = await this.store.read(taskId);
    if (!row || !row.owner) return;
    const spec = this.specs.get(row.tool);
    if (!spec) return;
    const payload = this.store.decode(row.tenant_id, row.task_id, row.payload);
    const input: TaskCreate = {
      tenantId: row.tenant_id,
      tool: row.tool,
      args: payload.args,
      argsHash: row.args_hash,
      sideEffect: spec.sideEffect,
      ttlMs: Number(row.ttl_ms),
      pollIntervalMs: payload.pollIntervalMs,
      run: (ctx) => spec.run(payload.args, ctx),
      ...(row.action_key ? { actionKey: row.action_key } : {}),
    };
    await this.enter(taskId, input, effect, row.owner);
  }

  private async enter(taskId: string, input: TaskCreate, effect: 'claimed' | 'posted', owner: string): Promise<void> {
    if (this.closed) return;
    this.runStarts += 1;
    const generation = this.runStarts;
    const stale = generation === 1 && activeFailpoint() === 'lease_stale';
    const ac = new AbortController();
    const run: LiveRun = { taskId, owner, generation, ac, renewing: true, timer: setInterval(() => undefined, 1_000_000) };
    clearInterval(run.timer);
    run.timer = setInterval(() => { void this.renew(run); }, effectUnknownMs() / 3);
    run.timer.unref?.();
    this.runs.add(run);
    const row = await this.store.read(taskId);
    if (!row) return;
    const payload = this.store.decode(row.tenant_id, row.task_id, row.payload);
    const phase: { value: TaskEffectContext['phase'] } = { value: effect === 'posted' ? 'posted' : 'claimed' };
    const ctx = this.context(input, taskId, owner, ac.signal, payload, phase, run, stale);
    try {
      const result = await input.run(ctx);
      const wrote = await this.store.complete(taskId, owner, this.store.encodeResult(input.tenantId, taskId, result));
      if (wrote && input.sideEffect && input.actionKey) {
        const record = await this.journal.read(input.tenantId, input.actionKey);
        if (record) await this.journal.succeed(record.binding, result);
      } else if (!wrote) {
        await this.noteFence(taskId, owner);
      }
    } catch (error) {
      if (error instanceof TaskControl && error.kind !== 'injected') return;
      const code = error instanceof TaskControl ? 'LEASE_STALE' : error instanceof Error ? error.message : 'TOOL_ERROR';
      const current = await this.store.read(taskId);
      const body = current ? this.store.decode(current.tenant_id, current.task_id, current.payload) : payload;
      const keepPosted = phase.value === 'posted' || Object.prototype.hasOwnProperty.call(body, 'posted');
      if (!keepPosted) delete body.posted;
      const wrote = await this.store.fail(
        taskId, owner, this.store.encode(input.tenantId, taskId, body),
        this.store.encodeResult(input.tenantId, taskId, { code }),
      );
      if (!wrote) await this.noteFence(taskId, owner);
    } finally {
      clearInterval(run.timer);
      this.runs.delete(run);
    }
  }

  private context(
    input: TaskCreate, taskId: string, owner: string, signal: AbortSignal, initial: TaskPayload,
    phase: { value: TaskEffectContext['phase'] }, run: LiveRun, stale: boolean,
  ): TaskEffectContext {
    const responses = { ...initial.inputResponses };
    const receipt = { value: initial.posted };
    const ctx: TaskEffectContext = {
      tenantId: input.tenantId,
      taskId,
      signal,
      inputResponses: responses,
      get phase() { return phase.value; },
      get posted() { return receipt.value; },
      requestInput: (requests) => this.requestInput(input, taskId, owner, signal, requests, phase, run, stale, responses),
      beginCall: async () => {
        const count = await this.store.beginCall(taskId, owner);
        if (count === 0) throw new TaskControl('stand-down');
        phase.value = 'calling';
      },
      commitPosted: async (body) => {
        const current = await this.store.read(taskId);
        if (!current) throw new TaskControl('stand-down');
        const payload = this.store.decode(current.tenant_id, current.task_id, current.payload);
        payload.posted = body;
        const count = await this.store.commitPosted(taskId, owner, this.store.encode(input.tenantId, taskId, payload));
        if (count === 0) {
          await this.noteFence(taskId, owner);
          throw new TaskControl('stand-down');
        }
        receipt.value = body;
        phase.value = 'posted';
      },
      failDefinite: async (code) => {
        const current = await this.store.read(taskId);
        const payload = current ? this.store.decode(current.tenant_id, current.task_id, current.payload) : initial;
        delete payload.posted;
        await this.store.fail(taskId, owner, this.store.encode(input.tenantId, taskId, payload), this.store.encodeResult(input.tenantId, taskId, { code }));
        throw new TaskControl('finished');
      },
      failPosted: async (code) => {
        const current = await this.store.read(taskId);
        const payload = current ? this.store.decode(current.tenant_id, current.task_id, current.payload) : initial;
        await this.store.fail(taskId, owner, this.store.encode(input.tenantId, taskId, payload), this.store.encodeResult(input.tenantId, taskId, { code }));
        throw new TaskControl('finished');
      },
      abandonAmbiguous: async () => {
        run.renewing = false;
        throw new TaskControl('ambiguous');
      },
    };
    if (input.actionKey) ctx.actionKey = input.actionKey;
    return ctx;
  }

  private async requestInput(
    input: TaskCreate, taskId: string, owner: string, signal: AbortSignal, requests: Record<string, unknown>,
    phase: { value: TaskEffectContext['phase'] }, run: LiveRun, stale: boolean, responses: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (phase.value === 'posted' || phase.value === 'calling') throw new Error('TASK_INPUT_LATE');
    const merged = await this.store.withLockedRow(input.tenantId, taskId, async (client, row) => {
      if (!row) throw new TaskControl('stand-down');
      if (row.effect !== 'claimed') throw new Error('TASK_INPUT_LATE');
      const payload = this.store.decode(row.tenant_id, row.task_id, row.payload);
      if (Object.prototype.hasOwnProperty.call(payload, 'posted')) throw new Error('TASK_INPUT_LATE');
      if (ownerFenceOn() && row.owner !== owner) return { kind: 'lost' as const };
      if (row.status !== 'working' && row.status !== 'input_required') return { kind: 'lost' as const };
      Object.assign(responses, payload.inputResponses);
      if (Object.keys(requests).every((id) => Object.prototype.hasOwnProperty.call(responses, id))) {
        return { kind: 'ready' as const, picked: pick(responses, Object.keys(requests)) };
      }
      payload.inputRequests = { ...payload.inputRequests, ...requests };
      const complete = Object.keys(payload.inputRequests).every((id) => Object.prototype.hasOwnProperty.call(payload.inputResponses, id));
      const status: TaskStatus = complete ? 'working' : 'input_required';
      const updated = await client.query(
        `UPDATE mcp_task_server SET status = $3, payload = $2, updated_at = now()
         WHERE task_id = $1 AND effect = 'claimed' AND status IN ('working','input_required')
           AND ($4::boolean IS FALSE OR owner = $5)`,
        [taskId, this.store.encode(input.tenantId, taskId, payload), status, ownerFenceOn(), owner],
      );
      if ((updated.rowCount ?? 0) === 0) return { kind: 'lost' as const };
      if (complete) return { kind: 'ready' as const, picked: pick(payload.inputResponses, Object.keys(requests)) };
      return { kind: 'waiting' as const };
    });
    if (merged.kind === 'lost') {
      await this.noteFence(taskId, owner);
      throw new TaskControl('stand-down');
    }
    if (merged.kind === 'ready') return merged.picked;
    if (activeFailpoint() === 'input_restart') taskMarker('input_restart');
    if (stale) {
      run.renewing = false;
      for (;;) {
        const seen = await this.store.read(taskId);
        if (!seen || seen.owner !== owner) break;
        if (seen.status !== 'working' && seen.status !== 'input_required') throw new TaskControl('finished');
        await wait(75, signal);
      }
      taskMarker('lease_stale');
      throw new TaskControl('injected');
    }
    for (;;) {
      if (signal.aborted) throw new TaskControl('finished');
      const seen = await this.store.read(taskId);
      if (!seen) throw new TaskControl('stand-down');
      if (seen.owner !== owner) {
        await this.noteFence(taskId, owner);
        throw new TaskControl('stand-down');
      }
      if (seen.status !== 'working' && seen.status !== 'input_required') throw new TaskControl('finished');
      const latest = this.store.decode(seen.tenant_id, seen.task_id, seen.payload);
      Object.assign(responses, latest.inputResponses);
      if (Object.keys(requests).every((id) => Object.prototype.hasOwnProperty.call(latest.inputResponses, id))) {
        return pick(latest.inputResponses, Object.keys(requests));
      }
      await wait(75, signal);
    }
  }

  private async renew(run: LiveRun): Promise<void> {
    if (!run.renewing || leaseDisabled()) return;
    const count = await this.store.renew(run.taskId, run.owner);
    if (count === 0) {
      run.renewing = false;
      run.ac.abort();
      await this.noteFence(run.taskId, run.owner);
    }
  }

  /** A zero-row worker write counts only when someone else owns the row. A cancel leaves the owner in place. */
  private async noteFence(taskId: string, owner: string): Promise<void> {
    const row = await this.store.read(taskId);
    if (!row || row.owner !== owner) this.fencedWrites += 1;
  }

  private async handle(taskId: string, override?: { status?: TaskStatus; statusMessage?: string }): Promise<TaskHandle> {
    const row = await this.store.read(taskId);
    if (!row) throw new Error('STORE_ERROR');
    return this.toHandle(row, this.store.decode(row.tenant_id, row.task_id, row.payload), override);
  }

  private toHandle(row: TaskRow, payload: TaskPayload, override?: { status?: TaskStatus; statusMessage?: string }): TaskHandle {
    const status = override?.status ?? row.status;
    const body: Record<string, unknown> = {
      taskId: row.task_id,
      status,
      ttlMs: Number(row.ttl_ms),
      pollIntervalMs: payload.pollIntervalMs,
      createdAt: new Date(row.created_at).toISOString(),
      lastUpdatedAt: new Date(row.updated_at).toISOString(),
    };
    if (override?.statusMessage) body['statusMessage'] = override.statusMessage;
    if (Object.keys(payload.inputRequests).length > 0) body['inputRequests'] = payload.inputRequests;
    if (status === 'completed' && row.result) body['result'] = this.store.decodeResult(row.tenant_id, row.task_id, row.result);
    if (status === 'failed' && row.result) {
      const error = this.store.decodeResult(row.tenant_id, row.task_id, row.result) as { code?: unknown };
      body['error'] = { code: typeof error.code === 'string' ? error.code : 'TOOL_ERROR' };
    }
    return taskHandleSchema.parse(body);
  }
}

function pick(source: Record<string, unknown>, ids: string[]): Record<string, unknown> {
  const selected: Record<string, unknown> = {};
  for (const id of ids) selected[id] = source[id];
  return selected;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new TaskControl('finished'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new TaskControl('finished'));
    }, { once: true });
  });
}

export function createTaskServer(deps: TaskServerDeps): TaskServer {
  return new TaskServerImpl(deps);
}

function implOf(server: TaskServer): TaskServerImpl {
  if (!(server instanceof TaskServerImpl)) throw new Error('STORE_ERROR');
  return server;
}

export function registerTaskTool(server: McpServer, spec: TaskToolSpec): void {
  const impl = implOf(spec.server);
  impl.remember(spec);
  if (!methodsRegistered.has(server)) {
    methodsRegistered.add(server);
    registerMethods(server, impl);
  }
  const inputSchema = fromJsonSchema<Record<string, unknown>>(
    z.toJSONSchema(spec.schema) as unknown as Parameters<typeof fromJsonSchema>[0],
  );
  server.registerTool(spec.name, {
    inputSchema,
    description: `${spec.description} Required provider scopes/permissions: ${spec.scopes.join(', ')}`,
    annotations: { readOnlyHint: !spec.sideEffect, destructiveHint: spec.sideEffect, idempotentHint: !spec.sideEffect },
    _meta: { requiredScopes: [...spec.scopes], 'holdfast/task': true },
  }, async (args, ctx) => {
    impl.noteToolCall(spec.name);
    try {
      const tenant = tenantOf(ctx);
      const parsed = spec.schema.parse(args) as Record<string, unknown>;
      const create: TaskCreate = {
        tenantId: tenant,
        tool: spec.name,
        args: parsed,
        argsHash: hash(parsed),
        sideEffect: spec.sideEffect,
        ttlMs: spec.ttlMs(parsed),
        pollIntervalMs: spec.pollIntervalMs,
        run: (runCtx) => spec.run(parsed, runCtx),
      };
      if (spec.sideEffect) {
        if (!spec.authority) throw new Error('APPROVAL_REQUIRED');
        const permit = spec.authority.verifyAuthorization(
          ctx.mcpReq._meta?.['holdfast/approval'], tenant, `${impl.serverName}.${spec.name}`, parsed,
        );
        create.binding = permit.binding;
        create.authorization = permit.authorization;
        create.actionKey = permit.binding.actionKey;
        create.argsHash = permit.binding.argsHash;
      }
      const handle = await impl.create(create);
      if (impl.tookStart(handle.taskId) && consumeReplyDrop()) {
        mcpRequestContext.getStore()?.req.socket?.destroy();
        await new Promise<void>(() => {});
      }
      const text = canonical(handle);
      return { content: [{ type: 'text' as const, text }], structuredContent: handle };
    } catch (error) {
      return { isError: true, content: [{ type: 'text' as const, text: publicToolError(error) }] };
    }
  });
}

function registerMethods(server: McpServer, impl: TaskServerImpl): void {
  server.server.setRequestHandler('tasks/get', { params: z.object({ taskId: z.string().min(1) }).strict(), result: taskHandleSchema }, async (params, ctx) => {
    return impl.get(tenantOf(ctx), params.taskId);
  });
  server.server.setRequestHandler('tasks/update', {
    params: z.object({
      taskId: z.string().min(1),
      inputResponses: z.record(z.string(), z.unknown()).optional(),
    }).strict(),
    result: emptyResultSchema,
  }, async (params, ctx) => {
    // Protocol revision 2026-07-28 lifts inputResponses off params onto mcpReq before the handler schema runs.
    const carried = (ctx as { mcpReq?: { inputResponses?: Record<string, unknown> } }).mcpReq?.inputResponses;
    return impl.update(tenantOf(ctx), params.taskId, params.inputResponses ?? carried ?? {});
  });
  server.server.setRequestHandler('tasks/cancel', { params: cancelTaskParamsSchema, result: emptyResultSchema }, async (params, ctx) => {
    return impl.cancel(tenantOf(ctx), params.taskId);
  });
  if (process.env['HOLDFAST_TASK_TEST'] === '1') {
    server.server.setRequestHandler('holdfast/task_counters', {
      params: z.object({}).strict(),
      result: z.object({
        toolsCall: z.record(z.string(), z.number()),
        tasksGet: z.number(),
        runStarts: z.number(),
        fencedWrites: z.number(),
      }).strict(),
    }, async (_params, ctx) => {
      tenantOf(ctx);
      return impl.counters();
    });
  }
}
