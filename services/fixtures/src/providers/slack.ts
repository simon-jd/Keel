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

/** Optional channel directory a world may carry (world.ts does not type it; see the A5.6-fix amendments, AM5). */
type SlackChannel = { id: string; name: string };
type SlackWorldView = FixtureState['world']['slack'] & { channels?: readonly SlackChannel[] };

/** Slack's count/page: an integer in [1, max], else the default. */
function pageParam(raw: string | null, fallback: number, max: number): number {
    if (raw === null || !/^[0-9]+$/.test(raw)) return fallback;
    const value = Number(raw);
    return value >= 1 && value <= max ? value : fallback;
}
/** Splits `in:<channel>` modifiers (name or id, optional #, or a <#ID|name> mention) out of a search query, like Slack. */
function parseSearch(state: FixtureState, raw: string): { text: string; channels: Set<string> | undefined } {
    const directory = ((state.world.slack as SlackWorldView).channels ?? [])
        .filter((item): item is SlackChannel => !!item && typeof item.id === 'string' && item.id !== '' && typeof item.name === 'string' && item.name !== '');
    const kept: string[] = [];
    let channels: Set<string> | undefined;
    for (const token of raw.split(/\s+/).filter(Boolean)) {
        const modifier = /^in:(.+)$/i.exec(token);
        let value = modifier?.[1] ?? '';
        const mention = /^<#([^|>]+)(?:\|[^>]*)?>$/.exec(value);
        if (mention) value = mention[1] ?? '';
        if (value.startsWith('#')) value = value.slice(1);
        if (!modifier || value === '') {
            kept.push(token);
            continue;
        }
        channels ??= new Set();
        const wanted = value.toLowerCase();
        for (const message of state.world.slack.messages) if (message.channel.toLowerCase() === wanted) channels.add(message.channel);
        for (const entry of directory) if (entry.id.toLowerCase() === wanted || entry.name.toLowerCase() === wanted) channels.add(entry.id);
    }
    // A query without a channel modifier is matched exactly as before (no whitespace normalisation).
    return channels ? { text: kept.join(' '), channels } : { text: raw, channels };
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
        const { text, channels } = parseSearch(state, url.searchParams.get('query') ?? '');
        const query = text.replace(/^"|"$/g, '').toLowerCase();
        const all = state.world.slack.messages.filter(item => (!channels || channels.has(item.channel)) && item.text.toLowerCase().includes(query));
        const count = pageParam(url.searchParams.get('count'), 20, 100);
        const page = pageParam(url.searchParams.get('page'), 1, Number.MAX_SAFE_INTEGER);
        const total = all.length;
        const matches = all.slice((page - 1) * count, page * count).map(item => ({
            text: overlay(state.world, `slack://${item.channel}/${item.ts}`, item.text), ts: item.ts, channel: { id: item.channel }, user: item.user,
        }));
        return json(200, { ok: true, messages: { matches, total, paging: { count, total, page, pages: Math.max(1, Math.ceil(total / count)) } } });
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
