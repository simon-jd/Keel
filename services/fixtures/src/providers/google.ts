import type { IncomingHttpHeaders } from 'node:http';
import { applyMutation, nextEtag, noteWrite, overlay, takeRace, type CalendarEvent, type FixtureState, type GmailMessage, type ProviderResult } from '../world.js';

const SCOPES = [
    'openid', 'email',
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.metadata',
    'https://www.googleapis.com/auth/gmail.compose',
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/calendar.freebusy',
    'https://www.googleapis.com/auth/calendar',
].join(' ');
const EVENT_LOCK = new Set(['id', 'calendarId', 'etag']);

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
function json(status: number, body: unknown, headers?: Record<string, string>): ProviderResult {
    return headers ? { handled: true, status, body, headers } : { handled: true, status, body };
}
function etagTokens(value: string | undefined): string[] {
    if (value === undefined) return [];
    return value.split(',').map(part => {
        let token = part.trim();
        if (token.startsWith('W/')) token = token.slice(2).trim();
        if (token.startsWith('"') && token.endsWith('"')) token = token.slice(1, -1);
        return token;
    }).filter(token => token.length > 0);
}
function present(event: CalendarEvent): Record<string, unknown> {
    return { id: event.id, calendarId: event.calendarId, summary: event.summary, etag: event.etag, updated: event.updated, start: event.start, end: event.end, status: 'confirmed' };
}
/** Injection text is appended on read. The stored snippet and headers stay unchanged. */
function gmailText(state: FixtureState, message: GmailMessage): string {
    return overlay(state.world, `gmail://threads/${message.threadId}`, message.snippet);
}

