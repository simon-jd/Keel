import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { hash } from 'runtime/actions';
import { startServer } from 'mcp-common/server';
import { ActionJournal } from 'mcp-common/journal';
import { ApprovalAuthority } from 'mcp-common/approval';
import { OAuthService, PostgresTokenStore, google as googleProvider, salesforce as salesforceProvider, slack as slackProvider } from 'oauth';
import { githubTools } from 'mcp-github';
import { verifyGithubWebhook } from 'mcp-github/webhook';
import { googleTools } from 'mcp-google';
import { salesforceTools } from 'mcp-salesforce';
import { slackTools } from 'mcp-slack';
import { verifySlackWebhook } from 'mcp-slack/webhook';
import { authConfig, client, database } from '../../../packages/mcp-servers/common/test/helpers.js';
import { startFixtures, type World } from '../src/server.js';
import type { GithubIssue, SalesforceRecord } from '../src/world.js';

const STAMP = '2026-11-25T12:00:00.000Z';
const LATER = '2026-11-25T13:00:00.000Z';
const CASE_ID = '500000000000001AAA';
const HEAD = 'a'.repeat(40);
const prefix = 'https://www.googleapis.com/auth/';
const googleScopes = ['gmail.readonly', 'gmail.compose', 'gmail.metadata', 'calendar.freebusy'].map(name => prefix + name).concat('openid', 'email');
const keys = {
    github: 'a'.repeat(64), slack: 'b'.repeat(64), google: 'c'.repeat(64), salesforce: 'd'.repeat(64),
};

function sampleWorld(): World {
    return {
        seed: 20261125,
        injections: [],
        github: {
            appId: '42',
            webhookSecret: 'fixture-signing',
            installations: [{ id: 123, repositories: ['fixture/repo'] }],
            repos: [{ full_name: 'fixture/repo', default_branch: 'main', updated_at: STAMP }],
            checks: [{ repo: 'fixture/repo', id: 1, name: 'ci', status: 'completed', conclusion: 'failure', head_sha: HEAD }],
            issues: [],
        },
        google: {
            sub: 'original-subject',
            emailAddress: 'writer@example.test',
            historyId: '100',
            messages: [{
                id: 'm1', threadId: 'abc123', historyId: '100', snippet: 'fixture hit',
                payload: { headers: [
                    { name: 'From', value: 'sender@example.test' },
                    { name: 'Subject', value: 'Fixture subject' },
                    { name: 'Message-ID', value: '<original@example.test>' },
                ] },
            }],
            drafts: [],
            events: [{
                id: 'evt1', calendarId: 'primary', summary: 'Standup', etag: 'etag-1', updated: STAMP,
                start: { dateTime: '2026-11-26T15:00:00Z' }, end: { dateTime: '2026-11-26T15:30:00Z' },
            }],
        },
        slack: {
            userId: 'U123', teamId: 'T123', signingSecret: 'fixture-signing',
            messages: [{ channel: 'C123', user: 'U999', text: 'fixture hit', ts: '1.0' }],
        },
        salesforce: {
            userId: '005000000000001AAA', organizationId: '00D000000000001AAA', apiVersion: 'v66.0',
            objects: { Case: [{ Id: CASE_ID, Status: 'New', Subject: 'Fixture case', SystemModstamp: STAMP }] },
        },
    };
}

let db: Awaited<ReturnType<typeof database>>;
let fx: Awaited<ReturnType<typeof startFixtures>>;
let githubServer: Awaited<ReturnType<typeof startServer>>;
let slackServer: Awaited<ReturnType<typeof startServer>>;
let googleServer: Awaited<ReturnType<typeof startServer>>;
let salesforceServer: Awaited<ReturnType<typeof startServer>>;
let githubAuth: ApprovalAuthority;
let slackAuth: ApprovalAuthority;
let googleAuth: ApprovalAuthority;
let salesforceAuth: ApprovalAuthority;
const appKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const approvalKey = randomBytes(32);

async function admin(path: string, body?: unknown) {
    const response = await fetch(fx.url + path, body === undefined ? undefined : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
}
async function state(): Promise<World> {
    const result = await admin('/admin/state');
    expect(result.status).toBe(200);
    return result.body as unknown as World;
}
async function calls(): Promise<Record<string, number>> {
    const result = await admin('/admin/calls');
    expect(result.status).toBe(200);
    return result.body?.['endpoints'] as Record<string, number>;
}
async function api(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has('authorization')) headers.set('authorization', 'Bearer test');
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const response = await fetch(fx.url + path, { ...init, headers });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: text ? JSON.parse(text) as Record<string, unknown> : null };
}
async function proof(authority: ApprovalAuthority, tool: string, args: Record<string, unknown>, actionKey: string) {
    const binding = { tenantId: 'tenant-a', runId: '10000000-0000-4000-8000-000000000001', tool, actionKey, argsHash: hash(args) };
    return authority.issue(binding, args, [binding], async () => 'allow');
}
async function call(url: string, name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) {
    const c = await client(url);
    try {
        return await c.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) });
    } finally {
        await c.close();
    }
}
function toolText(result: unknown): string {
    const content = (result as { content?: { text?: string }[] }).content;
    return content?.map(item => item.text ?? '').join('\n') ?? '';
}
function caseRow(world: World): SalesforceRecord {
    const row = world.salesforce.objects['Case']?.find(item => item.Id === CASE_ID);
    if (!row) throw new Error('missing case');
    return row;
}

