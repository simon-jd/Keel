"""Task 8 per-model summary and compact per-job evidence from a run_matrix results stream.
  python benchmark_summary.py <results.jsonl> <out-dir>   -> out-dir/jobs.jsonl, out-dir/summary.json
Uses the latest attempt per job_id; failed/incomplete jobs stay in every denominator."""
import argparse
from decimal import Decimal, localcontext
import json
import math
from pathlib import Path
import statistics
import sys

import receipt_json


def latest(rows):
    out = {}
    for r in rows:
        if r['job_id'] not in out or r['attempt'] > out[r['job_id']]['attempt']:
            out[r['job_id']] = r
    return out


def valid_cost(amount):
    """A finite, nonnegative, non-boolean JSON amount. A retained wire number is not usable."""
    return type(amount) in (int, float) and 0 <= amount <= sys.float_info.max


def valid_tokens(count):
    """A nonnegative integer count, not a boolean, that a double can hold."""
    return type(count) is int and 0 <= count <= sys.float_info.max


def valid_usage(usage):
    return isinstance(usage, dict) and valid_tokens(usage.get('input')) and valid_tokens(usage.get('output'))


def receipt_attempts(receipt):
    """The attempt list of a receipt, or None when it is present but not a list of objects."""
    attempts = receipt.get('attempts', [])
    if isinstance(attempts, list) and all(isinstance(attempt, dict) for attempt in attempts):
        return attempts
    return None


def receipt_problem(receipt):
    """Why the amounts reported in one call receipt cannot be counted, or None.

    A call can have no receipt. A receipt always reports the call price. Usage and attempt
    amounts are optional, as for an attempt of unknown price, but must be valid when present.
    """
    if receipt is None:
        return None
    if not isinstance(receipt, dict):
        return 'INVALID_RECEIPT'
    if not valid_cost(receipt.get('costUsd')):
        return 'INVALID_RECEIPT_COST'
    if 'usage' in receipt and not valid_usage(receipt['usage']):
        return 'INVALID_RECEIPT_USAGE'
    attempts = receipt_attempts(receipt)
    if attempts is None:
        return 'INVALID_RECEIPT_ATTEMPTS'
    for attempt in attempts:
        if 'costUsd' in attempt and not valid_cost(attempt['costUsd']):
            return 'INVALID_RECEIPT_COST'
        if 'usage' in attempt and not valid_usage(attempt['usage']):
            return 'INVALID_RECEIPT_USAGE'
    return None


def cost_total(amounts):
    """Add amounts in order with the built-in sum, as before. Only a total that this
    cannot represent, or a retained wire number, is added exactly instead."""
    amounts = list(amounts)
    if all(type(amount) in (int, float) for amount in amounts):
        try:
            total = sum(amounts)
        except OverflowError:
            total = math.inf
        if not isinstance(total, float) or math.isfinite(total):
            return total
    return receipt_json.exact_cost_sum([Decimal(receipt_json.encode(amount).decode())
                                        if receipt_json.contains_wire_number(amount) else amount
                                        for amount in amounts])


def receipt_costs(receipts):
    """The known subtotal of the call receipts and whether it is their complete price.

    A call total that is missing or unusable makes the price unknown. Its valid attempt
    amounts still prove part of what was spent, so they stay in the subtotal.
    """
    prices = []
    known = True
    for receipt in receipts:
        if not isinstance(receipt, dict):
            known = False
            continue
        listed = receipt_attempts(receipt)
        attempts = listed or []
        if valid_cost(receipt.get('costUsd')):
            prices.append(receipt['costUsd'])
        else:
            known = False
            prices.extend(attempt['costUsd'] for attempt in attempts if valid_cost(attempt.get('costUsd')))
        if (receipt.get('costStatus') != 'known' or listed is None
                or any('costUsd' in attempt and not valid_cost(attempt['costUsd']) for attempt in attempts)):
            known = False
    return cost_total(prices), known


