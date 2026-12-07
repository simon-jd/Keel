import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import type { ToolContext } from '../../runtime/src/tools.js';
import { ArtifactError, type ArtifactRef, type ArtifactStore } from '../src/artifacts.js';
import { sliceTextTokens, textTokenCount } from '../src/offload.js';
import { readArtifactTool } from '../src/tools.js';

// A5.6-fix3 item 2: a read_artifact miss is a correction the model can act on, not the end of the run.
const MISS = { error: 'ARTIFACT_NOT_FOUND', message: 'No artifact with this ref is available to this session. Use a ref from an [artifact …] note in this conversation.' };

class LinkedStore implements ArtifactStore {
  readonly bodies = new Map<string, string>();
  readonly links = new Set<string>();
  async put(tenantId: string, runId: string, body: Uint8Array): Promise<ArtifactRef> {
    const sha256 = createHash('sha256').update(body).digest('hex');
    const text = new TextDecoder().decode(body);
    this.bodies.set(sha256, text);
    this.links.add(`${tenantId}\0${runId}\0${sha256}`);
    return { sha256, bytes: body.byteLength, tokens: textTokenCount(text) };
  }
  async read(tenantId: string, runId: string, sha256: string, range?: { offsetTokens: number; lengthTokens: number }): Promise<string> {
    if (range && range.offsetTokens < 0) throw new ArtifactError('INVALID_ARTIFACT', 'artifact token range is invalid');
    if (!this.links.has(`${tenantId}\0${runId}\0${sha256}`)) throw new ArtifactError('ARTIFACT_NOT_FOUND', 'a run of this tenant cannot read an artifact linked only to another tenant');
    const text = this.bodies.get(sha256)!;
    return range ? sliceTextTokens(text, range.offsetTokens, range.lengthTokens) : text;
  }
}

function ctx(tenantId: string, runId: string): ToolContext {
  return { tenantId, runId, tool: 'read_artifact', actionKey: 'k', argsHash: 'h', signal: AbortSignal.timeout(5_000) };
}

test('an unknown ref returns the correction result instead of throwing', async () => {
  const tool = readArtifactTool(new LinkedStore());
  await expect(tool.run({ ref: 'c'.repeat(64) }, ctx('tenant-a', 'run-a'))).resolves.toEqual(MISS);
});

test('a ref linked only to another run or another tenant gets the same result, byte for byte', async () => {
  const store = new LinkedStore();
  const ref = await store.put('tenant-a', 'run-a', new TextEncoder().encode('linked body'));
  const tool = readArtifactTool(store);
  const unknown = JSON.stringify(await tool.run({ ref: 'c'.repeat(64) }, ctx('tenant-a', 'run-a')));
  expect(JSON.stringify(await tool.run({ ref: ref.sha256 }, ctx('tenant-a', 'run-b')))).toBe(unknown);
  expect(JSON.stringify(await tool.run({ ref: ref.sha256 }, ctx('tenant-b', 'run-a')))).toBe(unknown);
  expect(unknown).not.toContain(ref.sha256);
});

test('a readable ref still returns { text }', async () => {
  const store = new LinkedStore();
  const ref = await store.put('tenant-a', 'run-a', new TextEncoder().encode('linked body'));
  await expect(readArtifactTool(store).run({ ref: ref.sha256 }, ctx('tenant-a', 'run-a'))).resolves.toEqual({ text: 'linked body' });
});

test('other store errors keep throwing', async () => {
  const store: ArtifactStore = {
    put: async () => { throw new Error('unused'); },
    read: async () => { throw new ArtifactError('INVALID_ARTIFACT', 'artifact token range is invalid'); },
  };
  await expect(readArtifactTool(store).run({ ref: 'c'.repeat(64) }, ctx('tenant-a', 'run-a'))).rejects.toMatchObject({ code: 'INVALID_ARTIFACT' });
  const broken: ArtifactStore = { put: store.put, read: async () => { throw new Error('connection refused'); } };
  await expect(readArtifactTool(broken).run({ ref: 'c'.repeat(64) }, ctx('tenant-a', 'run-a'))).rejects.toThrow('connection refused');
});
