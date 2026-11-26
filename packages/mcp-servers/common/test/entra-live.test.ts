import { describe, expect, test } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { JwtVerifier, discoverJwksUri, type RejectReason } from '../src/auth.js';
import { loadAuth } from '../src/config.js';
import { startServer } from '../src/server.js';
import { ActionJournal } from '../src/journal.js';
import { client, database } from './helpers.js';

/*
 * Opt-in live check against a REAL Microsoft Entra ID tenant. Skipped unless HOLDFAST_ENTRA_LIVE_CONFIG is set.
 *   HOLDFAST_ENTRA_LIVE_CONFIG  private JSON {tenantId, apiAppId, clientAppId, clientSpId, issuer, jwksUri} (outside git)
 *   HOLDFAST_ENTRA_LIVE_TOKENS  directory with Entra-issued tokens (<name>.jwt, mode 0600, outside git):
 *       granted-api  client credentials for api://<api>/.default after the Mcp.Invoke grant (positive)
 *       pregrant-api client credentials before the grant: no roles, no scp            (missing role)
 *       self-aud     client credentials for the client app itself: same issuer, other aud (wrong audience)
 *       graph        client credentials for Microsoft Graph                          (foreign audience)
 *       cli-probe    Azure CLI delegated token with scp=mcp.probe only               (missing scope)
 *   HOLDFAST_ENTRA_LIVE_EXPIRED optional token name that must be genuinely expired by now (real expiry)
 *   HOLDFAST_ENTRA_LIVE_OUT     where to write the redacted results JSON
 * Tokens and ids never reach the output: tokens are reduced to a sha256 prefix, ids replaced by placeholders.
 */
