#!/usr/bin/env python3
"""Interactive Entra ID authorization code + PKCE (S256) login for a public-client loopback redirect (stdlib only).

  python3 scripts/entra_pkce_login.py --config /private/holdfast-entra.json --out /private/user-pkce.jwt [--scope mcp]

The config file (kept outside the repo) needs: tenantId, clientAppId, apiAppId. The script prints the authorize
URL, listens on http://localhost:19111/callback (use `ssh -L 19111:localhost:19111 host` when the browser is on
another machine), checks `state`, exchanges the code WITHOUT a client secret, writes the access token to --out
with mode 0600 and prints only a claim summary (never the token).
"""
import argparse, base64, hashlib, http.server, json, os, secrets, sys, urllib.error, urllib.parse, urllib.request

PORT = 19111
REDIRECT = f"http://localhost:{PORT}/callback"


def b64url(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def claims(tok):
    p = tok.split(".")[1]
    p += "=" * (-len(p) % 4)
    return json.loads(base64.urlsafe_b64decode(p))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--scope", default="mcp", help="scope name on the API app (mcp or mcp.probe)")
    ap.add_argument("--timeout", type=int, default=300)
    a = ap.parse_args()
    cfg = json.load(open(a.config))
    tenant, client, api = cfg["tenantId"], cfg["clientAppId"], cfg["apiAppId"]
    scope = f"api://{api}/{a.scope} offline_access"
    verifier = b64url(secrets.token_bytes(48))
    challenge = b64url(hashlib.sha256(verifier.encode()).digest())
    state = b64url(secrets.token_bytes(16))
    base = f"https://login.microsoftonline.com/{tenant}/oauth2/v2.0"
    url = base + "/authorize?" + urllib.parse.urlencode({
        "client_id": client, "response_type": "code", "redirect_uri": REDIRECT, "scope": scope,
        "state": state, "code_challenge": challenge, "code_challenge_method": "S256", "prompt": "select_account"})
    result = {}

    class H(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            u = urllib.parse.urlsplit(self.path)
            q = dict(urllib.parse.parse_qsl(u.query))
            if u.path != "/callback":
                self.send_response(404); self.end_headers(); return
            result.update(q)
            self.send_response(200); self.send_header("content-type", "text/plain"); self.end_headers()
            self.wfile.write(b"Holdfast: login received, you can close this tab.\n")

        def log_message(self, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", PORT), H)
    srv.timeout = a.timeout
    print("Open this URL in a browser (listening on", REDIRECT + "):\n\n" + url + "\n", flush=True)
    srv.handle_request()
    srv.server_close()
    if not result:
        sys.exit("timed out waiting for the redirect")
    if "error" in result:
        sys.exit(f"authorization error: {result['error']}: {result.get('error_description', '')[:300]}")
    if not secrets.compare_digest(result.get("state", ""), state):
        sys.exit("state mismatch, aborting")
    body = urllib.parse.urlencode({"client_id": client, "grant_type": "authorization_code", "code": result["code"],
                                   "redirect_uri": REDIRECT, "code_verifier": verifier, "scope": scope}).encode()
    # no Origin header: the redirect is registered as a public (desktop) client, not a SPA
    req = urllib.request.Request(base + "/token", data=body, headers={"content-type": "application/x-www-form-urlencoded"})
    try:
        tok = json.load(urllib.request.urlopen(req, timeout=30))
    except urllib.error.HTTPError as e:
        err = json.load(e)
        sys.exit(f"token error: {err.get('error')}: {err.get('error_description', '')[:300]}")
    at = tok["access_token"]
    fd = os.open(a.out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(at)
    os.chmod(a.out, 0o600)
    c = claims(at)
    print(json.dumps({"stored": os.path.basename(a.out), "ver": c.get("ver"), "aud_is_api": c.get("aud") == api,
                      "scp": c.get("scp"), "roles": c.get("roles"), "has_oid": bool(c.get("oid")),
                      "azp_is_client": c.get("azp") == client, "exp": c.get("exp")}, indent=1))


if __name__ == "__main__":
    main()
