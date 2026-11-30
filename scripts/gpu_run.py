#!/usr/bin/env python3
"""Queue local GPU batches under a shared flock and clean only their process groups."""
import argparse
import fcntl
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'services/bench-adapters'))
from local_models import MODELS, vllm_server_command

SHARED_LOCK = Path('/var/tmp/rtx4090.lock')


class Stopped(Exception):
    def __init__(self, signum):
        self.signum = signum


def stop(signum, _frame):
    raise Stopped(signum)


def terminate_group(process, grace):
    # The child was started in a fresh session. Never enumerate/kill unrelated GPU processes.
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        process.wait()
        return
    deadline = time.monotonic() + grace
    while time.monotonic() < deadline:
        process.poll()
        try:
            os.killpg(process.pid, 0)
        except ProcessLookupError:
            break
        time.sleep(min(.02, max(0, deadline - time.monotonic())))
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    process.wait()


def lock_path(test_directory):
    if test_directory is None:
        return SHARED_LOCK
    directory = Path(test_directory)
    info = directory.lstat()
    if (directory.is_symlink() or not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700
            or not directory.name.startswith('holdfast-gpu-test-')
            or not directory.resolve().is_relative_to(Path('/tmp').resolve())):
        raise ValueError('Test lock must be in an owned private /tmp/holdfast-gpu-test-* directory.')
    return directory / 'rtx4090.lock'


