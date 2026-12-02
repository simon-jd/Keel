import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { McpClientPool, type ServerConfig } from 'mcp-common/clientPool';
import type { ModelClient } from 'models/types';
import { PostgresStore, listEventsAfter, readRunView, type StoredEvent } from 'runtime/store';
import { childEnv } from '../servers.js';
import { foldIntents, type IntentView } from '../idempotency.js';
import { startDataSession, type DataSession } from '../session.js';

export const TENANT = 'lakeops-test';
export const MODEL = 'qwen-scripted';

/** Isolated Postgres with Holdfast's migrations; HOLDFAST_TEST_POSTGRES_URL is honoured as in packages/runtime/test. */
export async function database(): Promise<{ url: string; close(): Promise<void> }> {
  const base = process.env['HOLDFAST_TEST_POSTGRES_URL'];
  let url: string;
  let stop: () => Promise<void>;
  if (base) {
    const name = 'fixture_' + randomUUID().replaceAll('-', '');
    const admin = new Client({ connectionString: base });
    await admin.connect();
    try { await admin.query(`CREATE DATABASE "${name}"`); } finally { await admin.end(); }
    const parsed = new URL(base); parsed.pathname = '/' + name; url = parsed.href;
    stop = async () => { const a = new Client({ connectionString: base }); await a.connect(); try { await a.query(`DROP DATABASE "${name}" WITH (FORCE)`); } finally { await a.end(); } };
  } else {
    const container = await new PostgreSqlContainer('pgvector/pgvector:0.8.1-pg17').withLabels({ project: 'holdfast', purpose: 'b4-1a-data' }).withResourcesQuota({ memory: 512 * 1024 * 1024, cpu: 1 }).start();
    url = container.getConnectionUri();
    stop = async () => { await container.stop(); };
  }
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    const dir = new URL('../../../packages/db/migrations/', import.meta.url);
    for (const name of (await readdir(dir)).filter(n => n.endsWith('.up.sql')).sort()) await client.query(await readFile(new URL(name, dir), 'utf8'));
  } catch (error) { await client.end().catch(() => {}); await stop(); throw error; }
  await client.end();
  return { url, close: stop };
}

export const SCRIPTED_MCP = fileURLToPath(new URL('./fixtures/scriptedMcp.mjs', import.meta.url));
export function scriptedServer(bridge: { url: string; agentToken: string; datasetId: string }, extra?: { mark?: string }): ServerConfig {
  return { name: 'lakebridge', transport: { kind: 'stdio', command: process.execPath, args: [SCRIPTED_MCP], env: childEnv({ LB_BRIDGE_URL: bridge.url, LB_DATASET_ID: bridge.datasetId, LB_AGENT_TOKEN: bridge.agentToken }, extra) } };
}

export async function session(url: string, server: ServerConfig, model: ModelClient, now?: () => Date): Promise<DataSession> {
  const pool = new McpClientPool();
  await pool.connect(server);
  return startDataSession({ store: new PostgresStore(url), model, pool, tenantId: TENANT, modelName: MODEL, ...(now ? { now } : {}) });
}

export async function events(url: string, runId: string): Promise<StoredEvent[]> { return listEventsAfter(url, runId, 0); }
export async function intents(url: string, runId: string): Promise<IntentView[]> { return foldIntents(await events(url, runId)); }
export async function runRow(url: string, runId: string) { return readRunView(url, runId); }
export async function sql<T = Record<string, unknown>>(url: string, text: string, values: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try { return (await client.query(text, values)).rows as T[]; } finally { await client.end(); }
}
export const approvalText = (approvalId: string, planHash: string) => `approval_id=${approvalId} plan_hash=${planHash}`;
export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
