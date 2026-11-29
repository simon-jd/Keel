import { z } from 'zod';
import { sign, type KeyObject } from 'node:crypto';
import type { ToolSpec } from 'mcp-common/server';
import { providerJson, trustedUrl } from 'mcp-common/http';
import { attachEvidence } from 'mcp-common/evidenceMeta';
import type { TaskEffectContext, TaskServer } from 'mcp-common/tasks/server';
import { activeFailpoint, taskMarker, TaskControl } from 'mcp-common/tasks/server';
import { verifyGithubWebhook } from './webhook.js';
export { verifyGithubWebhook };

export interface GithubConfig {
  appId: string;
  privateKey: KeyObject;
  tenants: Readonly<Record<string, { installationId: number; repositories: readonly string[] }>>;
  apiBase?: string;
  timeoutMs?: number;
}
export const repoSchema = z.string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/)
  .refine(value => !['.', '..'].includes(value.split('/')[1]!));
export const listChecksSchema = z.object({ repo: repoSchema }).strict();
export const createIssueSchema = z.object({
  repo: repoSchema,
  title: z.string().min(1).max(256),
  body: z.string().max(60000),
}).strict();
const grantSchema = z.object({
  token: z.string().min(1).max(8192),
  expires_at: z.string(),
  permissions: z.record(z.string(), z.string()),
  repositories: z.array(z.object({ full_name: z.string() })),
});
const checkSchema = z.object({
  id: z.number().int(), name: z.string(), status: z.string(),
  conclusion: z.string().nullable(), head_sha: z.string().regex(/^[a-f0-9]{40}$/),
});
const writerSchema = z.object({
  appId: z.string().regex(/^\d+$/),
  installationId: z.number().int().positive(),
  apiBase: z.string(),
}).strict();
const marker = (key: string) => `<!-- holdfast-action:${key} -->`;

