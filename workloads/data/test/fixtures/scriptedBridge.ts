import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { canonical } from 'runtime/actions';

/** Scripted Consumer Bridge: the routes tools.py uses plus the human approval route, with LakeBridge's decision
 * order for submit (jobs.py:142-178, plans.py:189-254), per-route counters and the §9.1 fault switches. */
export type Faults = {
  replyWindow?: { gets: number };
  dropPost?: boolean;
  holdReply?: { route: string; committed: () => void; released: Promise<void> };
  rejectAfterCommit?: { code: string; gets?: number };
  /** The next POST /refresh-jobs is not processed and answered with this Bridge code (status as api.py:77-84). */
  postCode?: { code: string };
  /** Consumed one per POST /refresh-jobs before the other switches: drop it, or answer it with a code. */
  postQueue?: ({ kind: 'drop' } | { kind: 'code'; code: string })[];
  holdInTxn?: { committed?: () => void; released: Promise<void> };
  ttl?: number;
};
type Consumer = { consumer_id: string; generation: number; release: string | null; releases: string[] };
type Plan = Record<string, unknown> & { plan_id: string; plan_hash: string; consumer_id: string; expected_generation: number; expires_at: string; comparison_id: string; full_rebuild: boolean; source_pins: (string | null)[] };
type Approval = { approval_id: string; plan_id: string; plan_hash: string; principal_id: string; decision: string; expires_at: string };
export type JobRow = { job_id: string; plan_id: string; approval_id: string; principal_id: string; idempotency_key: string; state: string; output_consumer_release: string | null; error: unknown; confirmed: boolean };
export type Recorded = { method: string; path: string; query: string; body: unknown; principal: string | null; route: string };

class Fail extends Error { constructor(readonly code: string, message: string) { super(message); } }
const STATUS: Record<string, number> = { NOT_FOUND: 404, FORBIDDEN: 403, INVALID_REQUEST: 422 };
const WITHHELD = JSON.stringify({ error: { code: 'UNAVAILABLE', message: 'injected: reply withheld' } });
const sha = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const LOGICAL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

class Mutex {
  private tail: Promise<void> = Promise.resolve();
  private waiting = 0;
  onWait: (() => void) | undefined;
  async lock(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    const prior = this.tail;
    this.tail = prior.then(() => next);
    this.waiting++;
    if (this.waiting > 1) this.onWait?.();
    await prior;
    return () => { this.waiting--; release(); };
  }
}

export class ScriptedBridge {
  url = '';
  readonly agentToken = randomBytes(32).toString('base64url');
  readonly humanToken = randomBytes(32).toString('base64url');
  readonly datasetId = 'saas_seed_42';
  readonly received: Record<string, number> = {};
  readonly handled: Record<string, number> = {};
  readonly requests: Recorded[] = [];
  readonly faults: Faults = {};
  readonly consumers = new Map<string, Consumer>();
  readonly comparisons = new Map<string, { comparison_id: string; consumer_id: string; from_release: string | null; to_release: string; generation: number; state: string }>();
  readonly plans = new Map<string, Plan>();
  readonly approvals = new Map<string, Approval>();
  readonly jobs = new Map<string, JobRow>();
  private readonly mutexes = new Map<string, Mutex>();
  private server: Server | undefined;
  private windowGets = 0;
  now: () => Date = () => new Date();

