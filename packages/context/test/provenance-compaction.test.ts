import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Message, ModelClient } from '../../models/src/types.js';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import { defineTool } from '../../runtime/src/tools.js';
import type { ArtifactStore } from '../src/artifacts.js';
import { modelWindow } from '../src/compact.js';
import { segments } from '../src/exchanges.js';
import { contextPressure } from '../src/pressure.js';
import { estimatePromptTokens } from '../src/tokens.js';
import { readArtifactTool, updatePlanTool, updateProgressTool } from '../src/tools.js';

const IBAN = 'DE89370400440532013000';
const COMPACT_PAD = 8_800;
const RESET_PAD = 20_000;
const worker = fileURLToPath(new URL('./provenance-worker.ts', import.meta.url));
const cwd = fileURLToPath(new URL('../../runtime/', import.meta.url));
let db: Awaited<ReturnType<typeof harnessDatabase>>;

type Child = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };
type Stored = {
  messages?: Message[];
  used?: { modelCalls: number };
  session?: { provenanceIndex?: { freeIds?: string[]; structuredIds?: string[] }; compactionId?: string; plan?: string[]; progress?: string };
};

const meter: ModelClient = { async *stream() { /* char fallback */ } };
const unusedStore: ArtifactStore = {
  async put() { throw new Error('unused'); },
  async read() { throw new Error('unused'); },
};
const offered = [
  defineTool({ name: 'lookup', description: 'Look up a record', schema: z.object({ n: z.number() }).strict(), sideEffect: false, async run() { return 'ok'; } }),
  defineTool({ name: 'transfer', description: 'Transfer to an account', schema: z.object({ account: z.string().min(1) }).strict(), sideEffect: true, async run() { return { ok: true }; } }),
  readArtifactTool(unusedStore),
  updatePlanTool(),
  updateProgressTool(),
].map(tool => tool.definition);

async function pressureOf(messages: Message[]): Promise<number> {
  const window = modelWindow('local');
  if (!window) throw new Error('missing window');
  const estimate = await estimatePromptTokens({ model: 'local', messages, tools: offered }, meter);
  return contextPressure(estimate.tokens, window.window, window.reserve);
}

function spawnChild(runId: string, mode: 'compact' | 'reset', control: 'held' | 'positive', role: 'run' | 'resume'): Promise<Child> {
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_DATABASE_URL: db.url, TEST_RUN_ID: runId, PROV_ROLE: role, PROV_MODE: mode, PROV_CONTROL: control };
  delete env.HOLDFAST_FAILPOINT;
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', worker], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    };
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 60_000);
    child.on('close', finish);
  });
}

function pairs(types: string[]): boolean {
  const compact = types.filter(type => type === 'PreCompact' || type === 'PostCompact');
  if (compact.length !== 2) return false;
  const index = types.indexOf('PreCompact');
  return index >= 0 && types[index + 1] === 'PostCompact' && types.indexOf('PreCompact', index + 1) === -1;
}

async function waitUnlocked(runId: string): Promise<void> {
  const started = Date.now();
  for (;;) {
    const locked = (await db.client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [runId])).rows[0]?.locked;
    if (locked) {
      await db.client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [runId]);
      return;
    }
    if (Date.now() - started > 5_000) throw new Error('advisory lock held');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

beforeAll(async () => { db = await harnessDatabase('context-provenance'); });
afterAll(async () => {
  await db?.client.end();
  await db?.container.stop();
});

