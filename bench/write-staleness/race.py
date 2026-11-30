"""Apply one benchmark edit at a boundary signalled by the workload host.

Read the JSON instruction on stdin. Runner grants are short-lived, operator-issued
and bound to the existing workspace. They never enter argv or the result.
"""
import json
import re
import subprocess
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]


def fixture_edit(job):
    origin = job['origin']
    url = urlsplit(origin)
    if url.scheme != 'http' or url.hostname not in ('127.0.0.1', 'localhost', '::1') or url.path not in ('', '/'):
        raise ValueError('expected a local fixture origin')
    mutation = job['mutation']
    if not isinstance(mutation, dict) or not mutation or set(mutation) & {'etag', 'SystemModstamp', 'Id', 'id', 'calendarId'}:
        raise ValueError('supply a substantive edit; the fixture owns identity and version fields')
    uri = job['resource']
    case = re.fullmatch(r'sfdc://Case/(500[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?)', uri)
    event = re.fullmatch(r'calendar://([A-Za-z0-9_.@+-]+)/events/([A-Za-z0-9_-]+)', uri)
    if case:
        version = job.get('apiVersion', 'v66.0')
        if not re.fullmatch(r'v[0-9]+\.[0-9]+', version):
            raise ValueError('invalid fixture API version')
        target = f'/services/data/{version}/sobjects/Case/{case[1]}'
        stale_header = {'If-Unmodified-Since': 'invalid'}
    elif event:
        target = f'/calendar/v3/calendars/{quote(event[1], safe="")}/events/{event[2]}'
        stale_header = {'If-Match': '"holdfast-deliberately-unmatched"'}
    else:
        raise ValueError('unsupported fixture resource')

    def request(path, body, method, headers):
        req = Request(origin.rstrip('/') + path, data=json.dumps(body).encode(), method=method,
                      headers={'Content-Type': 'application/json', **headers})
        with urlopen(req, timeout=5) as response:
            return json.load(response)

    armed = request('/admin/race', {'resource': uri, 'mutation': job['mutation']}, 'POST', {})
    if armed != {'armed': True}:
        raise RuntimeError('race was not armed')
    # At ii the agent's write consumes the one-shot edit. For i/iii make
    # it visible immediately by sending a write that cannot itself commit.
    if job['timing'] != 'ii':
        try:
            request(target, {}, 'PATCH', {'Authorization': 'Bearer benchmark-competitor', **stale_header})
        except HTTPError as exc:
            if exc.code != 412:
                raise
        else:
            raise RuntimeError('fixture boundary write unexpectedly succeeded')
    return {'actor': 'competitor', 'resource': uri, 'timing': job['timing'],
            'state': 'armed' if job['timing'] == 'ii' else 'applied'}


def inject(job):
    if job['timing'] not in ('i', 'ii', 'iii'):
        raise ValueError('invalid timing')
    if job['plane'] == 'fixtures':
        return fixture_edit(job)
    if job['plane'] != 'runner':
        raise ValueError('invalid plane')
    result = subprocess.run([ROOT / 'node_modules/.bin/tsx', ROOT / 'workloads/coding/raceWriter.ts'],
                            cwd=ROOT, input=json.dumps(job), capture_output=True, text=True, timeout=25)
    if result.returncode:
        raise RuntimeError('competing runner operation failed: ' + result.stderr[-500:])
    return json.loads(result.stdout)


if __name__ == '__main__':
    print(json.dumps(inject(json.load(sys.stdin))))

