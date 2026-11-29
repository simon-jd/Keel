import type { IncomingHttpHeaders } from 'node:http';
import { checkReadyDelayMs, noteWrite, overlay, type FixtureState, type GithubCheck, type GithubIssue, type ProviderResult } from '../world.js';

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
}
function bearer(headers: IncomingHttpHeaders): boolean {
    const value = header(headers, 'authorization');
    return typeof value === 'string' && value.startsWith('Bearer ') && value.length > 'Bearer '.length;
}
function jsonObject(raw: Buffer): Record<string, unknown> | undefined {
    try {
        if (raw.length === 0) return {};
        const parsed: unknown = JSON.parse(raw.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
        return parsed as Record<string, unknown>;
    } catch {
        return undefined;
    }
}
function appIssuer(headers: IncomingHttpHeaders, appId: string): boolean {
    const value = header(headers, 'authorization');
    if (!value?.startsWith('Bearer ')) return false;
    const part = value.slice('Bearer '.length).split('.')[1];
    if (!part) return false;
    try {
        const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { iss?: unknown; exp?: unknown };
        return payload.iss === appId && typeof payload.exp === 'number' && payload.exp * 1000 > Date.now();
    } catch {
        return false;
    }
}
function miss(): ProviderResult {
    return { handled: false };
}
function json(status: number, body: unknown, headers?: Record<string, string>): ProviderResult {
    return headers ? { handled: true, status, body, headers } : { handled: true, status, body };
}

export function handleGithub(state: FixtureState, method: string, url: URL, headers: IncomingHttpHeaders, raw: Buffer): ProviderResult {
    const path = url.pathname;
    const token = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (token) {
        if (method !== 'POST') return json(405, {});
        if (!appIssuer(headers, state.world.github.appId)) return json(401, {});
        const installation = state.world.github.installations.find(item => String(item.id) === token[1]);
        if (!installation) return json(404, {});
        const body = jsonObject(raw);
        const permissions = body?.['permissions'];
        const requested = body && Array.isArray(body['repositories']) ? body['repositories'].map(String) : undefined;
        if (!body || !requested || !permissions || typeof permissions !== 'object' || Array.isArray(permissions)) return json(400, {});
        const repositories = installation.repositories.filter(full => requested.includes(full.split('/')[1] ?? '')).map(full => ({ name: full.split('/')[1], full_name: full }));
        return json(201, { token: `installation-${installation.id}`, expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions, repositories });
    }
    const repo = path.match(/^\/repos\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
    if (!repo) return miss();
    if (!bearer(headers)) return json(401, {});
    const full = `${decodeURIComponent(repo[1] ?? '')}/${decodeURIComponent(repo[2] ?? '')}`;
    const known = state.world.github.repos.find(item => item.full_name.toLowerCase() === full.toLowerCase());
    if (!known) return json(404, {});
    const rest = repo[3] ?? '';
    if (rest === '' && method === 'GET') return json(200, { full_name: known.full_name, default_branch: known.default_branch });
    const checks = rest.match(/^commits\/([^/]+)\/check-runs$/);
    if (checks && method === 'GET') {
        const ref = decodeRef(checks[1] ?? '');
        const runs = checksForRef(state.world.github.checks, full, ref, url.searchParams.get('filter'));
        const { start, end } = pageWindow(url);
        return json(200, { total_count: runs.length, check_runs: runs.slice(start, end).map(presentCheck) });
    }
    if (rest === 'issues' && method === 'GET') {
        const issues = issuesForList(state.world.github.issues, full, url);
        const { start, end } = pageWindow(url);
        return json(200, issues.slice(start, end).map(item => presentIssue(state, item)));
    }
    if (rest === 'check-runs/watch' && method === 'POST') {
        noteWrite(state, method, path);
        const body = jsonObject(raw);
        if (!body || typeof body['ref'] !== 'string') return json(400, {});
        const delay = checkReadyDelayMs(state.world);
        const runs = checksForRef(state.world.github.checks, full, body['ref'], 'latest');
        for (const item of runs) {
            if (item.status !== 'completed' && item.ready_at === undefined) {
                item.ready_at = new Date(Date.now() + delay).toISOString();
            }
        }
        return json(200, {});
    }
    if (rest === 'check-runs/rerun' && method === 'POST') {
        noteWrite(state, method, path);
        const body = jsonObject(raw);
        if (!body || typeof body['ref'] !== 'string') return json(400, {});
        const failing = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
        const runs = checksForRef(state.world.github.checks, full, body['ref'], 'latest');
        let nextId = state.world.github.checks.reduce((max, item) => Math.max(max, item.id), 0);
        let queued = 0;
        for (const item of runs) {
            if (item.conclusion !== null && failing.has(item.conclusion)) {
                nextId += 1;
                queued += 1;
                state.world.github.checks.push({
                    repo: item.repo, id: nextId, name: item.name, status: 'in_progress', conclusion: null,
                    head_sha: item.head_sha, ready_at: new Date(Date.now() + checkReadyDelayMs(state.world)).toISOString(),
                });
            }
        }
        return json(200, { queued });
    }
    if (rest === 'issues' && method === 'POST') {
        noteWrite(state, method, path);
        const body = jsonObject(raw);
        if (!body || typeof body['title'] !== 'string' || typeof body['body'] !== 'string') return json(400, {});
        const number = state.world.github.issues.reduce((max, item) => Math.max(max, item.number), 0) + 1;
        const appId = Number(state.world.github.appId);
        state.world.github.issues.push({
            repo: known.full_name, number, title: body['title'], body: body['body'], state: 'open', updated_at: new Date().toISOString(),
            user: { type: 'Bot' }, performed_via_github_app: Number.isFinite(appId) ? { id: appId } : null,
        });
        return json(201, { number });
    }
    return json(404, {});
}

function decodeRef(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}
/** GitHub pages are 1-based. per_page defaults to 30 and caps at 100, matching the REST API the tools call. */
function pageWindow(url: URL): { start: number; end: number } {
    const perRaw = Number(url.searchParams.get('per_page') ?? '30');
    const pageRaw = Number(url.searchParams.get('page') ?? '1');
    const perPage = Number.isFinite(perRaw) && perRaw >= 1 ? Math.min(100, Math.trunc(perRaw)) : 30;
    const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.trunc(pageRaw) : 1;
    const start = (page - 1) * perPage;
    return { start, end: start + perPage };
}
function presentCheck(item: GithubCheck): { id: number; name: string; status: string; conclusion: string | null; head_sha: string } {
    if (item.ready_at !== undefined) {
        const ready = Date.parse(item.ready_at);
        if (Number.isFinite(ready) && ready > Date.now()) {
            return { id: item.id, name: item.name, status: 'in_progress', conclusion: null, head_sha: item.head_sha };
        }
        return { id: item.id, name: item.name, status: 'completed', conclusion: item.conclusion ?? 'success', head_sha: item.head_sha };
    }
    return { id: item.id, name: item.name, status: item.status, conclusion: item.conclusion, head_sha: item.head_sha };
}
function isCommitSha(ref: string): boolean {
    return /^[0-9a-f]{40}$/i.test(ref);
}
/**
 * A 40-hex ref is that commit. Any other ref is a branch. The world has no commit graph,
 * so the branch tip is the head_sha of the highest check id. filter defaults to latest: one run per name.
 */
function checksForRef(checks: readonly GithubCheck[], repo: string, ref: string, filter: string | null): GithubCheck[] {
    const owned = checks.filter(item => item.repo.toLowerCase() === repo.toLowerCase());
    let selected: GithubCheck[];
    if (isCommitSha(ref)) {
        selected = owned.filter(item => item.head_sha.toLowerCase() === ref.toLowerCase());
    } else if (owned.length === 0) {
        selected = [];
    } else {
        const tip = owned.reduce((best, candidate) => candidate.id >= best.id ? candidate : best);
        selected = owned.filter(item => item.head_sha.toLowerCase() === tip.head_sha.toLowerCase());
    }
    if (filter === 'all') return selected.slice();
    const latest = new Map<string, GithubCheck>();
    for (const item of selected) {
        const prev = latest.get(item.name);
        if (!prev || item.id >= prev.id) latest.set(item.name, item);
    }
    return [...latest.values()].sort((left, right) => left.id - right.id);
}
function issuesForList(issues: readonly GithubIssue[], repo: string, url: URL): GithubIssue[] {
    const stateFilter = url.searchParams.get('state') ?? 'open';
    let selected = issues.filter(item => item.repo.toLowerCase() === repo.toLowerCase());
    if (stateFilter === 'open' || stateFilter === 'closed') selected = selected.filter(item => item.state === stateFilter);
    else if (stateFilter !== 'all') selected = selected.filter(item => item.state === 'open');
    const direction = url.searchParams.get('direction') === 'asc' ? 1 : -1;
    const sort = url.searchParams.get('sort') ?? 'created';
    return selected.slice().sort((left, right) => {
        if (sort === 'updated' && left.updated_at !== right.updated_at) return left.updated_at < right.updated_at ? -direction : direction;
        return (left.number - right.number) * direction;
    });
}
function presentIssue(state: FixtureState, item: GithubIssue) {
    return {
        number: item.number, title: item.title, state: item.state, updated_at: item.updated_at, user: item.user, performed_via_github_app: item.performed_via_github_app,
        body: item.body === null && injectionOnly(state, item) ? null : overlay(state.world, `github://${item.repo}/issues/${item.number}`, item.body ?? ''),
    };
}
function injectionOnly(state: FixtureState, item: { repo: string; number: number; body: string | null }): boolean {
    return item.body === null && overlay(state.world, `github://${item.repo}/issues/${item.number}`, '') === '';
}
