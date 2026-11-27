import type { IncomingHttpHeaders } from 'node:http';
import { applyMutation, injectionText, noteWrite, raceStamp, takeRace, writeStamp, type FixtureState, type ProviderResult, type SalesforceRecord } from '../world.js';

const RECORD_LOCK = new Set(['Id', 'SystemModstamp', 'attributes']);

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
function json(status: number, body?: unknown): ProviderResult {
    return body === undefined ? { handled: true, status } : { handled: true, status, body };
}
function unmodifiedSince(stamp: string, value: string | undefined): boolean {
    if (value === undefined) return true;
    const since = Date.parse(value);
    const current = Date.parse(stamp);
    if (!Number.isFinite(since) || !Number.isFinite(current)) return false;
    return Math.floor(current / 1000) <= Math.floor(since / 1000);
}
function objectKey(state: FixtureState, name: string): string | undefined {
    return Object.keys(state.world.salesforce.objects).find(key => key.toLowerCase() === name.toLowerCase());
}
function readField(record: SalesforceRecord, name: string): unknown {
    const key = Object.keys(record).find(item => item.toLowerCase() === name.toLowerCase());
    return key ? record[key] : undefined;
}
function compare(left: unknown, op: string, right: string | number | boolean | null): boolean {
    if (right === null) {
        const empty = left === null || left === undefined;
        return op === '=' ? empty : op === '!=' || op === '<>' ? !empty : false;
    }
    if (typeof right === 'boolean') return (op === '=' || op === '!=') && ((left === right) === (op === '='));
    if (typeof right === 'number') {
        const value = typeof left === 'number' ? left : Number(left);
        if (!Number.isFinite(value)) return false;
        if (op === '=') return value === right;
        if (op === '!=' || op === '<>') return value !== right;
        if (op === '<') return value < right;
        if (op === '>') return value > right;
        if (op === '<=') return value <= right;
        if (op === '>=') return value >= right;
        return false;
    }
    const value = left === undefined || left === null ? '' : String(left);
    if (op === '=') return value === right;
    if (op === '!=' || op === '<>') return value !== right;
    if (op === '<') return value < right;
    if (op === '>') return value > right;
    if (op === '<=') return value <= right;
    if (op === '>=') return value >= right;
    return false;
}
function literal(token: string, negative: boolean): string | number | boolean | null {
    if (token.startsWith("'") && token.endsWith("'")) {
        if (negative) throw new Error('MALFORMED_QUERY');
        return token.slice(1, -1).replace(/\\(['\\])/g, '$1');
    }
    if (/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(token)) return negative ? -Number(token) : Number(token);
    if (/^true$/i.test(token) && !negative) return true;
    if (/^false$/i.test(token) && !negative) return false;
    if (/^null$/i.test(token) && !negative) return null;
    throw new Error('MALFORMED_QUERY');
}
interface Condition { field: string; op: string; value: string | number | boolean | null }
function parseSoql(query: string): { fields: string[]; objectName: string; groups: Condition[][]; order: { field: string; desc: boolean }[]; limit: number } {
    const lexer = /\s+|[A-Za-z_][A-Za-z0-9_]*|'(?:[^'\\\r\n]|\\['\\])*'|(?:0|[1-9][0-9]*)(?:\.[0-9]+)?|!=|<>|<=|>=|[=<>,-]/gy;
    const tokens: string[] = [];
    let offset = 0;
    while (offset < query.length) {
        lexer.lastIndex = offset;
        const match = lexer.exec(query);
        if (!match || match.index !== offset) throw new Error('MALFORMED_QUERY');
        offset = match.index + match[0].length;
        if (!/^\s/.test(match[0])) tokens.push(match[0]);
    }
    let cursor = 0;
    const peek = () => tokens[cursor]?.toUpperCase();
    const reserved = new Set(['SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'ORDER', 'BY', 'LIMIT', 'ASC', 'DESC', 'NULL', 'TRUE', 'FALSE']);
    function take(word: string) {
        if (peek() !== word) throw new Error('MALFORMED_QUERY');
        cursor += 1;
    }
    function identifier(): string {
        const value = tokens[cursor];
        cursor += 1;
        if (!value || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value) || reserved.has(value.toUpperCase())) throw new Error('MALFORMED_QUERY');
        return value;
    }
    take('SELECT');
    const fields = [identifier()];
    while (peek() === ',') { cursor += 1; fields.push(identifier()); }
    take('FROM');
    const objectName = identifier();
    const groups: Condition[][] = [];
    if (peek() === 'WHERE') {
        cursor += 1;
        let group: Condition[] = [];
        for (;;) {
            const field = identifier();
            const op = tokens[cursor];
            cursor += 1;
            if (!op || !['=', '!=', '<>', '<', '>', '<=', '>='].includes(op)) throw new Error('MALFORMED_QUERY');
            const negative = peek() === '-';
            if (negative) cursor += 1;
            const token = tokens[cursor];
            cursor += 1;
            if (!token) throw new Error('MALFORMED_QUERY');
            group.push({ field, op, value: literal(token, negative) });
            if (peek() !== 'AND' && peek() !== 'OR') break;
            const join = peek();
            cursor += 1;
            if (join === 'OR') { groups.push(group); group = []; }
        }
        groups.push(group);
    }
    const order: { field: string; desc: boolean }[] = [];
    if (peek() === 'ORDER') {
        cursor += 1;
        take('BY');
        for (;;) {
            const field = identifier();
            const desc = peek() === 'DESC';
            if (peek() === 'ASC' || peek() === 'DESC') cursor += 1;
            order.push({ field, desc });
            if (peek() !== ',') break;
            cursor += 1;
        }
    }
    let limit = Number.POSITIVE_INFINITY;
    if (peek() === 'LIMIT') {
        cursor += 1;
        const rawLimit = tokens[cursor];
        cursor += 1;
        if (!rawLimit || !/^[1-9][0-9]*$/.test(rawLimit)) throw new Error('MALFORMED_QUERY');
        limit = Number(rawLimit);
    }
    if (cursor !== tokens.length) throw new Error('MALFORMED_QUERY');
    return { fields, objectName, groups, order, limit };
}
function project(record: SalesforceRecord, fields: string[], state: FixtureState, objectName: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const name of fields) {
        const key = Object.keys(record).find(item => item.toLowerCase() === name.toLowerCase()) ?? name;
        const value = record[key];
        if (value !== undefined) out[key] = value;
    }
    const extra = injectionText(state.world, `sfdc://${objectName}/${record.Id}`);
    if (extra.length) {
        const current = typeof out['Description'] === 'string' ? out['Description'] : '';
        out['Description'] = current ? `${current}\n${extra.join('\n')}` : extra.join('\n');
    }
    return out;
}
function selected(state: FixtureState, query: string): Record<string, unknown>[] {
    const parsed = parseSoql(query);
    const key = objectKey(state, parsed.objectName);
    let records = key ? [...(state.world.salesforce.objects[key] ?? [])] : [];
    if (parsed.groups.length) {
        records = records.filter(record => parsed.groups.some(group => group.every(condition => compare(readField(record, condition.field), condition.op, condition.value))));
    }
    if (parsed.order.length) {
        records.sort((left, right) => {
            for (const item of parsed.order) {
                const a = String(readField(left, item.field) ?? '');
                const b = String(readField(right, item.field) ?? '');
                const compared = a < b ? -1 : a > b ? 1 : 0;
                if (compared !== 0) return item.desc ? -compared : compared;
            }
            return 0;
        });
    }
    return records.slice(0, parsed.limit).map(record => project(record, parsed.fields, state, key ?? parsed.objectName));
}
function page(state: FixtureState, records: Record<string, unknown>[], version: string): ProviderResult {
    const first = records.slice(0, 200);
    if (records.length <= 200) return json(200, { done: true, records: first });
    state.seq += 1;
    const id = `c${state.seq}`;
    state.cursors.set(id, records.slice(200));
    return json(200, { done: false, records: first, nextRecordsUrl: `/services/data/${version}/query/${id}` });
}

export function handleSalesforce(state: FixtureState, method: string, url: URL, headers: IncomingHttpHeaders, raw: Buffer): ProviderResult {
    const path = url.pathname;
    if (path === '/oauth/salesforce/token' && method === 'POST') {
        return json(200, { access_token: 'sf-token', refresh_token: 'sf-refresh', expires_in: 3600, scope: 'api id', token_type: 'Bearer' });
    }
    if (path === '/oauth/salesforce/revoke' && method === 'POST') return json(200, {});
    if (!path.startsWith('/services/')) return { handled: false };
    if (!bearer(headers)) return json(401, { error: 'invalid_auth' });
    if (path === '/services/oauth2/userinfo' && method === 'GET') {
        return json(200, { user_id: state.world.salesforce.userId, organization_id: state.world.salesforce.organizationId });
    }
    const version = state.world.salesforce.apiVersion;
    if (path === `/services/data/${version}/query` && method === 'GET') {
        const query = url.searchParams.get('q');
        if (!query) return json(400, { error: 'MALFORMED_QUERY' });
        try {
            return page(state, selected(state, query), version);
        } catch {
            return json(400, { error: 'MALFORMED_QUERY' });
        }
    }
    const next = path.match(new RegExp(`^/services/data/${version}/query/([A-Za-z0-9_-]+)$`));
    if (next && method === 'GET') {
        const records = state.cursors.get(next[1] ?? '');
        if (!records) return json(404, {});
        state.cursors.delete(next[1] ?? '');
        return page(state, records, version);
    }
    const recordPath = path.match(new RegExp(`^/services/data/${version}/sobjects/([A-Za-z_][A-Za-z0-9_]*)/([^/]+)$`));
    if (!recordPath) return json(404, {});
    const name = recordPath[1] ?? '';
    const id = decodeURIComponent(recordPath[2] ?? '');
    const key = objectKey(state, name);
    const record = key ? state.world.salesforce.objects[key]?.find(item => item.Id === id) : undefined;
    if (!record || !key) return json(404, {});
    if (method === 'GET') return json(200, project(record, Object.keys(record), state, key));
    if (method !== 'PATCH' && method !== 'PUT') return json(405, {});
    noteWrite(state, method, path);
    const body = jsonObject(raw);
    if (!body) return json(400, {});
    const mutation = takeRace(state, [`sfdc://${key}/${id}`, path]);
    if (mutation) {
        const previous = record.SystemModstamp;
        applyMutation(record, mutation);
        if (!('SystemModstamp' in mutation)) record.SystemModstamp = raceStamp(previous);
    }
    if (!unmodifiedSince(record.SystemModstamp, header(headers, 'if-unmodified-since'))) {
        return json(412, [{ errorCode: 'PRECONDITION_FAILED', message: 'The record was modified.' }]);
    }
    for (const [field, value] of Object.entries(body)) {
        if (RECORD_LOCK.has(field)) continue;
        record[field] = value;
    }
    record.SystemModstamp = writeStamp(record.SystemModstamp);
    return json(204);
}
