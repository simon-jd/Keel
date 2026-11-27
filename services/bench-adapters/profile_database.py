"""Postgres for a non-C0 eval API. The container name is owned by this package."""
import subprocess
import time
from pathlib import Path

CONTAINER_NAME = 'hfdev-a1-4-pg'
IMAGE = 'pgvector/pgvector:0.8.1-pg17'


def profile_database_required(profile):
    return bool(profile) and profile != 'C0'


def start_profile_database(root):
    root = Path(root)
    stop_profile_database()
    started = subprocess.run(
        ['docker', 'run', '-d', '--name', CONTAINER_NAME,
         '--label', 'project=holdfast', '--label', 'purpose=a1-4-profile',
         '-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_DB=holdfast',
         '-p', '127.0.0.1::5432', IMAGE],
        check=False, capture_output=True, text=True)
    if started.returncode:
        stop_profile_database()
        raise RuntimeError('PROFILE_DATABASE_UNAVAILABLE')
    ready = False
    for _ in range(60):
        probe = subprocess.run(['docker', 'exec', CONTAINER_NAME, 'pg_isready', '-U', 'postgres'], check=False, capture_output=True, text=True)
        if probe.returncode == 0:
            ready = True
            break
        time.sleep(0.5)
    if not ready:
        stop_profile_database()
        raise RuntimeError('PROFILE_DATABASE_UNAVAILABLE')
    port = _published_port()
    _apply_migrations(root)
    return f'postgresql://postgres:postgres@127.0.0.1:{port}/holdfast'


def stop_profile_database():
    subprocess.run(['docker', 'rm', '-f', CONTAINER_NAME], check=False, capture_output=True, text=True)


def _published_port():
    listed = subprocess.run(['docker', 'port', CONTAINER_NAME, '5432/tcp'], check=False, capture_output=True, text=True)
    line = listed.stdout.strip().splitlines()[-1] if listed.returncode == 0 and listed.stdout.strip() else ''
    port = line.rsplit(':', 1)[-1] if line else ''
    if not port.isdigit():
        stop_profile_database()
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
            stop_profile_database()
            raise RuntimeError('PROFILE_DATABASE_UNAVAILABLE')
