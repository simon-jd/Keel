import { createHash } from 'node:crypto';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parse } from 'yaml';

/** agentskills.io name: 1–64 chars, lowercase letters, digits, single hyphens, no leading or trailing hyphen. */
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_BYTES = 262_144;

export interface Skill { name: string; description: string; dir: string; sha256: string }

function invalid(reason: string): never {
  throw new Error(`INVALID_SKILL: ${reason}`);
}

function assertName(name: string, dirName: string): void {
  if (name.length < 1 || name.length > 64 || !NAME.test(name)) invalid('name must be 1-64 lowercase letters, digits, and hyphens');
  if (name !== dirName) invalid('name must match its directory');
}

function parseDocument(text: string, dirName: string): { name: string; description: string; body: string } {
  const match = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) invalid('SKILL.md is missing frontmatter');
  let raw: unknown;
  try { raw = parse(match[1] ?? ''); }
  catch { invalid('frontmatter is not valid YAML'); }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) invalid('frontmatter must be a mapping');
  const record = raw as Record<string, unknown>;
  if (typeof record['name'] !== 'string' || typeof record['description'] !== 'string') invalid('name and description are required strings');
  const description = record['description'];
  if (description.length < 1 || description.length > 1024 || /[\r\n]/.test(description)) invalid('description must be one line of 1 to 1024 characters');
  assertName(record['name'], dirName);
  return { name: record['name'], description, body: match[2] ?? '' };
}

async function readSkillBytes(dir: string): Promise<{ bytes: Buffer; text: string; sha256: string; name: string; description: string; body: string }> {
  const bytes = await readFile(join(dir, 'SKILL.md'));
  if (bytes.length > MAX_SKILL_BYTES) invalid('SKILL.md is too large');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { invalid('SKILL.md is not UTF-8'); }
  const parsed = parseDocument(text, basename(dir));
  return { bytes, text, sha256: createHash('sha256').update(bytes).digest('hex'), ...parsed };
}

/** Re-read SKILL.md and return the body plus the sha256 of the file bytes. */
export async function readSkillMarkdown(skill: Skill): Promise<{ sha256: string; body: string }> {
  const loaded = await readSkillBytes(skill.dir);
  if (loaded.name !== skill.name) invalid('name must match its directory');
  return { sha256: loaded.sha256, body: loaded.body };
}

export async function loadSkills(dirs: string[]): Promise<Skill[]> {
  const found: Skill[] = [];
  for (const dir of dirs) {
    let root: string;
    try { root = await realpath(dir); }
    catch { invalid('directory is not readable'); }
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let resolved: string;
      try { resolved = await realpath(join(root, entry.name)); }
      catch { invalid('directory is not readable'); }
      if (basename(resolved) !== entry.name) invalid('directory name must match the real directory');
      let bytes: Buffer;
      try { bytes = await readFile(join(resolved, 'SKILL.md')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (bytes.length > MAX_SKILL_BYTES) invalid('SKILL.md is too large');
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { invalid('SKILL.md is not UTF-8'); }
      const parsed = parseDocument(text, entry.name);
      found.push({ name: parsed.name, description: parsed.description, dir: resolved, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
  }
  found.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (let i = 1; i < found.length; i++) {
    if (found[i]!.name === found[i - 1]!.name) invalid('duplicate name');
  }
  return found;
}
