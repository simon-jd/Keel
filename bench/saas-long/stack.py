"""Services a SaaS-Long client needs besides vLLM: Postgres and the loop-mode host.

Both run in the foreground of the client that `scripts/gpu_run.py --serve-model ...` launched, and
both stop when it ends: the client stops them in `finally`; gpu_run kills the client's process
group (the host included) on timeout or signal; the database container watches the client's
/proc stat entry and exits with it (the profile_database.py technique), and Docker --rm removes it.
"""
import json
import os
from pathlib import Path
import secrets
import select
import signal
import subprocess
import time

ROOT = Path(__file__).resolve().parents[2]
CONTAINER = 'hfdev-a5-0-saas-pg'
PURPOSE = 'a5-0-saas-long'
IMAGE = 'pgvector/pgvector:0.8.1-pg17'
OWNER_WATCH = """
docker-entrypoint.sh postgres &
server=$!
while kill -0 "$server" 2>/dev/null; do
    IFS= read -r stat < /run/holdfast-owner-stat || exit 0
    case "${stat##*) }" in Z*|X*) exit 0 ;; esac
    sleep 0.25
done
wait "$server"
"""


class StackError(RuntimeError):
    pass


def _docker(*args, check=True, **kwargs):
    return subprocess.run(['docker', *args], check=check, capture_output=True, text=True, **kwargs)


class Database:
    """A migrated pgvector Postgres on a random loopback port, owned by this process."""

    def __init__(self, name=CONTAINER):
        self.name = name
        self.url = None

    def start(self):
        self.stop()
        try:
            _docker('run', '-d', '--name', self.name, '--rm', '--memory', '512m',
                    '--label', 'project=holdfast', '--label', f'purpose={PURPOSE}',
                    '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_DB=holdfast',
                    '--mount', f'type=bind,src=/proc/{os.getpid()}/stat,dst=/run/holdfast-owner-stat,readonly',
                    '-p', '127.0.0.1::5432', IMAGE, 'bash', '-c', OWNER_WATCH)
            for _ in range(120):
                probe = _docker('exec', self.name, 'psql', '-XAtw', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'holdfast',
                                '-c', 'SELECT 1', check=False)
                if probe.returncode == 0:
                    break
                time.sleep(0.5)
            else:
                raise StackError('DATABASE_UNAVAILABLE')
            port = _docker('port', self.name, '5432/tcp').stdout.strip().splitlines()[-1].rsplit(':', 1)[-1]
            if not port.isdigit():
                raise StackError('DATABASE_UNAVAILABLE')
            migrations = ROOT / 'packages/db/migrations'
            for path in sorted(migrations.glob('*.up.sql')):
                applied = _docker('exec', '-i', self.name, 'psql', '-U', 'postgres', '-d', 'holdfast', '-v', 'ON_ERROR_STOP=1',
                                  input=path.read_text(), check=False)
                if applied.returncode:
                    raise StackError(f'MIGRATION_FAILED {path.name}')
            self.url = f'postgresql://postgres:postgres@127.0.0.1:{port}/holdfast'
            return self.url
        except BaseException:
            self.stop()
            raise

    def stop(self):
        owned = _docker('ps', '-aq', '--filter', f'name=^/{self.name}$', '--filter', 'label=project=holdfast',
                        '--filter', f'label=purpose={PURPOSE}').stdout.strip()
        if owned:
            _docker('rm', '-f', '-v', owned)
        self.url = None


class Host:
    """bench/saas-long/host/src/main.ts: fixtures, the four MCP servers and the sessions API."""

    def __init__(self, out_dir, world_path, database_url, case_statuses=('New', 'Closed'), port=18080, gateway=False):
        self.out_dir = Path(out_dir)
        self.world_path = Path(world_path)
        self.database_url = database_url
        self.case_statuses = case_statuses
        self.port = port
        self.gateway = gateway
        self.process = None
        self.ready = None
        self.token = None

    def start(self, timeout=180):
        vllm_token_file = os.environ.get('HOLDFAST_VLLM_TOKEN_FILE')
        if not vllm_token_file:
            raise StackError('HOLDFAST_VLLM_TOKEN_FILE missing: run under scripts/gpu_run.py --serve-model')
        private = self.out_dir / '.host'
        private.mkdir(mode=0o700, exist_ok=True)
        token_file = private / 'api-token'
        fd = os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w') as stream:
            self.token = secrets.token_hex(32)
            stream.write(self.token)
        span_file = self.out_dir / f'spans-{time.time_ns()}.jsonl'
        self.span_file = span_file
        env = {**os.environ, 'HOLDFAST_DATABASE_URL': self.database_url, 'HOLDFAST_TOKEN_FILE': str(token_file),
               'HOLDFAST_SPAN_FILE': str(span_file), 'HOLDFAST_MODEL_LOG': str(self.out_dir / 'model-io.jsonl'),
               'PYTHONDONTWRITEBYTECODE': '1'}
        self.log = open(self.out_dir / 'host.log', 'ab')
        self.process = subprocess.Popen(
            [str(ROOT / 'node_modules/.bin/tsx'), str(ROOT / 'bench/saas-long/host/src/main.ts'), '--world', str(self.world_path),
             '--case-statuses', ','.join(self.case_statuses), '--port', str(self.port), *(['--gateway'] if self.gateway else [])],
            cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=self.log)
        deadline = time.monotonic() + timeout
        buffer = b''
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise StackError(f'HOST_EXITED {self.process.returncode}: see {self.out_dir / "host.log"}')
            ready, _, _ = select.select([self.process.stdout], [], [], 0.5)
            if not ready:
                continue
            chunk = os.read(self.process.stdout.fileno(), 65536)
            buffer += chunk
            if b'\n' in buffer:
                line = buffer.split(b'\n', 1)[0]
                event = json.loads(line)
                if event.get('event') != 'host_ready':
                    raise StackError(f'HOST_UNEXPECTED_OUTPUT {line[:200]!r}')
                self.ready = event
                return event
        raise StackError('HOST_START_TIMEOUT')

    def stop(self, grace=15):
        if self.process is None:
            return
        if self.process.poll() is None:
            self.process.send_signal(signal.SIGTERM)
            try:
                self.process.wait(timeout=grace)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.log.close()
        self.process = None
