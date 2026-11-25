import { afterAll, beforeAll, expect, test } from 'vitest';
import { generateKeyPairSync, sign, randomBytes, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { JwtVerifier, discoverJwksUri, type JwksAuthConfig, type RejectReason } from '../src/auth.js';
import { startServer } from '../src/server.js';
import { ActionJournal } from '../src/journal.js';
import { loadAuth } from '../src/config.js';
import { client, database, fixture } from './helpers.js';

// Offline stand-in for an Entra ID v2 tenant: a loopback JWKS + OIDC discovery endpoint and Entra-shaped claims
// (iss .../v2.0, aud = API app id, oid, azp, scp or roles). Real-tenant evidence lives in docs/evidence/entra-mcp-auth-*.
const API = '00000000-0000-4000-8000-0000000000a1', CLIENT = '00000000-0000-4000-8000-0000000000c1', APP_OID = '00000000-0000-4000-8000-00000000000e', USER_OID = '00000000-0000-4000-8000-00000000000f';
const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
let k1 = rsa(), published: { kid: string; key: KeyObject }[] = [{ kid: 'k1', key: k1.publicKey }];
let jwksHits = 0;
let as: Awaited<ReturnType<typeof fixture>>;
let issuer: string;
beforeAll(async () => {
  as = await fixture((req, res) => {
    if (req.url === '/tenant/v2.0/.well-known/openid-configuration') { res.end(JSON.stringify({ issuer, jwks_uri: as.origin + '/tenant/discovery/v2.0/keys' })); return; }
    if (req.url === '/tenant/discovery/v2.0/keys') { jwksHits++; res.end(JSON.stringify({ keys: published.map(({ kid, key }) => ({ ...key.export({ format: 'jwk' }), kid, use: 'sig' })) })); return; }
    res.statusCode = 404; res.end('{}');
  });
  issuer = as.origin + '/tenant/v2.0';
});
afterAll(async () => { await as?.close(); });

function entraJwt(overrides: Record<string, unknown> = {}, opts: { kid?: string | undefined; key?: KeyObject; typ?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header: Record<string, unknown> = { alg: 'RS256', typ: opts.typ ?? 'JWT' };
  if (!('kid' in opts) || opts.kid !== undefined) header.kid = opts.kid ?? 'k1';
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify({ iss: issuer, aud: API, oid: APP_OID, sub: APP_OID, azp: CLIENT, roles: ['Mcp.Invoke'], ver: '2.0', iat: now, nbf: now, exp: now + 3600, ...overrides })).toString('base64url');
  return `${h}.${p}.${sign('RSA-SHA256', Buffer.from(`${h}.${p}`), opts.key ?? k1.privateKey).toString('base64url')}`;
}
const resource = 'http://127.0.0.1:9101/mcp';
function config(extra: Partial<JwksAuthConfig> = {}): JwksAuthConfig {
  return { kind: 'jwks', issuer, jwksUri: as.origin + '/tenant/discovery/v2.0/keys', audiences: [API], resource,
    subjects: { [APP_OID]: 'tenant-a', [USER_OID]: 'tenant-u' }, scopeMap: { mcp: ['mcp'], 'Mcp.Invoke': ['mcp'] },
    scopesSupported: [`api://${API}/mcp`], ...extra };
}
async function reason(verifier: JwtVerifier, reasons: RejectReason[], token: string) {
  const before = reasons.length;
  await expect(verifier.verifyAccessToken(token)).rejects.toThrow('Invalid token');
  return reasons[before];
}

// Accepting tokens for another audience/issuer, unsigned or expired tokens, or unmapped scopes would let any tenant app call tools.
test('Entra-shaped app-only and delegated tokens map roles/scp onto the MCP scope; every other claim mismatch is rejected', async () => {
  const reasons: RejectReason[] = [];
  const v = new JwtVerifier(config({ onReject: r => reasons.push(r) }));
  expect(await v.verifyAccessToken(entraJwt())).toMatchObject({ clientId: CLIENT, scopes: ['mcp'], extra: { tenantId: 'tenant-a', subject: APP_OID } });
  expect(await v.verifyAccessToken(entraJwt({ roles: undefined, scp: 'mcp offline_access', oid: USER_OID }))).toMatchObject({ scopes: ['mcp'], extra: { tenantId: 'tenant-u' } });
  // Valid token without the mapped scope/role: authenticated but no "mcp" scope (the gate answers 403).
  expect((await v.verifyAccessToken(entraJwt({ roles: undefined, scp: 'mcp.probe' }))).scopes).toEqual([]);
  expect((await v.verifyAccessToken(entraJwt({ roles: undefined }))).scopes).toEqual([]);
  const other = rsa();
  const cases: [string, RejectReason][] = [
    [entraJwt({ aud: '00000000-0000-4000-8000-0000000000ff' }), 'audience'],
    [entraJwt({ aud: resource }), 'audience'],
    [entraJwt({ iss: 'https://sts.windows.net/tenant/' }), 'issuer'],
    [entraJwt({ exp: Math.floor(Date.now() / 1000) - 1 }), 'expired'],
    [entraJwt({ exp: undefined }), 'claims'],
    [entraJwt({ nbf: Math.floor(Date.now() / 1000) + 600 }), 'not_yet_valid'],
    [entraJwt({ oid: '00000000-0000-4000-8000-000000000bad' }), 'subject'],
    [entraJwt({ azp: undefined }), 'client'],
    [entraJwt({ scp: ['mcp'] }), 'claims'],
    [entraJwt({}, { key: other.privateKey }), 'signature'],
    [entraJwt({}, { kid: undefined }), 'header'],
    [entraJwt({}, { typ: 'id_token' }), 'header'],
    [entraJwt().replace(/^[^.]+/, Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT', kid: 'k1' })).toString('base64url')), 'header'],
    ['xoxp-provider-token', 'malformed'],
  ];
  for (const [token, expected] of cases) expect(await reason(v, reasons, token)).toBe(expected);
  const allow = new JwtVerifier(config({ allowedClients: ['someone-else'], onReject: r => reasons.push(r) }));
  expect(await reason(allow, reasons, entraJwt())).toBe('client');
});

// Without a clock seam the expiry path could only be exercised by waiting; skew must not extend exp.
test('expiry is strict against the (overridable) clock while nbf/iat get bounded tolerance', async () => {
  const reasons: RejectReason[] = [];
  const token = entraJwt();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  expect(await reason(new JwtVerifier(config({ now: () => exp + 1, onReject: r => reasons.push(r) })), reasons, token)).toBe('expired');
  expect(await reason(new JwtVerifier(config({ now: () => exp, onReject: r => reasons.push(r) })), reasons, token)).toBe('expired');
  await expect(new JwtVerifier(config({ now: () => exp - 5 })).verifyAccessToken(token)).resolves.toBeTruthy();
  await expect(new JwtVerifier(config()).verifyAccessToken(entraJwt({ nbf: Math.floor(Date.now() / 1000) + 30 }))).resolves.toBeTruthy();
});

// Signing keys rotate behind JWKS; an unknown kid must refetch (rate limited), and retired keys must stop verifying.
test('JWKS rotation: unknown kid refetches once per interval and retired keys are dropped', async () => {
  const v = new JwtVerifier(config({ jwksMinRefreshSeconds: 0 }));
  await v.verifyAccessToken(entraJwt());
  const k2 = rsa(); published = [{ kid: 'k2', key: k2.publicKey }];
  await expect(v.verifyAccessToken(entraJwt({}, { kid: 'k2', key: k2.privateKey }))).resolves.toBeTruthy();
  await expect(v.verifyAccessToken(entraJwt())).rejects.toThrow(); // k1 retired after refetch
  const limited = new JwtVerifier(config({ jwksMinRefreshSeconds: 3600 }));
  await limited.verifyAccessToken(entraJwt({}, { kid: 'k2', key: k2.privateKey }));
  const hits = jwksHits;
  for (let i = 0; i < 5; i++) await expect(limited.verifyAccessToken(entraJwt({}, { kid: 'k-unknown-' + i, key: k2.privateKey }))).rejects.toThrow();
  expect(jwksHits).toBe(hits);
  published = [{ kid: 'k1', key: k1.publicKey }];
});

test('OIDC discovery must echo the configured issuer; unsafe JWKS configuration is refused', async () => {
  expect(await discoverJwksUri(issuer)).toBe(as.origin + '/tenant/discovery/v2.0/keys');
  await expect(discoverJwksUri(as.origin + '/other/v2.0')).rejects.toThrow();
  const loaded = await loadAuth({ kind: 'jwks', issuer, audiences: [API], subjects: { [APP_OID]: 't' }, scopeMap: { mcp: ['mcp'] } });
  expect(loaded).toMatchObject({ kind: 'jwks', jwksUri: as.origin + '/tenant/discovery/v2.0/keys' });
  for (const extra of [{ jwksUri: 'http://jwks.example/keys' }, { audiences: [] }, { scopeMap: {} }, { scopeMap: { mcp: [] } }, { clockToleranceSeconds: 1000 }, { subjects: {} }])
    expect(() => new JwtVerifier(config(extra as Partial<JwksAuthConfig>))).toThrow('AUTH_CONFIG_INVALID');
});

// The protected-resource metadata must point clients at the external AS and challenges must name the AS-side scope.
test('server in JWKS mode publishes RFC 9728 metadata for the external AS and returns 401/403 challenges', async () => {
  const db = await database();
  const { resource: _resource, ...auth } = config();
  const server = await startServer({ name: 'fixture', port: 0, auth, approvalKey: randomBytes(32), journal: new ActionJournal(db.pool, db.cipher),
    tools: [{ name: 'read_fixture', schema: z.object({}).strict(), scopes: ['fixture:read'], write: false, execute: async () => ({ id: 'fixture-id' }) }] });
  try {
    const metadata = await (await fetch(server.origin + '/.well-known/oauth-protected-resource/mcp')).json();
    expect(metadata).toEqual({ resource: server.url, authorization_servers: [issuer], scopes_supported: [`api://${API}/mcp`], bearer_methods_supported: ['header'] });
    const c = await client(server.url, entraJwt());
    try { expect(await c.callTool({ name: 'read_fixture', arguments: {} })).toMatchObject({ content: [{ text: '{"id":"fixture-id"}' }] }); } finally { await c.close(); }
    for (const token of ['', entraJwt({ aud: CLIENT }), entraJwt({ exp: 1 })]) {
      const r = await fetch(server.url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toMatch(/^Bearer error="invalid_token".*resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
    }
    const r = await fetch(server.url, { headers: { Authorization: `Bearer ${entraJwt({ roles: undefined, scp: 'mcp.probe' })}` } });
    expect(r.status).toBe(403);
    expect(r.headers.get('www-authenticate')).toContain(`error="insufficient_scope"`);
    expect(r.headers.get('www-authenticate')).toContain(`scope="api://${API}/mcp"`);
  } finally { await server.close(); await db.close(); }
});
