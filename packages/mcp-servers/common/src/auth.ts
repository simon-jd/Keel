import { boundedBody, trustedUrl } from './http.js';
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { OAuthError, OAuthErrorCode, type AuthInfo } from '@modelcontextprotocol/server';

interface CommonAuthConfig {
  issuer: string;
  resource: string;
  /** Trusted subject value -> Holdfast tenant. Unmapped subjects are rejected. */
  subjects: Readonly<Record<string, string>>;
  /** AS-facing scope names published in RFC 9728 metadata and bearer challenges (default ["mcp"]). */
  scopesSupported?: readonly string[] | undefined;
  /** Diagnostics hook; receives a fixed reason code only, never the token or claims. */
  onReject?: ((reason: RejectReason) => void) | undefined;
}
/** Offline/loopback mode: one pinned, operator-configured RSA key (tests, air-gapped hosts). */
export interface PinnedAuthConfig extends CommonAuthConfig { kind?: 'pinned' | undefined; publicKey: KeyObject }
/**
 * External authorization server mode (Microsoft Entra ID v2 and other OIDC providers).
 * Keys come only from the operator-pinned JWKS URL (never jku/x5u or token-supplied locations), selected by kid,
 * refetched on an unknown kid at most once per jwksMinRefreshSeconds (key rotation).
 */
export interface JwksAuthConfig extends CommonAuthConfig {
  kind: 'jwks';
  jwksUri: string;
  /** Accepted aud values. Entra v2 access tokens carry the API app's client id. Kept separate from `resource`. */
  audiences: readonly string[];
  /** Claim holding the stable subject. Entra: `oid` (object id of the user or service principal). */
  subjectClaim?: 'oid' | 'sub' | undefined;
  /** Claims naming the calling client, first present wins. Entra v2: azp; v1: appid. */
  clientClaims?: readonly string[] | undefined;
  /** Optional allowlist of client ids. */
  allowedClients?: readonly string[] | undefined;
  /** AS scope (`scp`, space separated) or app role (`roles`) value -> Holdfast scopes. Unmapped values grant nothing. */
  scopeMap: Readonly<Record<string, readonly string[]>>;
  /** Allowed skew for nbf/iat only; exp is enforced strictly (default 60, max 300). */
  clockToleranceSeconds?: number | undefined;
  jwksMinRefreshSeconds?: number | undefined;
  /** Test seams: clock (seconds) and fetch. */
  now?: (() => number) | undefined;
  fetch?: typeof fetch | undefined;
}
export type AuthConfig = PinnedAuthConfig | JwksAuthConfig;
/** AuthConfig without the server-derived resource URL (distributes over the union). */
export type AuthSettings = Omit<PinnedAuthConfig, 'resource'> | Omit<JwksAuthConfig, 'resource'>;
export type RejectReason = 'malformed' | 'header' | 'key' | 'signature' | 'issuer' | 'audience' | 'expired' | 'not_yet_valid' | 'subject' | 'client' | 'claims';

class Reject extends Error { constructor(readonly reason: RejectReason) { super(reason); } }
function fail(reason: RejectReason): never { throw new Reject(reason); }
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function strongRsa(key: KeyObject): boolean {
  return key.type === 'public' && key.asymmetricKeyType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048;
}