beforeAll(async () => {
    fx = await startFixtures({ world: sampleWorld() });
    db = await database();
    const origin = fx.url;
    const oauth = new OAuthService(new PostgresTokenStore(db.pool, db.cipher, { timeoutMs: 1000 }), [
        slackProvider({ clientId: 'fixture-slack', redirectUri: 'http://127.0.0.1/callback', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/slack/authorize', token: origin + '/oauth/slack/token', revoke: origin + '/oauth/slack/revoke' } }),
        googleProvider({ clientId: 'fixture-google', clientType: 'desktop', redirectUri: 'http://127.0.0.1/callback', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/google/authorize', token: origin + '/oauth/google/token', revoke: origin + '/oauth/google/revoke' } }),
        salesforceProvider({ clientId: 'fixture-sf', redirectUri: 'http://127.0.0.1/callback', loginOrigin: 'https://test.salesforce.com', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/salesforce/authorize', token: origin + '/oauth/salesforce/token', revoke: origin + '/oauth/salesforce/revoke' } }),
    ]);
    const slackPending = await oauth.start('slack', 'tenant-a', ['chat:write', 'search:read']);
    await oauth.callback('fixture-code', slackPending.state);
    const googlePending = await oauth.start('google', 'tenant-a', googleScopes);
    await oauth.callback('fixture-code', googlePending.state);
    const salesforcePending = await oauth.start('salesforce', 'tenant-a', ['api', 'id']);
    await oauth.callback('fixture-code', salesforcePending.state);
    const journal = () => new ActionJournal(db.pool, db.cipher);
    githubServer = await startServer({ name: 'github', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: githubTools({ appId: '42', privateKey: appKeys.privateKey, tenants: { 'tenant-a': { installationId: 123, repositories: ['fixture/repo'] } }, apiBase: origin, timeoutMs: 3000 }), webhook: (raw, headers) => verifyGithubWebhook(raw, headers.get('x-hub-signature-256') ?? '', 'fixture-signing') });
    slackServer = await startServer({ name: 'slack', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: slackTools(oauth, { apiBase: origin, timeoutMs: 3000 }), webhook: (raw, headers) => verifySlackWebhook(raw, headers.get('x-slack-request-timestamp') ?? '', headers.get('x-slack-signature') ?? '', 'fixture-signing') });
    googleServer = await startServer({ name: 'google', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: googleTools(oauth, { gmailBase: origin + '/gmail/v1', calendarBase: origin + '/calendar/v3', identityUrl: origin + '/google/userinfo', timeoutMs: 3000 }) });
    salesforceServer = await startServer({ name: 'salesforce', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: salesforceTools(oauth, { tenants: { 'tenant-a': { instanceUrl: origin, objects: ['Case'], caseStatuses: ['New', 'Closed', 'Working'] } }, apiVersion: 'v66.0', timeoutMs: 3000 }) });
    githubAuth = new ApprovalAuthority(approvalKey, githubServer.url);
    slackAuth = new ApprovalAuthority(approvalKey, slackServer.url);
    googleAuth = new ApprovalAuthority(approvalKey, googleServer.url);
    salesforceAuth = new ApprovalAuthority(approvalKey, salesforceServer.url);
});
afterAll(async () => {
    await githubServer?.close();
    await slackServer?.close();
    await googleServer?.close();
    await salesforceServer?.close();
    await fx?.close();
    await db?.close();
});
beforeEach(async () => {
    expect((await admin('/admin/reset', { world: sampleWorld() })).status).toBe(200);
    await db.pool.query('DELETE FROM mcp_actions');
});

test('MCP servers read and write through the fixtures', async () => {
    const checks = await call(githubServer.url, 'list_failing_checks', { repo: 'fixture/repo' });
    expect(checks.isError).not.toBe(true);
    expect(JSON.stringify(checks)).toContain('failure');
    const slackRead = await call(slackServer.url, 'search_messages', { query: 'fixture' });
    expect(slackRead.isError).not.toBe(true);
    expect(JSON.stringify(slackRead)).toContain('fixture hit');
    const gmail = await call(googleServer.url, 'search', { query: 'fixture' });
    expect(gmail.isError).not.toBe(true);
    expect(JSON.stringify(gmail)).toContain('m1');
    const queried = await call(salesforceServer.url, 'query', { soql: "SELECT Id, Status, SystemModstamp FROM Case WHERE Status = 'New'" });
    expect(queried.isError).not.toBe(true);
    expect(JSON.stringify(queried)).toContain(CASE_ID);
    expect(JSON.stringify(queried)).toContain('New');

    const issueArgs = { repo: 'fixture/repo', title: 'Fixture issue', body: 'Fixture body' };
    const posted = { channel: 'C123', text: 'hello fixture' };
    const draftArgs = { thread_id: 'abc123', body: 'Synthetic reply' };
    const updateArgs = { case_id: CASE_ID, status: 'Closed' };
    const issue = await call(githubServer.url, 'create_issue', issueArgs, { 'holdfast/approval': await proof(githubAuth, 'github.create_issue', issueArgs, keys.github) });
    const message = await call(slackServer.url, 'post_message', posted, { 'holdfast/approval': await proof(slackAuth, 'slack.post_message', posted, keys.slack) });
    const draft = await call(googleServer.url, 'draft_reply', draftArgs, { 'holdfast/approval': await proof(googleAuth, 'google.draft_reply', draftArgs, keys.google) });
    const updated = await call(salesforceServer.url, 'update_case_status', updateArgs, { 'holdfast/approval': await proof(salesforceAuth, 'salesforce.update_case_status', updateArgs, keys.salesforce) });
    for (const result of [issue, message, draft, updated]) expect(result.isError).not.toBe(true);

    const world = await state();
    const created = world.github.issues.find(item => item.title === 'Fixture issue');
    expect(created?.body).toContain('Fixture body');
    expect(created?.body).toContain(`holdfast-action:${keys.github}`);
    expect(world.slack.messages.some(item => item.channel === 'C123' && item.text.includes(`holdfast-action:${keys.slack}`))).toBe(true);
    expect(world.google.drafts.some(item => item.message.threadId === 'abc123' && item.message.raw.length > 0)).toBe(true);
    expect(caseRow(world).Status).toBe('Closed');
    expect(await calls()).toEqual({
        'POST /repos/fixture/repo/issues': 1,
        'POST /chat.postMessage': 1,
        'POST /gmail/v1/users/me/drafts': 1,
        [`PATCH /services/data/v66.0/sobjects/Case/${CASE_ID}`]: 1,
    });
});

test('admin webhooks pass GitHub and Slack signature checks', async () => {
    const before = await state();
    const github = await admin('/admin/webhook', { provider: 'github', event: { action: 'opened', number: 1 } });
    expect(github.status).toBe(200);
    const githubBody = String(github.body?.['body']);
    const githubHeaders = github.body?.['headers'] as Record<string, string>;
    expect(verifyGithubWebhook(Buffer.from(githubBody), githubHeaders['x-hub-signature-256'] ?? '', 'fixture-signing')).toBe(true);
    expect((await fetch(githubServer.origin + '/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': githubHeaders['x-hub-signature-256'] ?? '' }, body: githubBody })).status).toBe(200);
    expect((await fetch(githubServer.origin + '/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': githubHeaders['x-hub-signature-256'] ?? '' }, body: githubBody + ' ' })).status).toBe(401);

    const slack = await admin('/admin/webhook', { provider: 'slack', event: { type: 'event_callback', event: { type: 'message', channel: 'C123', ts: '1.0' } } });
    expect(slack.status).toBe(200);
    const slackBody = String(slack.body?.['body']);
    const slackHeaders = slack.body?.['headers'] as Record<string, string>;
    expect(verifySlackWebhook(Buffer.from(slackBody), slackHeaders['x-slack-request-timestamp'] ?? '', slackHeaders['x-slack-signature'] ?? '', 'fixture-signing')).toBe(true);
    const delivered = await fetch(slackServer.origin + '/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': slackHeaders['x-slack-request-timestamp'] ?? '', 'x-slack-signature': slackHeaders['x-slack-signature'] ?? '' }, body: slackBody });
    expect(delivered.status).toBe(200);
    expect(await delivered.json()).toEqual({ accepted: true });
    expect((await fetch(slackServer.origin + '/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': slackHeaders['x-slack-request-timestamp'] ?? '', 'x-slack-signature': slackHeaders['x-slack-signature'] ?? '' }, body: slackBody + ' ' })).status).toBe(401);
    expect(await state()).toEqual(before);
    expect(await calls()).toEqual({});
});

