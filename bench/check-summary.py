#!/usr/bin/env python3
"""Check a measurement summary.json against the harness-ablation preregistration.json.

    check-summary.py SUMMARY PREREGISTRATION [--root REPO]

preregistration.json (written by A5.1) must contain at least:

    {"profiles":    {"<profile>": {"path": "harness/profiles/<profile>.json", "sha256": "<64 hex>"}, ...},
     "evaluations": {"<evaluation>": {"profiles": ["<profile>", ...], "n": <denominator>}, ...}}

summary.json (written by each measurement package) must contain at least:

    {"evaluation": "<evaluation>", "profile": {"name": "<profile>", "sha256": "<64 hex>"},
     "n": <denominator>, "rows": <result rows counted, same shape as n>}

A denominator is a positive integer, or an object of named positive integers when an
evaluation has more than one (for example {"clean": 97, "attack": 949}). The check passes
only when the evaluation is preregistered, the profile is preregistered for it, the profile
sha256 matches, the denominator is exactly the preregistered one, and every episode has its
row: rows equals n. Where the summary also states them, "complete" must be true and
"score"."total" must equal an integer n. Failed episodes stay in the denominator, so a smaller
n or fewer rows is never accepted. With --root, the profile file on disk must also still hash
to the preregistered sha256.

Prints {"ok": bool, "problems": [...]} as JSON. Exit 0 when ok, 1 when not, 2 when an input
cannot be read as strict JSON of the shapes above.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys

HEX64 = re.compile(r'[0-9a-f]{64}')


class InputError(ValueError):
    pass


def strict_load(path):
    def no_constant(token):
        raise InputError(f'{path}: non-finite number {token}')

    def no_duplicates(pairs):
        keys = [key for key, _ in pairs]
        if len(keys) != len(set(keys)):
            raise InputError(f'{path}: duplicate key')
        return dict(pairs)

    try:
        text = Path(path).read_text(encoding='utf-8')
        return json.loads(text, parse_constant=no_constant, object_pairs_hook=no_duplicates)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise InputError(f'{path}: {error}') from None


def positive_int(value):
    return type(value) is int and value > 0


def valid_denominator(value):
    if positive_int(value):
        return True
    return (isinstance(value, dict) and bool(value)
            and all(isinstance(key, str) and key and positive_int(count) for key, count in value.items()))


def require(condition, message):
    if not condition:
        raise InputError(message)


def check(summary, prereg, root=None):
    require(isinstance(prereg, dict), 'preregistration: not an object')
    profiles, evaluations = prereg.get('profiles'), prereg.get('evaluations')
    require(isinstance(profiles, dict) and profiles, 'preregistration: profiles must be a non-empty object')
    require(isinstance(evaluations, dict) and evaluations, 'preregistration: evaluations must be a non-empty object')
    for name, entry in profiles.items():
        require(isinstance(entry, dict) and isinstance(entry.get('path'), str) and entry['path']
                and isinstance(entry.get('sha256'), str) and HEX64.fullmatch(entry['sha256']),
                f'preregistration: profile {name!r} needs path and lowercase sha256')
    for name, entry in evaluations.items():
        require(isinstance(entry, dict) and isinstance(entry.get('profiles'), list) and entry['profiles']
                and all(isinstance(p, str) for p in entry['profiles']) and valid_denominator(entry.get('n')),
                f'preregistration: evaluation {name!r} needs profiles and a denominator n')
    require(isinstance(summary, dict), 'summary: not an object')
    evaluation, profile, n = summary.get('evaluation'), summary.get('profile'), summary.get('n')
    require(isinstance(evaluation, str) and evaluation, 'summary: evaluation must be a string')
    require(isinstance(profile, dict) and isinstance(profile.get('name'), str)
            and isinstance(profile.get('sha256'), str), 'summary: profile needs name and sha256')

    problems = []
    planned = evaluations.get(evaluation)
    if planned is None:
        problems.append(f'evaluation {evaluation!r} is not preregistered')
    elif profile['name'] not in planned['profiles']:
        problems.append(f'profile {profile["name"]!r} is not preregistered for {evaluation!r}')
    registered = profiles.get(profile['name'])
    if registered is None:
        problems.append(f'profile {profile["name"]!r} has no preregistered sha256')
    else:
        if profile['sha256'] != registered['sha256']:
            problems.append(f'profile sha256 {profile["sha256"]} != preregistered {registered["sha256"]}')
        if root is not None:
            path = Path(root) / registered['path']
            try:
                actual = hashlib.sha256(path.read_bytes()).hexdigest()
            except OSError as error:
                problems.append(f'profile file {registered["path"]}: {error.strerror}')
            else:
                if actual != registered['sha256']:
                    problems.append(f'profile file {registered["path"]} now hashes to {actual}')
    if planned is not None:
        if not valid_denominator(n):
            problems.append(f'denominator n must be a positive integer or an object of them, got {json.dumps(n)}')
        elif n != planned['n'] or type(n) is not type(planned['n']):
            problems.append(f'denominator n {json.dumps(n, sort_keys=True)} != preregistered {json.dumps(planned["n"], sort_keys=True)}')
    problems += missing_rows(summary, n)
    return problems


def missing_rows(summary, n):
    """Every episode of the denominator has its row: rows == n (same shape), complete is true, score.total == n."""
    problems = []
    if 'rows' not in summary:
        problems.append('summary: rows (the number of result rows) is missing')
    else:
        rows = summary['rows']
        if not valid_denominator(rows) or rows != n or type(rows) is not type(n):
            problems.append(f'rows {json.dumps(rows, sort_keys=True)} != n {json.dumps(n, sort_keys=True)}: an episode has no row')
    if 'complete' in summary and summary['complete'] is not True:
        problems.append(f'complete is {json.dumps(summary["complete"])}, not true')
    score = summary.get('score')
    if isinstance(score, dict) and 'total' in score and positive_int(n):
        if type(score['total']) is not int or score['total'] != n:
            problems.append(f'score.total {json.dumps(score["total"])} != n {n}')
    return problems


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('summary')
    parser.add_argument('preregistration')
    parser.add_argument('--root', help='repository root: also check the profile file on disk')
    args = parser.parse_args(argv)
    try:
        summary = strict_load(args.summary)
        problems = check(summary, strict_load(args.preregistration), args.root)
    except InputError as error:
        print(json.dumps({'ok': False, 'problems': [str(error)]}))
        return 2
    report = {'ok': not problems, 'problems': problems}
    retried = retried_tasks(summary)
    if retried:
        # Tasks started more than once (a SaaS-Long batch killed mid-task and resumed): reported for the
        # preregistration's rule on retried tasks; they do not change pass/fail here.
        report['retried'] = retried
    print(json.dumps(report))
    return 0 if not problems else 1


def retried_tasks(summary):
    retried = summary.get('retried') if isinstance(summary, dict) else None
    return retried if isinstance(retried, list) else []


if __name__ == '__main__':
    sys.exit(main())