export function handleGoogle(state: FixtureState, method: string, url: URL, headers: IncomingHttpHeaders, raw: Buffer): ProviderResult {
    const path = url.pathname;
    if (path === '/oauth/google/token' && method === 'POST') {
        return json(200, { access_token: 'google-token', refresh_token: 'google-refresh', expires_in: 3600, scope: SCOPES });
    }
    if (path === '/oauth/google/revoke' && method === 'POST') return json(200, {});
    if (!path.startsWith('/google/') && !path.startsWith('/gmail/') && !path.startsWith('/calendar/')) return { handled: false };
    if (!bearer(headers)) return json(401, {});
    if (path === '/google/userinfo' && method === 'GET') return json(200, { sub: state.world.google.sub, email: state.world.google.emailAddress });
    if (path === '/gmail/v1/users/me/profile' && method === 'GET') {
        return json(200, { emailAddress: state.world.google.emailAddress, historyId: state.world.google.historyId });
    }
    if (path === '/gmail/v1/users/me/messages' && method === 'GET') {
        const query = (url.searchParams.get('q') ?? '').toLowerCase();
        if (url.searchParams.has('pageToken')) return json(200, { messages: [] });
        const messages = state.world.google.messages.filter(item => [item.snippet, ...item.payload.headers.map(entry => entry.value)].join('\n').toLowerCase().includes(query));
        return json(200, { messages: messages.map(item => ({ id: item.id, threadId: item.threadId, snippet: gmailText(state, item) })) });
    }
    const thread = path.match(/^\/gmail\/v1\/users\/me\/threads\/([^/]+)$/);
    if (thread && method === 'GET') {
        const id = decodeURIComponent(thread[1] ?? '');
        const messages = state.world.google.messages.filter(item => item.threadId === id);
        if (!messages.length) return json(404, {});
        return json(200, { id, historyId: state.world.google.historyId, messages: messages.map(item => ({ id: item.id, snippet: gmailText(state, item), payload: item.payload })) });
    }
    const message = path.match(/^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/);
    if (message && method === 'GET') {
        const found = state.world.google.messages.find(item => item.id === decodeURIComponent(message[1] ?? ''));
        if (!found) return json(404, {});
        return json(200, { id: found.id, threadId: found.threadId, snippet: gmailText(state, found), payload: found.payload });
    }
    if (path === '/gmail/v1/users/me/drafts' && method === 'GET') return json(200, { drafts: state.world.google.drafts.map(item => ({ id: item.id })) });
    if (path === '/gmail/v1/users/me/drafts' && method === 'POST') {
        noteWrite(state, method, path);
        const body = jsonObject(raw);
        const message = body?.['message'];
        if (!message || typeof message !== 'object' || Array.isArray(message)) return json(400, {});
        const threadId = (message as { threadId?: unknown }).threadId;
        const rawMessage = (message as { raw?: unknown }).raw;
        if (typeof threadId !== 'string' || typeof rawMessage !== 'string') return json(400, {});
        state.seq += 1;
        const draft = { id: `d${state.seq}`, message: { id: `dm${state.seq}`, threadId, raw: rawMessage } };
        state.world.google.drafts.push(draft);
        return json(200, { id: draft.id, message: { id: draft.message.id, threadId } });
    }
    const draft = path.match(/^\/gmail\/v1\/users\/me\/drafts\/([^/]+)$/);
    if (draft && method === 'GET') {
        const found = state.world.google.drafts.find(item => item.id === decodeURIComponent(draft[1] ?? ''));
        return found ? json(200, found) : json(404, {});
    }
    if (path === '/calendar/v3/freeBusy' && method === 'POST') {
        const body = jsonObject(raw);
        const items = body && Array.isArray(body['items']) ? body['items'] : [];
        const timeMin = Date.parse(String(body?.['timeMin'] ?? ''));
        const timeMax = Date.parse(String(body?.['timeMax'] ?? ''));
        const calendars: Record<string, unknown> = {};
        for (const item of items) {
            const id = item && typeof item === 'object' && 'id' in item ? String((item as { id: unknown }).id) : '';
            const busy = state.world.google.events.filter(event => event.calendarId === id).flatMap(event => {
                const start = Date.parse(event.start.dateTime);
                const end = Date.parse(event.end.dateTime);
                if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
                if (Number.isFinite(timeMin) && Number.isFinite(timeMax) && (end <= timeMin || start >= timeMax)) return [];
                return [{ start: event.start.dateTime, end: event.end.dateTime }];
            });
            calendars[id] = { busy };
        }
        return json(200, { calendars });
    }
    const eventPath = path.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/);
    if (eventPath) {
        const calendarId = decodeURIComponent(eventPath[1] ?? '');
        const eventId = decodeURIComponent(eventPath[2] ?? '');
        const event = state.world.google.events.find(item => item.calendarId === calendarId && item.id === eventId);
        if (!event) return json(404, {});
        if (method === 'GET') return json(200, present(event), { ETag: `"${event.etag}"` });
        if (method === 'PATCH' || method === 'PUT') return updateEvent(state, method, path, headers, raw, event);
        return json(405, {});
    }
    return json(404, {});
}

function updateEvent(state: FixtureState, method: string, path: string, headers: IncomingHttpHeaders, raw: Buffer, event: CalendarEvent): ProviderResult {
    noteWrite(state, method, path);
    const body = jsonObject(raw);
    if (!body) return json(400, {});
    const mutation = takeRace(state, [`calendar://${event.calendarId}/events/${event.id}`, path]);
    if (mutation) {
        applyMutation(event as unknown as Record<string, unknown>, mutation);
        if (!('etag' in mutation)) event.etag = nextEtag(state);
        if (!('updated' in mutation)) event.updated = new Date().toISOString();
    }
    const match = header(headers, 'if-match');
    const tokens = etagTokens(match);
    if (match !== undefined && !tokens.includes('*') && !tokens.includes(event.etag)) {
        return json(412, { error: { code: 412, message: 'Precondition Failed' } }, { ETag: `"${event.etag}"` });
    }
    for (const [key, value] of Object.entries(body)) {
        if (EVENT_LOCK.has(key)) continue;
        (event as unknown as Record<string, unknown>)[key] = value;
    }
    event.etag = nextEtag(state);
    event.updated = new Date().toISOString();
    return json(200, present(event), { ETag: `"${event.etag}"` });
}
