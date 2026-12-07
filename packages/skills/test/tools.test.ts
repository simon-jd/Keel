import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import type { ChatRequest, ModelClient } from '../../models/src/types.js';
import { createHarness, type SessionState } from 'runtime/kernel';
import type { Profile } from 'runtime/profiles';
import { defineTool, type Tool, type ToolContext } from 'runtime/tools';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import { loadSkills, type Skill } from '../src/loader.js';
import { skillsExtension } from '../src/tools.js';

const state = {
  checkpoint: {
    version: 1, fingerprint: 'skills', limits: { modelCalls: 4, toolCalls: 4 }, used: { modelCalls: 0, toolCalls: 0 },
    messages: [], nextSeq: 0, corrections: 0, pending: [], deliveries: [],
  },
  plan: [], progress: '', activeTools: [],
  provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] },
} as SessionState;
const profile: Profile = {
  name: 'skills-misuse', hooks: [], context: 'none', offload: false, subagents: false, skills: true,
  toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 8, toolCalls: 16 },
};
const task = { tenantId: 'tenant-a', input: 'use the skills', model: 'local', capabilities: [] as string[] };
let root: string;
let skills: Skill[];
let db: Awaited<ReturnType<typeof harnessDatabase>>;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'skills-misuse-'));
  for (const name of ['release-notes', 'triage']) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: "Describes ${name}."\n---\nBODY-OF-${name}\n`);
    await writeFile(join(root, name, 'notes.txt'), `notes of ${name}`);
  }
  skills = await loadSkills([root]);
  db = await harnessDatabase('skills-misuse');
});
afterAll(async () => {
  await db?.client.end();
  await db?.container.stop();
  await rm(root, { recursive: true, force: true });
});

function tools(): Record<string, Tool> {
  const listed = skillsExtension(skills).internalTools?.(state) ?? [];
  return Object.fromEntries(listed.map(tool => [tool.name, tool]));
}
const ctx = (): ToolContext => ({ tenantId: 'tenant-a', runId: randomUUID(), tool: 'load_skill', actionKey: 'k', argsHash: 'h', signal: new AbortController().signal });

test('unknownToolHint names a skill of this session and nothing else', () => {
  const extension = skillsExtension(skills);
  expect(extension.unknownToolHint?.('release-notes')).toBe('"release-notes" is a skill, not a tool. Call load_skill with {"name": "release-notes"} to read its instructions; it grants no tools.');
  expect(extension.unknownToolHint?.('github.create_issue')).toBeUndefined();
  expect(extension.unknownToolHint?.('Release-Notes')).toBeUndefined();
});

test('load_skill and read_skill_file return a result for a name that is not a skill', async () => {
  const { load_skill: load, read_skill_file: read } = tools();
  const expected = { error: 'UNKNOWN_SKILL', message: '"github.create_issue" is not a skill. Skills: release-notes, triage. Tools are called directly by their own name; load_skill and read_skill_file only read skills.' };
  await expect(load!.run({ name: 'github.create_issue' }, ctx())).resolves.toEqual(expected);
  await expect(read!.run({ name: 'github.create_issue', path: 'notes.txt' }, ctx())).resolves.toEqual(expected);
  const body = await load!.run({ name: 'triage' }, ctx());
  expect(body).toContain('BODY-OF-triage');
  await expect(read!.run({ name: 'triage', path: 'notes.txt' }, ctx())).resolves.toBe('notes of triage');
  await expect(read!.run({ name: 'triage', path: '../release-notes/notes.txt' }, ctx())).rejects.toThrow('PATH_ESCAPE');
  await expect(read!.run({ name: 'triage', path: 'missing.txt' }, ctx())).rejects.toThrow('SKILL_FILE_NOT_FOUND');
});

test('the unknown-skill list is bounded to 50 names', async () => {
  const many = Array.from({ length: 55 }, (_, i) => ({ name: `skill-${String(i).padStart(2, '0')}`, description: 'd', dir: root, sha256: '0'.repeat(64) }));
  const load = (skillsExtension(many).internalTools?.(state) ?? []).find(tool => tool.name === 'load_skill')!;
  const result = await load.run({ name: 'nope' }, ctx()) as { message: string };
  expect(result.message).toContain('skill-49, and 5 more.');
  expect(result.message).not.toContain('skill-50');
});

test('a harness run that passes a tool name to load_skill continues and ends DONE; no skill_load event is recorded', async () => {
  const requests: ChatRequest[] = [];
  let index = 0;
  const chunks = [
    { toolCalls: [{ id: 'call-1', name: 'load_skill', args: { name: 'counter.get' } }] },
    { toolCalls: [{ id: 'call-2', name: 'release-notes', args: {} }] },
    { text: 'done' },
  ];
  const model: ModelClient = { async *stream(request) { requests.push(structuredClone(request)); yield chunks[Math.min(index++, chunks.length - 1)]!; } };
  const counter = defineTool({ name: 'counter.get', description: 'fixture', schema: z.object({}).strict(), sideEffect: false, async run() { return 1; } });
  const id = randomUUID();
  const result = await createHarness({ profile, store: db.store, model, tools: [counter], extensions: [skillsExtension(skills)] }).run(id, task);
  expect(result).toMatchObject({ status: 'DONE', output: 'done' });
  const toolMessages = requests[1]!.messages.filter(message => message.role === 'tool');
  expect(JSON.parse(toolMessages.at(-1)!.content)).toMatchObject({ error: 'UNKNOWN_SKILL' });
  const hinted = requests[2]!.messages.filter(message => message.role === 'tool').at(-1)!;
  expect(JSON.parse(hinted.content)).toEqual({ error: 'UNKNOWN_TOOL', message: '"release-notes" is a skill, not a tool. Call load_skill with {"name": "release-notes"} to read its instructions; it grants no tools.' });
  expect((await db.events(id)).some(row => row.type === 'skill_load')).toBe(false);
});
