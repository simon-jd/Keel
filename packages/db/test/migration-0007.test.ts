import { readdir, readFile } from 'node:fs/promises';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { externalDatabase } from '../../runtime/test/externalDatabase.js';

const migrationDirectory = new URL('../migrations/', import.meta.url);
let container: { getConnectionUri: () => string; stop: () => Promise<unknown> } | undefined;
let client: Client | undefined;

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

async function apply(direction: 'up' | 'down', only?: string): Promise<void> {
  if (!client) throw new Error('Postgres client was not started');
  let files = (await readdir(migrationDirectory)).filter((name) => name.endsWith(`.${direction}.sql`)).sort();
  if (only) files = files.filter((name) => name.startsWith(only));
  if (direction === 'down') files.reverse();
  for (const name of files) await client.query(await readFile(new URL(name, migrationDirectory), 'utf8'));
}

beforeEach(async () => {
  await apply('up');
});

afterEach(async () => {
  await apply('down');
});

test('mcp_task_server has the owner column, claimed effect, and partial action key', async () => {
  if (!client) throw new Error('Postgres client was not started');
  const columns = await client.query<{ column_name: string; is_nullable: string }>(
    `SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'mcp_task_server' ORDER BY column_name`,
  );
  const names = columns.rows.map((row) => row.column_name);
  expect(names).toContain('owner');
  expect(columns.rows.find((row) => row.column_name === 'owner')?.is_nullable).toBe('YES');
  const checks = await client.query<{ def: string }>(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'mcp_task_server'::regclass AND contype = 'c'`,
  );
  const text = checks.rows.map((row) => row.def).join('\n');
  expect(text).toContain('claimed');
  expect(text).toContain('calling');
  expect(text).toContain('posted');
  const index = await client.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE indexname = 'mcp_task_server_action_key_uidx'`,
  );
  expect(index.rows[0]?.indexdef).toContain('UNIQUE');
  expect(index.rows[0]?.indexdef).toContain('action_key IS NOT NULL');
  const key = 'a'.repeat(64);
  await client.query(
    `INSERT INTO mcp_task_server (task_id, tenant_id, server_name, tool, action_key, args_hash, status, effect, payload, ttl_ms)
     VALUES ('t1', 'tenant-a', 'github', 'rerun_checks', $1, $1, 'working', 'claimed', '\\x00', 1000)`,
    [key],
  );
  await expect(client.query(
    `INSERT INTO mcp_task_server (task_id, tenant_id, server_name, tool, action_key, args_hash, status, effect, payload, ttl_ms)
     VALUES ('t2', 'tenant-a', 'github', 'rerun_checks', $1, $1, 'working', 'pending', '\\x00', 1000)`,
    [key],
  )).rejects.toMatchObject({ code: '23505' });
  await client.query(
    `INSERT INTO mcp_task_server (task_id, tenant_id, server_name, tool, action_key, args_hash, status, effect, payload, ttl_ms)
     VALUES ('r1', 'tenant-a', 'github', 'wait_for_checks', NULL, $1, 'working', 'pending', '\\x00', 1000),
            ('r2', 'tenant-a', 'github', 'wait_for_checks', NULL, $1, 'working', 'pending', '\\x00', 1000)`,
    [key],
  );
  await expect(client.query(
    `INSERT INTO mcp_task_server (task_id, tenant_id, server_name, tool, action_key, args_hash, status, effect, payload, ttl_ms)
     VALUES ('bad', 'tenant-a', 'github', 'rerun_checks', NULL, $1, 'working', 'nope', '\\x00', 1000)`,
    [key],
  )).rejects.toMatchObject({ code: '23514' });
});

test('down of 0007 leaves the 0005 tables', async () => {
  if (!client) throw new Error('Postgres client was not started');
  await apply('down', '0007_');
  const tables = await client.query<{ name: string }>(
    `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('mcp_task_server', 'mcp_tasks') ORDER BY tablename`,
  );
  expect(tables.rows.map((row) => row.name)).toEqual(['mcp_tasks']);
});
