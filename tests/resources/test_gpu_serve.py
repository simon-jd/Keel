"""Offline checks of the local GPU wrapper. The child processes here use only CPU."""
import argparse
import fcntl
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
import signal
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
import gpu_run


class ServeModeTests(unittest.TestCase):
    def setUp(self):
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            self.addCleanup(signal.signal, sig, signal.getsignal(sig))

    def options(self, **changes):
        return argparse.Namespace(**{
            'serve_model': 'qwen3-8b-awq', 'prefix_caching': None,
            'prompt_tokens_details': False, 'max_num_seqs': None, **changes,
        })

    def test_registered_model_uses_offline_pinned_runtime(self):
        args = self.options(prefix_caching=False, prompt_tokens_details=True, max_num_seqs=8)
        command = gpu_run.serve_command(args)
        self.assertEqual(Path(command[0]), ROOT / '.tools/vllm-venv/bin/python')
        self.assertEqual(command[command.index('--model') + 1], 'Qwen/Qwen3-8B-AWQ')
        for flag in ['--revision', '--tokenizer-revision']:
            self.assertEqual(command[command.index(flag) + 1], '4da05a8edb55c6046cce958586c33b61da07bb79')
        for flag in ['--no-enable-prefix-caching', '--enable-prompt-tokens-details', '--enforce-eager']:
            self.assertIn(flag, command)
        self.assertEqual(command[command.index('--served-model-name') + 1], 'keel-local')
        self.assertEqual(command[command.index('--max-num-seqs') + 1], '8')
        self.assertEqual(command[command.index('--tool-call-parser') + 1], 'hermes')
        self.assertIn('--enable-auto-tool-choice', command)
        self.assertNotIn('--api-key', command)

    def test_generic_model_keeps_its_own_wire_name_and_settings(self):
        command = gpu_run.serve_command(self.options(serve_model='/models/local'))
        self.assertEqual(Path(command[0]), ROOT / '.tools/vllm-venv/bin/python')
        self.assertIn('/models/local', command)
        self.assertNotIn('--served-model-name', command)
        self.assertNotIn('--max-num-seqs', command)

    def test_client_is_stopped_when_ready_server_exits(self):
        with tempfile.TemporaryDirectory() as d:
            job = Path(d) / 'client-started'
            # The simulated model exits only once the finite command is running.
            server = [sys.executable, '-c', 'import pathlib,time\np=pathlib.Path(' + repr(str(job)) +
                      ')\nwhile not p.exists(): time.sleep(.02)']
            client = [sys.executable, '-c', 'import pathlib,time,os;pathlib.Path(' + repr(str(job)) +
                      ').write_text(str(os.getpid()));time.sleep(20)']
            args = self.options(local_only=True, timeout_seconds=6, grace_seconds=.1,
                                test_lock_directory=None, command=client)
            # No listener or model is started. Only real process lifetime and the lock are exercised.
            with (patch.object(gpu_run, 'SHARED_LOCK', Path(d) / 'lock'),
                  patch.object(gpu_run, 'serve_command', return_value=server),
                  patch.object(gpu_run, 'wait_for_server'),
                  patch.object(gpu_run, 'check_model_port')):
                with self.assertRaisesRegex(ValueError, 'stopped'):
                    gpu_run.run(args)
            self.assertTrue(job.exists())
            self.assertFalse(Path('/proc', job.read_text()).exists())

    def test_slow_model_list_cannot_outlive_readiness_deadline(self):
        requested = threading.Event()

        class SlowModels(BaseHTTPRequestHandler):
            def do_GET(self):
                requested.set()
                body = b'{"data":[{"id":"keel-local"}]}'
                self.send_response(200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                for byte in body:
                    try:
                        self.wfile.write(bytes([byte]))
                    except OSError:
                        break
                    time.sleep(.05)

            def log_message(self, *args):
                pass

        with tempfile.TemporaryDirectory() as d, HTTPServer(('127.0.0.1', 0), SlowModels) as http:
            thread = threading.Thread(target=http.serve_forever)
            thread.start()
            lock = Path(d) / 'lock'
            args = self.options(local_only=True, timeout_seconds=.35, grace_seconds=.1,
                                test_lock_directory=None, command=['/bin/true'])
            try:
                with (patch.object(gpu_run, 'SHARED_LOCK', lock),
                      patch.object(gpu_run, 'serve_command', return_value=['sleep', '10']),
                      patch.object(gpu_run, 'check_model_port'),
                      patch.object(gpu_run, 'HTTPConnection', side_effect=lambda host, port, timeout:
                                   HTTPConnection(host, http.server_port, timeout=timeout)),
                      patch.object(gpu_run.subprocess, 'Popen', wraps=subprocess.Popen) as spawn):
                    start = time.monotonic()
                    self.assertEqual(gpu_run.run(args), 124)
                    elapsed = time.monotonic() - start
                self.assertTrue(requested.is_set())
                self.assertEqual([call.args[0] for call in spawn.call_args_list], [['sleep', '10']])
                self.assertLess(elapsed, 1.0)  # The complete response takes over 1.4 seconds.
                with lock.open() as handle:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                http.shutdown()
                thread.join()

    def test_expired_batch_does_not_spawn_client_after_readiness(self):
        with tempfile.TemporaryDirectory() as d:
            args = self.options(local_only=True, timeout_seconds=.1, grace_seconds=.1,
                                test_lock_directory=None, command=['/bin/true'])
            with (patch.object(gpu_run, 'SHARED_LOCK', Path(d) / 'lock'),
                  patch.object(gpu_run, 'serve_command', return_value=['sleep', '10']),
                  patch.object(gpu_run, 'check_model_port'),
                  patch.object(gpu_run, 'wait_for_server', side_effect=lambda *_: time.sleep(.15)),
                  patch.object(gpu_run.subprocess, 'Popen', wraps=subprocess.Popen) as spawn):
                self.assertEqual(gpu_run.run(args), 124)
                self.assertEqual([call.args[0] for call in spawn.call_args_list], [['sleep', '10']])

    def test_completed_client_keeps_its_exit_code_at_the_deadline(self):
        for code in (0, 7):
            for monitored in (False, True):
                with self.subTest(code=code, monitored=monitored), patch.object(gpu_run, 'time') as clock:
                    clock.monotonic.return_value = 10.0
                    deadline = 10.105
                    client = Mock()
                    client.poll.return_value = None
                    server = Mock() if monitored else None
                    if server is not None:
                        server.poll.return_value = None

                    def complete(timeout):
                        self.assertAlmostEqual(timeout, .105)
                        # wait observed the exit. The parent resumes at the deadline.
                        clock.monotonic.return_value = deadline
                        return code

                    client.wait.side_effect = complete
                    self.assertEqual(gpu_run.wait_for_client(client, server, deadline), code)

    def test_server_failure_before_client_success_fails_the_batch(self):
        # Release both real children while the wrapper is inside its client wait.
        with (subprocess.Popen(['sh', '-c', 'read line; exit 42'], stdin=subprocess.PIPE) as server,
              subprocess.Popen(['sh', '-c', 'read line; exit 0'], stdin=subprocess.PIPE) as client):
            wait = client.wait
            def finish_in_order(timeout):
                server.communicate(input=b'finish\n', timeout=2)
                self.assertEqual(server.returncode, 42)
                client.stdin.close()
                return wait(timeout=timeout)
            try:
                with patch.object(client, 'wait', side_effect=finish_in_order):
                    with self.assertRaisesRegex(ValueError, 'stopped'):
                        gpu_run.wait_for_client(client, server, time.monotonic() + 3)
            finally:
                client.kill()
                server.kill()

    def test_signal_during_spawn_reaps_the_just_started_process(self):
        popen = subprocess.Popen
        spawned = []
        def interrupted_spawn(*args, **kwargs):
            child = popen(*args, **kwargs)
            spawned.append(child)
            signal.raise_signal(signal.SIGTERM)
            return child
        with tempfile.TemporaryDirectory() as d:
            args = self.options(serve_model=None, local_only=True, timeout_seconds=5,
                                grace_seconds=.1, test_lock_directory=None, command=['sleep', '20'])
            with (patch.object(gpu_run, 'SHARED_LOCK', Path(d) / 'lock'),
                  patch.object(gpu_run.subprocess, 'Popen', side_effect=interrupted_spawn)):
                try:
                    self.assertEqual(gpu_run.run(args), 128 + signal.SIGTERM)
                    self.assertIsNotNone(spawned[0].poll())
                finally:
                    for child in spawned:
                        if child.poll() is None:
                            child.kill()
                        child.wait()

    def test_serve_flags_require_a_server(self):
        p = subprocess.run([sys.executable, str(ROOT / 'scripts/gpu_run.py'), '--local-only',
                            '--no-enable-prefix-caching', '--', sys.executable, '-c', 'print("ran")'],
                           capture_output=True, text=True)
        self.assertNotEqual(p.returncode, 0)
        self.assertNotIn('ran', p.stdout)
