import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { transaction } from './database.js';

export async function withClient<T>(connectionString: string, work: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString });
  await db.connect();
  try {
    return await work(db);
  } finally {
    await db.end();
  }
}

export function facadeConnectionString(physical: string): string {
  const url = new URL(physical);
  const options = url.searchParams.get('options');
  if (options && /search_path/.test(options))
    throw new Error('executor requires an unambiguous physical search path');
  url.searchParams.set('options', [options, '-c search_path=hf_executor,public'].filter(Boolean).join(' '));
  return url.toString();
}

export async function installSessionSchema(connectionString: string): Promise<void> {
  const sources =
    await Promise.all(['0001_assignments.sql', '0002_sessions.sql', '0003_legacy_enrollment.sql', '0004_recovery_index.sql'].map(
      name => readFile(new URL('../sql/' + name, import.meta.url), 'utf8')));
  const digest = (version: number) =>
    createHash('sha256').update(sources.slice(0, version).join('\n')).digest('hex');
  await withClient(
    connectionString,
    db => transaction(db, async () => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('holdfast-executor-schema',0))");
      const physical = await db.query(
        "SELECT 'run_events'::regclass='public.run_events'::regclass AS ok, " +
        "atttypid='integer'::regtype AS int4 FROM pg_attribute WHERE attrelid='public.workspace_leases'::regclass AND attname='epoch' AND NOT attisdropped");
      if (!physical.rows[0]?.ok || !physical.rows[0]?.int4)
        throw new Error('unsupported executor physical schema');
      await db.query(
        'CREATE TABLE IF NOT EXISTS public.executor_schema_versions(version integer PRIMARY KEY, digest text NOT NULL)');
      const existing = await db.query(
        'SELECT version,digest FROM public.executor_schema_versions ORDER BY version DESC LIMIT 1');
      let version = existing.rows[0]?.version ?? 0;
      const versions = [2, 3, 4];
      if (version !== 0 && (!versions.includes(version) || existing.rows[0].digest !== digest(version)))
        throw new Error('executor schema version mismatch');
      for (const next of versions) {
        if (version >= next) continue;
        for (const sql of sources.slice(version, next)) await db.query(sql);
        await db.query('INSERT INTO public.executor_schema_versions VALUES($1,$2)', [next, digest(next)]);
        version = next;
      }
      const triggers = await db.query(
        "SELECT 1 FROM pg_trigger WHERE tgenabled IN ('O','A') AND " +
        "((tgrelid='hf_executor.run_events'::regclass AND tgname='executor_append_event') OR " +
        "(tgrelid='public.run_events'::regclass AND tgname='executor_index_pause'))");
      if (triggers.rowCount !== 2) throw new Error('missing executor event triggers');
    }));
  await withClient(facadeConnectionString(connectionString), async db => {
    const row = await db.query(
      "SELECT c.relkind='v' AND c.oid='hf_executor.run_events'::regclass AS ok " +
      "FROM pg_class c WHERE c.oid='run_events'::regclass");
    if (!row.rows[0]?.ok) throw new Error('executor facade resolved to the wrong event writer');
  });
}
