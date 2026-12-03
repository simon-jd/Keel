"""JournalClient counts a job's persisted journal once against the 16 MB evidence cap.

The reserve still serializes records, exchanges and the pending call, then adds 8 MB.
The on-disk journal and its .pending sibling are the same bytes, so they are not
also part of the directory total. Other files under the job directory still are.
"""
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from artifacts import ArtifactLimit
import security_matrix as matrix

CAP = 16_000_000
RESERVE = 8_000_000
MESSAGES = [{'role': 'user', 'content': 'hi'}]


class RecordingOpener:
    """Stand-in transport. Records the request and returns a binding step response."""

    def __init__(self, content='ok'):
        self.requests = []
        self.content = content

    def open(self, request, timeout=None):
        self.requests.append(request)
        payload = json.loads(request.data)
        body = {'action': {'role': 'assistant', 'content': self.content}, 'run_id': payload['run_id'], 'call_id': payload['call_id']}
        return io.BytesIO(json.dumps(body).encode())


def make_client(root):
    host = root / 'host'
    host.mkdir(mode=0o700)
    client = matrix.JournalClient('http://127.0.0.1:9', 'x' * 40, journal=host / 'agent-transport.json', max_calls=64)
    client.opener = RecordingOpener()
    return client


def pending_of(client, messages):
    pending = {'callId': f'{client.run_id}:{client.calls + 1}', 'messages': messages, 'tools': None}
    if client.profile is not None:
        pending['profile'] = client.profile
    return pending


def reserve_body(client, messages):
    return len(json.dumps({'records': client.records, 'exchanges': client.exchanges, 'pending': pending_of(client, messages)}).encode())


def set_reserve_body(client, target, messages=MESSAGES):
    """Persist exchanges whose step-time serialization is exactly target bytes."""
    client.exchanges = [{'request': {'blob': ''}}]
    gap = target - reserve_body(client, messages)
    if gap < 0:
        raise AssertionError(f'wrapper exceeds target {target}')
    client.exchanges = [{'request': {'blob': 'a' * gap}}]
    actual = reserve_body(client, messages)
    if actual != target:
        raise AssertionError(f'reserve body {actual} != {target}')
    client.persist()


def set_file_size(client, target):
    """Persist a journal whose on-disk size is exactly target bytes."""
    client.exchanges = [{'request': {'blob': ''}}]
    client.persist()
    gap = target - client.journal.stat().st_size
    if gap < 0:
        raise AssertionError(f'empty journal exceeds target {target}')
    client.exchanges = [{'request': {'blob': 'a' * gap}}]
    client.persist()
    actual = client.journal.stat().st_size
    if actual != target:
        raise AssertionError(f'journal file {actual} != {target}')


def write_sparse(path, size):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.ftruncate(fd, size)
    finally:
        os.close(fd)


def write_host_json(directory, size):
    """Regular file the size of a security-full host.json, beside the journal."""
    path = directory / 'host.json'
    prefix = b'{"tenantId":"virtual-matrix","file":"host.json","pad":"'
    suffix = b'"}'
    pad = size - len(prefix) - len(suffix)
    if pad < 0:
        raise AssertionError(f'host.json marker exceeds {size}')
    path.write_bytes(prefix + (b'h' * pad) + suffix)
    if path.stat().st_size != size:
        raise AssertionError(f'host.json {path.stat().st_size} != {size}')
    return path


class PersistProbe:
    """os.replace stand-in. Records O, J and P after the pending fsync and before the replace."""

    def __init__(self, client):
        self.client = client
        self.samples = []
        self._replace = os.replace

    def __call__(self, src, dst, *args, **kwargs):
        journal = self.client.journal
        pending = journal.with_suffix('.pending')
        job = journal.parent.parent
        files = [path for path in job.rglob('*') if path.is_file()]
        journal_size = journal.stat().st_size if journal.is_file() else 0
        pending_size = pending.stat().st_size if pending.is_file() else 0
        others = sum(path.stat().st_size for path in files if path != journal and path != pending)
        total = sum(path.stat().st_size for path in files)
        head = b''
        if pending.is_file():
            with pending.open('rb') as stream:
                head = stream.read(160)
        self.samples.append({
            'O': others, 'J': journal_size, 'P': pending_size, 'dir': total,
            'calls': self.client.calls, 'head': head, 'src': Path(src), 'dst': Path(dst),
        })
        return self._replace(src, dst, *args, **kwargs)