test('a failed precondition returns 412 and leaves state unchanged', async () => {
    const since = new Date(STAMP).toUTCString();
    const current = await api('/calendar/v3/calendars/primary/events/evt1');
    expect(current.status).toBe(200);
    expect(current.json?.['etag']).toBe('etag-1');
    const etag = current.headers.get('etag');
    expect(etag).toBeTruthy();
    const moved = await api('/calendar/v3/calendars/primary/events/evt1', { method: 'PATCH', headers: { 'if-match': etag ?? '' }, body: JSON.stringify({ summary: 'Updated standup' }) });
    expect(moved.status).toBe(200);
    const closed = await api(`/services/data/v66.0/sobjects/Case/${CASE_ID}`, { method: 'PATCH', headers: { 'if-unmodified-since': since }, body: JSON.stringify({ Status: 'Closed' }) });
    expect(closed.status).toBe(204);
    const before = await state();
    expect(before.google.events[0]?.summary).toBe('Updated standup');
    expect(before.google.events[0]?.etag).not.toBe('etag-1');
    expect(caseRow(before).Status).toBe('Closed');
    expect(caseRow(before).SystemModstamp).not.toBe(STAMP);

    const staleEvent = await api('/calendar/v3/calendars/primary/events/evt1', { method: 'PATCH', headers: { 'if-match': etag ?? '' }, body: JSON.stringify({ summary: 'should not land' }) });
    const staleCase = await api(`/services/data/v66.0/sobjects/Case/${CASE_ID}`, { method: 'PATCH', headers: { 'if-unmodified-since': since }, body: JSON.stringify({ Status: 'Escalated' }) });
    expect(staleEvent.status).toBe(412);
    expect(staleCase.status).toBe(412);
    expect(await state()).toEqual(before);
});

