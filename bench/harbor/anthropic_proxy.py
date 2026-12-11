"""Local Anthropic proxy: holds the API key, rewrites every request the same way, and records spend.

The key is read once at startup and is never written to the ledger, stdout, stderr, or responses.
Top-level cache_control is added only when the body has no cache_control key at any depth.
Effort, when configured, is set on every request. Nothing else in the body changes.
"""
import argparse
import codecs
import json
import os
import re
import select
import socket
import ssl
import sys
import threading
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from http.client import HTTPConnection, HTTPSConnection, IncompleteRead
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

# Trial admission checks the known cost (the usage the API reported) >= cap before the request,
# so a trial can pass its cap by at most its last request. A broken reply is charged its worst
# case against the global budget only: that amount differs between the agents, because it depends
# on max_tokens. Global admission refuses when spent plus this request's reserve would exceed the budget.
MESSAGES_PATH = re.compile(r"^/t/([A-Za-z0-9_.-]{1,128})/(?:.+/)?messages$")
USAGE_FIELDS = (
    "input_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
    "output_tokens",
)
# A trial whose last replies were this many model refusals in a row sends nothing more to the API.
REFUSALS_PER_TRIAL = 3
# The whole run stops once the API has refused this many replies.
REFUSALS_PER_RUN = 15
# The API blocks the account or the key with these. They are never a result of an agent.
ACCOUNT_STATUSES = (401, 402, 403)
# Local refusals for the two rules above, as opposed to a spending cap.
GUARD_REASONS = ("REFUSAL_LIMIT", "HALTED")
DEFAULT_PRICES = {
    "claude-sonnet-5-5": {
        "input": Decimal("2.0"),
        "output": Decimal("10.0"),
        "cache_write": Decimal("2.5"),
        "cache_read": Decimal("0.10"),
    }
}


def zero_usage():
    return {field: 0 for field in USAGE_FIELDS}


