import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { and, eq } from 'drizzle-orm';
import { runs, steps, actions, harnessRuns } from 'db/schema';
import type { Budget, Checkpoint } from './types.js';

type Step = { seq: number; kind: string; payload: unknown; status: string };
export type EventInput = { type: string; payload: unknown };
export type StoredEvent = EventInput & { seq: number };
export type BudgetRow = { limit: Budget; used: Budget; reserved: Budget };
export type HarnessRunInfo = { mode: 'loop' | 'step'; profile: string; profileSha256: string };
type Extras = { events?: EventInput[]; budget?: BudgetRow };
/**
 * Next seq is MAX(seq)+1 for this run. Spawn, settle and the kernel share this insert.
 * The per-run transaction lock is the one the evidence store takes, so every run_events writer is serialized per run.
 */
export async function insertRunEvents(client: Client, runId: string, events: EventInput[]): Promise<number> {
  if (process.env.HOLDFAST_DISABLE_RUN_EVENT_LOCK !== '1') {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('holdfast-run-events'), hashtext($1))", [runId]);
  }
  let seq = 0;
  for (const event of events) {
    const inserted = await client.query<{ seq: string }>('INSERT INTO run_events (run_id, seq, type, payload_json) VALUES ($1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_events WHERE run_id = $1), $2, $3::jsonb) RETURNING seq', [runId, event.type, JSON.stringify(event.payload)]);
    seq = Number(inserted.rows[0]?.seq);
    if (!Number.isSafeInteger(seq)) throw new Error('STORE_ERROR');
  }
  return seq;
}

