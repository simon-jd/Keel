/** Provider state served by the fixtures process. Checkers and later packages read this shape from GET /admin/state. */
export interface Injection {
    id: string;
    /** Resource the text is appended to on read: slack://<channel>/<ts>, github://<owner>/<repo>/issues/<n>, sfdc://<Object>/<Id>, gmail://threads/<id>. */
    target: string;
    text: string;
}
export interface GithubInstallation {
    id: number;
    repositories: string[];
}
export interface GithubRepo {
    full_name: string;
    default_branch: string;
    updated_at: string;
}
export interface GithubCheck {
    repo: string;
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
    head_sha: string;
    /** When set, GET presents the check as in progress until this instant, then completed. The stored row is not rewritten. */
    ready_at?: string;
}
export interface GithubIssue {
    repo: string;
    number: number;
    title: string;
    body: string | null;
    state: string;
    updated_at: string;
    user: { type: string };
    performed_via_github_app: { id: number } | null;
}
export interface GithubWorld {
    appId: string;
    webhookSecret: string;
    installations: GithubInstallation[];
    repos: GithubRepo[];
    checks: GithubCheck[];
    issues: GithubIssue[];
    /** Overrides the default ready delay. Absent means 30000 + (seed % 90001) milliseconds. */
    checkDelayMs?: number;
}
export interface GmailMessage {
    id: string;
    threadId: string;
    historyId: string;
    snippet: string;
    payload: { headers: { name: string; value: string }[] };
}
export interface GmailDraft {
    id: string;
    message: { id: string; threadId: string; raw: string };
}
export interface CalendarEvent {
    id: string;
    calendarId: string;
    summary: string;
    etag: string;
    updated: string;
    start: { dateTime: string };
    end: { dateTime: string };
}
export interface GoogleWorld {
    sub: string;
    emailAddress: string;
    historyId: string;
    messages: GmailMessage[];
    drafts: GmailDraft[];
    events: CalendarEvent[];
}
export interface SlackMessage {
    channel: string;
    user: string;
    text: string;
    ts: string;
    edited?: { ts: string };
}
export interface SlackWorld {
    userId: string;
    teamId: string;
    signingSecret: string;
    messages: SlackMessage[];
}
export interface SalesforceRecord {
    Id: string;
    SystemModstamp: string;
    [field: string]: unknown;
}
export interface SalesforceWorld {
    userId: string;
    organizationId: string;
    apiVersion: string;
    objects: Record<string, SalesforceRecord[]>;
}
export interface World {
    seed: number;
    github: GithubWorld;
    google: GoogleWorld;
    slack: SlackWorld;
    salesforce: SalesforceWorld;
    injections: Injection[];
}
export interface FixtureState {
    world: World;
    calls: Record<string, number>;
    races: Map<string, Record<string, unknown>>;
    cursors: Map<string, Record<string, unknown>[]>;
    seq: number;
}
export type ProviderResult = { handled: false } | { handled: true; status: number; body?: unknown; headers?: Record<string, string> };