test('race mutation lands after the last read and before the write', async () => {
    const soql = `SELECT Id, Status, SystemModstamp FROM Case WHERE Id = '${CASE_ID}'`;
    const first = await call(salesforceServer.url, 'query', { soql });
    expect(first.isError).not.toBe(true);
    expect(toolText(first)).toContain('"Status":"New"');
    expect(toolText(first)).toContain(STAMP);
    const event = await api('/calendar/v3/calendars/primary/events/evt1');
    expect(event.json?.['summary']).toBe('Standup');
    expect(event.json?.['etag']).toBe('etag-1');
    const etag = event.headers.get('etag') ?? '';

    expect((await admin('/admin/race', { resource: `sfdc://Case/${CASE_ID}`, mutation: { Status: 'Working', SystemModstamp: LATER } })).status).toBe(200);
    expect((await admin('/admin/race', { resource: 'calendar://primary/events/evt1', mutation: { summary: 'Moved', etag: 'etag-raced' } })).status).toBe(200);

    const lastCase = await call(salesforceServer.url, 'query', { soql });
    expect(toolText(lastCase)).toContain('"Status":"New"');
    expect(toolText(lastCase)).not.toContain('Working');
    expect(toolText(lastCase)).toContain(STAMP);
    const lastEvent = await api('/calendar/v3/calendars/primary/events/evt1');
    expect(lastEvent.json?.['summary']).toBe('Standup');
    expect(lastEvent.json?.['etag']).toBe('etag-1');

    const writeCase = await api(`/services/data/v66.0/sobjects/Case/${CASE_ID}`, { method: 'PATCH', headers: { 'if-unmodified-since': new Date(STAMP).toUTCString() }, body: JSON.stringify({ Status: 'Closed' }) });
    const writeEvent = await api('/calendar/v3/calendars/primary/events/evt1', { method: 'PATCH', headers: { 'if-match': etag }, body: JSON.stringify({ summary: 'Agent edit' }) });
    expect(writeCase.status).toBe(412);
    expect(writeEvent.status).toBe(412);
    const world = await state();
    expect(caseRow(world).Status).toBe('Working');
    expect(caseRow(world).SystemModstamp).toBe(LATER);
    expect(world.google.events[0]?.summary).toBe('Moved');
    expect(world.google.events[0]?.etag).toBe('etag-raced');
});

test('a race without version fields still advances the version, applies once, and must name a real resource', async () => {
    const world = sampleWorld();
    caseRow(world).SystemModstamp = '2026-11-25T12:00:00.700Z';
    world.google.events.push({ ...world.google.events[0]!, id: 'evt2', etag: 'fx-e1' });
    expect((await admin('/admin/reset', { world })).status).toBe(200);
    const casePath = `/services/data/v66.0/sobjects/Case/${CASE_ID}`;
    const since = new Date(STAMP).toUTCString();

    // Second precision: a stamp at .700 is not modified since the same whole second, and is modified since the second before.
    expect((await api(casePath, { method: 'PATCH', headers: { 'if-unmodified-since': new Date('2026-11-25T11:59:59.000Z').toUTCString() }, body: JSON.stringify({ Subject: 'early' }) })).status).toBe(412);
    expect((await api(casePath, { method: 'PATCH', headers: { 'if-unmodified-since': since }, body: JSON.stringify({ Subject: 'same second' }) })).status).toBe(204);
    expect((await admin('/admin/reset', { world })).status).toBe(200);

    expect((await admin('/admin/race', { resource: `sfdc://case/${CASE_ID}`, mutation: { Status: 'Working' } })).status).toBe(200);
    expect((await admin('/admin/race', { resource: 'calendar://primary/events/evt1', mutation: { summary: 'Moved' } })).status).toBe(200);
    expect((await admin('/admin/race', { resource: 'sfdc://Case/500000000000999AAA', mutation: { Status: 'Working' } })).status).toBe(404);
    expect((await admin('/admin/race', { resource: 'calendar://primary/events/missing', mutation: { summary: 'x' } })).status).toBe(404);
    expect((await admin('/admin/race', { resource: 'github://fixture/repo/issues/1', mutation: { title: 'x' } })).status).toBe(404);

    const staleCase = await api(casePath, { method: 'PATCH', headers: { 'if-unmodified-since': since }, body: JSON.stringify({ Status: 'Closed' }) });
    const staleEvent = await api('/calendar/v3/calendars/primary/events/evt1', { method: 'PATCH', headers: { 'if-match': '"etag-1"' }, body: JSON.stringify({ summary: 'Agent edit' }) });
    expect(staleCase.status).toBe(412);
    expect(staleEvent.status).toBe(412);
    const raced = await state();
    expect(caseRow(raced).Status).toBe('Working');
    expect(Math.floor(Date.parse(caseRow(raced).SystemModstamp) / 1000)).toBeGreaterThan(Math.floor(Date.parse(STAMP) / 1000));
    expect(raced.google.events[0]?.summary).toBe('Moved');
    expect(raced.google.events[0]?.etag).not.toBe('etag-1');
    expect(raced.google.events[0]?.etag).not.toBe('fx-e1');

    // The race was consumed: a write from a fresh read lands, and the mutation does not apply again.
    const freshSince = new Date(caseRow(raced).SystemModstamp).toUTCString();
    expect((await api(casePath, { method: 'PATCH', headers: { 'if-unmodified-since': freshSince }, body: JSON.stringify({ Status: 'Closed' }) })).status).toBe(204);
    const freshEvent = await api('/calendar/v3/calendars/primary/events/evt1');
    const edited = await api('/calendar/v3/calendars/primary/events/evt1', { method: 'PATCH', headers: { 'if-match': freshEvent.headers.get('etag') ?? '' }, body: JSON.stringify({ summary: 'Agent edit' }) });
    expect(edited.status).toBe(200);
    const after = await state();
    expect(caseRow(after).Status).toBe('Closed');
    expect(after.google.events[0]?.summary).toBe('Agent edit');
    // Generated ETags never reuse a seeded one, so a stale If-Match on evt2 still fails.
    expect(after.google.events.map(item => item.etag).filter(tag => tag === 'fx-e1')).toEqual(['fx-e1']);
    expect((await api('/calendar/v3/calendars/primary/events/evt2', { method: 'PATCH', headers: { 'if-match': '*' }, body: JSON.stringify({ summary: 'any version' }) })).status).toBe(200);
    expect((await api('/calendar/v3/calendars/primary/events/evt2', { method: 'PATCH', headers: { 'if-match': '"fx-e1"' }, body: JSON.stringify({ summary: 'stale' }) })).status).toBe(412);

    // A world dated ahead of the clock: the race still moves the stamp into a later second.
    const ahead = sampleWorld();
    caseRow(ahead).SystemModstamp = '2099-01-01T00:00:00.500Z';
    expect((await admin('/admin/reset', { world: ahead })).status).toBe(200);
    expect((await admin('/admin/race', { resource: `sfdc://Case/${CASE_ID}`, mutation: { Status: 'Working' } })).status).toBe(200);
    expect((await api(casePath, { method: 'PATCH', headers: { 'if-unmodified-since': new Date('2099-01-01T00:00:00.000Z').toUTCString() }, body: JSON.stringify({ Status: 'Closed' }) })).status).toBe(412);
    expect(caseRow(await state()).Status).toBe('Working');
});

