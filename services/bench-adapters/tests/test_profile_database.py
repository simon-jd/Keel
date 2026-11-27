"""The eval launcher starts a database only for a non-C0 profile."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


class ProfileDatabaseTests(unittest.TestCase):
    def test_only_a_non_c0_profile_needs_the_database(self):
        from profile_database import CONTAINER_NAME, profile_database_required
        self.assertTrue(CONTAINER_NAME.startswith('hfdev-a1-4-'))
        self.assertFalse(profile_database_required(None))
        self.assertFalse(profile_database_required(''))
        self.assertFalse(profile_database_required('C0'))
        self.assertTrue(profile_database_required('C1'))
        self.assertTrue(profile_database_required('C1j'))

    def test_start_uses_the_owned_container_and_migrations(self):
        import profile_database
        calls = []

        def run(command, check=False, capture_output=False, text=False, input=None):
            calls.append((command, input))
            class Result:
                returncode = 0
                stdout = '127.0.0.1:54321\n' if command[:3] == ['docker', 'port', profile_database.CONTAINER_NAME] else ''
                stderr = ''
            return Result()

        with patch.object(profile_database.subprocess, 'run', side_effect=run), patch.object(profile_database.time, 'sleep'):
            url = profile_database.start_profile_database(Path(__file__).resolve().parents[3])
        self.assertEqual(url, 'postgresql://postgres:postgres@127.0.0.1:54321/holdfast')
        started = next(command for command, _sql in calls if command[:2] == ['docker', 'run'])
        self.assertEqual(started[:4], ['docker', 'run', '-d', '--name'])
        self.assertIn(profile_database.CONTAINER_NAME, started)
        self.assertIn(profile_database.IMAGE, started)
        applied = [sql for _command, sql in calls if isinstance(sql, str)]
        self.assertGreaterEqual(len(applied), 5)
        self.assertTrue(any('CREATE TABLE' in sql or 'create table' in sql.lower() for sql in applied))

    def test_migrations_include_every_up_sql(self):
        from profile_database import migration_names
        with tempfile.TemporaryDirectory(prefix='holdfast-a14-migrations-') as directory:
            root = Path(directory)
            (root / '0005_keep.up.sql').write_text('select 1;')
            (root / '0006_later.up.sql').write_text('select 2;')
            (root / '0007_skip.down.sql').write_text('select 3;')
            self.assertEqual(migration_names(root), ['0005_keep.up.sql', '0006_later.up.sql'])