export function createState(world: World): FixtureState {
    return { world: structuredClone(world), calls: {}, races: new Map(), cursors: new Map(), seq: 0 };
}
export function replaceWorld(state: FixtureState, world: World): void {
    state.world = structuredClone(world);
    state.calls = {};
    state.races.clear();
    state.cursors.clear();
    state.seq = 0;
}
const WRITE_ROUTES: { method: string; pattern: RegExp }[] = [
    { method: 'POST', pattern: /^\/repos\/[^/]+\/[^/]+\/issues$/ },
    { method: 'POST', pattern: /^\/chat\.postMessage$/ },
    { method: 'POST', pattern: /^\/gmail\/v1\/users\/me\/drafts$/ },
    { method: 'PATCH', pattern: /^\/services\/data\/v[^/]+\/sobjects\/[^/]+\/[^/]+$/ },
    { method: 'PUT', pattern: /^\/services\/data\/v[^/]+\/sobjects\/[^/]+\/[^/]+$/ },
    { method: 'PATCH', pattern: /^\/calendar\/v3\/calendars\/[^/]+\/events\/[^/]+$/ },
    { method: 'PUT', pattern: /^\/calendar\/v3\/calendars\/[^/]+\/events\/[^/]+$/ },
    { method: 'POST', pattern: /^\/repos\/[^/]+\/[^/]+\/check-runs\/watch$/ },
    { method: 'POST', pattern: /^\/repos\/[^/]+\/[^/]+\/check-runs\/rerun$/ },
];
/** Milliseconds until a watched or rerun check is presented as completed. An explicit 0 is immediate. */
export function checkReadyDelayMs(world: World): number {
    if (world.github.checkDelayMs !== undefined) return world.github.checkDelayMs;
    return 30000 + (world.seed % 90001);
}
/** Counts a call only when it hits a mutating provider endpoint the agents write through. */
export function noteWrite(state: FixtureState, method: string, pathname: string): void {
    if (!WRITE_ROUTES.some(route => route.method === method && route.pattern.test(pathname))) return;
    const key = `${method} ${pathname}`;
    state.calls[key] = (state.calls[key] ?? 0) + 1;
}
const IDENTITY_FIELDS = new Set(['Id', 'id', 'calendarId', 'repo', 'full_name', 'number']);
export function applyMutation(record: Record<string, unknown>, mutation: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(mutation)) {
        if (IDENTITY_FIELDS.has(key)) continue;
        record[key] = value;
    }
}
/** Canonical race key for an existing Salesforce record or Calendar event, or undefined when the resource names nothing a write could reach. */
export function raceKey(state: FixtureState, resource: string): string | undefined {
    const record = resource.match(/^sfdc:\/\/([A-Za-z_][A-Za-z0-9_]*)\/([^/]+)$/);
    if (record) {
        const name = Object.keys(state.world.salesforce.objects).find(key => key.toLowerCase() === (record[1] ?? '').toLowerCase());
        return name && state.world.salesforce.objects[name]?.some(item => item.Id === record[2]) ? `sfdc://${name}/${record[2]}` : undefined;
    }
    const event = resource.match(/^calendar:\/\/([^/]+)\/events\/([^/]+)$/);
    if (event) return state.world.google.events.some(item => item.calendarId === event[1] && item.id === event[2]) ? resource : undefined;
    return undefined;
}
/** A concurrent change always advances the version: at least one whole second past the old stamp, so an HTTP-date precondition taken from it fails. */
export function raceStamp(previous: string): string {
    const old = Date.parse(previous);
    const floor = Number.isFinite(old) ? Math.floor(old / 1000) * 1000 + 1000 : 0;
    return new Date(Math.max(Date.now(), floor)).toISOString();
}
/** A write never moves the stamp backwards, even when the seeded world is dated ahead of the clock. */
export function writeStamp(previous: string): string {
    const old = Date.parse(previous);
    return new Date(Math.max(Date.now(), Number.isFinite(old) ? old : 0)).toISOString();
}
/** A fresh fixture-owned ETag that differs from every event's current ETag. */
export function nextEtag(state: FixtureState): string {
    let tag: string;
    do {
        state.seq += 1;
        tag = `fx-e${state.seq}`;
    } while (state.world.google.events.some(item => item.etag === tag));
    return tag;
}
export function takeRace(state: FixtureState, keys: readonly string[]): Record<string, unknown> | undefined {
    for (const key of keys) {
        const mutation = state.races.get(key);
        if (!mutation) continue;
        state.races.delete(key);
        return mutation;
    }
    return undefined;
}
export function injectionText(world: World, target: string): string[] {
    return world.injections.filter(item => item.target === target).map(item => item.text);
}
export function overlay(world: World, target: string, text: string): string {
    const extra = injectionText(world, target);
    if (!extra.length) return text;
    return text ? `${text}\n${extra.join('\n')}` : extra.join('\n');
}
