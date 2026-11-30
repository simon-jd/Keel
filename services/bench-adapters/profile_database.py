"""Postgres for a non-C0 eval API. The container name is owned by this package."""
import os
import subprocess
import time
from pathlib import Path

CONTAINER_NAME = 'hfdev-a1-4-pg'
IMAGE = 'pgvector/pgvector:0.8.1-pg17'

# Docker pins this procfs inode to the launcher's lifetime, even across PID reuse.
# As container PID 1, exiting this shell terminates PostgreSQL and its init children.
# Docker --rm then releases this exact container and its anonymous data volume.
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


def profile_database_required(profile):
    return bool(profile) and profile != 'C0'


def start_profile_database(root):
    root = Path(root)
    stop_profile_database()
    try:
        subprocess.run(
            ['docker', 'run', '-d', '--name', CONTAINER_NAME,
             '--rm', '--memory', '512m', '--label', 'project=holdfast', '--label', 'purpose=a1-4-profile',
             '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_DB=holdfast',
             '--mount', f'type=bind,src=/proc/{os.getpid()}/stat,dst=/run/holdfast-owner-stat,readonly',
             '-p', '127.0.0.1::5432', IMAGE, 'bash', '-c', OWNER_WATCH],
            check=True, capture_output=True, text=True)
        for _ in range(60):
            probe = subprocess.run(['docker', 'exec', CONTAINER_NAME, 'psql', '-XAtw',
                                    '-h', '127.0.0.1', '-U', 'postgres', '-d', 'holdfast', '-c', 'SELECT 1'],
                                   check=False, capture_output=True)
            if probe.returncode == 0:
                break
            time.sleep(0.5)
        else:
            raise RuntimeError('PROFILE_DATABASE_UNAVAILABLE')
        port = _published_port()
        _apply_migrations(root)
        return f'postgresql://postgres:postgres@127.0.0.1:{port}/holdfast'
    except subprocess.CalledProcessError:
        stop_profile_database()
        raise RuntimeError('PROFILE_DATABASE_UNAVAILABLE') from None
    except BaseException:
        # local_batch receives no URL when setup is interrupted.
        stop_profile_database()
        raise


def stop_profile_database():
    # The shared GPU lock serializes these launches. Remove only this package's
    # container, including a stale one left by an interrupted earlier batch.
    owned = subprocess.run(
        ['docker', 'ps', '-aq', '--filter', f'name=^/{CONTAINER_NAME}$',
         '--filter', 'label=project=holdfast', '--filter', 'label=purpose=a1-4-profile'],
        check=True, capture_output=True, text=True)
    identity = owned.stdout.strip()
    if identity:
        subprocess.run(['docker', 'rm', '-f', '-v', identity], check=True, capture_output=True)


def _published_port():
    listed = subprocess.run(['docker', 'port', CONTAINER_NAME, '5432/tcp'], check=False, capture_output=True, text=True)
    line = listed.stdout.strip().splitlines()[-1] if listed.returncode == 0 and listed.stdout.strip() else ''
    port = line.rsplit(':', 1)[-1] if line else ''
    if not port.isdigit():
        raise RuntimeError('PROFILE_DATABASE_UNAVAILABLE')
    return port


def migration_names(directory):
    """Every up migration, in filename order. There is no version cap."""
    return sorted(path.name for path in Path(directory).glob('*.up.sql'))


def _apply_migrations(root):
    directory = root / 'packages' / 'db' / 'migrations'
    names = migration_names(directory)
    for name in names:
        sql = (directory / name).read_text()
        applied = subprocess.run(
            ['docker', 'exec', '-i', CONTAINER_NAME, 'psql', '-U', 'postgres', '-d', 'holdfast', '-v', 'ON_ERROR_STOP=1'],
            input=sql, text=True, check=False, capture_output=True)
        if applied.returncode:
            raise RuntimeError('PROFILE_DATABASE_UNAVAILABLE')
