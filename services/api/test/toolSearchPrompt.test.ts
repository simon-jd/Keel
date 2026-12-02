import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ChatRequest } from 'models/types';
import { harnessDatabase } from '../../../packages/runtime/test/harnessDb.js';
import { closeSessionPools } from '../src/routes/sessions.js';
import { undoDiscover } from './discoverPrompt.js';
import { captureGolden, captureSession, captureStep, profileNames, profiles, saasCatalog, saasTools, wire } from './toolSearchPromptCapture.js';

// Requests captured on the tree before the on-demand prompt section existed (see toolSearchPromptCapture.ts).
// They also predate the spawn_agent argument descriptions and the current load_skill description: requests
// that carry those tools are compared after undoDiscover takes exactly those texts out again.
const golden = JSON.parse(readFileSync(new URL('./golden/tool-search-prompt.json', import.meta.url), 'utf8')) as Record<'step' | 'root' | 'child', Record<string, ChatRequest>>;
const onDemand = profileNames.filter(name => profiles.get(name)!.toolLoading === 'on_demand');
const saasNames = saasCatalog.map(tool => tool.name);

function section(count: number): string {
  const tools = count === 1 ? '1 task tool that is' : `${count} task tools that are`;
  return `This session has ${tools} not loaded yet. Call search_tools with a short query; it searches tool names and descriptions and loads up to 5 matching tools, with their schemas, for the rest of this session. Load a task tool with search_tools before you call it.`;
}

/** The request with its stable system message (or dynamic system prefix) stripped of `prefix`. */
function stripped(request: ChatRequest, prefix: string): ChatRequest {
  const copy = structuredClone(request);
  const first = copy.messages[0]!;
  expect(first.role).toBe('system');
  expect(first.content.startsWith(prefix)).toBe(true);
  first.content = first.content.slice(prefix.length);
  return copy;
}

function names(request: ChatRequest): string[] {
  return (request.tools ?? []).map(tool => tool.name);
}

function leaksCatalog(request: ChatRequest): string[] {
  const text = JSON.stringify(request.messages);
  return saasCatalog.flatMap(tool => [tool.name, tool.description]).filter(item => text.includes(item));
}

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('api-tool-search-prompt'); });
afterAll(async () => { await closeSessionPools(); await db?.client.end(); await db?.container.stop(); });

test('the published on-demand profiles are the four C4 variants', () => {
  expect(onDemand).toEqual(['C4-compact', 'C4-compact-dyn', 'C4-reset', 'C4-reset-dyn']);
  for (const name of onDemand) expect(profiles.get(name)!.systemPrompt).toBe(true);
});

test('profiles without on-demand loading keep byte-identical step, session and child requests', async () => {
  const now = await captureGolden(db.store);
  for (const kind of ['step', 'root', 'child'] as const) {
    expect(Object.keys(now[kind])).toEqual(Object.keys(golden[kind]));
    for (const key of Object.keys(golden[kind])) {
      const undone = undoDiscover(now[kind][key]!);
      expect(JSON.stringify(undone.request), `${kind} ${key}`).toBe(JSON.stringify(golden[kind][key]));
      expect(undone.spawn, `${kind} ${key} spawn_agent`).toBe(names(golden[kind][key]!).includes('spawn_agent'));
      expect(undone.skill, `${kind} ${key} load_skill`).toBe(names(golden[kind][key]!).includes('load_skill'));
      // Only the subagent (C3, C4) and skills (C4) profiles change; every other request is byte-identical.
      if (undone.spawn || undone.skill) expect(key, `${kind} ${key}`).toMatch(/^C[34]-/);
      else expect(JSON.stringify(now[kind][key]), `${kind} ${key}`).toBe(JSON.stringify(golden[kind][key]));
    }
  }
  expect(Object.keys(golden.step)).toHaveLength(profileNames.length);
  expect(Object.keys(golden.child)).toHaveLength(8);
}, 180_000);

for (const name of onDemand) {
  test(`${name} step requests announce the search and differ from the empty catalog only by that section`, async () => {
    const request = await captureStep(db.store, name, wire(saasTools()));
    expect(names(request).filter(tool => saasNames.includes(tool))).toEqual([]);
    expect(names(request)).toContain('search_tools');
    expect(leaksCatalog(request)).toEqual([]);
    expect(JSON.stringify(stripped(undoDiscover(request).request, section(saasNames.length) + '\n\n'))).toBe(JSON.stringify(golden.step[`${name}:no-tools`]));
    const one = await captureStep(db.store, name, wire(saasTools().slice(0, 1)));
    expect(one.messages[0]!.content.startsWith(section(1) + '\n\n')).toBe(true);
  });

  test(`${name} sessions announce the search to the root and to a child with the child's own catalog`, async () => {
    for (const agent of ['researcher', 'writer'] as const) {
      const captured = await captureSession(db.store, name, saasTools(), agent);
      expect(captured.status, agent).toBe('DONE');
      const root = captured.root[0]!;
      const child = captured.child[0]!;
      expect(names(root).filter(tool => saasNames.includes(tool))).toEqual([]);
      expect(names(child).filter(tool => saasNames.includes(tool))).toEqual([]);
      expect(leaksCatalog(root)).toEqual([]);
      expect(leaksCatalog(child)).toEqual([]);
      expect(JSON.stringify(stripped(undoDiscover(root).request, section(saasNames.length) + '\n\n'))).toBe(JSON.stringify(golden.root[`${name}:no-tools`]));
      // Each shipped definition names three published tools. The child's section counts its narrowed catalog.
      const childBody = stripped(undoDiscover(child).request, section(3) + '\n\n');
      if (agent === 'researcher') expect(JSON.stringify(childBody)).toBe(JSON.stringify(golden.child[`${name}:lookup`]));
      else expect(childBody.messages[0]!.content).toContain('Draft from the supplied evidence.');
    }
  }, 60_000);
}