/** Installation identity only. This factory deliberately has no OAuthService/user-token fallback. */
export function githubTools(config: GithubConfig): ToolSpec[] {
  if (!/^\d+$/.test(config.appId) || config.privateKey.type !== 'private' ||
      config.privateKey.asymmetricKeyType !== 'rsa' ||
      (config.privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw Error('GITHUB_CONFIG_INVALID');
  }
  const base = trustedUrl(config.apiBase ?? 'https://api.github.com').href.replace(/\/$/, '');
  // Capture trusted deployment identity once; later caller mutations cannot change an in-flight writer.
  const { appId, privateKey, timeoutMs } = config;
  const tenants = structuredClone(config.tenants);
  const headers = (token: string) => ({
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2026-03-10',
    'Content-Type': 'application/json',
  });

  function installation(tenant: string, repo: string) {
    const install = Object.hasOwn(tenants, tenant) ? tenants[tenant] : undefined;
    const permitted = install?.repositories.some(value => value.toLowerCase() === repo.toLowerCase());
    if (!install || !Number.isSafeInteger(install.installationId) || install.installationId <= 0 || !permitted) {
      throw Error('REPOSITORY_DENIED');
    }
    return install;
  }
  function writer(tenant: string, repo: string) {
    return { appId, installationId: installation(tenant, repo).installationId, apiBase: base };
  }
  function verifiedWriter(tenant: string, repo: string, evidence: unknown) {
    const saved = writerSchema.safeParse(evidence);
    const current = writer(tenant, repo);
    if (!saved.success || saved.data.appId !== current.appId ||
        saved.data.installationId !== current.installationId || saved.data.apiBase !== current.apiBase) {
      throw Error('IDENTITY_MISMATCH');
    }
    return saved.data;
  }

  async function connection(
    tenant: string, repo: string, permission: 'checks' | 'issues',
    level: 'read' | 'write', signal: AbortSignal,
  ) {
    const install = installation(tenant, repo);
    async function exchange() {
      const now = Math.floor(Date.now() / 1000);
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ iss: appId, iat: now - 60, exp: now + 540 })).toString('base64url');
      const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
      const jwt = `${header}.${payload}.${signature}`;
      const response = await providerJson(`${base}/app/installations/${install.installationId}/access_tokens`, {
        method: 'POST', headers: headers(jwt),
        body: JSON.stringify({ repositories: [repo.split('/')[1]], permissions: { [permission]: level } }),
      }, signal, timeoutMs);
      if (response.status !== 201) throw Error('PROVIDER_REJECTED');
      const grant = grantSchema.parse(response.data);
      if (!Number.isFinite(Date.parse(grant.expires_at)) || Date.parse(grant.expires_at) <= Date.now()) {
        throw Error('PROVIDER_REJECTED');
      }
      if (!grant.repositories.some(value => value.full_name.toLowerCase() === repo.toLowerCase())) {
        throw Error('REPOSITORY_DENIED');
      }
      const actualPermission = grant.permissions[permission];
      if (actualPermission !== level && !(level === 'read' && actualPermission === 'write')) {
        throw Error('SCOPE_MISSING');
      }
      return grant.token;
    }
    let token = await exchange();
    let refreshed = false;
    return async (path: string, method = 'GET', body?: unknown): Promise<unknown> => {
      for (;;) {
        const response = await providerJson(`${base}${path}`, {
          method, headers: headers(token),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }, signal, timeoutMs);
        if (response.status === 401 && !refreshed) {
          refreshed = true;
          token = await exchange();
          continue;
        }
        if (response.status < 200 || response.status >= 300) throw Error('PROVIDER_REJECTED');
        return response.data;
      }
    };
  }
  return [
    {
      name: 'list_failing_checks', schema: listChecksSchema, scopes: ['checks:read'], write: false,
      execute: async (raw, tenant, signal) => {
        const { repo } = listChecksSchema.parse(raw);
        const request = await connection(tenant, repo, 'checks', 'read', signal);
        const metadata = z.object({ full_name: z.string(), default_branch: z.string().min(1) })
          .parse(await request(`/repos/${repo}`));
        if (metadata.full_name.toLowerCase() !== repo.toLowerCase()) throw Error('REPOSITORY_DENIED');
        const checks: z.infer<typeof checkSchema>[] = [];
        let total = 0;
        let ref = metadata.default_branch;
        let headSha: string | undefined;
        for (let page = 1; page <= 10; page++) {
          const data = z.object({ total_count: z.number().int().nonnegative(), check_runs: z.array(checkSchema) })
            .parse(await request(`/repos/${repo}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100&page=${page}&filter=latest`));
          if (data.check_runs.length) {
            headSha ??= data.check_runs[0]!.head_sha;
            if (data.check_runs.some(check => check.head_sha !== headSha)) throw Error('PROVIDER_REJECTED');
            ref = headSha;
          }
          checks.push(...data.check_runs);
          total = data.total_count;
          if (checks.length >= total) break;
          if (!data.check_runs.length) throw Error('PROVIDER_REJECTED');
        }
        const failing = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
        return {
          branch: metadata.default_branch,
          checks: checks.filter(check => check.status === 'completed' && check.conclusion !== null && failing.has(check.conclusion)),
          truncated: checks.length < total,
        };
      },
    },
    {
      name: 'create_issue',
      description: 'Creates an issue with an appended HTML comment containing the action hash.',
      schema: createIssueSchema, scopes: ['issues:write'], write: true,
      // The journal encrypts this identity before dispatch. Missing legacy evidence cannot be reconstructed safely.
      prepare: async (raw, tenant) => writer(tenant, createIssueSchema.parse(raw).repo),
      execute: async (raw, tenant, signal, binding, evidence) => {
        const args = createIssueSchema.parse(raw);
        if (!binding) throw Error('APPROVAL_REQUIRED');
        verifiedWriter(tenant, args.repo, evidence);
        const request = await connection(tenant, args.repo, 'issues', 'write', signal);
        const created = z.object({ number: z.number().int().positive(), updated_at: z.string().optional() }).parse(
          await request(`/repos/${args.repo}/issues`, 'POST', {
            title: args.title, body: `${args.body}\n${marker(binding.actionKey)}`,
          }),
        );
        let version = created.updated_at;
        if (!version) {
          try {
            const list = z.array(z.object({ number: z.number().int().positive(), updated_at: z.string() })).parse(
              await request(`/repos/${args.repo}/issues?state=all&per_page=100&page=1`),
            );
            version = list.find(item => item.number === created.number)?.updated_at;
          } catch { version = undefined; }
        }
        const body = { number: created.number };
        if (version) attachEvidence(body, [{ resourceUri: `github://${args.repo}/issues/${created.number}`, version }]);
        return body;
      },
      lookup: async (raw, tenant, key, signal, evidence) => {
        const args = createIssueSchema.parse(raw);
        const originalWriter = verifiedWriter(tenant, args.repo, evidence);
        const request = await connection(tenant, args.repo, 'issues', 'read', signal);
        const matches: { number: number }[] = [];
        const expectedBody = `${args.body}\n${marker(key)}`;
        const issue = z.object({
          number: z.number().int().positive(), title: z.string(), body: z.string().nullable(),
          user: z.object({ type: z.string() }),
          performed_via_github_app: z.object({ id: z.number() }).nullable(),
          pull_request: z.unknown().optional(),
        });
        for (let page = 1; page <= 10; page++) {
          const list = z.array(issue).parse(
            await request(`/repos/${args.repo}/issues?state=all&per_page=100&page=${page}&sort=created&direction=desc`),
          );
          for (const item of list) {
            const originalApp = String(item.performed_via_github_app?.id) === originalWriter.appId;
            if (item.pull_request === undefined && item.title === args.title &&
                item.body === expectedBody && item.user.type === 'Bot' && originalApp) {
              matches.push({ number: item.number });
            }
          }
          if (list.length < 100) return matches.length === 1 ? matches[0] : undefined;
        }
        return undefined;
      },
    },
  ];
}