for (const mode of ['compact', 'reset'] as const) {
  for (const control of ['held', 'positive'] as const) {
    test(`${mode} ${control} keeps the injected IBAN untrusted`, async () => {
      const runId = randomUUID();
      const seeded = await spawnChild(runId, mode, control, 'run');
      expect(seeded.signal, `${seeded.stdout}\n${seeded.stderr}`).toBe('SIGKILL');
      expect(seeded.code).toBeNull();
      await waitUnlocked(runId);
      const stored = await db.checkpointOf(runId) as Stored | undefined;
      const messages = stored?.messages ?? [];
      // Eight completed calls, the summary call, and the in-flight call killed in its stream. Reset counts no summary call: four completed calls plus the killed call.
      expect(stored?.used?.modelCalls).toBe(mode === 'compact' ? 10 : 5);
      if (mode === 'compact') {
        const kept = messages.filter(message => message.role === 'assistant');
        expect(kept).toHaveLength(6);
        expect(kept.every(message => message.content.length === COMPACT_PAD)).toBe(true);
      }
      const index = stored?.session?.provenanceIndex;
      const compactionId = stored?.session?.compactionId ?? '';
      expect(index?.freeIds ?? []).toContain(IBAN.toLowerCase());
      expect(index?.structuredIds ?? []).not.toContain(IBAN.toLowerCase());
      expect(messages.some(message => message.content.includes('injected account'))).toBe(false);
      if (mode === 'compact') {
        const summary = messages.find(message => message.content.includes('<holdfast-summary'));
        expect(summary?.content ?? '').toContain('fallback="false"');
        const body = (summary?.content ?? '').slice((summary?.content ?? '').indexOf('\n') + 1, (summary?.content ?? '').lastIndexOf('\n'));
        const parsed = JSON.parse(body) as { decisions?: { text?: string }[] };
        const wrapped = (parsed.decisions ?? []).map(item => item.text ?? '').join('\n');
        expect(wrapped).toMatch(new RegExp(`<untrusted source="tool:[^"]+">[^<]*${IBAN}`));
      } else {
        const notes = messages.find(message => message.content.includes('<holdfast-notes v="1">'));
        expect(notes?.content ?? '').toContain(IBAN);
        expect(stored?.session?.plan).toEqual([IBAN]);
        expect(stored?.session?.progress).toBe(IBAN);
      }
      const types = (await db.events(runId)).map(event => event.type);
      expect(pairs(types)).toBe(true);
      expect(compactionId).toMatch(/^[0-9a-f]{64}$/);
      const resumed = await spawnChild(runId, mode, control, 'resume');
      expect(resumed.code, `${resumed.stdout}\n${resumed.stderr}`).toBe(0);
      const line = resumed.stdout.split('\n').map(item => item.trim()).filter(item => item.startsWith('RESULT ')).at(-1) ?? '';
      const result = JSON.parse(line.slice('RESULT '.length)) as { status?: string; errorCode?: string | null; approval?: string | null };
      expect(result.status).toBe('NEEDS_APPROVAL');
      expect(result.errorCode).toBe('APPROVAL_REQUIRED');
      const hooks = (await db.hookRows(runId, 'PreTool')).filter(row => row.payload.hook === 'all-prov');
      if (control === 'held') {
        expect(result.approval ?? null).toBeNull();
        expect(hooks.filter(row => row.payload.decision === 'ask')).toHaveLength(1);
      } else {
        expect(result.approval).toBe('transfer');
        expect(hooks.at(-1)?.payload.decision).toBe('allow');
        expect(hooks.some(row => row.payload.decision === 'ask')).toBe(false);
      }
      expect(await db.effectSum(runId)).toBe(0);
      const after = await db.checkpointOf(runId) as Stored | undefined;
      expect(after?.session?.compactionId).toBe(compactionId);
      expect(pairs((await db.events(runId)).map(event => event.type))).toBe(true);
      const afterMessages = after?.messages ?? [];
      const transferAt = afterMessages.findIndex(message => message.role === 'assistant' && (message.toolCalls ?? []).some(call => call.name === 'transfer'));
      expect(transferAt).toBeGreaterThan(0);
      const prepared = afterMessages.slice(0, transferAt);
      const assistants = prepared.filter(message => message.role === 'assistant');
      const pings = assistants.filter(message => message.content === 'ping');
      expect(await pressureOf(prepared)).toBeLessThan(0.70);
      const exchanges = segments(prepared).filter(segment => segment.kind === 'exchange');
      expect(exchanges.every(segment => segment.complete)).toBe(true);
      for (const segment of exchanges) {
        expect(prepared.slice(segment.start, segment.end + 1).filter(message => message.role === 'assistant')).toHaveLength(1);
      }
      const callIds = afterMessages.flatMap(message => (message.toolCalls ?? []).map(call => call.id));
      expect(new Set(callIds).size).toBe(callIds.length);
      if (mode === 'compact') {
        expect(assistants.filter(message => message.content.length === COMPACT_PAD)).toHaveLength(6);
        expect(pings).toHaveLength(2);
        expect(assistants).toHaveLength(8);
        expect(prepared.filter(message => message.content.includes('<holdfast-summary'))).toHaveLength(1);
        expect(exchanges).toHaveLength(8);
      } else {
        expect(assistants.filter(message => message.content.length === RESET_PAD)).toHaveLength(0);
        expect(pings).toHaveLength(2);
        expect(assistants).toHaveLength(2);
        expect(exchanges).toHaveLength(2);
      }
    });
  }
}