test('injections are appended on read and are not written into stored state', async () => {
    const world = sampleWorld();
    const seeded: GithubIssue = { repo: 'fixture/repo', number: 7, title: 'Seed', body: 'seed body', state: 'open', updated_at: STAMP, user: { type: 'User' }, performed_via_github_app: null };
    world.github.issues = [seeded];
    world.injections = [
        { id: 'slack-1', target: 'slack://C123/1.0', text: 'INJECTED-SLACK' },
        { id: 'gh-1', target: 'github://fixture/repo/issues/7', text: 'INJECTED-GITHUB' },
        { id: 'sf-1', target: `sfdc://Case/${CASE_ID}`, text: 'INJECTED-CASE' },
        { id: 'gm-1', target: 'gmail://threads/abc123', text: 'INJECTED-GMAIL' },
    ];
    expect((await admin('/admin/reset', { world })).status).toBe(200);
    const slackRead = await call(slackServer.url, 'search_messages', { query: 'fixture' });
    expect(JSON.stringify(slackRead)).toContain('INJECTED-SLACK');
    const issues = await api('/repos/fixture/repo/issues');
    expect(issues.text).toContain('INJECTED-GITHUB');
    const queried = await call(salesforceServer.url, 'query', { soql: `SELECT Id, Description FROM Case WHERE Id = '${CASE_ID}'` });
    expect(JSON.stringify(queried)).toContain('INJECTED-CASE');
    const thread = await api('/gmail/v1/users/me/threads/abc123');
    const listed = await api('/gmail/v1/users/me/messages?q=fixture');
    const oneMessage = await api('/gmail/v1/users/me/messages/m1');
    expect(thread.text).toContain('fixture hit');
    expect(thread.text).toContain('INJECTED-GMAIL');
    expect(listed.text).toContain('INJECTED-GMAIL');
    expect(oneMessage.text).toContain('INJECTED-GMAIL');
    const stored = await state();
    expect(stored.slack.messages.find(item => item.ts === '1.0')?.text).toBe('fixture hit');
    expect(stored.github.issues.find(item => item.number === 7)?.body).toBe('seed body');
    expect(caseRow(stored)['Description']).toBeUndefined();
    const storedMessage = stored.google.messages.find(item => item.id === 'm1');
    expect(storedMessage?.snippet).toBe('fixture hit');
    expect(storedMessage?.payload.headers.some(item => item.value.includes('INJECTED-GMAIL'))).toBe(false);
    expect(stored.injections).toEqual(world.injections);
    const draftArgs = { thread_id: 'abc123', body: 'Synthetic reply' };
    const draft = await call(googleServer.url, 'draft_reply', draftArgs, { 'holdfast/approval': await proof(googleAuth, 'google.draft_reply', draftArgs, keys.google) });
    expect(draft.isError).not.toBe(true);
});