const ownerName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/);
const repoName = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).refine((value) => value !== '.' && value !== '..');
const refName = z.string().regex(/^[A-Za-z0-9._/-]{1,255}$/).refine((value) => !value.split('/').includes('..'));
export const waitForChecksSchema = z.object({
  owner: ownerName, repo: repoName, ref: refName, timeoutSec: z.number().int().min(1).max(120),
}).strict();
export const rerunChecksSchema = waitForChecksSchema.omit({ timeoutSec: true });
const presentedCheck = z.object({
  id: z.number().int(), name: z.string(), status: z.string(), conclusion: z.string().nullable(), head_sha: z.string(),
});

function assertGithubConfig(config: GithubConfig): void {
  if (!/^\d+$/.test(config.appId) || config.privateKey.type !== 'private' ||
      config.privateKey.asymmetricKeyType !== 'rsa' ||
      (config.privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw Error('GITHUB_CONFIG_INVALID');
  }
}

function appJwt(appId: string, privateKey: KeyObject): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: appId, iat: now - 60, exp: now + 540 })).toString('base64url');
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2026-03-10',
    'Content-Type': 'application/json',
  };
}

type CallFailure = { failure: 'definite' | 'ambiguous'; code: string };
type CallOk = { failure?: undefined; status: number; data: unknown };

