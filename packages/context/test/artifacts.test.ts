import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import { ArtifactError, createPostgresArtifactStore } from '../src/artifacts.js';
import { textTokenCount } from '../src/offload.js';

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('context-artifacts'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

async function insertRun(id: string, tenantId: string): Promise<void> {
  await db.client.query(
    `INSERT INTO runs (id, tenant_id, status, budget_json) VALUES ($1, $2, 'RUNNING', '{}'::jsonb)`,
    [id, tenantId],
  );
}

test('a run of tenant A cannot read an artifact linked only to tenant B', async () => {
  const store = createPostgresArtifactStore(db.url);
  const runA = randomUUID();
  const runB = randomUUID();
  await insertRun(runA, 'tenant-a');
  await insertRun(runB, 'tenant-b');
  const body = new TextEncoder().encode('secret-for-tenant-b');
  const ref = await store.put('tenant-b', runB, body, 'text/plain');
  expect(ref).toEqual({
    sha256: createHash('sha256').update(body).digest('hex'),
    bytes: body.byteLength,
    tokens: textTokenCount('secret-for-tenant-b'),
  });
  const again = await store.put('tenant-b', runB, body, 'text/plain');
  expect(again.sha256).toBe(ref.sha256);
  const rows = await db.client.query('SELECT sha256 FROM artifacts WHERE sha256 = $1', [ref.sha256]);
  expect(rows.rows).toHaveLength(1);

  await expect(store.read('tenant-a', runA, ref.sha256)).rejects.toBeInstanceOf(ArtifactError);
  await expect(store.read('tenant-a', runA, ref.sha256)).rejects.toThrow(/cannot read an artifact linked only to another tenant/);
  await expect(store.read('tenant-a', runB, ref.sha256)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' });
  await expect(store.read('tenant-b', runA, ref.sha256)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' });
  expect(await store.read('tenant-b', runB, ref.sha256)).toBe('secret-for-tenant-b');
});

test('an artifact over 8 MiB is rejected with a clear error', async () => {
  const store = createPostgresArtifactStore(db.url);
  const run = randomUUID();
  await insertRun(run, 'tenant-a');
  const over = new Uint8Array(8 * 1024 * 1024 + 1);
  await expect(store.put('tenant-a', run, over, 'application/octet-stream')).rejects.toBeInstanceOf(ArtifactError);
  await expect(store.put('tenant-a', run, over, 'application/octet-stream')).rejects.toMatchObject({ code: 'ARTIFACT_TOO_LARGE' });
  await expect(store.put('tenant-a', run, over, 'application/octet-stream')).rejects.toThrow(/8 MiB/);
  const stored = await db.client.query('SELECT count(*)::text AS n FROM artifacts');
  const before = stored.rows[0]?.n;
  const exact = new Uint8Array(8 * 1024 * 1024);
  const ref = await store.put('tenant-a', run, exact, 'application/octet-stream');
  expect(ref.bytes).toBe(8 * 1024 * 1024);
  expect(ref.sha256).toBe(createHash('sha256').update(exact).digest('hex'));
  const after = await db.client.query<{ n: string }>('SELECT count(*)::text AS n FROM artifacts');
  expect(Number(after.rows[0]?.n)).toBe(Number(before) + 1);
  const head = await store.read('tenant-a', run, ref.sha256, { offsetTokens: 0, lengthTokens: 1 });
  expect(head).toBe('\0\0\0');
  expect(textTokenCount(head)).toBeLessThanOrEqual(1);
});