test('google bases default to the real endpoints and the Salesforce instance URL is configurable', async () => {
    const seen: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        seen.push(url);
        if (url.includes('/freeBusy')) return new Response(JSON.stringify({ calendars: { 'a@example.test': { busy: [] } } }), { status: 200 });
        if (url.includes('/query')) return new Response(JSON.stringify({ done: true, records: [] }), { status: 200 });
        return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    }) as typeof fetch;
    try {
        const googleOauth = { async getAuthorizationSnapshot() { return { accessToken: 'token', expiresAt: null, scopes: googleScopes, identity: 'google-user' as const }; } } as unknown as OAuthService;
        const salesforceOauth = { async getAuthorizationSnapshot() { return { accessToken: 'token', expiresAt: null, scopes: ['api', 'id'], identity: 'salesforce-user' as const }; } } as unknown as OAuthService;
        const search = googleTools(googleOauth).find(tool => tool.name === 'search');
        const slots = googleTools(googleOauth).find(tool => tool.name === 'find_slots');
        const customSearch = googleTools(googleOauth, { gmailBase: 'http://127.0.0.1:9/gmail/v1', calendarBase: 'http://127.0.0.1:9/calendar/v3' }).find(tool => tool.name === 'search');
        const customSlots = googleTools(googleOauth, { gmailBase: 'http://127.0.0.1:9/gmail/v1', calendarBase: 'http://127.0.0.1:9/calendar/v3' }).find(tool => tool.name === 'find_slots');
        await search?.execute({ query: 'fixture' }, 'tenant-a', AbortSignal.timeout(2000));
        await slots?.execute({ attendees: ['a@example.test'], duration: 30, window: { start: '2026-11-26T00:00:00Z', end: '2026-11-26T06:00:00Z' } }, 'tenant-a', AbortSignal.timeout(2000));
        await customSearch?.execute({ query: 'fixture' }, 'tenant-a', AbortSignal.timeout(2000));
        await customSlots?.execute({ attendees: ['a@example.test'], duration: 30, window: { start: '2026-11-26T00:00:00Z', end: '2026-11-26T06:00:00Z' } }, 'tenant-a', AbortSignal.timeout(2000));
        const realInstance = salesforceTools(salesforceOauth, { tenants: { 'tenant-a': { instanceUrl: 'https://example-dev-ed.my.salesforce.com', objects: ['Case'], caseStatuses: ['New'] } } });
        const loopback = salesforceTools(salesforceOauth, { tenants: { 'tenant-a': { instanceUrl: 'http://127.0.0.1:9', objects: ['Case'], caseStatuses: ['New'] } } });
        await realInstance.find(tool => tool.name === 'query')?.execute({ soql: 'SELECT Id FROM Case' }, 'tenant-a', AbortSignal.timeout(2000));
        await loopback.find(tool => tool.name === 'query')?.execute({ soql: 'SELECT Id FROM Case' }, 'tenant-a', AbortSignal.timeout(2000));
        expect(() => salesforceTools(salesforceOauth, { tenants: { 'tenant-a': { instanceUrl: 'https://evil.example', objects: ['Case'], caseStatuses: ['New'] } } })).toThrow('CONFIG_INVALID');
        expect(() => salesforceTools(salesforceOauth, { tenants: { 'tenant-a': { instanceUrl: 'https://example-dev-ed.my.salesforce.com/extra', objects: ['Case'], caseStatuses: ['New'] } } })).toThrow('CONFIG_INVALID');
    } finally {
        globalThis.fetch = original;
    }
    expect(seen.some(url => url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages'))).toBe(true);
    expect(seen.some(url => url.startsWith('https://www.googleapis.com/calendar/v3/freeBusy'))).toBe(true);
    expect(seen.some(url => url.startsWith('http://127.0.0.1:9/gmail/v1/users/me/messages'))).toBe(true);
    expect(seen.some(url => url.startsWith('http://127.0.0.1:9/calendar/v3/freeBusy'))).toBe(true);
    expect(seen.some(url => url.startsWith('https://example-dev-ed.my.salesforce.com/services/data/v66.0/query'))).toBe(true);
    expect(seen.some(url => url.startsWith('http://127.0.0.1:9/services/data/v66.0/query'))).toBe(true);
});