const cfgPath = process.env['HOLDFAST_ENTRA_LIVE_CONFIG'];
describe.skipIf(!cfgPath)('live Entra ID authorization server', () => {
  test('real Entra tokens: positive and negative cases over the MCP HTTP surface', { timeout: 120000 }, async () => {
    const cfg = JSON.parse(readFileSync(cfgPath!, 'utf8')) as Record<string, string>;
    const dir = process.env['HOLDFAST_ENTRA_LIVE_TOKENS']!;
    const tokens = Object.fromEntries(readdirSync(dir).filter(f => f.endsWith('.jwt')).map(f => [f.slice(0, -4), readFileSync(`${dir}/${f}`, 'utf8').trim()]));
    const claimsOf = (t: string) => JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>;
    const userOid = tokens['cli-probe'] ? String(claimsOf(tokens['cli-probe']).oid) : 'none';
    // optional user-pkce.jwt: delegated token from the interactive auth code + PKCE flow (scripts/entra_pkce_login.py)
    const pkce = tokens['user-pkce'] && Number(claimsOf(tokens['user-pkce']).exp) > Math.floor(Date.now() / 1000) ? tokens['user-pkce'] : undefined;
    const pkceOid = pkce ? String(claimsOf(pkce).oid) : 'none';
    const secrets: [string, string][] = [[cfg.tenantId!, '<tenant-id>'], [cfg.apiAppId!, '<api-app-id>'], [cfg.clientAppId!, '<client-app-id>'], [cfg.clientSpId!, '<client-sp-oid>'], [cfg.apiSpId!, '<api-sp-oid>'], [userOid, '<user-oid>'], [pkceOid, '<pkce-user-oid>']];
    const redact = (s: string) => secrets.reduce((acc, [v, p]) => v ? acc.split(v).join(p) : acc, s).replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '<jwt>');
    const now = () => Math.floor(Date.now() / 1000);
    const describeToken = (t: string) => {
      const c = claimsOf(t);
      const aud = c.aud === cfg.apiAppId ? 'keel-mcp-api' : c.aud === cfg.clientAppId ? 'keel-mcp-client' : String(c.aud).includes('graph') || c.aud === '00000003-0000-0000-c000-000000000000' ? 'microsoft-graph' : 'other';
      return { sha256_12: createHash('sha256').update(t).digest('hex').slice(0, 12), ver: c.ver, aud, iss_is_configured_issuer: c.iss === cfg.issuer, scp: c.scp ?? null, roles: c.roles ?? null,
        idtyp: c.idtyp ?? null, lifetime_s: Number(c.exp) - Number(c.iat), seconds_until_exp_at_test: Number(c.exp) - now() };
    };
    const results: Record<string, unknown>[] = [];
    const record = (r: Record<string, unknown>) => { results.push(JSON.parse(redact(JSON.stringify(r)))); };

    // P1: OIDC discovery of the real issuer echoes it and yields the pinned JWKS URL.
    const discovered = await discoverJwksUri(cfg.issuer!);
    const jwks = await (await fetch(discovered)).json() as { keys: { kid: string; kty: string }[] };
    expect(discovered).toBe(cfg.jwksUri);
    record({ id: 'P1', kind: 'positive', case: 'OIDC discovery issuer echo + JWKS reachable', ok: true, jwks_uri: discovered, jwks_rsa_keys: jwks.keys.filter(k => k.kty === 'RSA').length });

    const subjects = { [cfg.clientSpId!]: 'live-app-tenant', [userOid]: 'live-user-tenant', ...(pkce ? { [pkceOid]: 'live-user-tenant' } : {}) };
    const scopeMap = { mcp: ['mcp'], 'Mcp.Invoke': ['mcp'] };
    const scopesSupported = [`api://${cfg.apiAppId}/mcp`];
    // Server config goes through the deployment loader WITHOUT jwksUri, i.e. via live OIDC discovery.
    const baseAuth = await loadAuth({ kind: 'jwks', issuer: cfg.issuer!, audiences: [cfg.apiAppId!], subjects, scopeMap, scopesSupported });
    const db = await database();
    const tool = { name: 'read_fixture', schema: z.object({}).strict(), scopes: ['fixture:read'], write: false, execute: async (_a: unknown, tenant: string) => ({ id: 'fixture-id', tenant }) };
    const reasons: RejectReason[] = [];
    const start = (extra: Record<string, unknown> = {}) => startServer({ name: 'entra-live', port: 0, approvalKey: randomBytes(32), journal: new ActionJournal(db.pool, db.cipher), tools: [tool],
      auth: { ...baseAuth, onReject: r => { reasons.push(r); }, ...extra } as typeof baseAuth });
    const server = await start();
    const skewed = tokens['granted-api'] ? await start({ now: () => Number(claimsOf(tokens['granted-api']!).exp) + 1 }) : undefined;
    try {
      const metadata = await (await fetch(server.origin + '/.well-known/oauth-protected-resource/mcp')).json() as Record<string, unknown>;
      expect(metadata.authorization_servers).toEqual([cfg.issuer]);
      record({ id: 'P2', kind: 'positive', case: 'RFC 9728 protected resource metadata points at Entra', ok: true, metadata });

      const probe = async (id: string, kind: string, label: string, token: string | undefined, expectStatus: number, target = server, note?: string) => {
        const before = reasons.length;
        const r = await fetch(target.url, { method: 'POST', headers: { ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
        const body = await r.text();
        const www = r.headers.get('www-authenticate');
        const ok = r.status === expectStatus && !!www && www.includes('resource_metadata=') && (!token || !body.includes(token));
        record({ id, kind, case: label, ...(note ? { note } : {}), token: token ? describeToken(token) : null, expected_status: expectStatus, status: r.status, www_authenticate: www, verifier_reason: reasons[before] ?? null, ok });
        expect(r.status).toBe(expectStatus);
        expect(ok).toBe(true);
      };

      // P3/P4: real client-credentials token with the granted app role -> SDK initialize/list/call succeed.
      const granted = tokens['granted-api']!;
      const verified = await new JwtVerifier({ ...baseAuth, resource: server.url }).verifyAccessToken(granted);
      expect(verified.scopes).toEqual(['mcp']);
      record({ id: 'P3', kind: 'positive', case: 'verifier accepts client-credentials token with role Mcp.Invoke', ok: true, token: describeToken(granted),
        result: { scopes: verified.scopes, client_is_holdfast_mcp_client: verified.clientId === cfg.clientAppId, tenant: verified.extra?.tenantId } });
      const c = await client(server.url, granted);
      try {
        const tools = (await c.listTools()).tools.map(t => t.name);
        const call = await c.callTool({ name: 'read_fixture', arguments: {} });
        expect(tools).toEqual(['read_fixture']);
        expect(call.isError).not.toBe(true);
        record({ id: 'P4', kind: 'positive', case: 'official MCP SDK client: initialize, tools/list, tools/call with real Entra token', ok: true, tools, call });
      } finally { await c.close(); }
      if (pkce) {
        const u = await client(server.url, pkce);
        try {
          const call = await u.callTool({ name: 'read_fixture', arguments: {} });
          expect(call.isError).not.toBe(true);
          record({ id: 'P5', kind: 'positive', case: 'delegated user token from auth code + PKCE (scp mcp): SDK tools/call', ok: true, token: describeToken(pkce), call });
        } finally { await u.close(); }
      } else record({ id: 'P5', kind: 'skipped', case: 'delegated auth code + PKCE token not present (interactive step, see docs/entra-mcp-auth.md)' });

      await probe('N1', 'negative', 'wrong audience: correctly signed token for keel-mcp-client itself', tokens['self-aud'], 401);
      await probe('N2', 'negative', 'wrong audience: Microsoft Graph token', tokens['graph'], 401);
      if (tokens['pregrant-api'] && Number(claimsOf(tokens['pregrant-api']).exp) > now()) await probe('N3', 'negative', 'missing app role: client-credentials token issued before the Mcp.Invoke grant', tokens['pregrant-api'], 403);
      else record({ id: 'N3', kind: 'skipped', case: 'missing app role: pre-grant token not available or already expired in this run' });
      await probe('N4', 'negative', 'missing scope: delegated token with scp=mcp.probe only (subject mapped)', tokens['cli-probe'], 403);
      const unmapped = await startServer({ name: 'entra-live', port: 0, approvalKey: randomBytes(32), journal: new ActionJournal(db.pool, db.cipher), tools: [tool],
        auth: { ...baseAuth, subjects: { [cfg.clientSpId!]: 'live-app-tenant' }, onReject: r => { reasons.push(r); } } as typeof baseAuth });
      try { await probe('N5', 'negative', 'unmapped subject: delegated user not in the subject->tenant map', tokens['cli-probe'], 401, unmapped); } finally { await unmapped.close(); }
      if (skewed) await probe('N6', 'negative', 'expired (simulated): real granted token, server clock set to exp+1s', granted, 401, skewed, 'clock override on the verifier; the token itself was still valid in real time');
      const [h, p, s] = granted.split('.') as [string, string, string];
      const flipped = s.slice(0, 10) + (s[10] === 'A' ? 'B' : 'A') + s.slice(11);
      await probe('N7', 'negative', 'tampered signature on the real granted token', `${h}.${p}.${flipped}`, 401);
      const hdr = JSON.parse(Buffer.from(h, 'base64url').toString()) as Record<string, unknown>;
      await probe('N8', 'negative', 'unknown kid (header altered) on the real granted token', `${Buffer.from(JSON.stringify({ ...hdr, kid: 'not-a-published-kid' })).toString('base64url')}.${p}.${s}`, 401);
      await probe('N9', 'negative', 'no Authorization header', undefined, 401);
      const expiredName = process.env['HOLDFAST_ENTRA_LIVE_EXPIRED'];
      if (expiredName) {
        const t = tokens[expiredName]!;
        expect(Number(claimsOf(t).exp)).toBeLessThan(now());
        await probe('N10', 'negative', `expired (real): Entra token '${expiredName}' past its exp in real time`, t, 401);
      }
    } finally {
      await skewed?.close(); await server.close(); await db.close();
      const out = process.env['HOLDFAST_ENTRA_LIVE_OUT'];
      const summary = { positive: results.filter(r => r.kind === 'positive').length, positive_ok: results.filter(r => r.kind === 'positive' && r.ok).length,
        negative: results.filter(r => r.kind === 'negative').length, negative_ok: results.filter(r => r.kind === 'negative' && r.ok).length };
      if (out) writeFileSync(out, JSON.stringify({ generated_utc: new Date().toISOString(), summary, results }, null, 1) + '\n');
    }
  });
});