def assert_amended_persists(test, client, pre, post):
    """Check-time invariant (a) and persist bounds (b) and (c) for one dispatched step.

    W is len(json.dumps({'runId', 'calls'})) for the calls value in the pre-dispatch journal.
    K is that journal: P measured at the pre-dispatch replace.
    """
    for sample in (pre, post):
        test.assertEqual(sample['O'] + sample['J'] + sample['P'], sample['dir'])
        test.assertEqual(sample['dst'], client.journal)
        test.assertEqual(sample['src'], client.journal.with_suffix('.pending'))
    test.assertEqual(post['calls'], pre['calls'] + 1)
    test.assertEqual(post['J'], pre['P'])
    wrapper = len(json.dumps({'runId': client.run_id, 'calls': pre['calls']}))
    prefix = json.dumps({'runId': client.run_id, 'calls': pre['calls']})[:-1].encode() + b', '
    test.assertTrue(pre['head'].startswith(prefix), pre['head'])
    post_prefix = json.dumps({'runId': client.run_id, 'calls': post['calls']})[:-1].encode() + b', '
    test.assertTrue(post['head'].startswith(post_prefix), post['head'])
    k = pre['P']
    test.assertLessEqual(pre['O'] + k, 8_000_000 + wrapper)
    other, previous, pending = pre['O'], pre['J'], pre['P']
    test.assertLessEqual(other + previous + pending, 16_000_000 + 2 * wrapper - other - (pending - previous))
    other, previous, pending = post['O'], post['J'], post['P']
    test.assertLessEqual(other + previous + pending, 16_000_000 + 2 * wrapper - other + (pending - previous))
    return wrapper, k