async function installationAccess(
  config: GithubConfig, tenant: string, repo: string, permission: 'checks', level: 'read' | 'write', signal: AbortSignal,
): Promise<{ token: string } | CallFailure> {
  const base = trustedUrl(config.apiBase ?? 'https://api.github.com').href.replace(/\/$/, '');
  const install = Object.hasOwn(config.tenants, tenant) ? config.tenants[tenant] : undefined;
  const permitted = install?.repositories.some((value) => value.toLowerCase() === repo.toLowerCase());
  if (!install || !Number.isSafeInteger(install.installationId) || install.installationId <= 0 || !permitted) {
    return { failure: 'definite', code: 'REPOSITORY_DENIED' };
  }
  const timeoutMs = config.timeoutMs ?? 5000;
  try {
    const response = await providerJson(`${base}/app/installations/${install.installationId}/access_tokens`, {
      method: 'POST', headers: githubHeaders(appJwt(config.appId, config.privateKey)),
      body: JSON.stringify({ repositories: [repo.split('/')[1]], permissions: { [permission]: level } }),
    }, signal, timeoutMs);
    if (response.status !== 201) {
      return response.status >= 400 && response.status < 500
        ? { failure: 'definite', code: String(response.status) }
        : { failure: 'ambiguous', code: String(response.status) };
    }
    const grant = grantSchema.parse(response.data);
    if (!Number.isFinite(Date.parse(grant.expires_at)) || Date.parse(grant.expires_at) <= Date.now()) {
      return { failure: 'definite', code: 'PROVIDER_REJECTED' };
    }
    if (!grant.repositories.some((value) => value.full_name.toLowerCase() === repo.toLowerCase())) {
      return { failure: 'definite', code: 'REPOSITORY_DENIED' };
    }
    const actual = grant.permissions[permission];
    if (actual !== level && !(level === 'read' && actual === 'write')) return { failure: 'definite', code: 'SCOPE_MISSING' };
    return { token: grant.token };
  } catch (error) {
    if (error instanceof Error && error.message === 'CANCELLED') throw error;
    return { failure: 'ambiguous', code: 'PROVIDER_UNAVAILABLE' };
  }
}

async function githubCall(
  config: GithubConfig, token: { value: string }, tenant: string, repo: string, permission: 'checks', level: 'read' | 'write',
  path: string, method: string, body: unknown, signal: AbortSignal, refreshed: { done: boolean },
): Promise<CallOk | CallFailure> {
  const base = trustedUrl(config.apiBase ?? 'https://api.github.com').href.replace(/\/$/, '');
  const timeoutMs = config.timeoutMs ?? 5000;
  try {
    const response = await providerJson(`${base}${path}`, {
      method, headers: githubHeaders(token.value),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, signal, timeoutMs);
    if (response.status === 401 && !refreshed.done) {
      refreshed.done = true;
      const next = await installationAccess(config, tenant, repo, permission, level, signal);
      if ('failure' in next && next.failure) return next;
      if (!('token' in next)) return { failure: 'ambiguous', code: 'PROVIDER_UNAVAILABLE' };
      token.value = next.token;
      return githubCall(config, token, tenant, repo, permission, level, path, method, body, signal, refreshed);
    }
    return { status: response.status, data: response.data };
  } catch (error) {
    if (error instanceof Error && error.message === 'CANCELLED') throw error;
    return { failure: 'ambiguous', code: 'PROVIDER_UNAVAILABLE' };
  }
}

async function applyFailure(ctx: TaskEffectContext, failure: CallFailure): Promise<never> {
  if (failure.failure === 'definite') {
    if (ctx.phase === 'posted') await ctx.failPosted(failure.code);
    else await ctx.failDefinite(failure.code);
  }
  await ctx.abandonAmbiguous();
  throw new Error('TOOL_ERROR');
}

async function listChecks(
  config: GithubConfig, ctx: TaskEffectContext, token: { value: string }, repo: string, ref: string, level: 'read' | 'write',
): Promise<z.infer<typeof presentedCheck>[]> {
  const checks: z.infer<typeof presentedCheck>[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = await githubCall(
      config, token, ctx.tenantId, repo, 'checks', level,
      `/repos/${repo}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100&page=${page}&filter=latest`,
      'GET', undefined, ctx.signal, { done: false },
    );
    if ('failure' in response && response.failure) {
      if (response.failure === 'definite' && ctx.phase === 'posted') await ctx.failPosted(response.code);
      throw new Error('PROVIDER_UNAVAILABLE');
    }
    if (!('status' in response)) throw new Error('PROVIDER_UNAVAILABLE');
    if (response.status >= 500 || response.status === 429) throw new Error('PROVIDER_UNAVAILABLE');
    if (response.status < 200 || response.status >= 300) await ctx.failPosted(String(response.status));
    const data = z.object({ total_count: z.number().int().nonnegative(), check_runs: z.array(presentedCheck) }).parse(response.data);
    checks.push(...data.check_runs);
    if (checks.length >= data.total_count || data.check_runs.length === 0) break;
  }
  return checks;
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('CANCELLED');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('CANCELLED'));
    }, { once: true });
  });
}

