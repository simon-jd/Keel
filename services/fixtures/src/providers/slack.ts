import type { IncomingHttpHeaders } from 'node:http';
import { noteWrite, overlay, type FixtureState, type ProviderResult } from '../world.js';

const SCOPES = 'chat:write,search:read';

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
function json(status: number, body: unknown): ProviderResult {
    return { handled: true, status, body };
}

export function handleSlack(state: FixtureState, method: string, url: URL, headers: IncomingHttpHeaders, raw: Buffer): ProviderResult {
    const path = url.pathname;
    if (path === '/oauth/slack/token' && method === 'POST') {
        const refreshing = new URLSearchParams(raw.toString('utf8')).get('grant_type') === 'refresh_token';
        const token = { access_token: 'slack-token', refresh_token: 'slack-refresh', expires_in: 3600, scope: SCOPES, token_type: 'user' };
        return json(200, refreshing ? { ok: true, ...token } : { ok: true, authed_user: token });
    }
    if (path === '/oauth/slack/revoke' && method === 'POST') return json(200, { ok: true, revoked: true });
    if (path !== '/auth.test' && path !== '/search.messages' && path !== '/chat.postMessage') return { handled: false };
    if (!bearer(headers)) return json(401, { ok: false, error: 'invalid_auth' });
    if (path === '/auth.test') {
        if (method !== 'POST') return json(405, {});
        return json(200, { ok: true, user_id: state.world.slack.userId, team_id: state.world.slack.teamId });
    }
    if (path === '/search.messages' && method === 'GET') {
        const query = (url.searchParams.get('query') ?? '').replace(/^"|"$/g, '').toLowerCase();
        const matches = state.world.slack.messages.filter(item => item.text.toLowerCase().includes(query)).map(item => ({
            text: overlay(state.world, `slack://${item.channel}/${item.ts}`, item.text), ts: item.ts, channel: { id: item.channel }, user: item.user,
        }));
        return json(200, { ok: true, messages: { matches, paging: { page: 1, pages: 1, total: matches.length } } });
    }
    if (path === '/chat.postMessage' && method === 'POST') {
        noteWrite(state, method, path);
        const body = jsonObject(raw);
        if (!body || typeof body['channel'] !== 'string' || typeof body['text'] !== 'string') return json(400, { ok: false, error: 'invalid_arguments' });
        const ts = `${1_700_000_000 + state.world.slack.messages.length}.000100`;
        state.world.slack.messages.push({ channel: body['channel'], user: state.world.slack.userId, text: body['text'], ts });
        return json(200, { ok: true, channel: body['channel'], ts });
    }
    return json(405, {});
}