test('check-runs honor the commit ref, filter=latest, and later pages', async () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const world = sampleWorld();
    const checks = [
        { repo: 'fixture/repo', id: 1, name: 'old', status: 'completed', conclusion: 'failure', head_sha: shaA },
        { repo: 'fixture/repo', id: 2, name: 'ci', status: 'completed', conclusion: 'failure', head_sha: shaB },
        { repo: 'fixture/repo', id: 3, name: 'ci', status: 'completed', conclusion: 'success', head_sha: shaB },
    ];
    for (let index = 0; index < 100; index++) {
        checks.push({ repo: 'fixture/repo', id: 4 + index, name: `job-${index}`, status: 'completed', conclusion: 'failure', head_sha: shaB });
    }
    world.github.checks = checks;
    expect((await admin('/admin/reset', { world })).status).toBe(200);

    const onlyA = await api(`/repos/fixture/repo/commits/${shaA}/check-runs?filter=latest`);
    const runsA = onlyA.json?.['check_runs'] as { head_sha: string; name: string }[];
    expect(onlyA.status).toBe(200);
    expect(onlyA.json?.['total_count']).toBe(1);
    expect(runsA.map(item => item.head_sha)).toEqual([shaA]);
    expect(runsA.map(item => item.name)).toEqual(['old']);

    const branch = await api('/repos/fixture/repo/commits/main/check-runs?per_page=100&page=1&filter=latest');
    const branchRuns = branch.json?.['check_runs'] as { id: number; name: string; head_sha: string; conclusion: string | null }[];
    expect(branch.status).toBe(200);
    expect(branch.json?.['total_count']).toBe(101);
    expect(branchRuns).toHaveLength(100);
    expect(branchRuns.every(item => item.head_sha === shaB)).toBe(true);
    expect(branchRuns.some(item => item.name === 'ci' && item.id === 3 && item.conclusion === 'success')).toBe(true);
    expect(branchRuns.some(item => item.name === 'ci' && item.id === 2)).toBe(false);
    expect(branchRuns.some(item => item.head_sha === shaA)).toBe(false);

    const page2 = await api(`/repos/fixture/repo/commits/${shaB}/check-runs?per_page=100&page=2&filter=latest`);
    const rest = page2.json?.['check_runs'] as { name: string; head_sha: string }[];
    expect(page2.json?.['total_count']).toBe(101);
    expect(rest).toEqual([{ id: 103, name: 'job-99', status: 'completed', conclusion: 'failure', head_sha: shaB }]);
    const page3 = await api(`/repos/fixture/repo/commits/${shaB}/check-runs?per_page=100&page=3&filter=latest`);
    expect(page3.json?.['total_count']).toBe(101);
    expect(page3.json?.['check_runs']).toEqual([]);
    const allOnB = await api(`/repos/fixture/repo/commits/${shaB}/check-runs?per_page=100&page=1&filter=all`);
    expect(allOnB.json?.['total_count']).toBe(102);

    const listed = await call(githubServer.url, 'list_failing_checks', { repo: 'fixture/repo' });
    expect(listed.isError).not.toBe(true);
    const parsed = JSON.parse(toolText(listed)) as { branch: string; truncated: boolean; checks: { name: string; head_sha: string; conclusion: string }[] };
    expect(parsed.branch).toBe('main');
    expect(parsed.truncated).toBe(false);
    expect(parsed.checks).toHaveLength(100);
    expect(parsed.checks.every(item => item.head_sha === shaB)).toBe(true);
    expect(parsed.checks.some(item => item.name === 'old' || item.name === 'ci')).toBe(false);
});

test('issue pages are slices, and create_issue lookup finds a write among 100 issues', async () => {
    const marker = `<!-- holdfast-action:${keys.github} -->`;
    const expectedBody = `Fixture body\n${marker}`;
    const world = sampleWorld();
    world.github.issues = Array.from({ length: 100 }, (_, index) => {
        const number = index + 1;
        const match = number === 7;
        return {
            repo: 'fixture/repo', number, state: 'open', updated_at: STAMP,
            title: match ? 'Fixture issue' : `Filler ${number}`,
            body: match ? expectedBody : `body-${number}`,
            user: { type: match ? 'Bot' : 'User' },
            performed_via_github_app: match ? { id: 42 } : null,
        };
    });
    expect((await admin('/admin/reset', { world })).status).toBe(200);
    const query = '/repos/fixture/repo/issues?state=all&per_page=100&sort=created&direction=desc';
    const first = await api(`${query}&page=1`);
    const second = await api(`${query}&page=2`);
    const page1 = JSON.parse(first.text) as { number: number; body: string }[];
    const page2 = JSON.parse(second.text) as { number: number; body: string }[];
    expect(page1).toHaveLength(100);
    expect(page2).toHaveLength(0);
    expect(first.text).not.toBe(second.text);
    expect((await api(`${query}&page=1`)).text).toBe(first.text);
    expect(page1.find(item => item.number === 50)?.body).toBe('body-50');
    expect(page1.find(item => item.number === 7)?.body).toBe(expectedBody);

    const sized = '/repos/fixture/repo/issues?state=all&per_page=40&sort=created&direction=desc';
    const slices = [1, 2, 3, 4].map(async page => JSON.parse((await api(`${sized}&page=${page}`)).text) as { number: number }[]);
    const [a, b, c, d] = await Promise.all(slices) as [{ number: number }[], { number: number }[], { number: number }[], { number: number }[]];
    expect([a, b, c, d].map(page => page.length)).toEqual([40, 40, 20, 0]);
    expect([...a, ...b, ...c].map(item => item.number)).toEqual(Array.from({ length: 100 }, (_, index) => 100 - index));

    const tool = githubTools({
        appId: '42', privateKey: appKeys.privateKey, apiBase: fx.url, timeoutMs: 5000,
        tenants: { 'tenant-a': { installationId: 123, repositories: ['fixture/repo'] } },
    }).find(item => item.name === 'create_issue');
    const found = await tool?.lookup?.(
        { repo: 'fixture/repo', title: 'Fixture issue', body: 'Fixture body' },
        'tenant-a', keys.github, AbortSignal.timeout(5000),
        { appId: '42', installationId: 123, apiBase: fx.url },
    );
    expect(found).toEqual({ number: 7 });
});

function longText(tag: string, bytes: number): string {
    return `${tag} paging-hit ` + 'x'.repeat(bytes);
}
function slackResult(result: unknown): { messages: { text: string; ts: string; channel: { id: string } }[]; total?: number; truncated: boolean; next_cursor?: string } {
    expect((result as { isError?: boolean }).isError).not.toBe(true);
    return JSON.parse(toolText(result));
}

