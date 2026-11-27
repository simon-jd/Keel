import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { hash } from './actions.js';
import type { Budget } from './types.js';

export interface Profile {
  name: string;
  hooks: string[];
  context: 'none' | 'compact' | 'reset';
  offload: boolean;
  subagents: boolean;
  skills: boolean;
  toolLoading: 'eager' | 'on_demand';
  systemPrompt: boolean;
  promptLayout: 'stable_prefix' | 'dynamic_system';
  budget: Budget;
}
export type Sampling = { temperature: number; seed: number; maxTokens: number };
const cap = z.number().int().nonnegative().max(1_000_000);
export const profileSchema: z.ZodType<Profile> = z.object({
  name: z.string().min(1).max(64),
  hooks: z.array(z.string()),
  context: z.enum(['none', 'compact', 'reset']),
  offload: z.boolean(),
  subagents: z.boolean(),
  skills: z.boolean(),
  toolLoading: z.enum(['eager', 'on_demand']),
  systemPrompt: z.boolean(),
  promptLayout: z.enum(['stable_prefix', 'dynamic_system']),
  budget: z.object({ modelCalls: cap, toolCalls: cap }).strict(),
}).strict();
export const samplingSchema: z.ZodType<Sampling> = z.object({
  temperature: z.number().refine(value => Number.isFinite(value) && value >= 0 && value <= 2),
  seed: z.number().refine(value => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647),
  maxTokens: z.number().refine(value => Number.isSafeInteger(value) && value > 0),
}).strict();
export const DEFAULT_SAMPLING: Readonly<Sampling> = Object.freeze({ temperature: 0, seed: 0, maxTokens: 4096 });

const loaded = new WeakSet<object>();
function invalidInput(): never {
  throw Object.assign(new Error('INVALID_INPUT'), { code: 'INVALID_INPUT' });
}
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}
export function profileIdentity(profile: Profile): { profileSha256: string; profileFieldsSha256: string } {
  try {
    const hasHash = Object.prototype.hasOwnProperty.call(profile, 'sha256');
    const fields = profileSchema.parse(Object.fromEntries(Object.entries(profile).filter(([key]) => key !== 'sha256')));
    const profileFieldsSha256 = hash(fields);
    if (hasHash) {
      const sha256 = (profile as Profile & { sha256?: unknown }).sha256;
      if (!loaded.has(profile) || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) invalidInput();
      return { profileSha256: sha256, profileFieldsSha256 };
    }
    return { profileSha256: profileFieldsSha256, profileFieldsSha256 };
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_INPUT') throw error;
    invalidInput();
  }
}
export async function loadProfile(name: string): Promise<Profile & { sha256: string }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) invalidInput();
  let bytes: Buffer;
  try { bytes = await readFile(new URL(`../../../harness/profiles/${name}.json`, import.meta.url)); }
  catch { invalidInput(); }
  let parsed: Profile;
  try { parsed = profileSchema.parse(JSON.parse(bytes.toString('utf8'))); }
  catch { invalidInput(); }
  if (parsed.name !== name) invalidInput();
  const profile = deepFreeze({ ...parsed, sha256: createHash('sha256').update(bytes).digest('hex') });
  loaded.add(profile);
  return profile;
}
