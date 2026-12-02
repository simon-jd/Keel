import { expect, test } from 'vitest';
import type { SessionState } from 'runtime/kernel';
import type { Skill } from '../src/loader.js';
import { skillsExtension } from '../src/tools.js';

const state = {
  checkpoint: { version: 1, fingerprint: '', limits: { modelCalls: 1, toolCalls: 1 }, used: { modelCalls: 0, toolCalls: 0 }, messages: [], nextSeq: 0, corrections: 0, pending: [], deliveries: [] },
  plan: [], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] },
} as SessionState;

const skills: Skill[] = [
  { name: 'check-before-write', description: 'Checklist before any write.', dir: '/nonexistent/check-before-write', sha256: '0'.repeat(64) },
  { name: 'paged-tool-results', description: 'Reading long tool results page by page.', dir: '/nonexistent/paged-tool-results', sha256: '1'.repeat(64) },
];

test('load_skill tells the model that the index lines are skills it opens with load_skill, not tools', () => {
  const extension = skillsExtension(skills);
  const tools = extension.internalTools?.(state) ?? [];
  const load = tools.find(tool => tool.name === 'load_skill')!;
  const read = tools.find(tool => tool.name === 'read_skill_file')!;
  expect(load.definition.description).toBe('Returns the instructions of one skill. Skills are listed in the system prompt as `name: description` lines. A skill name is not a tool and cannot be called: pass it to load_skill to read the skill. A skill adds instructions only and grants no tools.');
  expect(read.definition.description).toBe('Reads one file inside a skill directory. A path that leaves that directory is rejected.');
  // The index in the system prompt stays the bare `name: description` lines of spec 0.5.
  expect(extension.systemPromptSection?.(state)).toBe('check-before-write: Checklist before any write.\npaged-tool-results: Reading long tool results page by page.');
  expect(skillsExtension([]).systemPromptSection?.(state)).toBe('');
});