/** Fetches and caches signing keys from one pinned JWKS URL. */
export class JwksCache {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = -Infinity;
  private inflight: Promise<void> | undefined;
  constructor(private readonly uri: string, private readonly fetchImpl: typeof fetch = fetch, private readonly minRefreshMs = 60000) {}
  async get(kid: string): Promise<KeyObject | undefined> {
    const known = this.keys.get(kid);
    if (known) return known;
    if (Date.now() - this.fetchedAt < this.minRefreshMs) return undefined;
    this.inflight ??= this.load().finally(() => { this.inflight = undefined; });
    await this.inflight.catch(() => {});
    return this.keys.get(kid);
  }
  private async load(): Promise<void> {
    this.fetchedAt = Date.now(); // failures are rate limited too
    const response = await this.fetchImpl(this.uri, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
    const body = await boundedBody(response, 65536);
    if (response.status !== 200) throw Error('JWKS_UNAVAILABLE');
    const doc = JSON.parse(body.toString()) as { keys?: unknown };
    if (!Array.isArray(doc.keys) || doc.keys.length > 64) throw Error('JWKS_INVALID');
    const next = new Map<string, KeyObject>();
    for (const jwk of doc.keys as Record<string, unknown>[]) {
      if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') continue;
      if ((jwk.use !== undefined && jwk.use !== 'sig') || (jwk.alg !== undefined && jwk.alg !== 'RS256')) continue;
      try {
        const key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
        if (strongRsa(key)) next.set(jwk.kid, key);
      } catch { /* skip unusable key */ }
    }
    if (!next.size) throw Error('JWKS_EMPTY');
    this.keys = next; // rotation: keys no longer published are dropped
  }
}

/** OIDC discovery: the document's issuer must equal the configured issuer; returns its jwks_uri. */
export async function discoverJwksUri(issuer: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  trustedUrl(issuer);
  const response = await fetchImpl(issuer.replace(/\/$/, '') + '/.well-known/openid-configuration', { redirect: 'error', signal: AbortSignal.timeout(5000) });
  const doc = JSON.parse((await boundedBody(response, 65536)).toString()) as Record<string, unknown>;
  if (response.status !== 200 || doc.issuer !== issuer || typeof doc.jwks_uri !== 'string') throw Error('DISCOVERY_INVALID');
  trustedUrl(doc.jwks_uri);
  return doc.jwks_uri;
}

export class JwtVerifier {
  private readonly subjects: Readonly<Record<string, string>>;
  private readonly jwks: JwksCache | undefined;
  constructor(private readonly config: AuthConfig) {
    try {
      trustedUrl(config.issuer); trustedUrl(config.resource);
      if (!Object.keys(config.subjects).length || Object.values(config.subjects).some(value => typeof value !== 'string' || !value || value.length > 256)) throw Error();
      if (config.kind === 'jwks') {
        trustedUrl(config.jwksUri);
        const tolerance = config.clockToleranceSeconds ?? 60;
        if (!config.audiences.length || config.audiences.some(a => typeof a !== 'string' || !a) || !isNum(tolerance) || tolerance < 0 || tolerance > 300) throw Error();
        if (!Object.keys(config.scopeMap).length || Object.values(config.scopeMap).some(v => !Array.isArray(v) || !v.length || v.some(s => typeof s !== 'string' || !s))) throw Error();
        if (config.subjectClaim !== undefined && config.subjectClaim !== 'oid' && config.subjectClaim !== 'sub') throw Error();
        this.jwks = new JwksCache(config.jwksUri, config.fetch ?? fetch, (config.jwksMinRefreshSeconds ?? 60) * 1000);
      } else if (!strongRsa(config.publicKey)) throw Error();
    } catch { throw Error('AUTH_CONFIG_INVALID'); }
    this.subjects = { ...config.subjects };
  }
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    try {
      return await this.check(token);
    } catch (error) {
      this.config.onReject?.(error instanceof Reject ? error.reason : 'malformed');
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid token');
    }
  }
  private async check(token: string): Promise<AuthInfo> {
    const config = this.config;
    if (token.length > 8192 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) fail('malformed');
    const [h, p, s] = token.split('.') as [string, string, string];
    let header: Record<string, unknown>, claims: Record<string, unknown>;
    try { header = JSON.parse(Buffer.from(h, 'base64url').toString()); claims = JSON.parse(Buffer.from(p, 'base64url').toString()); } catch { return fail('malformed'); }
    if (header.alg !== 'RS256' || (header.typ !== 'at+jwt' && header.typ !== 'JWT') || header.crit !== undefined) fail('header');
    let key: KeyObject | undefined;
    if (config.kind === 'jwks') {
      if (typeof header.kid !== 'string' || !header.kid || header.kid.length > 256) fail('header');
      key = await this.jwks!.get(header.kid as string);
    } else key = config.publicKey;
    if (!key) fail('key');
    if (!verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key!, Buffer.from(s, 'base64url'))) fail('signature');
    const jwks = config.kind === 'jwks' ? config : undefined;
    const now = jwks?.now?.() ?? Date.now() / 1000;
    const skew = jwks ? (jwks.clockToleranceSeconds ?? 60) : 0;
    if (claims.iss !== config.issuer) fail('issuer');
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const accepted = jwks ? jwks.audiences : [config.resource];
    if (!audiences.some(a => typeof a === 'string' && accepted.includes(a))) fail('audience');
    if (!isNum(claims.exp)) fail('claims');
    if ((claims.exp as number) <= now) fail('expired');
    if (claims.nbf !== undefined && (!isNum(claims.nbf) || claims.nbf > now + skew)) fail('not_yet_valid');
    if (jwks && claims.iat !== undefined && (!isNum(claims.iat) || claims.iat > now + skew)) fail('not_yet_valid');
    const subjectClaim = jwks ? (jwks.subjectClaim ?? 'oid') : 'sub';
    const subject = claims[subjectClaim];
    const tenantId = typeof subject === 'string' && Object.hasOwn(this.subjects, subject) ? this.subjects[subject] : undefined;
    if (!tenantId) fail('subject');
    let clientId: unknown, scopes: string[];
    if (jwks) {
      clientId = (jwks.clientClaims ?? ['azp', 'appid', 'client_id']).map(c => claims[c]).find(v => v !== undefined);
      if (typeof clientId !== 'string' || !clientId || (jwks.allowedClients && !jwks.allowedClients.includes(clientId))) fail('client');
      if ((claims.scp !== undefined && typeof claims.scp !== 'string') || (claims.roles !== undefined && (!Array.isArray(claims.roles) || claims.roles.some(r => typeof r !== 'string')))) fail('claims');
      const granted = [...((claims.scp as string | undefined)?.split(' ') ?? []), ...((claims.roles as string[] | undefined) ?? [])].filter(Boolean);
      scopes = [...new Set(granted.flatMap(g => Object.hasOwn(jwks.scopeMap, g) ? [...jwks.scopeMap[g]!] : []))];
    } else {
      if (typeof claims.scope !== 'string' || typeof claims.client_id !== 'string' || !claims.client_id) fail('claims');
      clientId = claims.client_id;
      scopes = (claims.scope as string).split(' ').filter(Boolean);
    }
    return { token, clientId: clientId as string, scopes, expiresAt: claims.exp as number, resource: new URL(config.resource), extra: { tenantId, subject } };
  }
}