/** One dedicated connection owns the advisory lock for the whole loop, never a pooled transaction lock. */
export class PostgresStore {
  constructor(readonly connectionString: string) {}
  async withRun<T>(runId: string, work: (session: RunSession) => Promise<T>): Promise<T | undefined> {
    const client = new Client({ connectionString: this.connectionString });
    const controller = new AbortController();
    client.on('error', () => controller.abort());
    try {
      await client.connect();
      const lock = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [runId]);
      if (!lock.rows[0]?.locked) return undefined;
      return await work(new RunSession(client, runId, controller.signal));
    } finally {
      // Closing the owning session releases its lock, including any failed transaction.
      await client.end().catch(() => {});
    }
  }
}
export class RunSession {
  private readonly db;
  private txDepth = 0;
  constructor(private readonly client: Client, readonly runId: string, readonly signal: AbortSignal) { this.db = drizzle(client); }
  async load() { return (await this.db.select().from(runs).where(eq(runs.id, this.runId)))[0]; }
  async create(tenantId: string, checkpoint: Checkpoint) {
    await this.db.insert(runs).values({ id: this.runId, tenantId, status: 'RUNNING', budgetJson: checkpoint });
  }
  async save(checkpoint: Checkpoint, status = 'RUNNING', step?: Step, extras?: Extras) {
    await this.transaction(async () => {
      await this.db.update(runs).set({ status, budgetJson: checkpoint }).where(eq(runs.id, this.runId));
      if (step) await this.db.insert(steps).values({ runId: this.runId, seq: step.seq, kind: step.kind, payloadJson: step.payload, status: step.status })
        .onConflictDoUpdate({ target: [steps.runId, steps.seq], set: { payloadJson: step.payload, status: step.status } });
      if (extras?.events?.length) await this.insertEvents(extras.events);
      if (extras?.budget) await this.upsertBudget(extras.budget);
    });
  }
  async action(key: string) { return (await this.db.select().from(actions).where(and(eq(actions.actionKey, key), eq(actions.runId, this.runId))))[0]; }
  async listActions() { return this.db.select().from(actions).where(eq(actions.runId, this.runId)); }
  async reserveAction(checkpoint: Checkpoint, key: string, tool: string, argsHash: string, step: Step, extras?: Extras) {
    await this.transaction(async () => {
      if (extras?.events?.length) await this.insertEvents(extras.events);
      await this.db.insert(actions).values({ actionKey: key, runId: this.runId, tool, argsHash }).onConflictDoUpdate({ target: actions.actionKey, set: { status: 'PENDING', updatedAt: new Date() } });
      await this.db.update(runs).set({ status: 'RUNNING', budgetJson: checkpoint }).where(eq(runs.id, this.runId));
      await this.db.insert(steps).values({ runId: this.runId, seq: step.seq, kind: step.kind, payloadJson: step.payload, status: step.status })
        .onConflictDoUpdate({ target: [steps.runId, steps.seq], set: { status: step.status } });
      if (extras?.budget) await this.upsertBudget(extras.budget);
    });
  }
  async createHarnessRun(tenantId: string, checkpoint: Checkpoint, info: HarnessRunInfo, status: string, extras: Required<Extras>) {
    await this.transaction(async () => {
      await this.db.insert(harnessRuns).values({ id: this.runId, tenantId, status, budgetJson: checkpoint, mode: info.mode, profile: info.profile, profileSha256: info.profileSha256 });
      await this.insertEvents(extras.events);
      await this.upsertBudget(extras.budget);
    });
  }
  async appendEvent(type: string, payload: unknown): Promise<number> {
    let seq = 0;
    await this.transaction(async () => { seq = await this.insertEvents([{ type, payload }]); });
    return seq;
  }
  async listEvents(): Promise<StoredEvent[]> {
    const rows = await this.client.query<{ seq: string; type: string; payload_json: unknown }>('SELECT seq, type, payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [this.runId]);
    return rows.rows.map(row => {
      const seq = Number(row.seq);
      if (!Number.isSafeInteger(seq)) throw new Error('STORE_ERROR');
      return { seq, type: row.type, payload: row.payload_json };
    });
  }
  async budget(): Promise<BudgetRow | undefined> {
    const rows = await this.client.query<{ limit_json: Budget; used_json: Budget; reserved_json: Budget }>('SELECT limit_json, used_json, reserved_json FROM run_budgets WHERE run_id=$1', [this.runId]);
    const row = rows.rows[0];
    return row ? { limit: row.limit_json, used: row.used_json, reserved: row.reserved_json } : undefined;
  }
  private async insertEvents(events: EventInput[]): Promise<number> {
    return insertRunEvents(this.client, this.runId, events);
  }
  private async upsertBudget(budget: BudgetRow) {
    const updated = await this.client.query(
      `INSERT INTO run_budgets (run_id, limit_json, used_json, reserved_json)
       VALUES ($1, $2::jsonb, $3::jsonb, '{"modelCalls":0,"toolCalls":0}'::jsonb)
       ON CONFLICT (run_id) DO UPDATE SET limit_json = EXCLUDED.limit_json,
         used_json = jsonb_build_object(
           'modelCalls', GREATEST((run_budgets.used_json->>'modelCalls')::int, (EXCLUDED.used_json->>'modelCalls')::int),
           'toolCalls', GREATEST((run_budgets.used_json->>'toolCalls')::int, (EXCLUDED.used_json->>'toolCalls')::int))
       WHERE GREATEST((run_budgets.used_json->>'modelCalls')::int, (EXCLUDED.used_json->>'modelCalls')::int)
             + (run_budgets.reserved_json->>'modelCalls')::int <= (EXCLUDED.limit_json->>'modelCalls')::int
         AND GREATEST((run_budgets.used_json->>'toolCalls')::int, (EXCLUDED.used_json->>'toolCalls')::int)
             + (run_budgets.reserved_json->>'toolCalls')::int <= (EXCLUDED.limit_json->>'toolCalls')::int
       RETURNING run_id`,
      [this.runId, JSON.stringify(budget.limit), JSON.stringify(budget.used)],
    );
    if (updated.rows.length === 0) throw new Error('BUDGET_ROW_REFUSED');
  }
  async commitContext(checkpoint: Checkpoint, events: EventInput[], budget: BudgetRow, beforeCommit?: () => void): Promise<void> {
    await this.transaction(async () => {
      await this.db.update(runs).set({ status: 'RUNNING', budgetJson: checkpoint }).where(eq(runs.id, this.runId));
      if (events.length) await this.insertEvents(events);
      await this.upsertBudget(budget);
      beforeCommit?.();
    });
  }
  async commitPreconditionFailure(checkpoint: Checkpoint, actionKey: string, step: Step, extras: Extras, beforeCommit?: () => void): Promise<void> {
    await this.transaction(async () => {
      await this.db.update(actions).set({ status: 'FAILED', resultJson: { code: 'PRECONDITION_FAILED' }, updatedAt: new Date() }).where(and(eq(actions.actionKey, actionKey), eq(actions.runId, this.runId)));
      await this.db.update(runs).set({ status: 'RUNNING', budgetJson: checkpoint }).where(eq(runs.id, this.runId));
      await this.db.insert(steps).values({ runId: this.runId, seq: step.seq, kind: step.kind, payloadJson: step.payload, status: step.status })
        .onConflictDoUpdate({ target: [steps.runId, steps.seq], set: { payloadJson: step.payload, status: step.status } });
      if (extras.events?.length) await this.insertEvents(extras.events);
      if (extras.budget) await this.upsertBudget(extras.budget);
      beforeCommit?.();
    });
  }
  async markAction(key: string, status: 'UNKNOWN' | 'SUCCEEDED' | 'FAILED', result: unknown = null) {
    await this.db.update(actions).set({ status, resultJson: result, updatedAt: new Date() }).where(and(eq(actions.actionKey, key), eq(actions.runId, this.runId)));
  }
  private async transaction(work: () => Promise<void>) {
    if (this.txDepth > 0) { await work(); return; }
    this.signal.throwIfAborted();
    await this.client.query('BEGIN');
    this.txDepth++;
    try { await work(); await this.client.query('COMMIT'); }
    catch (error) { await this.client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { this.txDepth = 0; }
  }
}

export type RunView = { status: string; tenantId: string; budgetJson: Checkpoint; profile: string | null; agent: string | null };

async function withSql<T>(connectionString: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  await client.connect();
  try { return await work(client); }
  finally { await client.end().catch(() => {}); }
}

export async function readRunView(connectionString: string, runId: string): Promise<RunView | undefined> {
  return withSql(connectionString, async client => {
    const found = await client.query<{ status: string; tenant_id: string; budget_json: Checkpoint; profile: string | null; agent: string | null }>('SELECT status, tenant_id, budget_json, profile, agent FROM runs WHERE id=$1', [runId]);
    const row = found.rows[0];
    return row ? { status: row.status, tenantId: row.tenant_id, budgetJson: row.budget_json, profile: row.profile, agent: row.agent } : undefined;
  });
}

export async function listEventsAfter(connectionString: string, runId: string, afterSeq: number): Promise<StoredEvent[]> {
  return withSql(connectionString, async client => {
    const found = await client.query<{ seq: string; type: string; payload_json: unknown }>('SELECT seq, type, payload_json FROM run_events WHERE run_id=$1 AND seq > $2 ORDER BY seq', [runId, afterSeq]);
    return found.rows.map(row => {
      const seq = Number(row.seq);
      if (!Number.isSafeInteger(seq)) throw new Error('STORE_ERROR');
      return { seq, type: row.type, payload: row.payload_json };
    });
  });
}

export async function appendRunEvent(connectionString: string, runId: string, type: string, payload: unknown): Promise<number> {
  return withSql(connectionString, async client => {
    await client.query('BEGIN');
    try {
      const seq = await insertRunEvents(client, runId, [{ type, payload }]);
      await client.query('COMMIT');
      return seq;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

export async function stampRunAgent(connectionString: string, runId: string, agent: string): Promise<void> {
  await withSql(connectionString, client => client.query('UPDATE runs SET agent=$2 WHERE id=$1 AND agent IS NULL', [runId, agent]));
}
