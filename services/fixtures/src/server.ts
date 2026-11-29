import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { handleGithub } from './providers/github.js';
import { handleGoogle } from './providers/google.js';
import { handleSalesforce } from './providers/salesforce.js';
import { handleSlack } from './providers/slack.js';
import { createState, raceKey, replaceWorld, type FixtureState, type ProviderResult, type World } from './world.js';

export type { World, GithubWorld, GoogleWorld, SlackWorld, SalesforceWorld, Injection } from './world.js';

// One origin serves every provider. Point MCP bases here:
//   GitHub apiBase, Slack apiBase, Salesforce instanceUrl: the origin
//   Gmail: <origin>/gmail/v1    Calendar: <origin>/calendar/v3    Google identity: <origin>/google/userinfo
//   OAuth token exchange: <origin>/oauth/<provider>/token
// Race resources: sfdc://<Object>/<Id> and calendar://<calendarId>/events/<eventId>.
// A race applies on the next write to that resource, after the request is received and before the write runs.
// It must name an existing record or event (404 otherwise). Like a real concurrent edit it advances the version
// (SystemModstamp by at least one second, a new ETag) unless the mutation sets that field itself.

function readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > 1_048_576) {
                reject(new Error('BODY_TOO_LARGE'));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}
function objectBody(raw: Buffer): Record<string, unknown> | undefined {
    try {
        if (raw.length === 0) return {};
        const parsed: unknown = JSON.parse(raw.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
        return parsed as Record<string, unknown>;
    } catch {
        return undefined;
    }
}
function isWorld(value: unknown): value is World {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const world = value as World;
    if (!(typeof world.seed === 'number' && !!world.github && !!world.google && !!world.slack && !!world.salesforce
        && Array.isArray(world.injections) && Array.isArray(world.github.repos) && Array.isArray(world.google.messages)
        && Array.isArray(world.slack.messages) && !!world.salesforce.objects && typeof world.salesforce.apiVersion === 'string')) {
        return false;
    }
    const delay = world.github.checkDelayMs;
    return delay === undefined || (typeof delay === 'number' && Number.isInteger(delay) && delay >= 0 && delay <= 120000);
}
function send(res: ServerResponse, result: ProviderResult): void {
    if (!result.handled) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
        return;
    }
    const headers = { ...(result.headers ?? {}) };
    if (result.status === 204) {
        res.writeHead(204, headers);
        res.end();
        return;
    }
    headers['content-type'] = 'application/json';
    res.writeHead(result.status, headers);
    res.end(JSON.stringify(result.body ?? {}));
}
function admin(state: FixtureState, method: string, url: URL, raw: Buffer): ProviderResult {
    if (url.pathname === '/admin/state' && method === 'GET') return { handled: true, status: 200, body: structuredClone(state.world) };
    if (url.pathname === '/admin/calls' && method === 'GET') return { handled: true, status: 200, body: { endpoints: { ...state.calls } } };
    if (url.pathname === '/admin/reset' && method === 'POST') {
        const body = objectBody(raw);
        if (!body || !isWorld(body['world'])) return { handled: true, status: 400, body: { error: 'WORLD_INVALID' } };
        replaceWorld(state, body['world']);
        return { handled: true, status: 200, body: structuredClone(state.world) };
    }
    if (url.pathname === '/admin/race' && method === 'POST') {
        const body = objectBody(raw);
        const mutation = body?.['mutation'];
        if (!body || typeof body['resource'] !== 'string' || !body['resource'] || !mutation || typeof mutation !== 'object' || Array.isArray(mutation)) {
            return { handled: true, status: 400, body: { error: 'RACE_INVALID' } };
        }
        const resource = raceKey(state, body['resource']);
        if (!resource) return { handled: true, status: 404, body: { error: 'RACE_RESOURCE_UNKNOWN' } };
        state.races.set(resource, mutation as Record<string, unknown>);
        return { handled: true, status: 200, body: { armed: true } };
    }
    if (url.pathname === '/admin/webhook' && method === 'POST') {
        const body = objectBody(raw);
        const event = body?.['event'];
        if (!body || (body['provider'] !== 'github' && body['provider'] !== 'slack') || !event || typeof event !== 'object' || Array.isArray(event)) {
            return { handled: true, status: 400, body: { error: 'WEBHOOK_INVALID' } };
        }
        const payload = JSON.stringify(event);
        if (body['provider'] === 'github') {
            const signature = `sha256=${createHmac('sha256', state.world.github.webhookSecret).update(payload).digest('hex')}`;
            return { handled: true, status: 200, body: { body: payload, headers: { 'x-hub-signature-256': signature } } };
        }
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = `v0=${createHmac('sha256', state.world.slack.signingSecret).update(`v0:${timestamp}:`).update(payload).digest('hex')}`;
        return { handled: true, status: 200, body: { body: payload, headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature } } };
    }
    return { handled: false };
}
async function handle(state: FixtureState, req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
        const raw = await readBody(req);
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const method = req.method ?? 'GET';
        const headers = req.headers;
        const result = url.pathname.startsWith('/admin/')
            ? admin(state, method, url, raw)
            : dispatch(state, method, url, headers, raw);
        send(res, result);
    } catch (error) {
        console.error(error);
        if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'FIXTURE_ERROR' }));
        }
    }
}
function dispatch(state: FixtureState, method: string, url: URL, headers: IncomingMessage['headers'], raw: Buffer): ProviderResult {
    const path = url.pathname;
    if (path.startsWith('/oauth/github') || path.startsWith('/app/') || path.startsWith('/repos/')) return handleGithub(state, method, url, headers, raw);
    if (path.startsWith('/oauth/google') || path.startsWith('/google/') || path.startsWith('/gmail/') || path.startsWith('/calendar/')) return handleGoogle(state, method, url, headers, raw);
    if (path.startsWith('/oauth/salesforce') || path.startsWith('/services/')) return handleSalesforce(state, method, url, headers, raw);
    if (path.startsWith('/oauth/slack') || path === '/auth.test' || path === '/search.messages' || path === '/chat.postMessage') return handleSlack(state, method, url, headers, raw);
    return { handled: false };
}

export async function startFixtures(o: { world: World; port?: number }): Promise<{ url: string; close(): Promise<void> }> {
    const state = createState(o.world);
    const server = createServer((req, res) => { void handle(state, req, res); });
    server.listen(o.port ?? 0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('LISTEN_FAILED');
    return {
        url: `http://127.0.0.1:${address.port}`,
        async close() {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        },
    };
}
