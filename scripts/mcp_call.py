#!/usr/bin/env python3
"""Minimal MCP Streamable HTTP client (stdlib only) for operator round trips with an AS-issued bearer token.

  python3 scripts/mcp_call.py --url http://127.0.0.1:9102/mcp --token-file /private/token.jwt --list
  python3 scripts/mcp_call.py --url ... --token-file ... --call list_failing_checks --args '{"repository":"org/repo","ref":"main"}'

The token is read from an owner-only file and never printed. Prints the protected-resource metadata,
then initialize / tools/list / tools/call results as JSON. A 401/403 prints the WWW-Authenticate challenge.
"""
import argparse, json, os, stat, sys, urllib.error, urllib.request
from urllib.parse import urlsplit

PROTOCOL = "2025-11-25"


def read_token(path):
    st = os.stat(path, follow_symlinks=False)
    if not stat.S_ISREG(st.st_mode) or st.st_mode & 0o077:
        sys.exit("token file must be a regular file with mode 0600")
    return open(path).read().strip()


def post(url, token, payload, session=None):
    headers = {"content-type": "application/json", "accept": "application/json, text/event-stream",
               "mcp-protocol-version": PROTOCOL, "authorization": f"Bearer {token}"}
    if session:
        headers["mcp-session-id"] = session
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            body, ctype, sid = r.read().decode(), r.headers.get("content-type", ""), r.headers.get("mcp-session-id")
    except urllib.error.HTTPError as e:
        print(json.dumps({"http_status": e.code, "www_authenticate": e.headers.get("www-authenticate")}, indent=1))
        sys.exit(2)
    if not body:
        return None, sid
    if "text/event-stream" in ctype:
        data = [line[5:].strip() for line in body.splitlines() if line.startswith("data:")]
        msgs = [json.loads(d) for d in data if d]
        body_json = next((m for m in msgs if m.get("id") == payload.get("id")), msgs[-1] if msgs else None)
    else:
        body_json = json.loads(body)
    return body_json, sid


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--token-file", required=True)
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--call")
    ap.add_argument("--args", default="{}")
    a = ap.parse_args()
    token = read_token(a.token_file)
    u = urlsplit(a.url)
    meta_url = f"{u.scheme}://{u.netloc}/.well-known/oauth-protected-resource{u.path}"
    with urllib.request.urlopen(meta_url, timeout=10) as r:
        print(json.dumps({"protected_resource_metadata": json.load(r)}, indent=1))
    init, sid = post(a.url, token, {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": PROTOCOL, "capabilities": {}, "clientInfo": {"name": "holdfast-mcp-call", "version": "1.0.0"}}})
    print(json.dumps({"initialize": (init or {}).get("result", init)}, indent=1))
    post(a.url, token, {"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)
    if a.list:
        res, _ = post(a.url, token, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, sid)
        print(json.dumps({"tools": [t["name"] for t in res["result"]["tools"]]}, indent=1))
    if a.call:
        res, _ = post(a.url, token, {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                                     "params": {"name": a.call, "arguments": json.loads(a.args)}}, sid)
        print(json.dumps({"call": a.call, "result": res.get("result", res)}, indent=1))


if __name__ == "__main__":
    main()