  async start(): Promise<void> {
    this.server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server!.close(() => resolve()));
  }

  register(consumerId: string, release: string | null = 'rel_demo_1'): Consumer {
    const consumer = { consumer_id: consumerId, generation: 1, release, releases: ['rel_demo_1', 'rel_demo_2'] };
    this.consumers.set(consumerId, consumer);
    return consumer;
  }
  /** Worker: build and publish a job (jobs.py:193-201 re-validates before publishing). */
  publish(jobId: string): void {
    const job = this.jobs.get(jobId)!;
    const plan = this.plans.get(job.plan_id)!;
    const consumer = this.consumers.get(plan.consumer_id)!;
    if (consumer.generation !== plan.expected_generation) { job.state = 'FAILED'; job.error = { code: 'STALE_PLAN' }; return; }
    consumer.generation++;
    consumer.release = plan.source_pins[1] ?? consumer.release;
    job.state = 'SUCCEEDED';
    job.output_consumer_release = `crel_${jobId.slice(4, 20)}_${consumer.generation}`;
  }
  /** A competing publication moves the consumer baseline. */
  advance(consumerId: string): void { const consumer = this.consumers.get(consumerId)!; consumer.generation++; }
  jobsFor(planId: string, approvalId: string): JobRow[] { return [...this.jobs.values()].filter(job => job.plan_id === planId && job.approval_id === approvalId); }
  approve(planId: string, planHash?: string): Approval {
    const plan = this.plans.get(planId)!;
    const approval: Approval = { approval_id: 'approval_' + randomBytes(16).toString('hex'), plan_id: planId, plan_hash: planHash ?? plan.plan_hash, principal_id: 'human', decision: 'approved', expires_at: plan.expires_at };
    this.approvals.set(approval.approval_id, approval);
    return approval;
  }
  closeWindow(): void { delete this.faults.replyWindow; this.windowGets = 0; }
  count(route: string): number { return this.handled[route] ?? 0; }

  private mutex(consumerId: string): Mutex {
    let found = this.mutexes.get(consumerId);
    if (!found) { found = new Mutex(); this.mutexes.set(consumerId, found); }
    return found;
  }
  private principal(req: IncomingMessage): string | null {
    const auth = req.headers.authorization ?? '';
    if (auth === `Bearer ${this.agentToken}`) return 'agent';
    if (auth === `Bearer ${this.humanToken}`) return 'human';
    return null;
  }
  private authorize(principal: string | null, action: 'read' | 'plan' | 'execute' | 'approve'): void {
    const grants: Record<string, string[]> = { agent: ['read', 'plan', 'execute'], human: ['read', 'approve'] };
    if (!principal || !grants[principal]!.includes(action)) throw new Fail('FORBIDDEN', 'Principal lacks this grant');
  }
  private consumer(id: unknown): Consumer {
    const found = typeof id === 'string' ? this.consumers.get(id) : undefined;
    if (!found) throw new Fail('NOT_FOUND', 'Unknown consumer');
    return found;
  }
  private row(job: JobRow): Record<string, unknown> {
    const plan = this.plans.get(job.plan_id)!;
    return { ...job, consumer_id: plan.consumer_id };
  }
  private find(principal: string, key: string): JobRow | undefined {
    return [...this.jobs.values()].find(job => job.principal_id === principal && job.idempotency_key === key);
  }

  private async route(method: string, path: string, query: URLSearchParams, body: Record<string, unknown>, principal: string | null): Promise<[number, unknown]> {
    let m: RegExpMatchArray | null;
    if (method === 'GET' && (m = path.match(/^\/releases\/([^/]+)\/([^/]+)$/))) {
      this.authorize(principal, 'read');
      if (m[1] !== this.datasetId) throw new Fail('FORBIDDEN', 'Dataset not registered');
      return [200, { dataset_id: m[1], release_id: m[2], state: 'PUBLISHED' }];
    }
    if (method === 'GET' && (m = path.match(/^\/runs\/([^/]+)\/([^/]+)$/))) {
      this.authorize(principal, 'read');
      return [200, { dataset_id: m[1], run_id: m[2], state: 'SUCCEEDED' }];
    }
    if (method === 'GET' && path === '/runbooks') {
      this.authorize(principal, 'read');
      return [200, { query: query.get('query'), source_version: query.get('source_version'), results: [] }];
    }
    if (method === 'POST' && path === '/comparisons') {
      this.authorize(principal, 'plan');
      const consumer = this.consumer(body['consumer_id']);
      const from = (body['from_release'] ?? null) as string | null;
      const to = body['to_release'] as string;
      if (from !== consumer.release) throw new Fail('STALE_PLAN', 'from_release is not the consumer source');
      const comparison_id = 'cmp_' + sha([consumer.consumer_id, from, to, consumer.generation]).slice(0, 32);
      const comparison = { comparison_id, consumer_id: consumer.consumer_id, from_release: from, to_release: to, generation: consumer.generation, state: 'COMPLETE' };
      this.comparisons.set(comparison_id, comparison);
      return [202, comparison];
    }
    if (method === 'POST' && path === '/refresh-plans') {
      this.authorize(principal, 'plan');
      const consumer = this.consumer(body['consumer_id']);
      const comparison = this.comparisons.get(String(body['comparison_id']));
      if (!comparison || comparison.consumer_id !== consumer.consumer_id) throw new Fail('NOT_FOUND', 'Unknown comparison');
      if (comparison.generation !== consumer.generation) throw new Fail('STALE_PLAN', 'Comparison is stale');
      const ttl = this.faults.ttl ?? (typeof body['ttl_seconds'] === 'number' ? body['ttl_seconds'] : 3600);
      const payload = {
        protocol_version: 1, plan_id: 'plan_' + randomBytes(16).toString('hex'), source_pins: [comparison.from_release, comparison.to_release],
        comparison_id: comparison.comparison_id, consumer_id: consumer.consumer_id, expected_generation: consumer.generation,
        full_rebuild: body['rebuild'] === true || consumer.release === null,
        expires_at: new Date(this.now().getTime() + ttl * 1000).toISOString(),
      };
      const plan: Plan = { ...payload, plan_hash: sha(payload) };
      this.plans.set(plan.plan_id, plan);
      return [201, plan];
    }
    if (method === 'POST' && (m = path.match(/^\/refresh-plans\/([^/]+)\/approvals$/))) {
      const plan = this.plans.get(m[1]!);
      if (!plan) throw new Fail('NOT_FOUND', 'Unknown plan');
      this.authorize(principal, 'approve');
      if (body['plan_hash'] !== plan.plan_hash) throw new Fail('STALE_PLAN', 'Reviewed plan hash changed');
      if (Date.parse(plan.expires_at) <= this.now().getTime()) throw new Fail('EXPIRED', 'Plan expired');
      const approval = this.approve(plan.plan_id);
      approval.principal_id = principal!;
      return [201, approval];
    }
    if (method === 'GET' && (m = path.match(/^\/refresh-jobs\/by-key\/([^/]+)$/))) {
      this.authorize(principal, 'read');
      const job = this.find(principal!, decodeURIComponent(m[1]!));
      return [200, { job: job ? this.row(job) : null }];
    }
    if (method === 'GET' && (m = path.match(/^\/refresh-jobs\/([^/]+)$/))) {
      const job = this.jobs.get(m[1]!);
      if (!job) throw new Fail('NOT_FOUND', 'Unknown refresh job');
      this.authorize(principal, 'read');
      return [200, this.row(job)];
    }
    if (method === 'POST' && path === '/refresh-jobs') return [202, await this.submit(principal, body)];
    throw new Fail('NOT_FOUND', 'No route');
  }

  private async submit(principal: string | null, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const key = String(body['idempotency_key'] ?? '');
    if (!LOGICAL.test(key)) throw new Fail('INVALID_REQUEST', 'Invalid idempotency key');
    const plan = this.plans.get(String(body['plan_id']));
    if (!plan) throw new Fail('NOT_FOUND', 'Unknown plan');
    this.authorize(principal, 'execute');
    const mutex = this.mutex(plan.consumer_id);
    const unlock = await mutex.lock();
    try {
      const existing = this.find(principal!, key);
      if (existing) {
        if (existing.plan_id !== body['plan_id'] || existing.approval_id !== body['approval_id']) throw new Fail('CONFLICT', 'Idempotency key is already bound to another request');
        return this.row(existing);
      }
      const consumer = this.consumer(plan.consumer_id);
      if (consumer.generation !== plan.expected_generation) throw new Fail('STALE_PLAN', 'Consumer baseline changed; generate a new plan');
      if (Date.parse(plan.expires_at) <= this.now().getTime()) throw new Fail('EXPIRED', 'Plan expired');
      const approval = this.approvals.get(String(body['approval_id']));
      if (!approval || approval.decision !== 'approved' || approval.plan_hash !== plan.plan_hash || approval.plan_id !== plan.plan_id) throw new Fail('APPROVAL_REQUIRED', 'A matching independent approval is required');
      if (Date.parse(approval.expires_at) <= this.now().getTime()) throw new Fail('EXPIRED', 'Approval expired');
      const hold = this.faults.holdInTxn;
      if (hold) {
        delete this.faults.holdInTxn;
        let wake!: () => void;
        const waiter = new Promise<void>(resolve => { wake = resolve; });
        mutex.onWait = () => wake();
        hold.committed?.();
        await Promise.race([hold.released, waiter]);
        mutex.onWait = undefined;
      }
      const job: JobRow = { job_id: 'job_' + sha({ principal_id: principal, idempotency_key: key }).slice(0, 40), plan_id: plan.plan_id, approval_id: approval.approval_id, principal_id: principal!, idempotency_key: key, state: 'PENDING', output_consumer_release: null, error: null, confirmed: false };
      this.jobs.set(job.job_id, job);
      return this.row(job);
    } finally { unlock(); }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? '/', 'http://bridge');
    const method = req.method ?? 'GET';
    const path = url.pathname;
    let body: Record<string, unknown> = {};
    try { if (chunks.length) body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>; } catch { body = {}; }
    const routeKey = method === 'GET' && path.startsWith('/refresh-jobs/by-key/') ? 'GET /refresh-jobs/by-key'
      : method === 'GET' && path.startsWith('/refresh-jobs/') ? 'GET /refresh-jobs/:id'
        : method === 'POST' && /^\/refresh-plans\/[^/]+\/approvals$/.test(path) ? 'POST /approvals'
          : `${method} ${path.replace(/^\/(releases|runs)\/.*$/, '/$1')}`;
    const principal = this.principal(req);
    this.requests.push({ method, path, query: url.search, body: chunks.length ? body : null, principal, route: routeKey });
    this.received[routeKey] = (this.received[routeKey] ?? 0) + 1;
    const send = (status: number, payload: string) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(payload); };
    const isPost = routeKey === 'POST /refresh-jobs';
    const queued = isPost ? this.faults.postQueue?.shift() : undefined;
    if (queued?.kind === 'drop') { send(503, WITHHELD); return; }
    if (queued?.kind === 'code') { send(STATUS[queued.code] ?? 409, JSON.stringify({ error: { code: queued.code, message: 'injected code' } })); return; }
    if (isPost && this.faults.dropPost) { delete this.faults.dropPost; send(503, WITHHELD); return; }
    if (isPost && this.faults.postCode) {
      const code = this.faults.postCode.code;
      delete this.faults.postCode;
      send(STATUS[code] ?? 409, JSON.stringify({ error: { code, message: 'injected code' } })); return;
    }
    if (routeKey === 'GET /refresh-jobs/by-key' && this.windowGets > 0) {
      this.windowGets--;
      if (this.windowGets === 0 && this.faults.replyWindow?.gets !== Infinity) delete this.faults.replyWindow;
      send(503, WITHHELD); return;
    }
    if (routeKey === 'GET /refresh-jobs/by-key' && this.faults.replyWindow?.gets === Infinity && this.windowGets === -1) { send(503, WITHHELD); return; }
    let status: number;
    let payload: unknown;
    try {
      [status, payload] = await this.route(method, path, url.searchParams, body, principal);
      this.handled[routeKey] = (this.handled[routeKey] ?? 0) + 1;
    } catch (error) {
      this.handled[routeKey] = (this.handled[routeKey] ?? 0) + 1;
      const code = error instanceof Fail ? error.code : 'INTEGRITY_ERROR';
      status = STATUS[code] ?? 409;
      payload = { error: { code, message: error instanceof Error ? error.message : 'error' } };
    }
    if (isPost && this.faults.replyWindow) {
      const gets = this.faults.replyWindow.gets;
      this.windowGets = gets === Infinity ? -1 : gets;
      if (gets === 0) delete this.faults.replyWindow;
      send(503, WITHHELD); return;
    }
    if (isPost && this.faults.rejectAfterCommit && status < 300) {
      const { code, gets } = this.faults.rejectAfterCommit;
      delete this.faults.rejectAfterCommit;
      if (gets) this.windowGets = gets;
      send(409, JSON.stringify({ error: { code, message: 'injected after commit' } })); return;
    }
    const hold = this.faults.holdReply;
    if (hold && hold.route === routeKey) {
      delete this.faults.holdReply;
      hold.committed();
      await hold.released;
    }
    send(status, JSON.stringify(payload));
  }
}

/** A promise pair for holdReply / holdInTxn. */
export function latch(): { committed: Promise<void>; signalCommitted: () => void; release: () => void; released: Promise<void> } {
  let signalCommitted!: () => void;
  let release!: () => void;
  const committed = new Promise<void>(resolve => { signalCommitted = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  return { committed, signalCommitted, release, released };
}
