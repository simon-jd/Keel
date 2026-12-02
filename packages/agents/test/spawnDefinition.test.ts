import { expect, test } from 'vitest';
import type { Tool } from 'runtime/tools';
import { subagentExtension, type SpawnDeps } from '../src/spawn.js';
import { agent, minimalState, profile, TENANT } from './support.js';

// The model-visible spawn_agent definition. The argument descriptions are what the model reads to
// fill the call; the interface itself (names, types, optionality, strictness) is spec 3.1 verbatim.
const DESCRIPTIONS = {
  agent: "Name of one of the agent definitions listed in this tool's description.",
  task: 'Complete instructions for the subagent: what to do, what to return, and every fact from this conversation that it needs.',
  evidence: 'Optional. Ids of evidence already recorded in this session, such as those listed in a summary or the notes; the subagent receives each with its resource and version. Leave it out unless you have such ids: a spawn that lists anything else, such as a tool name or a sentence, is refused with MISSING_EVIDENCE.',
  tools: "Optional. A subset of the definition's tools to grant the subagent; by default it gets every tool of the definition that this session can use.",
  maxSteps: "Optional. Lowers the subagent's limit on model calls and tool calls below the definition's own.",
  mode: 'Optional. isolated (the default): the subagent starts from the task alone. fork: it starts from a copy of this conversation followed by the task.',
};

// The parameters as published before the descriptions were added (captured from the tree at 4103f0c).
const INTERFACE = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: {
    agent: { type: 'string', minLength: 1 },
    task: { type: 'string', minLength: 1 },
    evidence: { type: 'array', items: { type: 'string' } },
    tools: { type: 'array', items: { type: 'string' } },
    maxSteps: { type: 'integer', minimum: 1, maximum: 9007199254740991 },
    mode: { type: 'string', enum: ['isolated', 'fork'] },
  },
  required: ['agent', 'task'],
  additionalProperties: false,
};

function spawnTool(): Tool {
  const definitions = [agent(), agent({ name: 'writer', description: 'Drafts a reply.' })];
  const deps = {
    store: {} as SpawnDeps['store'], model: { async *stream() {} }, tools: [], definitions, profile: profile(),
    extensions: [], rootTrustedText: '', artifacts: {} as SpawnDeps['artifacts'], loop: true, nestingLevel: 0,
    capabilities: [], tenantId: TENANT,
  } satisfies SpawnDeps;
  const tools = subagentExtension(deps).internalTools?.(minimalState()) ?? [];
  expect(tools.map(tool => tool.name)).toEqual(['spawn_agent']);
  return tools[0]!;
}

test('spawn_agent tells the model what every argument is, and that evidence takes only recorded evidence ids', () => {
  const tool = spawnTool();
  const properties = (tool.definition.parameters as { properties: Record<string, { description?: unknown }> }).properties;
  expect(Object.keys(properties)).toEqual(Object.keys(DESCRIPTIONS));
  for (const [name, text] of Object.entries(DESCRIPTIONS)) expect(properties[name]!.description, name).toBe(text);
  // The tool description still lists the definitions, unchanged.
  expect(tool.definition.description).toBe('researcher — Reads evidence.\nwriter — Drafts a reply.');
});

test('spawn_agent keeps the spec 3.1 interface and its validation', () => {
  const tool = spawnTool();
  const parameters = structuredClone(tool.definition.parameters) as { properties: Record<string, Record<string, unknown>> };
  for (const property of Object.values(parameters.properties)) delete property['description'];
  expect(JSON.stringify(parameters)).toBe(JSON.stringify(INTERFACE));
  const parse = (value: unknown) => tool.schema.safeParse(value).success;
  expect(parse({ agent: 'researcher', task: 'x' })).toBe(true);
  expect(parse({ agent: 'researcher', task: 'x', evidence: ['e1'], tools: ['t'], maxSteps: 2, mode: 'fork' })).toBe(true);
  expect(parse({ agent: 'researcher' })).toBe(false);
  expect(parse({ agent: '', task: 'x' })).toBe(false);
  expect(parse({ agent: 'researcher', task: 'x', evidence: 'e1' })).toBe(false);
  expect(parse({ agent: 'researcher', task: 'x', maxSteps: 0 })).toBe(false);
  expect(parse({ agent: 'researcher', task: 'x', mode: 'shared' })).toBe(false);
  expect(parse({ agent: 'researcher', task: 'x', context: 'y' })).toBe(false);
});
