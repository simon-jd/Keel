"""Traced-mode argument checks. They never start a runner."""

import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import runner_service


def args(**kwargs):
    base = dict(otlp_endpoint=None, pii_endpoint=None, fault_file=None, wait_file=None, restore_binary=None, sha256=None, action="start")
    base.update(kwargs)
    return SimpleNamespace(**base)


class TracedModeTests(unittest.TestCase):
    def test_requires_both_loopback_endpoints_and_rejects_fault_mode(self):
        with self.assertRaisesRegex(ValueError, "both"):
            runner_service.traced_pair(args(otlp_endpoint="http://127.0.0.1:14318/v1/traces"))
        with self.assertRaisesRegex(ValueError, "both"):
            runner_service.traced_pair(args(pii_endpoint="http://127.0.0.1:9/redact"))
        with self.assertRaisesRegex(ValueError, "fault"):
            runner_service.traced_pair(args(
                otlp_endpoint="http://127.0.0.1:14318/v1/traces",
                pii_endpoint="http://127.0.0.1:9/redact",
                fault_file=Path("/tmp/fault.json"),
            ))
        for bad in (
            "http://localhost:14318/v1/traces",
            "http://127.0.0.1:14318/v1/metrics",
            "http://user:pass@127.0.0.1:14318/v1/traces",
            "http://127.0.0.1:14318/v1/traces?x=1",
        ):
            with self.assertRaises(ValueError):
                runner_service.traced_pair(args(otlp_endpoint=bad, pii_endpoint="http://127.0.0.1:9/redact"))
        for bad in ("https://127.0.0.1:9/redact", "http://127.0.0.1:9/other", "http://127.0.0.1:9/redact#x"):
            with self.assertRaises(ValueError):
                runner_service.traced_pair(args(otlp_endpoint="http://127.0.0.1:14318/v1/traces", pii_endpoint=bad))
        pair = runner_service.traced_pair(args(
            otlp_endpoint="https://127.0.0.1:14318/v1/traces",
            pii_endpoint="http://127.0.0.1:9/redact",
        ))
        self.assertEqual(pair, ("https://127.0.0.1:14318/v1/traces", "http://127.0.0.1:9/redact"))

    def test_live_mode_must_match_and_argv_carries_both_flags(self):
        wanted = args(otlp_endpoint="http://127.0.0.1:14318/v1/traces", pii_endpoint="http://127.0.0.1:9/redact")
        normal = [b"holdfast-runner", b"-config", b"/cfg"]
        traced = [b"holdfast-runner", b"-config", b"/cfg", b"-otlp-traces-endpoint", os.fsencode(wanted.otlp_endpoint), b"-pii-endpoint", os.fsencode(wanted.pii_endpoint)]
        other = [b"holdfast-runner", b"-otlp-traces-endpoint", b"http://127.0.0.1:1/v1/traces", b"-pii-endpoint", b"http://127.0.0.1:2/redact"]
        self.assertFalse(runner_service.same_trace_mode(normal, wanted))
        self.assertTrue(runner_service.same_trace_mode(traced, wanted))
        self.assertFalse(runner_service.same_trace_mode(other, wanted))
        self.assertTrue(runner_service.same_trace_mode(normal, args()))
        self.assertEqual(
            runner_service.trace_arguments(wanted),
            ["-otlp-traces-endpoint", wanted.otlp_endpoint, "-pii-endpoint", wanted.pii_endpoint],
        )
        self.assertEqual(runner_service.trace_arguments(args()), [])


if __name__ == "__main__":
    unittest.main()
