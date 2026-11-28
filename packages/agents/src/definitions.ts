import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';

export type AgentDefinition = {
  name: string;
  description: string;
  tools: string[];
  model: string;
  maxSteps: number;
  systemPrompt: string;
};

const NAME = /^[a-z][a-z0-9-]{0,63}$/;

function invalid(file: string): never {
  throw new Error(`INVALID_AGENT_DEFINITION: ${file}`);
}

function parseDefinition(file: string, text: string): AgentDefinition {
  const matched = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!matched) invalid(file);
  const raw = parse(matched[1] ?? '') as Record<string, unknown>;
  const stem = file.slice(0, -3);
  if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || !NAME.test(raw.name) || raw.name !== stem) invalid(file);
  if (typeof raw.description !== 'string' || raw.description.trim() === '') invalid(file);
  if (!Array.isArray(raw.tools) || raw.tools.some(tool => typeof tool !== 'string')) invalid(file);
  if (typeof raw.model !== 'string' || raw.model.trim() === '') invalid(file);
  if (typeof raw.maxSteps !== 'number' || !Number.isInteger(raw.maxSteps) || raw.maxSteps < 1 || raw.maxSteps > 64) invalid(file);
  const systemPrompt = (matched[2] ?? '').trim();
  if (systemPrompt === '') invalid(file);
  return { name: raw.name, description: raw.description, tools: raw.tools, model: raw.model, maxSteps: raw.maxSteps, systemPrompt };
}

export async function loadAgentDefinitions(dir: string): Promise<AgentDefinition[]> {
  const files = (await readdir(dir)).filter(name => name.endsWith('.md')).sort();
  const loaded: AgentDefinition[] = [];
  for (const file of files) {
    try {
      const definition = parseDefinition(file, await readFile(join(dir, file), 'utf8'));
      if (loaded.some(item => item.name === definition.name)) invalid(file);
      loaded.push(definition);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('INVALID_AGENT_DEFINITION:')) throw error;
      invalid(file);
    }
  }
  return loaded;
}