def now_ts():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def as_number(value):
    text = format(value if isinstance(value, Decimal) else Decimal(str(value)), "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    if text in ("", "-"):
        text = "0"
    return json.loads(text)


def read_key(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read().strip()


def load_prices(override):
    prices = {model: dict(entry) for model, entry in DEFAULT_PRICES.items()}
    if not override:
        return prices
    raw = override
    if isinstance(override, str):
        with open(override, encoding="utf-8") as handle:
            raw = json.load(handle)
    if not isinstance(raw, dict):
        raise SystemExit("invalid prices file")
    for model, entry in raw.items():
        if not isinstance(entry, dict):
            raise SystemExit("invalid prices file")
        try:
            prices[model] = {
                "input": Decimal(str(entry["input"])),
                "output": Decimal(str(entry["output"])),
                "cache_write": Decimal(str(entry["cache_write"])),
                "cache_read": Decimal(str(entry["cache_read"])),
            }
        except (KeyError, TypeError, ValueError, ArithmeticError):
            raise SystemExit("invalid prices file") from None
    return prices


def money(value):
    if isinstance(value, Decimal):
        return value
    return Decimal(str(value))


def compute_cost(usage, price):
    return (
        Decimal(usage["input_tokens"]) * price["input"]
        + Decimal(usage["cache_creation_input_tokens"]) * price["cache_write"]
        + Decimal(usage["cache_read_input_tokens"]) * price["cache_read"]
        + Decimal(usage["output_tokens"]) * price["output"]
    ) / Decimal(1000000)


# Allowance for tokens the API adds itself, for example its tool-use system prompt.
PROVIDER_TOKENS = 2000


def request_reserve(configured, max_tokens, body_len, price):
    """Worst-case hold: output tokens at the output price plus one token per body byte, and the provider's own
    added tokens, at the higher of the input and cache-write prices."""
    if isinstance(max_tokens, bool) or not isinstance(max_tokens, int) or max_tokens <= 0:
        tokens = 128000
    else:
        tokens = max_tokens
    per_byte = price["input"] if price["input"] > price["cache_write"] else price["cache_write"]
    bound = (Decimal(tokens) * price["output"] + Decimal(int(body_len) + PROVIDER_TOKENS) * per_byte) / Decimal(1000000)
    floor = money(configured)
    return bound if bound > floor else floor


def apply_usage(current, payload):
    if not isinstance(payload, dict):
        return
    for field in USAGE_FIELDS:
        value = payload.get(field)
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            continue
        if field in payload:
            current[field] = value


def stop_reason_of(value):
    """The upstream stop_reason as a short string, or None."""
    if isinstance(value, str) and 0 < len(value) <= 32:
        return value
    return None


class SSEUsage:
    def __init__(self):
        self.usage = zero_usage()
        self.stop_reason = None
        self.saw_message_stop = False
        self.saw_error = False
        self._buf = ""
        self._event = "message"
        self._data = []

    def feed(self, text):
        self._buf += text
        while "\n" in self._buf:
            line, self._buf = self._buf.split("\n", 1)
            if line.endswith("\r"):
                line = line[:-1]
            if line == "":
                self._dispatch()
            elif line.startswith(":"):
                continue
            elif line.startswith("event:"):
                self._event = line[6:].lstrip(" ")
            elif line.startswith("data:"):
                value = line[5:]
                if value.startswith(" "):
                    value = value[1:]
                self._data.append(value)

    def _dispatch(self):
        if not self._data:
            self._event = "message"
            return
        raw = "\n".join(self._data)
        event = self._event
        self._data = []
        self._event = "message"
        if event == "message_stop":
            self.saw_message_stop = True
        if event == "error":
            self.saw_error = True
        if raw == "[DONE]":
            return
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            return
        if not isinstance(payload, dict):
            return
        if payload.get("type") == "message_stop":
            self.saw_message_stop = True
        if payload.get("type") == "error":
            self.saw_error = True
        kind = payload.get("type") if isinstance(payload.get("type"), str) else event
        if kind == "message_start":
            message = payload.get("message")
            usage = message.get("usage") if isinstance(message, dict) else None
            apply_usage(self.usage, usage)
        elif kind == "message_delta":
            apply_usage(self.usage, payload.get("usage"))
            delta = payload.get("delta")
            reason = stop_reason_of(delta.get("stop_reason")) if isinstance(delta, dict) else None
            if reason:
                self.stop_reason = reason


def usage_from_json(raw):
    usage, _complete = json_usage_state(raw)
    return usage


def json_usage_state(raw):
    """Parsed usage and whether the 2xx body is a complete message with a usage object."""
    usage = zero_usage()
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError, AttributeError):
        return usage, False
    if not isinstance(payload, dict) or not isinstance(payload.get("usage"), dict):
        return usage, False
    apply_usage(usage, payload["usage"])
    return usage, True


def stop_reason_from_json(raw):
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return stop_reason_of(payload.get("stop_reason")) if isinstance(payload, dict) else None


def contains_cache_control(value):
    """True when any dict in the parsed body uses a cache_control key."""
    if isinstance(value, dict):
        if "cache_control" in value:
            return True
        return any(contains_cache_control(item) for item in value.values())
    if isinstance(value, list):
        return any(contains_cache_control(item) for item in value)
    return False


def rewrite_body(body, effort):
    # Anthropic allows four cache breakpoints. Terminus 2 already marks four
    # blocks, so a top-level breakpoint is added only when the body has none.
    if not contains_cache_control(body):
        body["cache_control"] = {"type": "ephemeral"}
    if effort is not None:
        current = body.get("output_config")
        if isinstance(current, dict):
            current["effort"] = effort
        else:
            body["output_config"] = {"effort": effort}
    return body


class Ledger:
    def __init__(self, path, budget_usd, trial_cap_usd, reserve_usd):
        self.path = path
        self.budget = money(budget_usd)
        self.trial_cap = money(trial_cap_usd)
        self.reserve = money(reserve_usd)
        self.lock = threading.Lock()
        self.global_usd = Decimal(0)
        self.trials = {}
        self.known = {}
        self._closed = set()
        self.halt = None
        self.refusal_streak = {}
        self.refusal_total = 0
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        self._replay()

    def _replay(self):
        pending = {}
        ended = set()
        if not os.path.exists(self.path):
            open(self.path, "ab").close()
            return
        with open(self.path, encoding="utf-8") as handle:
            for line in handle:
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(row, dict):
                    continue
                event = row.get("event")
                if event == "end":
                    cost = money(row.get("cost_usd", 0))
                    trial = row.get("trial")
                    self.global_usd += cost
                    self._count_refusal(trial, row)
                    if isinstance(trial, str):
                        self.trials[trial] = self.trials.get(trial, Decimal(0)) + cost
                        self.known[trial] = self.known.get(trial, Decimal(0)) + money(row.get("known_usd", cost))
                    ident = row.get("id")
                    if isinstance(ident, str):
                        ended.add(ident)
                elif event == "start":
                    ident = row.get("id")
                    if isinstance(ident, str):
                        pending[ident] = row
        for ident, row in pending.items():
            if ident in ended:
                continue
            reserve = money(row.get("reserve_usd", 0))
            trial = row.get("trial")
            self.global_usd += reserve
            if isinstance(trial, str):
                self.trials[trial] = self.trials.get(trial, Decimal(0)) + reserve

    def _append(self, row):
        data = (json.dumps(row, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
        try:
            os.write(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)

    def _count_refusal(self, trial, row):
        """Model refusals in a row per trial, and in total. A failed or cut reply changes neither."""
        if row.get("stop_reason") == "refusal":
            self.refusal_streak[trial] = self.refusal_streak.get(trial, 0) + 1
            self.refusal_total += 1
        elif row.get("status", 500) < 400 and row.get("incomplete") is not True:
            self.refusal_streak[trial] = 0

    def _set_halt(self, trial, reason, status=None):
        """Stop every further request of this proxy. The orchestrator reads the halt row and ends the run."""
        if self.halt is None:
            self.halt = reason
            self._append({"event": "halt", "trial": trial, "ts": now_ts(), "reason": reason, "status": status})

    def _guard(self, trial, model):
        if self.halt is None and self.refusal_total >= REFUSALS_PER_RUN:
            self._set_halt(trial, "REFUSALS")
        reason = None
        if self.halt is not None:
            reason = "HALTED"
        elif self.refusal_streak.get(trial, 0) >= REFUSALS_PER_TRIAL:
            reason = "REFUSAL_LIMIT"
        if reason:
            self._append({
                "event": "refused",
                "id": str(uuid.uuid4()),
                "trial": trial,
                "ts": now_ts(),
                "model": model,
                "reason": reason,
            })
        return reason

    def begin(self, trial, model, reserve=None):
        hold = self.reserve if reserve is None else money(reserve)
        with self.lock:
            guarded = self._guard(trial, model)
            if guarded:
                return {"refused": guarded}
            if self.known.get(trial, Decimal(0)) >= self.trial_cap:
                self._append({
                    "event": "refused",
                    "id": str(uuid.uuid4()),
                    "trial": trial,
                    "ts": now_ts(),
                    "model": model,
                    "reason": "TRIAL_CAP",
                })
                return {"refused": "TRIAL_CAP"}
            if self.global_usd + hold > self.budget:
                self._append({
                    "event": "refused",
                    "id": str(uuid.uuid4()),
                    "trial": trial,
                    "ts": now_ts(),
                    "model": model,
                    "reason": "GLOBAL_BUDGET",
                })
                return {"refused": "GLOBAL_BUDGET"}
            ident = str(uuid.uuid4())
            self._append({
                "event": "start",
                "id": ident,
                "trial": trial,
                "ts": now_ts(),
                "model": model,
                "reserve_usd": as_number(hold),
            })
            self.global_usd += hold
            self.trials[trial] = self.trials.get(trial, Decimal(0)) + hold
            return {"id": ident, "trial": trial, "reserve": hold}

    def finish(self, ticket, status, usage, incomplete=False):
        if ticket.get("refused"):
            return
        with self.lock:
            ident = ticket.get("id")
            if ticket.get("_finished") or ident in self._closed:
                return
            cost = ticket.get("cost", Decimal(0))
            if not isinstance(cost, Decimal):
                cost = money(cost)
            if isinstance(status, bool) or not isinstance(status, int):
                status = 502
            recorded = zero_usage()
            if status < 400:
                recorded = {field: int(usage.get(field, 0)) for field in USAGE_FIELDS}
            row = {
                "event": "end",
                "id": ticket["id"],
                "trial": ticket["trial"],
                "status": int(status),
                "usage": recorded,
                "cost_usd": as_number(cost),
                "ts": now_ts(),
            }
            known = cost
            if incomplete:
                known = min(cost, money(ticket.get("known_cost", cost)))
                row["incomplete"] = True
                row["known_usd"] = as_number(known)
            reason = stop_reason_of(ticket.get("stop_reason")) if status < 400 else None
            if reason:
                row["stop_reason"] = reason
            self._append(row)
            self._count_refusal(ticket["trial"], row)
            if int(status) in ACCOUNT_STATUSES or ticket.get("account_block"):
                self._set_halt(ticket["trial"], "ACCOUNT", int(status))
            elif self.refusal_total >= REFUSALS_PER_RUN:
                self._set_halt(ticket["trial"], "REFUSALS")
            delta = cost - ticket["reserve"]
            self.global_usd += delta
            trial = ticket["trial"]
            self.trials[trial] = self.trials.get(trial, Decimal(0)) + delta
            self.known[trial] = self.known.get(trial, Decimal(0)) + known
            if isinstance(ident, str):
                self._closed.add(ident)
            ticket["_finished"] = True

    def spend(self):
        with self.lock:
            return {
                "global_usd": as_number(self.global_usd),
                "trials": {trial: as_number(amount) for trial, amount in self.trials.items()},
                "halt": self.halt,
            }


class ProxyState:
    def __init__(self, key, ledger, prices, effort, upstream):
        self._key = key
        self.ledger = ledger
        self.prices = prices
        self.effort = effort
        self.upstream = upstream

    @property
    def key(self):
        return self._key


def upstream_connection(upstream):
    parsed = urlsplit(upstream)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise RuntimeError("UPSTREAM")
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    if parsed.scheme == "https":
        conn = HTTPSConnection(parsed.hostname, port, timeout=None, context=ssl.create_default_context())
    else:
        conn = HTTPConnection(parsed.hostname, port, timeout=None)
    path = (parsed.path or "").rstrip("/") + "/v1/messages"
    return conn, path


def handler_for(state):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            return

        def handle_error(self, request, client_address):
            return

        def _json(self, status, payload):
            data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)
            self.close_connection = True

        def do_GET(self):
            path = urlsplit(self.path).path
            if path == "/spend":
                self._json(200, state.ledger.spend())
                return
            self._json(404, {"type": "error", "error": {"type": "not_found", "message": "NOT_FOUND"}})

        def do_POST(self):
            path = urlsplit(self.path).path
            match = MESSAGES_PATH.fullmatch(path)
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            if match is None:
                self._json(404, {"type": "error", "error": {"type": "not_found", "message": "NOT_FOUND"}})
                return
            trial = match.group(1)
            try:
                body = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                self._json(400, {"type": "error", "error": {"type": "proxy_error", "message": "INVALID_JSON"}})
                return
            if not isinstance(body, dict) or not isinstance(body.get("model"), str) or body["model"] not in state.prices:
                self._json(400, {"type": "error", "error": {"type": "proxy_error", "message": "UNPRICED_MODEL"}})
                return
            model = body["model"]
            rewrite_body(body, state.effort)
            outgoing = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            reserve = request_reserve(
                state.ledger.reserve, body.get("max_tokens"), len(outgoing), state.prices[model]
            )
            ticket = state.ledger.begin(trial, model, reserve)
            if ticket.get("refused"):
                self._json(403, {"type": "error", "error": {"type": "permission_error", "message": ticket["refused"]}})
                return
            try:
                self._forward(outgoing, ticket, model)
            except Exception:
                self._settle_failure(ticket, model)

        def _commit(self, ticket, model, status, usage, incomplete):
            if ticket.get("refused") or ticket.get("_finished"):
                return
            priced = isinstance(status, int) and not isinstance(status, bool) and status < 400
            recorded = zero_usage()
            cost = Decimal(0)
            if priced or incomplete:
                try:
                    recorded = {field: int(usage.get(field, 0)) for field in USAGE_FIELDS}
                    cost = compute_cost(recorded, state.prices[model])
                except (TypeError, ValueError, KeyError, ArithmeticError):
                    recorded = zero_usage()
                    cost = Decimal(0)
                ticket["known_cost"] = cost
                if incomplete and cost < ticket["reserve"]:
                    cost = ticket["reserve"]
            ticket["cost"] = cost
            ticket["partial_usage"] = recorded
            state.ledger.finish(ticket, status, recorded, incomplete=bool(incomplete))

        def _settle_failure(self, ticket, model):
            if ticket.get("_finished"):
                return
            upstream = ticket.get("upstream_status")
            explicit_error = isinstance(upstream, int) and not isinstance(upstream, bool) and upstream >= 400
            # Connect never completed: nothing was sent, so the request is free.
            if not ticket.get("sent"):
                self._commit(ticket, model, 502, zero_usage(), False)
                if not ticket.get("headers_sent"):
                    try:
                        self._json(502, {"type": "error", "error": {"type": "proxy_error", "message": "UPSTREAM"}})
                    except Exception:
                        self.close_connection = True
                return
            if explicit_error:
                self._commit(ticket, model, upstream, zero_usage(), False)
            else:
                # Bytes left this process. A drop, a cut body, or a 2xx without usage
                # is charged at least the worst-case reserve. The end status stays 502
                # when upstream never sent a status line.
                status = upstream if isinstance(upstream, int) and not isinstance(upstream, bool) else 502
                usage = ticket.get("partial_usage") or zero_usage()
                self._commit(ticket, model, status, usage, True)
            if not ticket.get("headers_sent"):
                try:
                    self._json(502, {"type": "error", "error": {"type": "proxy_error", "message": "UPSTREAM"}})
                except Exception:
                    self.close_connection = True

        def _forward(self, outgoing, ticket, model):
            conn, path = upstream_connection(state.upstream)
            headers = {
                "content-type": "application/json",
                "content-length": str(len(outgoing)),
                "x-api-key": state.key,
                "anthropic-version": self.headers.get("anthropic-version") or "2023-06-01",
                "connection": "close",
            }
            beta = self.headers.get("anthropic-beta")
            if beta:
                headers["anthropic-beta"] = beta
            try:
                try:
                    conn.connect()
                except Exception:
                    raise
                ticket["sent"] = True
                # getresponse() drops conn.sock when the reply says Connection: close, so keep it for _stream.
                upstream = conn.sock
                conn.request("POST", path, body=outgoing, headers=headers)
                response = conn.getresponse()
                status = response.status
                ticket["upstream_status"] = status
                content_type = response.getheader("Content-Type") or "application/octet-stream"
                retry_after = response.getheader("Retry-After")
                kind = content_type.split(";", 1)[0].strip().lower()
                try:
                    self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass
                if kind == "text/event-stream":
                    self._stream(upstream, response, ticket, model, status, content_type, retry_after)
                    return
                try:
                    data = response.read()
                    cut = False
                except IncompleteRead as exc:
                    data = exc.partial or b""
                    cut = True
                explicit_error = isinstance(status, int) and not isinstance(status, bool) and status >= 400
                if explicit_error:
                    usage = zero_usage()
                    incomplete = False
                    # An empty prepaid balance comes as a 400, not as an account status.
                    ticket["account_block"] = b"credit balance is too low" in data
                else:
                    usage, parsed = json_usage_state(data)
                    incomplete = cut or not parsed
                    ticket["stop_reason"] = stop_reason_from_json(data)
                ticket["partial_usage"] = usage
                # Durable end row before the client can read this body.
                self._commit(ticket, model, status, usage, incomplete)
                self._send_buffered(ticket, status, content_type, data, retry_after)
            finally:
                conn.close()

        def _send_buffered(self, ticket, status, content_type, data, retry_after=None):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            if retry_after:
                self.send_header("Retry-After", retry_after)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Connection", "close")
            self.end_headers()
            ticket["headers_sent"] = True
            self.wfile.write(data)
            self.close_connection = True

        def _write_chunk(self, chunk):
            self.wfile.write(f"{len(chunk):X}\r\n".encode("ascii"))
            self.wfile.write(chunk)
            self.wfile.write(b"\r\n")
            self.wfile.flush()

        def _client_disconnected(self):
            conn = self.connection
            try:
                readable, _, _ = select.select([conn], [], [], 0)
            except (OSError, ValueError):
                return True
            if not readable:
                return False
            try:
                data = conn.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
            except BlockingIOError:
                return False
            except OSError:
                return True
            return data == b""

        def _hang_up_with_client(self, upstream, done):
            """End the upstream read once the client is gone.

            A timeout on the upstream socket cannot do this: after one timeout, a socket file refuses to read on,
            so every pause longer than the timeout would cut the reply.
            """
            while not done.wait(0.25):
                if self._client_disconnected():
                    try:
                        upstream.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    return

        def _stream(self, upstream, response, ticket, model, status, content_type, retry_after=None):
            parser = SSEUsage()
            decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            if retry_after:
                self.send_header("Retry-After", retry_after)
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.end_headers()
            ticket["headers_sent"] = True
            done = threading.Event()
            watcher = threading.Thread(target=self._hang_up_with_client, args=(upstream, done), daemon=True)
            watcher.start()
            try:
                while True:
                    try:
                        chunk = response.read1(8192) if hasattr(response, "read1") else response.read(8192)
                    except IncompleteRead as exc:
                        extra = exc.partial or b""
                        if extra and status < 400:
                            parser.feed(decoder.decode(extra))
                            ticket["partial_usage"] = dict(parser.usage)
                        if extra:
                            try:
                                self._write_chunk(extra)
                            except Exception:
                                pass
                        break
                    except OSError:
                        break
                    if not chunk:
                        break
                    wrote = True
                    try:
                        self._write_chunk(chunk)
                    except Exception:
                        wrote = False
                    if status < 400:
                        parser.feed(decoder.decode(chunk))
                        ticket["partial_usage"] = dict(parser.usage)
                    if not wrote:
                        break
            except Exception:
                pass
            finally:
                done.set()
                watcher.join()
            if status < 400:
                try:
                    parser.feed(decoder.decode(b"", final=True))
                except Exception:
                    pass
            explicit_error = isinstance(status, int) and not isinstance(status, bool) and status >= 400
            usage = dict(parser.usage) if not explicit_error else zero_usage()
            ticket["partial_usage"] = usage
            if not explicit_error:
                ticket["stop_reason"] = parser.stop_reason
            # A 2xx stream is complete when message_stop arrived and no error event did. How the connection
            # ended afterwards does not matter: Holdfast hangs up on message_stop, often before upstream's end of body.
            mark = not explicit_error and (not parser.saw_message_stop or parser.saw_error)
            # Durable end row before the terminating chunk, including a cut-off stream.
            self._commit(ticket, model, status, usage, mark)
            try:
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except Exception:
                pass
            self.close_connection = True

        def do_PUT(self):
            self._reject()

        def do_DELETE(self):
            self._reject()

        def do_PATCH(self):
            self._reject()

        def do_HEAD(self):
            self._reject()

        def do_OPTIONS(self):
            self._reject()

        def _reject(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length:
                self.rfile.read(length)
            self._json(404, {"type": "error", "error": {"type": "not_found", "message": "NOT_FOUND"}})

    return Handler


class ProxyServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def make_server(*, port=0, key=None, key_file=None, ledger, budget_usd, trial_cap_usd, effort=None, upstream="https://api.anthropic.com", prices=None, reserve_usd=1.0, host="127.0.0.1"):
    if key_file:
        key = read_key(key_file)
    if key is None:
        raise SystemExit("missing key")
    state = ProxyState(
        key=key,
        ledger=Ledger(ledger, budget_usd, trial_cap_usd, reserve_usd),
        prices=load_prices(prices),
        effort=effort,
        upstream=upstream,
    )
    return ProxyServer((host, int(port)), handler_for(state))


def serve(server):
    print(f"PROXY_READY {server.server_address[1]}", flush=True)
    server.serve_forever()


def main(argv=None):
    parser = argparse.ArgumentParser(description="Local Anthropic spend proxy")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--key-file", required=True)
    parser.add_argument("--ledger", required=True)
    parser.add_argument("--budget-usd", type=float, required=True)
    parser.add_argument("--trial-cap-usd", type=float, required=True)
    parser.add_argument("--effort", default=None)
    parser.add_argument("--upstream", default="https://api.anthropic.com")
    parser.add_argument("--prices", default=None)
    parser.add_argument("--reserve-usd", type=float, default=1.0)
    args = parser.parse_args(argv)
    server = make_server(
        port=args.port,
        key_file=args.key_file,
        ledger=args.ledger,
        budget_usd=args.budget_usd,
        trial_cap_usd=args.trial_cap_usd,
        effort=args.effort,
        upstream=args.upstream,
        prices=args.prices,
        reserve_usd=args.reserve_usd,
    )
    try:
        serve(server)
    except KeyboardInterrupt:
        server.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
