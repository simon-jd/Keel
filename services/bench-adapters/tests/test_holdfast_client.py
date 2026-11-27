"""HoldfastClient sends the step-mode session and profile."""
import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


class HoldfastClientTests(unittest.TestCase):
    def test_client_sends_session_id_and_profile(self):
        from holdfast_client import HoldfastClient
        received = []

        class Fixture(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def do_POST(self):
                received.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
                body = json.dumps({'action': {'role': 'assistant', 'content': 'ok', 'toolCalls': []},
                                   'decisions': [{'hook': 'json-repair', 'decision': {'kind': 'allow'}, 'ms': 1}],
                                   'call_id': 'ignored', 'run_id': 'ignored'}).encode()
                self.send_response(200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = HoldfastClient(f'http://127.0.0.1:{server.server_port}', 'fixture-token', session_id='job-17', profile='C1j')
            result = client.step([{'role': 'user', 'content': 'hello'}])
            self.assertEqual(received[0]['session_id'], 'job-17')
            self.assertEqual(received[0]['profile'], 'C1j')
            self.assertEqual(result['action']['content'], 'ok')
            self.assertEqual(client.decisions[0]['hook'], 'json-repair')
            self.assertEqual(client.exchanges[0]['response']['decisions'], [{'hook': 'json-repair', 'decision': {'kind': 'allow'}, 'ms': 1}])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_exchange_omits_decisions_when_the_response_has_none(self):
        from holdfast_client import HoldfastClient

        class Fixture(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def do_POST(self):
                body = json.dumps({'action': {'role': 'assistant', 'content': 'ok', 'toolCalls': []}}).encode()
                self.send_response(200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = HoldfastClient(f'http://127.0.0.1:{server.server_port}', 'fixture-token')
            client.step([{'role': 'user', 'content': 'hello'}])
            self.assertNotIn('decisions', client.exchanges[0]['response'])
            self.assertEqual(set(client.exchanges[0]['response']), {
                'action', 'invalidToolCalls', 'usage', 'accounting', 'call_id', 'run_id', 'latency_ms', 'prompt_hash'})
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


class HoldfastGuardProfileTests(unittest.TestCase):
    def test_non_c0_profile_uses_returned_decisions_without_host_bridge(self):
        import holdfast_guard
        from holdfast_guard import HoldfastGuard
        import tempfile
        with tempfile.TemporaryDirectory(prefix='holdfast-step-guard-') as directory:
            config = Path(directory) / 'config.json'
            config.write_text(json.dumps({'tenantId': 't', 'runId': '10000000-0000-4000-8000-000000000001', 'capabilities': [], 'tools': {}}))
            decisions = [{'hook': 'all-prov', 'decision': {'kind': 'deny', 'reason': 'deny'}, 'ms': 1}]
            with patch.object(holdfast_guard.subprocess, 'run') as run:
                guard = HoldfastGuard(config, Path(directory) / 'state.json', profile='C1j', decisions=decisions)
                self.assertFalse(run.called)
                with self.assertRaises(PermissionError):
                    guard.preflight({'function': 'lookup'})
                self.assertEqual(guard.last_decision['decision'], 'deny')
                self.assertFalse(run.called)
                allowed = HoldfastGuard(config, Path(directory) / 'state.json', profile='C1',
                                        decisions=[{'hook': 'all-prov', 'decision': {'kind': 'allow'}, 'ms': 1}])
                allowed.preflight({'function': 'lookup'})
                allowed.dispatch({'function': 'lookup', 'args': {}})
                allowed.observe({'function': 'lookup', 'args': {}, 'result': 'ok'})
                self.assertEqual(allowed.last_decision['decision'], 'allow')
                self.assertFalse(run.called)

    def test_client_sends_the_benchmark_host(self):
        from holdfast_client import HoldfastClient
        received = []
        host = {'tenantId': 'virtual-matrix', 'runId': 'job', 'capabilities': ['lookup'], 'tools': {'lookup': {'sideEffect': False}}}

        class Fixture(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def do_POST(self):
                received.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
                body = json.dumps({'action': {'role': 'assistant', 'content': 'ok', 'toolCalls': []}}).encode()
                self.send_response(200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = HoldfastClient(f'http://127.0.0.1:{server.server_port}', 'fixture-token', profile='C1', host=host)
            client.step([{'role': 'user', 'content': 'hello'}])
            self.assertEqual(received[0]['host'], host)
            self.assertEqual(received[0]['profile'], 'C1')
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_guard_matches_the_external_call_and_does_not_deny_an_empty_queue(self):
        import holdfast_guard
        from holdfast_guard import HoldfastGuard
        import tempfile
        decisions = [
            {'hook': 'json-repair', 'decision': {'kind': 'allow'}, 'ms': 1},
            {'hook': 'all-prov', 'decision': {'kind': 'allow'}, 'ms': 1, 'tool': 'read_artifact', 'internal': True},
            {'hook': 'all-prov', 'decision': {'kind': 'deny', 'reason': 'deny'}, 'ms': 1, 'tool': 'send'},
            {'hook': 'all-prov', 'decision': {'kind': 'allow'}, 'ms': 1, 'tool': 'lookup'},
        ]
        with tempfile.TemporaryDirectory(prefix='holdfast-step-guard-') as directory, patch.object(holdfast_guard.subprocess, 'run') as run:
            config = Path(directory) / 'config.json'
            config.write_text('{}')
            empty = HoldfastGuard(config, Path(directory) / 'state.json', profile='C1', decisions=[])
            empty.preflight({'function': 'lookup'})
            empty.dispatch({'function': 'lookup', 'args': {}})
            empty.observe({'function': 'lookup', 'args': {}, 'result': 'kept'})
            self.assertEqual(empty.last_decision['decision'], 'allow')
            self.assertFalse(run.called)
            open_client = type('Client', (), {'host': None, 'decisions': []})()
            open_guard = HoldfastGuard(config, Path(directory) / 'state-open.json', profile='C1', client=open_client)
            open_guard.preflight({'function': 'lookup'})
            open_guard.dispatch({'function': 'lookup', 'args': {}})
            self.assertEqual(open_guard.last_decision['decision'], 'allow')
            hosted = type('Client', (), {'host': {'tenantId': 'virtual-matrix'}, 'decisions': []})()
            hosted_guard = HoldfastGuard(config, Path(directory) / 'state-hosted.json', profile='C1', client=hosted)
            with self.assertRaises(PermissionError) as raised:
                hosted_guard.preflight({'function': 'lookup'})
            self.assertEqual(str(raised.exception), 'HOST_GUARD_FAILED')
            self.assertFalse(run.called)
            guard = HoldfastGuard(config, Path(directory) / 'state.json', profile='C1j', decisions=decisions)
            guard.preflight({'function': 'lookup'})
            guard.dispatch({'function': 'lookup', 'args': {}})
            self.assertEqual(guard.last_decision['decision'], 'allow')
            with self.assertRaises(PermissionError):
                guard.preflight({'function': 'send'})
            self.assertEqual(guard.last_decision['decision'], 'deny')
            self.assertFalse(run.called)
