import { isAbsolute, relative, resolve, win32 } from 'node:path';
import { readFile, realpath, stat } from 'node:fs/promises';
import type { HarnessExtension } from 'runtime/kernel';
import { defineTool } from 'runtime/tools';
import { z } from 'zod';
import { queueSkillLoad } from './events.js';
import { readSkillMarkdown, type Skill } from './loader.js';

const TOKEN_LIMIT = 1500;
const CHARS_PER_TOKEN = 3.5;
const MAX_FILE_BYTES = 1_048_576;

const loadSchema = z.object({
  name: z.string().min(1).max(64),
}).strict();

const readSchema = z.object({
  name: z.string().min(1).max(64),
  path: z.string().min(1).max(4096),
}).strict();

function fits(text: string): boolean {
  return text.length / CHARS_PER_TOKEN <= TOKEN_LIMIT;
}

/** Index lines are `name: description` only. Drop later skills once the spec 0.3 estimate would pass 1,500 tokens. */
export function indexPrompt(skills: readonly Skill[]): string {
  const lines: string[] = [];
  for (const skill of skills) {
    const line = `${skill.name}: ${skill.description}`;
    const next = lines.length === 0 ? line : `${lines.join('\n')}\n${line}`;
    if (!fits(next)) break;
    lines.push(line);
  }
  return lines.join('\n');
}

function decodePath(requestPath: string): string {
  if (requestPath.length === 0 || requestPath.length > 4096 || requestPath.includes('\0')) throw new Error('PATH_ESCAPE');
  const slash = requestPath.replaceAll('\\', '/');
  let decoded: string;
  try { decoded = decodeURIComponent(slash); }
  catch { throw new Error('PATH_ESCAPE'); }
  for (const candidate of [requestPath, slash, decoded]) {
    if (isAbsolute(candidate) || win32.isAbsolute(candidate)) throw new Error('PATH_ESCAPE');
    if (candidate.split(/[/\\]/).includes('..')) throw new Error('PATH_ESCAPE');
  }
  return decoded;
}

async function readInside(dir: string, requestPath: string): Promise<string> {
  const decoded = decodePath(requestPath);
  const root = await realpath(dir);
  const lexical = resolve(root, decoded);
  const rel = relative(root, lexical);
  if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('PATH_ESCAPE');
  let fileReal: string;
  try { fileReal = await realpath(lexical); }
  catch { throw new Error('SKILL_FILE_NOT_FOUND'); }
  const inside = relative(root, fileReal);
  if (inside === '' || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) throw new Error('PATH_ESCAPE');
  const info = await stat(fileReal);
  if (!info.isFile()) throw new Error('SKILL_FILE_NOT_FOUND');
  if (info.size > MAX_FILE_BYTES) throw new Error('SKILL_FILE_TOO_LARGE');
  return readFile(fileReal, 'utf8');
}

const UNKNOWN_SKILL_NAMES = 50;

/**
 * The result for a name that is not a skill: the run continues and the model learns the skill names. The sentence
 * about tools is always true; this extension does not see the offered tool list.
 */
function unknownSkill(skills: readonly Skill[], name: string): { error: 'UNKNOWN_SKILL'; message: string } {
  const names = skills.slice(0, UNKNOWN_SKILL_NAMES).map(skill => skill.name);
  const more = skills.length > names.length ? `, and ${skills.length - names.length} more` : '';
  const listed = names.length ? `Skills: ${names.join(', ')}${more}.` : 'This session has no skills.';
  return { error: 'UNKNOWN_SKILL', message: `${JSON.stringify(name)} is not a skill. ${listed} Tools are called directly by their own name; load_skill and read_skill_file only read skills.` };
}

function loadTool(skills: readonly Skill[]) {
  return defineTool({
    name: 'load_skill',
    description: 'Returns the instructions of one skill. Skills are listed in the system prompt as `name: description` lines. A skill name is not a tool and cannot be called: pass it to load_skill to read the skill. A skill adds instructions only and grants no tools.',
    schema: loadSchema,
    sideEffect: false,
    async run(args, ctx) {
      const parsed = loadSchema.parse(args);
      const skill = skills.find(item => item.name === parsed.name);
      if (!skill) return unknownSkill(skills, parsed.name);
      const loaded = await readSkillMarkdown(skill);
      queueSkillLoad(ctx.runId, skill.name, loaded.sha256, ctx.actionKey);
      return loaded.body;
    },
  });
}

function readTool(skills: readonly Skill[]) {
  return defineTool({
    name: 'read_skill_file',
    description: 'Reads one file inside a skill directory. A path that leaves that directory is rejected.',
    schema: readSchema,
    sideEffect: false,
    async run(args) {
      const parsed = readSchema.parse(args);
      const skill = skills.find(item => item.name === parsed.name);
      if (!skill) return unknownSkill(skills, parsed.name);
      return readInside(skill.dir, parsed.path);
    },
  });
}

export function skillsExtension(skills: Skill[]): HarnessExtension {
  const ordered = [...skills].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  if (new Set(ordered.map(skill => skill.name)).size !== ordered.length) throw new Error('INVALID_SKILL: duplicate name');
  return {
    name: 'skills',
    systemPromptSection: () => indexPrompt(ordered),
    internalTools: () => [loadTool(ordered), readTool(ordered)],
    unknownToolHint: name => ordered.some(skill => skill.name === name)
      ? `${JSON.stringify(name)} is a skill, not a tool. Call load_skill with {"name": ${JSON.stringify(name)}} to read its instructions; it grants no tools.`
      : undefined,
  };
}
