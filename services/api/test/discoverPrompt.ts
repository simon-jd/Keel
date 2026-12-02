import { expect } from 'vitest';
import type { ChatRequest } from 'models/types';

// What the model reads about spawn_agent's arguments and about load_skill. Kept here, independent
// of the implementation, so the golden requests (captured before these texts existed) can be
// compared with today's requests after exactly these additions are taken out again.
export const SPAWN_DESCRIPTIONS: Readonly<Record<string, string>> = {
  agent: "Name of one of the agent definitions listed in this tool's description.",
  task: 'Complete instructions for the subagent: what to do, what to return, and every fact from this conversation that it needs.',
  evidence: 'Optional. Ids of evidence already recorded in this session, such as those listed in a summary or the notes; the subagent receives each with its resource and version. Leave it out unless you have such ids: a spawn that lists anything else, such as a tool name or a sentence, is refused with MISSING_EVIDENCE.',
  tools: "Optional. A subset of the definition's tools to grant the subagent; by default it gets every tool of the definition that this session can use.",
  maxSteps: "Optional. Lowers the subagent's limit on model calls and tool calls below the definition's own.",
  mode: 'Optional. isolated (the default): the subagent starts from the task alone. fork: it starts from a copy of this conversation followed by the task.',
};
export const LOAD_SKILL_BEFORE = 'Loads one skill instruction body by name. A skill adds instructions only and grants no tools.';
export const LOAD_SKILL_NOW = 'Returns the instructions of one skill. Skills are listed in the system prompt as `name: description` lines. A skill name is not a tool and cannot be called: pass it to load_skill to read the skill. A skill adds instructions only and grants no tools.';

/**
 * The request with the spawn_agent argument descriptions removed and the earlier load_skill
 * description restored. Fails unless each removed text is exactly the expected one.
 */
export function undoDiscover(request: ChatRequest): { request: ChatRequest; spawn: boolean; skill: boolean } {
  const copy = structuredClone(request);
  let spawn = false;
  let skill = false;
  for (const tool of copy.tools ?? []) {
    if (tool.name === 'spawn_agent') {
      const properties = (tool.parameters as { properties: Record<string, Record<string, unknown>> }).properties;
      expect(Object.keys(properties)).toEqual(Object.keys(SPAWN_DESCRIPTIONS));
      for (const [name, property] of Object.entries(properties)) {
        expect(property['description'], `spawn_agent ${name}`).toBe(SPAWN_DESCRIPTIONS[name]);
        delete property['description'];
      }
      spawn = true;
    }
    if (tool.name === 'load_skill') {
      expect(tool.description).toBe(LOAD_SKILL_NOW);
      tool.description = LOAD_SKILL_BEFORE;
      skill = true;
    }
  }
  return { request: copy, spawn, skill };
}