def local_environment():
    env = dict(os.environ)
    for name in list(env):
        if name.endswith('_API_KEY') or name in {'AZURE_OPENAI_ENDPOINT', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_ORG_ID'}:
            del env[name]
    shared = Path.home() / '.cache/huggingface'
    local = Path(__file__).resolve().parents[1] / '.tools/gpu-cache'
    env.update(HF_HOME=str(shared),
               HF_HUB_CACHE=str(shared / 'hub'), HUGGINGFACE_HUB_CACHE=str(shared / 'hub'),
               TRANSFORMERS_CACHE=str(shared / 'hub'), HF_XET_CACHE=str(shared / 'xet'),
               HF_ASSETS_CACHE=str(shared / 'assets'), HF_MODULES_CACHE=str(local / 'modules'),
               VLLM_CACHE_ROOT=str(local / 'vllm'), TRITON_CACHE_DIR=str(local / 'triton'),
               TORCHINDUCTOR_CACHE_DIR=str(local / 'inductor'), CUDA_CACHE_PATH=str(local / 'cuda'),
               XDG_CACHE_HOME=str(local / 'xdg'), NUMBA_CACHE_DIR=str(local / 'numba'),
               PYTHONDONTWRITEBYTECODE='1',
               OPENAI_BASE_URL='http://127.0.0.1:18000/v1',
               ANTHROPIC_BASE_URL='http://127.0.0.1:18000')
    return env


def serve_command(args):
    python = str(ROOT / '.tools/vllm-venv/bin/python')
    if args.serve_model in MODELS:
        command = vllm_server_command(python, MODELS[args.serve_model], args.max_num_seqs or 1)
    else:
        # Preserve the native model name and defaults for existing path/repository callers.
        command = [python, '-m', 'vllm.entrypoints.openai.api_server', '--model', args.serve_model,
                   '--gpu-memory-utilization', '0.80', '--host', '127.0.0.1', '--port', '18000']
        if args.max_num_seqs is not None:
            command += ['--max-num-seqs', str(args.max_num_seqs)]
    if args.prefix_caching is not None:
        command.append('--enable-prefix-caching' if args.prefix_caching else '--no-enable-prefix-caching')
    if args.prompt_tokens_details:
        command.append('--enable-prompt-tokens-details')
    return command


def check_model_port():
    # Never accept readiness from an already running service.
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        probe.bind(('127.0.0.1', 18000))


def wait_for_server(server, deadline, token):
    path = '/v1/models' if token else '/health'
    headers = {'Authorization': 'Bearer ' + token} if token else {}
    def timed_out(_signum, _frame):
        raise subprocess.TimeoutExpired('vLLM startup', 0)

    # HTTPConnection's socket timeout is per read. Bound headers and body together,
    # even if the server sends another byte before each socket timeout.
    previous = signal.signal(signal.SIGALRM, timed_out)
    try:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired('vLLM startup', 0)
        signal.setitimer(signal.ITIMER_REAL, remaining)
        while time.monotonic() < deadline:
            if server.poll() is not None:
                raise ValueError('Local vLLM stopped before readiness.')
            conn = HTTPConnection('127.0.0.1', 18000, timeout=.5)
            try:
                conn.request('GET', path, headers=headers)
                with conn.getresponse() as response:
                    if response.status == 200 and (not token or any(
                        entry['id'] == 'keel-local' for entry in json.load(response)['data']
                    )):
                        return
            except (OSError, HTTPException):
                pass
            finally:
                conn.close()
            time.sleep(.1)
        raise subprocess.TimeoutExpired('vLLM startup', 0)
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def wait_for_client(child, server, deadline):
    code = child.poll()
    while True:
        if server is not None and server.poll() is not None:
            raise ValueError('Local vLLM stopped during the client batch.')
        if code is not None:
            return code
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired('GPU client', 0)
        try:
            code = child.wait(timeout=min(.25, remaining) if server is not None else remaining)
        except subprocess.TimeoutExpired:
            if server is None:
                raise


def run(args):
    if not args.local_only:
        raise ValueError('Explicit --local-only required; paid batches must use budget.py first and Task8 adapters.')
    if not 0 < args.timeout_seconds <= 14400 or not 0 < args.grace_seconds <= 30:
        raise ValueError('Timeout must be positive and at most four hours; grace at most 30 seconds.')
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if not command:
        raise ValueError('A finite batch command is required.')
    if args.max_num_seqs is not None and not 1 <= args.max_num_seqs <= 32:
        raise ValueError('Maximum simultaneous sequences must be between 1 and 32.')
    if not args.serve_model and (args.max_num_seqs is not None or args.prefix_caching is not None or args.prompt_tokens_details):
        raise ValueError('vLLM options require --serve-model.')
    path = lock_path(args.test_lock_directory)
    children = []
    launching = False
    pending_signal = None

    def on_signal(signum, frame):
        nonlocal pending_signal
        if launching:
            pending_signal = signum
        else:
            stop(signum, frame)

    def start_owned(argv, env):
        # A handled signal can arrive after fork but before Popen returns the PID.
        nonlocal launching
        launching = True
        try:
            if time.monotonic() >= deadline:
                raise subprocess.TimeoutExpired('GPU batch', 0)
            child = subprocess.Popen(argv, env=env, start_new_session=True)
            children.append(child)
        finally:
            launching = False
        if pending_signal is not None:
            raise Stopped(pending_signal)
        return child

    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, on_signal)
    with os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o666), 'a+') as lock:
        # Acquisition time is outside occupancy time. No GPU command starts until lock acquisition.
        fcntl.flock(lock, fcntl.LOCK_EX)
        env = local_environment()
        deadline = time.monotonic() + args.timeout_seconds
        server = None
        private = None
        try:
            if args.serve_model:
                if args.test_lock_directory:
                    raise ValueError('vLLM cannot run under an isolated test lock.')
                check_model_port()
                server_env = dict(env, HF_HUB_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1',
                                  VLLM_NO_USAGE_STATS='1', DO_NOT_TRACK='1')
                libs = ROOT / '.tools/vllm-venv/lib/python3.12/site-packages/nvidia'
                server_env['LD_LIBRARY_PATH'] = os.pathsep.join([
                    str(libs / 'cudnn/lib'), str(libs / 'nccl/lib'), '/usr/local/cuda/lib64',
                    *filter(None, [env.get('LD_LIBRARY_PATH')]),
                ])
                token = None
                if args.serve_model in MODELS:
                    private = tempfile.TemporaryDirectory(prefix='holdfast-local-model-')
                    token = secrets.token_hex(32)
                    token_file = Path(private.name) / 'model-token'
                    fd = os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                    with os.fdopen(fd, 'w') as stream:
                        stream.write(token)
                    env['HOLDFAST_VLLM_TOKEN_FILE'] = str(token_file)
                    server_env['VLLM_API_KEY'] = token
                server = start_owned(serve_command(args), server_env)
                wait_for_server(server, min(deadline, time.monotonic() + 300), token)
                if server.poll() is not None:
                    raise ValueError('Local vLLM stopped before client launch.')
            child = start_owned(command, env)
            code = wait_for_client(child, server, deadline)
            return code if code >= 0 else 128 - code
        except subprocess.TimeoutExpired:
            return 124
        except Stopped as error:
            return 128 + error.signum
        finally:
            # Ignore repeated termination while cleaning; still escalate every owned group to KILL.
            for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
                signal.signal(signum, signal.SIG_IGN)
            for child in reversed(children):
                terminate_group(child, args.grace_seconds)
            if private is not None:
                private.cleanup()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--local-only', action='store_true')
    parser.add_argument('--timeout-seconds', type=float, default=14400)
    parser.add_argument('--grace-seconds', type=float, default=5)
    parser.add_argument('--test-lock-directory', help='CPU-only tests: owned mode-0700 /tmp/holdfast-gpu-test-* directory')
    parser.add_argument('--serve-model', help='Serve a registered route (e.g. qwen3-8b-awq) or native local model using .tools/vllm-venv. '
                             'Registered routes expose keel-local and pass HOLDFAST_VLLM_TOKEN_FILE to the command.')
    parser.add_argument('--enable-prefix-caching', action=argparse.BooleanOptionalAction, dest='prefix_caching', default=None)
    parser.add_argument('--enable-prompt-tokens-details', dest='prompt_tokens_details', action='store_true')
    parser.add_argument('--max-num-seqs', type=int)
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    try:
        return run(args)
    except Stopped as error:
        return 128 + error.signum
    except (ValueError, OSError) as error:
        print(f'GPU batch denied: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
