// A5.6-fix3 item 2: a read_artifact miss returns the correction and the run continues to the next model call.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ChatChunk, ChatRequest, ModelClient } from 'models/types';
import { createHarness } from '../src/kernel.js';
import { task } from './helpers.js';
import { harnessDatabase } from './harnessDb.js';
import { crashProfile } from './harnessFixtures.js';
import { artifactExtension } from '../../context/src/tools.js';
import { createPostgresArtifactStore } from '../../context/src/artifacts.js';

// Copied from packages/context/src/tools.ts (READ_ARTIFACT_MISS). The tool message is this object, byte for byte.
const MISS = {
  error: 'ARTIFACT_NOT_FOUND',
  message: 'No artifact with this ref is available to this session. Use a ref from an [artifact …] note in this conversation.',
};

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('runtime-read-miss'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

function model(chunks: ChatChunk[], seen: ChatRequest[]): ModelClient {
  let index = 0;
  return { async *stream(request) { seen.push(structuredClone(request)); yield chunks[Math.min(index++, chunks.length - 1)]!; } };
}

const profile = crashProfile('read-failure', []);

for (const kind of ['unknown', 'other-tenant', 'other-run'] as const) {
  test(`A5.6-fix3: a read_artifact miss (${kind}) continues to the next model call`, async () => {
    const store = createPostgresArtifactStore(db.url);
    const id = randomUUID();
    let ref = 'c'.repeat(64);
    if (kind !== 'unknown') {
      const owner = randomUUID();
      const tenantId = kind === 'other-tenant' ? 'tenant-zzz' : task.tenantId;
      await db.client.query(
        `INSERT INTO runs (id, tenant_id, status, budget_json, mode) VALUES ($1, $2, 'DONE', '{}'::jsonb, 'loop')`,
        [owner, tenantId],
      );
      ref = (await store.put(tenantId, owner, new TextEncoder().encode(`secret body ${kind}`), 'text/plain')).sha256;
    }
    const seen: ChatRequest[] = [];
    const result = await createHarness({
      profile, store: db.store, model: model([{ toolCalls: [{ id: 'r1', name: 'read_artifact', args: { ref } }] }, { text: 'done' }], seen), tools: [],
      extensions: [artifactExtension(store)],
    }).run(id, task);
    const tool = seen[1]?.messages.find(message => message.role === 'tool' && message.toolCallId === 'r1')?.content;
    expect(result.status).toBe('DONE');
    expect(result.budget.modelCalls).toBe(2);
    expect(seen).toHaveLength(2);
    expect(tool).toBe(JSON.stringify(MISS));
    expect(tool).not.toContain(ref);
  });
}
