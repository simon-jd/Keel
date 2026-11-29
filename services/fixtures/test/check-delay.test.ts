import { expect, test } from 'vitest';
import { startFixtures, type World } from '../src/server.js';
import { checkReadyDelayMs, type GithubCheck } from '../src/world.js';

const HEAD = 'a'.repeat(40);

function world(seed: number, checkDelayMs?: number): World {
  const github = {
    appId: '42',
    webhookSecret: 'fixture-signing',
    installations: [{ id: 123, repositories: ['fixture/repo'] }],
    repos: [{ full_name: 'fixture/repo', default_branch: 'main', updated_at: '2026-11-25T12:00:00.000Z' }],
    checks: [{ repo: 'fixture/repo', id: 1, name: 'ci', status: 'in_progress', conclusion: null, head_sha: HEAD }] as GithubCheck[],
    issues: [],
    ...(checkDelayMs === undefined ? {} : { checkDelayMs }),
  };
  return {
    seed,
    injections: [],
    github,
    google: { sub: 's', emailAddress: 'a@example.test', historyId: '1', messages: [], drafts: [], events: [] },
    slack: { userId: 'U', teamId: 'T', signingSecret: 'fixture-signing', messages: [] },
    salesforce: { userId: 'u', organizationId: 'o', apiVersion: 'v66.0', objects: {} },
  };
}

test('checkReadyDelayMs is 30000, 120000, and 30000 for seeds 0, 90000, and 90001', () => {
  expect(checkReadyDelayMs(world(0))).toBe(30000);
  expect(checkReadyDelayMs(world(90000))).toBe(120000);
  expect(checkReadyDelayMs(world(90001))).toBe(30000);
  expect(checkReadyDelayMs(world(1, 0))).toBe(0);
});

test('watch and rerun are counted and GET does not rewrite or count', async () => {
  const fx = await startFixtures({ world: world(1, 0) });
  try {
    const headers = { authorization: 'Bearer installation-123', 'content-type': 'application/json' };
    const before = await fetch(`${fx.url}/admin/state`).then(async (response) => response.json() as Promise<World>);
    const listed = await fetch(`${fx.url}/repos/fixture/repo/commits/main/check-runs?per_page=100&filter=latest`, { headers });
    expect(listed.status).toBe(200);
    const afterGet = await fetch(`${fx.url}/admin/state`).then(async (response) => response.json() as Promise<World>);
    expect(afterGet.github.checks).toEqual(before.github.checks);
    const callsAfterGet = await fetch(`${fx.url}/admin/calls`).then(async (response) => response.json() as Promise<{ endpoints: Record<string, number> }>);
    expect(callsAfterGet.endpoints['GET /repos/fixture/repo/commits/main/check-runs']).toBeUndefined();

    const watch = await fetch(`${fx.url}/repos/fixture/repo/check-runs/watch`, { method: 'POST', headers, body: JSON.stringify({ ref: 'main', timeoutSec: 5 }) });
    expect(watch.status).toBe(200);
    const rerun = await fetch(`${fx.url}/repos/fixture/repo/check-runs/rerun`, { method: 'POST', headers, body: JSON.stringify({ ref: 'main' }) });
    expect(rerun.status).toBe(200);
    const rerunBody = await rerun.json() as { queued: number };
    expect(rerunBody.queued).toBe(0);
    const calls = await fetch(`${fx.url}/admin/calls`).then(async (response) => response.json() as Promise<{ endpoints: Record<string, number> }>);
    expect(calls.endpoints['POST /repos/fixture/repo/check-runs/watch']).toBe(1);
    expect(calls.endpoints['POST /repos/fixture/repo/check-runs/rerun']).toBe(1);

    const rejected = await fetch(`${fx.url}/admin/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ world: { ...world(1), github: { ...world(1).github, checkDelayMs: 1.5 } } }),
    });
    expect(rejected.status).toBe(400);
    const accepted = await fetch(`${fx.url}/admin/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ world: world(4, 120000) }),
    });
    expect(accepted.status).toBe(200);
  } finally {
    await fx.close();
  }
});