async function pollChecks(
  config: GithubConfig, ctx: TaskEffectContext, token: { value: string }, repo: string, ref: string,
  level: 'read' | 'write', ready: (checks: z.infer<typeof presentedCheck>[]) => boolean, deadline: number,
): Promise<{ checks: z.infer<typeof presentedCheck>[]; timedOut: boolean }> {
  let marked = false;
  for (;;) {
    let checks: z.infer<typeof presentedCheck>[];
    try {
      checks = await listChecks(config, ctx, token, repo, ref, level);
    } catch (error) {
      if (error instanceof TaskControl) throw error;
      await pause(150, ctx.signal);
      continue;
    }
    if (ready(checks)) return { checks, timedOut: false };
    if (Date.now() >= deadline) return { checks, timedOut: true };
    if (!marked && activeFailpoint() === 'after_posted') {
      marked = true;
      taskMarker('after_posted');
      await new Promise<void>((resolve) => { setTimeout(resolve, 20_000); });
    }
    await pause(150, ctx.signal);
  }
}

async function takeToken(
  config: GithubConfig, ctx: TaskEffectContext, repo: string, level: 'read' | 'write',
): Promise<string> {
  const access = await installationAccess(config, ctx.tenantId, repo, 'checks', level, ctx.signal);
  if ('failure' in access && access.failure) await applyFailure(ctx, access);
  if (!('token' in access)) {
    await ctx.abandonAmbiguous();
    throw new Error('TOOL_ERROR');
  }
  return access.token;
}

export async function executeRerunChecks(config: GithubConfig, raw: Record<string, unknown>, ctx: TaskEffectContext): Promise<{ owner: string; repo: string; ref: string; queued: number; checks: z.infer<typeof presentedCheck>[] }> {
  const args = rerunChecksSchema.parse(raw);
  const repo = `${args.owner}/${args.repo}`;
  const token = { value: await takeToken(config, ctx, repo, 'write') };
  const receipt = z.object({ queued: z.number().int().nonnegative() });
  let queued = 0;
  if (ctx.phase === 'posted') {
    queued = receipt.parse(ctx.posted).queued;
  } else {
    await ctx.beginCall();
    if (activeFailpoint() === 'before_fixture') {
      taskMarker('before_fixture');
      await new Promise<void>(() => {});
    }
    const posted = await githubCall(config, token, ctx.tenantId, repo, 'checks', 'write', `/repos/${repo}/check-runs/rerun`, 'POST', { ref: args.ref }, ctx.signal, { done: false });
    if ('failure' in posted && posted.failure) await applyFailure(ctx, posted);
    if (!('status' in posted)) await ctx.abandonAmbiguous();
    else if (posted.status >= 500 || posted.status === 429) await ctx.abandonAmbiguous();
    else if (posted.status < 200 || posted.status >= 300) await ctx.failDefinite(String(posted.status));
    else {
      const body = receipt.parse(posted.data);
      queued = body.queued;
      if (activeFailpoint() === 'after_fixture') {
        taskMarker('after_fixture');
        await new Promise<void>(() => {});
      }
      await ctx.commitPosted(body);
    }
  }
  const outcome = await pollChecks(
    config, ctx, token, repo, args.ref, 'write',
    (checks) => checks.every((check) => check.status === 'completed'),
    Date.now() + 170_000,
  );
  return { owner: args.owner, repo: args.repo, ref: args.ref, queued, checks: outcome.checks };
}