def money(amount):
    """Format an amount as before, and one beyond the binary range from its exact value."""
    try:
        return f'{amount:g}'
    except (OverflowError, TypeError):
        with localcontext() as context:
            # Round once to the six significant digits of the g format, as for a float.
            context.prec = 6
            return format((+Decimal(receipt_json.encode(amount).decode())).normalize(), 'g')


def compact(r):
    calls = r.get('calls', [])
    receipts = [call.get('accounting') if isinstance(call, dict) else None for call in calls]
    tokens = {'input': 0, 'output': 0}
    for receipt in receipts:
        usage = receipt.get('usage') if isinstance(receipt, dict) else None
        if isinstance(usage, dict):
            for field in tokens:
                if valid_tokens(usage.get(field)):
                    tokens[field] += usage[field]
    status = r.get('cost_status')
    if calls:
        # Price the calls from their receipts. The base writer published 0 for a receipt
        # without a price, so a row-level total is evidence only for a row without calls.
        subtotal, known = receipt_costs(receipts)
    else:
        subtotal = r.get('cost_known_usd')
        known = valid_cost(subtotal)
        if not known:
            subtotal = 0
    if not known:
        status = 'unknown'
    return {'job_id': r['job_id'], 'benchmark': r['benchmark'], 'cell': r.get('domain') or r.get('category'),
            'task_id': r['task_id'], 'seed': r['seed'], 'attempt': r['attempt'], 'status': r['status'],
            'success': bool(r.get('success')), 'reward': r.get('reward'), 'latency_ms': round(r['latency_ms'], 1),
            'calls': len(calls), 'input_tokens': tokens['input'], 'output_tokens': tokens['output'],
            'cost_status': status, 'cost_known_usd': subtotal}


def aggregate(jobs):
    lat = sorted(j['latency_ms'] for j in jobs)
    known = all(j['cost_status'] == 'known' for j in jobs)
    subtotal = cost_total(j['cost_known_usd'] for j in jobs)
    return {'jobs': len(jobs), 'successes': sum(j['success'] for j in jobs),
            'original_evaluations': sum(j['status'] == 'completed' for j in jobs),
            'failed': sum(j['status'] == 'failed' for j in jobs),
            'incomplete': sum(j['status'] not in ('completed', 'failed') for j in jobs),
            'success_rate': sum(j['success'] for j in jobs) / len(jobs),
            'latency_ms': {'mean': round(statistics.fmean(lat), 1), 'median': round(statistics.median(lat), 1),
                           'p95': lat[math.ceil(0.95 * len(lat)) - 1]},
            'input_tokens': sum(j['input_tokens'] for j in jobs), 'output_tokens': sum(j['output_tokens'] for j in jobs),
            'cost': f'${money(subtotal)} known' if known else f'unknown; known subtotal ${money(subtotal)}'}


def summarize(jobs):
    group = lambda key: {k: aggregate([j for j in jobs if key(j) == k]) for k in sorted({key(j) for j in jobs})}
    return {'benchmarks': group(lambda j: j['benchmark']), 'cells': group(lambda j: f"{j['benchmark']}/{j['cell']}"),
            'tau2_seeds': {k: v for k, v in group(lambda j: f"{j['cell']}/seed{j['seed']}").items()
                           if not k.startswith('simple_python')}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('results', type=Path)
    parser.add_argument('out', type=Path)
    args = parser.parse_args()
    # Rows keep wire numbers outside the binary range; such an amount or count is not usable.
    rows = [receipt_json.loads(line) for line in args.results.read_text().splitlines() if line.strip()]
    jobs = [compact(r) for _, r in sorted(latest(rows).items())]
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / 'jobs.jsonl').write_bytes(b''.join(receipt_json.encode(j) + b'\n' for j in jobs))
    summary = {'model': rows[0]['model'], 'attempt_rows': len(rows), **summarize(jobs)}
    (args.out / 'summary.json').write_text(json.dumps(summary, indent=1) + '\n')
    print(json.dumps(summary['benchmarks'], indent=1))


if __name__ == '__main__':
    main()
