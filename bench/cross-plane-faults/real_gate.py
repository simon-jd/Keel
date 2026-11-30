"""Retain pool exclusion above pnpm/vitest workers that close inherited FDs."""

import hmac
import json
import os
import secrets
import socketserver
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from run_matrix import CASES, LOCK, acquire, measure, preflight


def main(argv):
    if not argv:
        raise ValueError("missing real test command")
    fd = acquire(LOCK, os.environ.get("HOLDFAST_POOL_FD"))
    os.environ["HOLDFAST_POOL_FD"] = str(fd)
    token = secrets.token_hex(32)
    try:
        previous = preflight()
        if previous and previous["state"] == "closed_failed":
            raise RuntimeError("interrupted measurements archived; restart the gate")
        with tempfile.TemporaryDirectory(prefix="hf-b12-gate-") as directory:
            path = str(Path(directory) / "gate")

            class Handler(socketserver.StreamRequestHandler):
                def handle(self):
                    try:
                        self.connection.settimeout(5)
                        args = json.loads(self.rfile.readline(4096))
                        if (
                            not hmac.compare_digest(str(args["token"]), token)
                            or args["case"] not in CASES
                        ):
                            raise ValueError("invalid trial delegation")
                        out = Path(args["out"])
                        if (
                            not out.is_absolute()
                            or out.resolve() != out
                            or out.parent != Path(tempfile.gettempdir())
                            or not out.name.startswith("hf-b12-case-")
                            or out.stat().st_uid != os.getuid()
                            or out.stat().st_mode & 0o077
                        ):
                            raise ValueError("unexpected real test export directory")
                        measure(args["case"], out)
                        reply = {"ok": True}
                    except Exception as err:  # noqa: BLE001 -- propagate any delegated trial failure to the gate.
                        reply = {"ok": False, "error": str(err)}
                    self.wfile.write((json.dumps(reply) + "\n").encode())

            with socketserver.UnixStreamServer(path, Handler) as server:
                os.chmod(path, 0o600)
                thread = threading.Thread(target=server.serve_forever)
                thread.start()
                try:
                    env = {
                        **os.environ,
                        "HF_MATRIX_TEST_SOCKET": path,
                        "HF_MATRIX_TEST_TOKEN": token,
                    }
                    env.pop("HOLDFAST_POOL_FD", None)
                    return subprocess.run(
                        argv, env=env, close_fds=True, check=False
                    ).returncode
                finally:
                    server.shutdown()
                    thread.join()
    finally:
        os.close(fd)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