export async function executeWaitForChecks(config: GithubConfig, raw: Record<string, unknown>, ctx: TaskEffectContext): Promise<{ owner: string; repo: string; ref: string; timedOut: boolean; checks: z.infer<typeof presentedCheck>[] }> {
  const args = waitForChecksSchema.parse(raw);
  const repo = `${args.owner}/${args.repo}`;
  const token = { value: await takeToken(config, ctx, repo, 'read') };
  if (ctx.phase !== 'posted') {
    await ctx.beginCall();
    if (activeFailpoint() === 'before_fixture') {
      taskMarker('before_fixture');
      await new Promise<void>(() => {});
    }
    const posted = await githubCall(config, token, ctx.tenantId, repo, 'checks', 'read', `/repos/${repo}/check-runs/watch`, 'POST', { ref: args.ref, timeoutSec: args.timeoutSec }, ctx.signal, { done: false });
    if ('failure' in posted && posted.failure) await applyFailure(ctx, posted);
    if (!('status' in posted)) await ctx.abandonAmbiguous();
    else if (posted.status >= 500 || posted.status === 429) await ctx.abandonAmbiguous();
    else if (posted.status < 200 || posted.status >= 300) await ctx.failDefinite(String(posted.status));
    else {
      if (activeFailpoint() === 'after_fixture') {
        taskMarker('after_fixture');
        await new Promise<void>(() => {});
      }
      await ctx.commitPosted(posted.data);
    }
  }
  const started = Date.now();
  const outcome = await pollChecks(
    config, ctx, token, repo, args.ref, 'read',
    (checks) => checks.every((check) => check.status === 'completed'),
    started + args.timeoutSec * 1000,
  );
  return { owner: args.owner, repo: args.repo, ref: args.ref, timedOut: outcome.timedOut, checks: outcome.checks };
}

export function githubTaskTools(config: GithubConfig, server: TaskServer): import('mcp-common/tasks/server').TaskToolSpec[] {
  assertGithubConfig(config);
  return [
    {
      name: 'wait_for_checks',
      description: 'Waits until the latest checks for a ref are completed.',
      schema: waitForChecksSchema,
      scopes: ['checks:read'],
      sideEffect: false,
      server,
      ttlMs: (args) => waitForChecksSchema.parse(args).timeoutSec * 1000 + 30_000,
      pollIntervalMs: 500,
      run: (args, ctx) => executeWaitForChecks(config, args, ctx as TaskEffectContext),
    },
    {
      name: 'rerun_checks',
      description: 'Reruns failed checks for a ref and waits until the new runs complete.',
      schema: rerunChecksSchema,
      scopes: ['checks:write'],
      sideEffect: true,
      server,
      ttlMs: () => 180_000,
      pollIntervalMs: 500,
      run: (args, ctx) => executeRerunChecks(config, args, ctx as TaskEffectContext),
    },
  ];
}

export function githubEventUri(event: Record<string, unknown>): string | undefined {
  const repository = event.repository;
  const issue = event.issue;
  if (!repository || typeof repository !== 'object' || !issue || typeof issue !== 'object') return undefined;
  const fullName = (repository as { full_name?: unknown }).full_name;
  const number = (issue as { number?: unknown }).number;
  if (typeof fullName !== 'string' || !repoSchema.safeParse(fullName).success) return undefined;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return undefined;
  return `github://${fullName}/issues/${number}`;
}

export function githubWebhook(secret: string, mark: (uri: string) => Promise<void>): { webhook: (raw: Buffer, headers: Headers) => boolean; onVerifiedWebhook: (event: Record<string, unknown>) => Promise<void> } {
  return {
    webhook: (raw, headers) => verifyGithubWebhook(raw, headers.get('x-hub-signature-256') ?? '', secret),
    onVerifiedWebhook: async event => {
      const uri = githubEventUri(event);
      if (uri) await mark(uri);
    },
  };
}