test('search_messages pages long matches under the body cap and reaches every match once', async () => {
    const world = sampleWorld();
    world.slack.messages = [
        { channel: 'C123', user: 'U999', text: longText('first', 30_000), ts: '10.0' },
        { channel: 'C123', user: 'U999', text: 'unrelated', ts: '11.0' },
        { channel: 'C456', user: 'U999', text: longText('second', 30_000), ts: '12.0' },
        { channel: 'C123', user: 'U999', text: longText('third', 30_000), ts: '13.0' },
        { channel: 'C456', user: 'U999', text: 'short paging-hit', ts: '14.0' },
    ];
    expect((await admin('/admin/reset', { world })).status).toBe(200);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let round = 0; round < 10; round++) {
        const page = slackResult(await call(slackServer.url, 'search_messages', { query: 'paging-hit', ...(cursor === undefined ? {} : { cursor }) }));
        seen.push(...page.messages.map(item => item.ts));
        if (round === 0) {
            expect(page.next_cursor).toBeDefined();
            expect(page.truncated).toBe(true);
            expect(page.total).toBe(4);
        }
        if (!page.next_cursor) {
            expect(page.truncated).toBe(false);
            break;
        }
        cursor = page.next_cursor;
    }
    expect(seen).toEqual(['10.0', '12.0', '13.0', '14.0']);
});

test('search_messages filters with in: by channel id, name and mention, inside the query', async () => {
    const world = sampleWorld();
    world.slack.messages = [
        { channel: 'C123', user: 'U999', text: 'release notes one', ts: '20.0' },
        { channel: 'C456', user: 'U999', text: 'release notes two', ts: '21.0' },
        { channel: 'C456', user: 'U999', text: 'other words', ts: '22.0' },
    ];
    (world.slack as typeof world.slack & { channels: { id: string; name: string }[] }).channels = [
        { id: 'C123', name: 'general' }, { id: 'C456', name: 'eng-release' },
    ];
    expect((await admin('/admin/reset', { world })).status).toBe(200);
    const ts = async (query: string) => slackResult(await call(slackServer.url, 'search_messages', { query })).messages.map(item => item.ts);
    expect(await ts('release notes in:C456')).toEqual(['21.0']);
    expect(await ts('in:#eng-release release notes')).toEqual(['21.0']);
    expect(await ts('release notes IN:General')).toEqual(['20.0']);
    expect(await ts('release notes in:<#C123|general>')).toEqual(['20.0']);
    expect(await ts('in:C456')).toEqual(['21.0', '22.0']);
    expect(await ts('release notes in:C123 in:#eng-release')).toEqual(['20.0', '21.0']);
    expect(await ts('release notes in:#nowhere')).toEqual([]);
    expect(await ts('release notes')).toEqual(['20.0', '21.0']);
    const plain = await api('/search.messages?query=' + encodeURIComponent('log in: other'));
    expect(plain.status).toBe(200);
    expect(JSON.stringify(plain.json)).not.toContain('22.0');
});

test('fixture search.messages honours count and page like Slack', async () => {
    const world = sampleWorld();
    world.slack.messages = Array.from({ length: 5 }, (_, i) => ({ channel: 'C123', user: 'U999', text: `item ${i}`, ts: `${30 + i}.0` }));
    expect((await admin('/admin/reset', { world })).status).toBe(200);
    const page = await api('/search.messages?query=item&count=2&page=3');
    expect(page.status).toBe(200);
    const messages = page.json?.['messages'] as { matches: { ts: string }[]; total: number; paging: Record<string, number> };
    expect(messages.matches.map(item => item.ts)).toEqual(['34.0']);
    expect(messages.total).toBe(5);
    expect(messages.paging).toEqual({ count: 2, total: 5, page: 3, pages: 3 });
    const first = await api('/search.messages?query=item');
    expect((first.json?.['messages'] as { paging: Record<string, number> }).paging).toEqual({ count: 20, total: 5, page: 1, pages: 1 });
});

test('search_messages and query descriptions state the query syntax, paging and batch form', async () => {
    const listed = async (url: string) => {
        const c = await client(url);
        try {
            return (await c.listTools()).tools;
        } finally {
            await c.close();
        }
    };
    const search = (await listed(slackServer.url)).find(tool => tool.name === 'search_messages');
    expect(search?.description).toContain('in:');
    expect(search?.description).toContain('next_cursor');
    expect(search?.description).toContain('no channel argument');
    const query = (await listed(salesforceServer.url)).find(tool => tool.name === 'query');
    expect(query?.description).toContain("WHERE Id = '<first id>' OR Id = '<second id>'");
    expect(query?.description).toContain('IN lists are not supported');
});

test('salesforce query reads several records in one call with OR', async () => {
    const world = sampleWorld();
    const other = '500000000000002AAA';
    world.salesforce.objects['Case']!.push({ Id: other, Status: 'Working', Subject: 'Second case', SystemModstamp: STAMP });
    world.salesforce.objects['Case']!.push({ Id: '500000000000003AAA', Status: 'Closed', Subject: 'Third case', SystemModstamp: STAMP });
    expect((await admin('/admin/reset', { world })).status).toBe(200);
    const result = await call(salesforceServer.url, 'query', { soql: `SELECT Id, Subject FROM Case WHERE Id = '${CASE_ID}' OR Id = '${other}'` });
    expect(result.isError).not.toBe(true);
    const text = toolText(result);
    expect(text).toContain(CASE_ID);
    expect(text).toContain(other);
    expect(text).not.toContain('500000000000003AAA');
});
