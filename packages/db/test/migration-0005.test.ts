import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { eq, getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { externalDatabase } from '../../runtime/test/externalDatabase.js';
import { runs } from '../schema.js';

const migrationDirectory = new URL('../migrations/', import.meta.url);
const maxArtifactBytes = 8 * 1024 * 1024;
const parentId = '10000000-0000-4000-8000-000000000010';
const childId = '10000000-0000-4000-8000-000000000011';
const otherId = '10000000-0000-4000-8000-000000000012';

// Plan B owns 0006_workspaces (spec-b). Plan A must not take that number; later plan A migrations start at 0007.
const planBMigrationFiles = ['0006_workspaces.down.sql', '0006_workspaces.up.sql'];
const migrationFiles = [
  '0001_initial.down.sql',
  '0001_initial.up.sql',
  '0002_oauth.down.sql',
  '0002_oauth.up.sql',
  '0003_mcp_actions.down.sql',
  '0003_mcp_actions.up.sql',
  '0004_rag.down.sql',
  '0004_rag.up.sql',
  '0005_harness.down.sql',
  '0005_harness.up.sql',
];

const priorMigrationSha256: Record<string, string> = {
  '0001_initial.down.sql': 'e3c855f04b79fe354b208dcda1eab06602bc876e5ab1d465efe79be7c1ab5770',
  '0001_initial.up.sql': 'ddcfef25472c7e42d77ecd14dee284d2dccbabdc26923ba5e835523e886ac1db',
  '0002_oauth.down.sql': 'c7d0d0e8b02055e06aab7ef1ad12635cadedd18b761c52ead9944ee20a125831',
  '0002_oauth.up.sql': '025004377d9a73f6ccac394f1719e1c4b6272c41497e19113b9bd9063b064700',
  '0003_mcp_actions.down.sql': '7fc674d5295352f30d231413e58072bab9d5698ac9bab2c8cdc2142950ece194',
  '0003_mcp_actions.up.sql': '81ee2fb0df68696cea69807d0dd6fcbb6f4a192c2f2457d9c9978531cab9aded',
  '0004_rag.down.sql': '77f7e85ed9e1911d2c363a4b371100098b21b9ecbdeadad44f35404ff73f0024',
  '0004_rag.up.sql': '1e9768159dce4b48ba5f0d1f2b57ad4edeb05e32783521b34465ab90023e2586',
};

const baseTables = ['actions', 'chunks', 'mcp_actions', 'oauth_states', 'rag_corpora', 'rag_embedding_profiles', 'runs', 'steps', 'token_store'];
const harnessTables = ['actions', 'artifacts', 'chunks', 'evidence', 'mcp_actions', 'mcp_task_server', 'mcp_tasks', 'oauth_states', 'rag_corpora', 'rag_embedding_profiles', 'run_artifacts', 'run_budgets', 'run_events', 'runs', 'steps', 'token_store'];

type ColumnInfo = { column_name: string; data_type: string; is_nullable: string; column_default: string | null };

// parent_run_id is uuid because runs.id is uuid. PostgreSQL cannot reference uuid from text.
const runsColumns: ColumnInfo[] = [
  { column_name: 'id', data_type: 'uuid', is_nullable: 'NO', column_default: 'gen_random_uuid()' },
  { column_name: 'tenant_id', data_type: 'text', is_nullable: 'NO', column_default: null },
  { column_name: 'status', data_type: 'text', is_nullable: 'NO', column_default: null },
  { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO', column_default: 'now()' },
  { column_name: 'budget_json', data_type: 'jsonb', is_nullable: 'NO', column_default: null },
  { column_name: 'parent_run_id', data_type: 'uuid', is_nullable: 'YES', column_default: null },
  { column_name: 'spawn_key', data_type: 'text', is_nullable: 'YES', column_default: null },
  { column_name: 'agent', data_type: 'text', is_nullable: 'YES', column_default: null },
  { column_name: 'mode', data_type: 'text', is_nullable: 'NO', column_default: "'loop'::text" },
  { column_name: 'profile', data_type: 'text', is_nullable: 'YES', column_default: null },
  { column_name: 'profile_sha256', data_type: 'text', is_nullable: 'YES', column_default: null },
];

const tableColumns: Record<string, ColumnInfo[]> = {
  run_events: [
    { column_name: 'run_id', data_type: 'uuid', is_nullable: 'NO', column_default: null },
    { column_name: 'seq', data_type: 'bigint', is_nullable: 'NO', column_default: null },
    { column_name: 'type', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'payload_json', data_type: 'jsonb', is_nullable: 'NO', column_default: null },
    { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO', column_default: 'now()' },
  ],
  artifacts: [
    { column_name: 'sha256', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'size_bytes', data_type: 'integer', is_nullable: 'NO', column_default: null },
    { column_name: 'media_type', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'content', data_type: 'bytea', is_nullable: 'NO', column_default: null },
    { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO', column_default: 'now()' },
  ],
  run_artifacts: [
    { column_name: 'run_id', data_type: 'uuid', is_nullable: 'NO', column_default: null },
    { column_name: 'sha256', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'tenant_id', data_type: 'text', is_nullable: 'NO', column_default: null },
  ],
  evidence: [
    { column_name: 'run_id', data_type: 'uuid', is_nullable: 'NO', column_default: null },
    { column_name: 'evidence_id', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'resource_uri', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'version', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'captured_seq', data_type: 'bigint', is_nullable: 'NO', column_default: null },
    { column_name: 'provenance', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'stale', data_type: 'boolean', is_nullable: 'NO', column_default: 'false' },
  ],
  run_budgets: [
    { column_name: 'run_id', data_type: 'uuid', is_nullable: 'NO', column_default: null },
    { column_name: 'limit_json', data_type: 'jsonb', is_nullable: 'NO', column_default: null },
    { column_name: 'used_json', data_type: 'jsonb', is_nullable: 'NO', column_default: null },
    { column_name: 'reserved_json', data_type: 'jsonb', is_nullable: 'NO', column_default: null },
  ],
  mcp_tasks: [
    { column_name: 'run_id', data_type: 'uuid', is_nullable: 'NO', column_default: null },
    { column_name: 'call_id', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'kind', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'server', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'tool', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'task_id', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'status', data_type: 'text', is_nullable: 'NO', column_default: null },
    { column_name: 'result_json', data_type: 'jsonb', is_nullable: 'YES', column_default: null },
    { column_name: 'updated_at', data_type: 'timestamp with time zone', is_nullable: 'NO', column_default: 'now()' },
  ],
};

let container: { getConnectionUri: () => string; stop: () => Promise<unknown> } | undefined;
let client: Client | undefined;

async function applyMigrations(direction: 'up' | 'down'): Promise<void> {
  if (!client) throw new Error('Postgres client was not started');
  const files = (await readdir(migrationDirectory)).filter((name) => name.endsWith(`.${direction}.sql`)).sort();
  if (direction === 'down') files.reverse();
  for (const name of files) await client.query(await readFile(new URL(name, migrationDirectory), 'utf8'));
}

async function applyFile(name: string): Promise<void> {
  if (!client) throw new Error('Postgres client was not started');
  await client.query(await readFile(new URL(name, migrationDirectory), 'utf8'));
}

async function tableNames(): Promise<string[]> {
  if (!client) throw new Error('Postgres client was not started');
  const tables = await client.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
  return tables.rows.map(({ name }) => name);
}

async function columns(table: string): Promise<ColumnInfo[]> {
  if (!client) throw new Error('Postgres client was not started');
  const result = await client.query<ColumnInfo>(
    `SELECT column_name, data_type, is_nullable, column_default
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position`,
    [table],
  );
  return result.rows;
}

async function constraintDefs(table: string): Promise<string[]> {
  if (!client) throw new Error('Postgres client was not started');
  const result = await client.query<{ def: string }>(
    `SELECT pg_get_constraintdef(c.oid) AS def
     FROM pg_constraint c
     JOIN pg_class t ON t.oid = c.conrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = $1
     ORDER BY pg_get_constraintdef(c.oid)`,
    [table],
  );
  return result.rows.map(({ def }) => def);
}

async function insertRun(id: string, spawnKey: string | null = null, parent: string | null = null): Promise<void> {
  if (!client) throw new Error('Postgres client was not started');
  await client.query(
    `INSERT INTO runs (id, tenant_id, status, budget_json, spawn_key, parent_run_id)
     VALUES ($1, 'tenant-a', 'RUNNING', '{}', $2, $3)`,
    [id, spawnKey, parent],
  );
}

// Catches edits to migrations that already shipped, and plan A taking plan B's 0006 number.
// Later migrations (plan B's 0006_workspaces, plan A's 0007+) may be added without editing this test.
test('migrations 0001-0004 stay byte-identical and 0006 is reserved for plan B', async () => {
  const names = (await readdir(migrationDirectory)).sort();
  for (const name of names) expect(name).toMatch(/^\d{4}_[a-z0-9_]+\.(up|down)\.sql$/);
  for (const name of names.filter((item) => item.endsWith('.up.sql'))) expect(names, name).toContain(name.replace(/\.up\.sql$/, '.down.sql'));
  for (const name of names.filter((item) => item.endsWith('.down.sql'))) expect(names, name).toContain(name.replace(/\.down\.sql$/, '.up.sql'));
  expect(names.filter((name) => name < '0006')).toEqual(migrationFiles);
  for (const name of names.filter((item) => item.startsWith('0006'))) expect(planBMigrationFiles, name).toContain(name);
  for (const [name, hash] of Object.entries(priorMigrationSha256)) {
    const bytes = await readFile(new URL(name, migrationDirectory));
    expect(createHash('sha256').update(bytes).digest('hex'), name).toBe(hash);
  }
});

describe('migration 0005', () => {
  beforeAll(async () => {
    container = await externalDatabase() ?? await new PostgreSqlContainer('pgvector/pgvector:0.8.1-pg17').withLabels({ project: 'holdfast', purpose: 'db-tests' }).withResourcesQuota({ memory: 512 * 1024 * 1024, cpu: 1 }).start();
    client = new Client({ connectionString: container.getConnectionUri() });
    await client.connect();
  });

  afterAll(async () => {
    try {
      await client?.end();
    } finally {
      await container?.stop();
    }
  });

  beforeEach(async () => { await applyMigrations('up'); });
  afterEach(async () => { await applyMigrations('down'); });

  // Catches a migration that cannot be re-applied, or a down script that leaves harness objects behind.
  test('migration 0005 applies, rolls back, and applies again', async () => {
    expect(await tableNames()).toEqual(harnessTables);
    expect(await columns('runs')).toEqual(runsColumns);
    for (const [table, expected] of Object.entries(tableColumns)) expect(await columns(table), table).toEqual(expected);

    await applyFile('0005_harness.down.sql');
    // 0007 is applied by beforeEach and is not part of the 0005 rollback.
    expect(await tableNames()).toEqual(['actions', 'chunks', 'mcp_actions', 'mcp_task_server', 'oauth_states', 'rag_corpora', 'rag_embedding_profiles', 'runs', 'steps', 'token_store']);
    expect(await columns('runs')).toEqual(runsColumns.slice(0, 5));

    await applyFile('0005_harness.up.sql');
    expect(await tableNames()).toEqual(harnessTables);
    expect(await columns('runs')).toEqual(runsColumns);
    for (const [table, expected] of Object.entries(tableColumns)) expect(await columns(table), table).toEqual(expected);
    expect(await constraintDefs('runs')).toEqual(expect.arrayContaining([
      'FOREIGN KEY (parent_run_id) REFERENCES runs(id)',
      'PRIMARY KEY (id)',
      'UNIQUE (spawn_key)',
    ]));
    const checks = [
      ...(await constraintDefs('artifacts')),
      ...(await constraintDefs('evidence')),
      ...(await constraintDefs('mcp_tasks')),
    ].join('\n');
    expect(checks).toContain('8388608');
    expect(checks).toContain('octet_length');
    expect(checks).toContain('user');
    expect(checks).toContain('structured');
    expect(checks).toContain('freetext');
    expect(checks).toContain('mcp_task');
    expect(checks).toContain('vendor_handle');
  });

  // Catches a missing unique constraint, and a unique index that treats NULL spawn keys as equal.
  test('duplicate spawn_key inserts fail', async () => {
    if (!client) throw new Error('Postgres client was not started');
    await insertRun(parentId, null);
    await insertRun(childId, null);
    await insertRun(otherId, 'same-spawn-key');
    await expect(insertRun('10000000-0000-4000-8000-000000000013', 'same-spawn-key')).rejects.toMatchObject({ code: '23505', constraint: 'runs_spawn_key_key' });
    await expect(insertRun('10000000-0000-4000-8000-000000000014', null, '10000000-0000-4000-8000-000000000099')).rejects.toMatchObject({ code: '23503' });
    const mode = await client.query<{ mode: string; parent_run_id: string | null }>(
      'SELECT mode, parent_run_id FROM runs WHERE id = $1',
      [parentId],
    );
    expect(mode.rows).toEqual([{ mode: 'loop', parent_run_id: null }]);
    await client.query(`INSERT INTO runs (id, tenant_id, status, budget_json, mode) VALUES ($1, 'tenant-a', 'RUNNING', '{}', 'step')`, ['10000000-0000-4000-8000-000000000015']);
    await expect(client.query(`INSERT INTO runs (id, tenant_id, status, budget_json, mode) VALUES ($1, 'tenant-a', 'RUNNING', '{}', NULL)`, ['10000000-0000-4000-8000-000000000016'])).rejects.toMatchObject({ code: '23502' });
  });

  // Catches a primary key that is only seq, or that is missing entirely.
  test('duplicate run_events (run_id, seq) inserts fail', async () => {
    if (!client) throw new Error('Postgres client was not started');
    await insertRun(parentId, 'parent-key');
    await insertRun(childId, 'child-key', parentId);
    await client.query(`INSERT INTO run_events (run_id, seq, type, payload_json) VALUES ($1, 1, 'hook', '{"decision":"allow"}')`, [parentId]);
    await expect(
      client.query(`INSERT INTO run_events (run_id, seq, type, payload_json) VALUES ($1, 1, 'hook', '{"decision":"deny"}')`, [parentId]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'run_events_pkey' });
    await client.query(`INSERT INTO run_events (run_id, seq, type, payload_json) VALUES ($1, 1, 'hook', '{}')`, [childId]);
    const rows = await client.query('SELECT run_id, seq FROM run_events ORDER BY run_id');
    expect(rows.rows).toEqual([{ run_id: parentId, seq: '1' }, { run_id: childId, seq: '1' }]);
    await expect(client.query('DELETE FROM runs WHERE id = $1', [parentId])).rejects.toMatchObject({ code: '23503' });
  });

  // Catches Drizzle columns that drift from the SQL, and constraints the catalog listing does not execute.
  test('drizzle schema matches migration 0005 and inserts the new rows', async () => {
    if (!client) throw new Error('Postgres client was not started');
    // Runtime selects every column of `runs` and its tests apply only 0001.
    expect(Object.keys(getTableColumns(runs)).sort()).toEqual(['budgetJson', 'createdAt', 'id', 'status', 'tenantId']);
    const schema = await import('../schema.js');
    expect(schema.harnessRuns).toBeDefined();
    expect(schema.runEvents).toBeDefined();
    expect(schema.artifacts).toBeDefined();
    expect(schema.runArtifacts).toBeDefined();
    expect(schema.evidence).toBeDefined();
    expect(schema.runBudgets).toBeDefined();
    expect(schema.mcpTasks).toBeDefined();
    const { harnessRuns, runEvents, artifacts, runArtifacts, evidence, runBudgets, mcpTasks } = schema;
    for (const [table, column] of [
      ['runs', harnessRuns],
      ['run_events', runEvents],
      ['artifacts', artifacts],
      ['run_artifacts', runArtifacts],
      ['evidence', evidence],
      ['run_budgets', runBudgets],
      ['mcp_tasks', mcpTasks],
    ] as const) {
      const live = await columns(table);
      const defined = Object.values(getTableColumns(column));
      expect(defined.map((item) => item.name).sort(), table).toEqual(live.map((item) => item.column_name).sort());
      for (const item of defined) {
        const row = live.find((candidate) => candidate.column_name === item.name);
        expect(item.getSQLType(), `${table}.${item.name}`).toBe(row?.data_type);
        expect(item.notNull, `${table}.${item.name}`).toBe(row?.is_nullable === 'NO');
      }
    }
    expect(getTableColumns(harnessRuns).spawnKey?.isUnique).toBe(true);

    const db = drizzle(client);
    await db.insert(harnessRuns).values({ id: parentId, tenantId: 'tenant-a', status: 'RUNNING', budgetJson: { usd: 1 } });
    const parent = (await db.select().from(harnessRuns).where(eq(harnessRuns.id, parentId)))[0];
    expect(parent).toMatchObject({
      id: parentId, tenantId: 'tenant-a', status: 'RUNNING', budgetJson: { usd: 1 },
      parentRunId: null, spawnKey: null, agent: null, mode: 'loop', profile: null, profileSha256: null,
    });
    expect(parent?.createdAt).toBeInstanceOf(Date);
    await db.insert(harnessRuns).values({
      id: childId, tenantId: 'tenant-a', status: 'RUNNING', budgetJson: {},
      parentRunId: parentId, spawnKey: `${parentId}:1:call-1`, agent: 'researcher', mode: 'loop', profile: 'C1', profileSha256: 'abc',
    });
    await db.insert(runEvents).values({ runId: parentId, seq: 7, type: 'hook', payloadJson: { decision: 'allow' } });
    const event = (await db.select().from(runEvents).where(eq(runEvents.runId, parentId)))[0];
    expect(event).toMatchObject({ runId: parentId, seq: 7, type: 'hook', payloadJson: { decision: 'allow' } });
    expect(event?.createdAt).toBeInstanceOf(Date);

    const content = Buffer.from('artifact-body');
    const sha256 = 'a'.repeat(64);
    await db.insert(artifacts).values({ sha256, sizeBytes: content.length, mediaType: 'text/plain', content });
    expect((await db.select().from(artifacts))[0]?.content).toEqual(content);
    await db.insert(runArtifacts).values({ runId: parentId, sha256, tenantId: 'tenant-a' });
    expect(await db.select().from(runArtifacts)).toEqual([{ runId: parentId, sha256, tenantId: 'tenant-a' }]);

    await db.insert(evidence).values({
      runId: parentId, evidenceId: 'ev-1', resourceUri: 'github://acme/app/issues/1',
      version: '2026-11-25T00:00:00Z', capturedSeq: 7, provenance: 'structured',
    });
    expect((await db.select().from(evidence))[0]).toMatchObject({
      evidenceId: 'ev-1', resourceUri: 'github://acme/app/issues/1', version: '2026-11-25T00:00:00Z',
      capturedSeq: 7, provenance: 'structured', stale: false,
    });
    await db.insert(runBudgets).values({
      runId: parentId,
      limitJson: { modelCalls: 60, toolCalls: 120 },
      usedJson: { modelCalls: 0, toolCalls: 0 },
      reservedJson: { modelCalls: 0, toolCalls: 0 },
    });
    expect((await db.select().from(runBudgets))[0]?.limitJson).toEqual({ modelCalls: 60, toolCalls: 120 });
    await db.insert(mcpTasks).values({
      runId: parentId, callId: 'call-1', kind: 'mcp_task', server: 'github', tool: 'wait_for_checks', taskId: 'task-1', status: 'pending',
    });
    await db.insert(mcpTasks).values({
      runId: parentId, callId: 'call-2', kind: 'vendor_handle', server: 'snowflake', tool: 'query', taskId: 'q-1', status: 'running',
    });
    const tasks = await db.select().from(mcpTasks);
    expect(tasks.map((task) => task.kind).sort()).toEqual(['mcp_task', 'vendor_handle']);
    expect(tasks.every((task) => task.updatedAt instanceof Date && task.resultJson === null)).toBe(true);

    const atLimit = Buffer.alloc(maxArtifactBytes, 1);
    await client.query(
      'INSERT INTO artifacts (sha256, size_bytes, media_type, content) VALUES ($1, $2, $3, $4)',
      ['b'.repeat(64), atLimit.length, 'application/octet-stream', atLimit],
    );
    const over = Buffer.alloc(maxArtifactBytes + 1, 2);
    await expect(client.query(
      'INSERT INTO artifacts (sha256, size_bytes, media_type, content) VALUES ($1, $2, $3, $4)',
      ['c'.repeat(64), over.length, 'application/octet-stream', over],
    )).rejects.toMatchObject({ code: '23514', constraint: 'artifacts_content_max_8mib' });
    await expect(client.query(
      'INSERT INTO artifacts (sha256, size_bytes, media_type, content) VALUES ($1, $2, $3, $4)',
      ['d'.repeat(64), 1, 'text/plain', Buffer.from('ab')],
    )).rejects.toMatchObject({ code: '23514', constraint: 'artifacts_size_matches_content' });
    await expect(client.query(
      `INSERT INTO evidence (run_id, evidence_id, resource_uri, version, captured_seq, provenance)
       VALUES ($1, 'ev-x', 'github://acme/app/issues/2', 'v', 1, 'summary')`,
      [parentId],
    )).rejects.toMatchObject({ code: '23514', constraint: 'evidence_provenance_kind' });
    await expect(client.query(
      `INSERT INTO mcp_tasks (run_id, call_id, kind, server, tool, task_id, status)
       VALUES ($1, 'call-x', 'other', 'github', 'wait_for_checks', 'task-x', 'pending')`,
      [parentId],
    )).rejects.toMatchObject({ code: '23514', constraint: 'mcp_tasks_kind_check' });
    await expect(client.query(
      'INSERT INTO run_artifacts (run_id, sha256, tenant_id) VALUES ($1, $2, $3)',
      [parentId, 'e'.repeat(64), 'tenant-a'],
    )).rejects.toMatchObject({ code: '23503' });
  });
});