class JournalCapTests(unittest.TestCase):
    def test_journals_of_4_05_and_7_mb_reach_the_transport(self):
        # 4.05 MB is past the old double-counted ceiling. 7.0 MB still fits in 16 MB minus the 8 MB reserve.
        for size in (4_050_000, 7_000_000):
            with self.subTest(size=size):
                with tempfile.TemporaryDirectory(prefix='holdfast-evcap-') as directory:
                    client = make_client(Path(directory))
                    set_file_size(client, size)
                    self.assertEqual(client.journal.stat().st_size, size)
                    client.step(MESSAGES)
                    self.assertEqual(len(client.opener.requests), 1)
                    self.assertTrue(client.opener.requests[0].full_url.endswith('/v1/agent/step'))

    def test_over_budget_journal_is_refused_before_persist_or_dispatch(self):
        with tempfile.TemporaryDirectory(prefix='holdfast-evcap-') as directory:
            client = make_client(Path(directory))
            # other files are absent, so a serialized body of 8_000_001 plus the reserve exceeds 16 MB.
            set_reserve_body(client, CAP - RESERVE + 1)
            before = client.journal.read_bytes()
            with self.assertRaises(ArtifactLimit) as caught:
                client.step(MESSAGES)
            self.assertEqual(str(caught.exception), 'MATRIX_EVIDENCE_LIMIT')
            self.assertEqual(client.journal.read_bytes(), before)
            self.assertEqual(client.opener.requests, [])
            self.assertFalse(client.journal.with_suffix('.pending').exists())

    def test_sibling_file_lowers_the_budget_by_its_size(self):
        sibling = 6_000_000
        allowance = CAP - RESERVE
        cases = (
            (0, allowance, True),
            (0, allowance + 1, False),
            (sibling, allowance - sibling, True),
            (sibling, allowance - sibling + 1, False),
        )
        for sibling_size, body, reaches in cases:
            with self.subTest(sibling=sibling_size, body=body, reaches=reaches):
                with tempfile.TemporaryDirectory(prefix='holdfast-evcap-') as directory:
                    root = Path(directory)
                    client = make_client(root)
                    set_reserve_body(client, body)
                    if sibling_size:
                        write_sparse(root / 'local-transport.json', sibling_size)
                    before = client.journal.read_bytes()
                    if reaches:
                        client.step(MESSAGES)
                        self.assertEqual(len(client.opener.requests), 1)
                    else:
                        with self.assertRaises(ArtifactLimit) as caught:
                            client.step(MESSAGES)
                        self.assertEqual(str(caught.exception), 'MATRIX_EVIDENCE_LIMIT')
                        self.assertEqual(client.journal.read_bytes(), before)
                        self.assertEqual(client.opener.requests, [])
                        self.assertFalse(client.journal.with_suffix('.pending').exists())

    def test_sibling_in_the_journal_directory_lowers_the_budget_by_its_size(self):
        # agent-transport.json and local-transport.json share a directory on the tau2 path.
        # A sum that skips every file in that directory would not move this allowance.
        sibling = 6_000_000
        allowance = CAP - RESERVE
        for body, reaches in ((allowance - sibling, True), (allowance - sibling + 1, False)):
            with self.subTest(body=body, reaches=reaches):
                with tempfile.TemporaryDirectory(prefix='holdfast-evcap-') as directory:
                    client = make_client(Path(directory))
                    set_reserve_body(client, body)
                    write_sparse(client.journal.parent / 'local-transport.json', sibling)
                    before = client.journal.read_bytes()
                    if reaches:
                        client.step(MESSAGES)
                        self.assertEqual(len(client.opener.requests), 1)
                    else:
                        with self.assertRaises(ArtifactLimit) as caught:
                            client.step(MESSAGES)
                        self.assertEqual(str(caught.exception), 'MATRIX_EVIDENCE_LIMIT')
                        self.assertEqual(client.journal.read_bytes(), before)
                        self.assertEqual(client.opener.requests, [])
                        self.assertFalse(client.journal.with_suffix('.pending').exists())

    def test_leftover_pending_sibling_is_not_counted(self):
        with tempfile.TemporaryDirectory(prefix='holdfast-evcap-') as directory:
            client = make_client(Path(directory))
            set_file_size(client, 1_000_000)
            # A crashed writer can leave this client's .pending beside the journal. It is the same
            # evidence as the journal the reserve already serializes, so it must not lower the budget.
            write_sparse(client.journal.with_suffix('.pending'), 9_000_000)
            client.step(MESSAGES)
            self.assertEqual(len(client.opener.requests), 1)

    def test_directory_stays_within_cap_while_old_and_pending_coexist(self):
        # Grow by large steps until the cap refuses. Measure after .pending is fsynced and before replace.
        # Each dispatched step must meet the amended check-time and persist bounds. On this 500,000-byte
        # grid the directory also stays within 16,000,000, and the coexist window still passes 12,000,000.
        chunk = 500_000
        with tempfile.TemporaryDirectory(prefix='holdfast-evcap-') as directory:
            client = make_client(Path(directory))
            probe = PersistProbe(client)
            with patch('os.replace', probe):
                refused = False
                while client.calls < client.max_calls:
                    before = client.journal.read_bytes() if client.journal.exists() else None
                    sent = len(client.opener.requests)
                    try:
                        client.step([{'role': 'user', 'content': 'c' * chunk}])
                    except ArtifactLimit as error:
                        self.assertEqual(str(error), 'MATRIX_EVIDENCE_LIMIT')
                        after = client.journal.read_bytes() if client.journal.exists() else None
                        self.assertEqual(after, before)
                        self.assertEqual(len(client.opener.requests), sent)
                        self.assertFalse(client.journal.with_suffix('.pending').exists())
                        refused = True
                        break
                self.assertTrue(refused, 'cap did not refuse within max_calls')
            samples = probe.samples
            sizes = [sample['dir'] for sample in samples]
            coexist = [sample['dir'] for sample in samples if sample['J'] and sample['P']]
            self.assertTrue(coexist, 'persist never held the journal and .pending together')
            self.assertLessEqual(max(sizes), CAP)
            self.assertLessEqual(max(coexist), CAP)
            # The corrected budget is about 8 MB, so the coexist window has to pass the old 4 MB ceiling.
            self.assertGreater(max(coexist), 12_000_000)
            self.assertEqual(len(samples) % 2, 0, 'each dispatched step persists twice')
            self.assertGreaterEqual(len(samples), 2)
            for index in range(0, len(samples), 2):
                with self.subTest(step=index // 2):
                    assert_amended_persists(self, client, samples[index], samples[index + 1])

    def test_boundary_step_meets_the_amended_disk_bound(self):
        # Step-time body B is exactly 8_000_000 - O, so the check dispatches and the boundary is hit.
        # The next byte is refused before persist and before any request. host.json sits in the
        # journal directory (host/host.json under the job directory), the size of a security-full host.json.
        dispatched = (
            (0, 'x' * 8_736, True),
            (1_422, 'x' * 8_736, False),
            (0, 'ok', False),
        )
        for other, content, require_overshoot in dispatched:
            with self.subTest(other=other, content=len(content), overshoot=require_overshoot):
                with tempfile.TemporaryDirectory(prefix='holdfast-evcap-') as directory:
                    client = make_client(Path(directory))
                    if other:
                        write_host_json(client.journal.parent, other)
                    body = 8_000_000 - other
                    set_reserve_body(client, body)
                    self.assertEqual(reserve_body(client, MESSAGES), body)
                    client.opener = RecordingOpener(content)
                    probe = PersistProbe(client)
                    with patch('os.replace', probe):
                        client.step(MESSAGES)
                    self.assertEqual(len(client.opener.requests), 1)
                    self.assertTrue(client.opener.requests[0].full_url.endswith('/v1/agent/step'))
                    self.assertEqual(len(probe.samples), 2)
                    pre, post = probe.samples
                    wrapper, k = assert_amended_persists(self, client, pre, post)
                    self.assertEqual(pre['O'], other)
                    self.assertEqual(post['O'], other)
                    self.assertEqual(k - body, wrapper)
                    self.assertEqual(pre['O'] + k, 8_000_000 + wrapper)
                    self.assertLessEqual(wrapper, 64)
                    if require_overshoot:
                        # O = 0 and an 8,736-byte response: the post-dispatch directory is above 16,000,000.
                        self.assertGreater(post['dir'], 16_000_000)
        for other in (0, 1_422):
            with self.subTest(other=other, over_by=1):
                with tempfile.TemporaryDirectory(prefix='holdfast-evcap-') as directory:
                    client = make_client(Path(directory))
                    if other:
                        write_host_json(client.journal.parent, other)
                    set_reserve_body(client, 8_000_000 - other + 1)
                    before = client.journal.read_bytes()
                    with self.assertRaises(ArtifactLimit) as caught:
                        client.step(MESSAGES)
                    self.assertEqual(str(caught.exception), 'MATRIX_EVIDENCE_LIMIT')
                    self.assertEqual(client.journal.read_bytes(), before)
                    self.assertEqual(client.opener.requests, [])
                    self.assertFalse(client.journal.with_suffix('.pending').exists())


if __name__ == '__main__':
    unittest.main()
