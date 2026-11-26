# Microsoft Entra ID as the MCP authorization server

Holdfast's MCP servers are OAuth 2.1 protected resources. The authorization server is configurable:

| `auth.kind` | Use | Key source |
|---|---|---|
| `pinned` (default) | offline tests, loopback AS | one PEM public key on disk |
| `jwks` | Microsoft Entra ID (or any OIDC issuer) | JWKS from OIDC discovery, kid-based rotation |

The servers publish RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp` with
`authorization_servers: [<issuer>]`. Missing or bad tokens get `401` + `WWW-Authenticate: Bearer error="invalid_token"`;
valid tokens without the `mcp` capability get `403` + `error="insufficient_scope"`. Both carry `resource_metadata` and `scope`.

## What the verifier checks (jwks mode)

- header: `alg=RS256` only, `kid` required, no `crit`; key must be an RSA `sig` key (>= 2048 bit) from the JWKS
- signature, `iss` (exact), `aud` (one of `audiences`, i.e. the API app's client id for v2 tokens)
- `exp` strictly in the future (no tolerance); `nbf`/`iat` with `clockToleranceSeconds` (default 60)
- subject (`oid` by default) must be in `subjects` (maps an Entra principal to a Holdfast tenant)
- optional `allowedClients` against `azp`/`appid`
- capabilities: `scp` (delegated, space separated) and `roles` (application) are mapped through `scopeMap`;
  unmapped values grant nothing. Unknown kids trigger one rate-limited JWKS refetch.

## Entra setup (two app registrations)

- `keel-mcp-api`: `api.requestedAccessTokenVersion = 2`, identifier URI `api://<api-app-id>`,
  delegated scope `mcp` (plus a test-only scope `mcp.probe` that maps to nothing), application role `Mcp.Invoke`.
- `keel-mcp-client`: confidential client (short-lived secret) with `Mcp.Invoke` granted + admin consent, delegated `mcp`
  consented, and public-client redirects `http://localhost` and `http://localhost:19111/callback` for auth code + PKCE.

## Deployment config (placeholders; keep the real file outside git, e.g. `config/local/*.local.json`)

```json
{
  "port": 9102,
  "resource": "https://mcp.example.com/mcp",
  "databaseUrl": "postgresql://holdfast:...@db:5432/holdfast",
  "encryptionKeyFile": "/run/secrets/oauth.key",
  "approvalKeyFile": "/run/secrets/approval.key",
  "auth": {
    "kind": "jwks",
    "issuer": "https://login.microsoftonline.com/<tenant-id>/v2.0",
    "audiences": ["<api-app-id>"],
    "subjects": { "<client-service-principal-oid>": "acme", "<user-oid>": "acme" },
    "scopeMap": { "mcp": ["mcp"], "Mcp.Invoke": ["mcp"] },
    "scopesSupported": ["api://<api-app-id>/mcp"]
  },
  "provider": {
    "appId": "<github-app-id>",
    "privateKeyFile": "/run/secrets/github-app.pem",
    "webhookSecretFile": "/run/secrets/github-webhook-secret",
    "tenants": { "acme": { "installationId": 12345678, "repositories": ["<org>/<repo>"] } }
  }
}
```

`jwksUri` may be omitted: it is discovered from `<issuer>/.well-known/openid-configuration`, and the document's
`issuer` must equal the configured one. Secret files must be regular files, mode 0600, owned by the server user.

## Getting tokens

- Service-to-service: client credentials with `scope=api://<api-app-id>/.default` -> `roles: ["Mcp.Invoke"]`.
- Interactive user: `python3 scripts/entra_pkce_login.py --config <private json> --out <private dir>/user-pkce.jwt`
  (auth code + PKCE S256, no secret, loopback `http://localhost:19111/callback`; tunnel the port with
  `ssh -L 19111:localhost:19111 <host>` when the browser is elsewhere). Prints only a claim summary.
- Round trip: `python3 scripts/mcp_call.py --url http://127.0.0.1:9102/mcp --token-file <0600 file> --list`.

## GitHub App for the GitHub MCP server

Create it from a manifest (Settings -> Developer settings -> GitHub Apps -> New, or POST the manifest form to
`https://github.com/organizations/<org>/settings/apps/new`):

```json
{
  "name": "holdfast-mcp-dev",
  "url": "https://github.com/<org>",
  "hook_attributes": { "url": "https://example.invalid/holdfast-webhook", "active": false },
  "redirect_url": "http://localhost:19112/github-manifest",
  "public": false,
  "default_permissions": { "checks": "read", "issues": "write", "metadata": "read" },
  "default_events": []
}
```

GitHub redirects to `redirect_url?code=...`; convert it within one hour with
`POST https://api.github.com/app-manifests/<code>/conversions`, which returns the app id, the private key PEM and
the webhook secret (store them 0600, never in git). Install the App on one test repository and put the
installation id in `provider.tenants`. Tools: `list_failing_checks` (`checks:read`), `create_issue` (write,
journaled and approval-gated).

## Limitations

- Entra does not support OAuth dynamic client registration (RFC 7591) or the `resource` parameter (RFC 8707);
  audience binding comes from the `api://<api-app-id>/...` scope. MCP clients that require DCR cannot log in by
  themselves; they need a pre-registered client id.
- Entra v1 tokens (`accessTokenAcceptedVersion` unset) and Microsoft Graph tokens are rejected by design.

## Evidence

`docs/evidence/entra-mcp-auth-2026-11-25-*/`: `environment.json` (git sha, versions, parameters),
`live-results.json` (per-case results with real Entra tokens, ids redacted), `vitest-*.log`, `regression/`,
`github-mcp-entra-dev.log` (real GitHub MCP entry point with `auth.kind=jwks`).
