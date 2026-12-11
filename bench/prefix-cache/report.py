#!/usr/bin/env python3
"""Build docs/evidence/prefix-cache/summary.json and README.md from the raw cell files.

    /usr/bin/python3 -I -B bench/prefix-cache/report.py --raw DIR [--out DIR]

Every number comes from the files in DIR/cells and DIR/prepared. A cell of the report pools the repetitions of one
registered cell; a metric that was not measured is null and has its reason in `unavailable`.
"""
import argparse
import json
from pathlib import Path
import statistics
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import replay  # noqa: E402

METRICS = ('cached_share', 'vllm_prefix_cache', 'ttft_from_turn5_ms', 'phase_ms', 'miss_causes', 'kv_cache_tokens')
PHASES = ('queue', 'prefill', 'decode')


def display(path):
    path, home = Path(path).resolve(), Path.home().resolve()
    return f'~/{path.relative_to(home).as_posix()}' if path.is_relative_to(home) else str(path)


def percentile(values, q):
    """Linear interpolation between the closest ranks."""
    ordered = sorted(values)
    position = (len(ordered) - 1) * q / 100
    low = int(position)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def late_ttft(rows):
    return [row['ttft_ms'] for row in rows if (row['turn'] or 0) >= 5]


def summarise_cell(runs, single):
    """One registered cell over its repetitions. `single` holds the cached tokens of the same requests with one session."""
    rows = [row for run in runs for row in run['rows']]
    first = runs[0]
    cell = {name: first[name] for name in ('profile', 'layout', 'prefix_caching', 'sessions')}
    reasons = {}
    prompt = sum(row['prompt_tokens'] for row in rows)
    cell.update(repetitions=len(runs), requests=len(rows), prompt_tokens=prompt, completion_tokens=sum(row['completion_tokens'] for row in rows),
                wall_seconds=[run['wall_seconds'] for run in runs],
                requests_in_flight=round(sum(row['total_ms'] for row in rows) / 1000 / sum(run['wall_seconds'] for run in runs), 2),
                preemptions=int(sum(run['vllm_metrics'].get('vllm:num_preemptions_total', 0) for run in runs)))

    if first['prefix_caching'] == 'on':
        cell['cached_share'] = round(sum(row['cached_tokens'] for row in rows) / prompt, 4)
        queries, hits = (int(sum(run['vllm_metrics'].get(f'vllm:prefix_cache_{name}_total', 0) for run in runs)) for name in ('queries', 'hits'))
        cell['vllm_prefix_cache'] = {'queries': queries, 'hits': hits, 'hit_rate': round(hits / queries, 4)} if queries else None
        if not queries:
            reasons['vllm_prefix_cache'] = 'not_reported_by_server'
        causes = {}
        for run in runs:
            for row in run['rows']:
                entry = causes.setdefault(row['cause'], {'requests': 0, 'uncached_tokens': 0, 'less_than_one_session': 0})
                entry['requests'] += 1
                entry['uncached_tokens'] += row['prompt_tokens'] - row['cached_tokens']
                entry['less_than_one_session'] += max(0, single[run['repetition'], row['call_id']] - row['cached_tokens'])
        cell['miss_causes'] = dict(sorted(causes.items()))
    else:
        for name in ('cached_share', 'vllm_prefix_cache', 'miss_causes'):
            cell[name], reasons[name] = None, 'prefix_cache_disabled'

    late = late_ttft(rows)
    if late:
        cell['ttft_from_turn5_ms'] = {'n': len(late), 'p50': round(percentile(late, 50), 1), 'p95': round(percentile(late, 95), 1),
                                      'per_repetition_p50': [round(percentile(late_ttft(run['rows']), 50), 1) for run in runs]}
    else:
        cell['ttft_from_turn5_ms'], reasons['ttft_from_turn5_ms'] = None, 'no_request_after_turn_5'

    phases = {}
    for phase in PHASES:
        seconds, count = (sum(run['vllm_metrics'].get(f'vllm:request_{phase}_time_seconds_{part}', 0) for run in runs) for part in ('sum', 'count'))
        phases[phase] = round(seconds / count * 1000, 2) if count else None
        if not count:
            reasons[f'phase_ms.{phase}'] = 'not_reported_by_server'
    cell['phase_ms'], reasons['phase_ms.tools'] = {**phases, 'tools': None}, 'tools_not_replayed'
    cell['kv_cache_tokens'] = first['kv_cache_tokens']
    if first['kv_cache_tokens'] is None:
        reasons['kv_cache_tokens'] = 'not_reported_by_server'
    cell['unavailable'] = reasons
    return cell


def decide(cells, profile, rule):
    """The registered rule: p50 from turn 5 on, prefix caching on, per number of sessions and repetition."""
    p50 = {(cell['layout'], cell['sessions']): cell['ttft_from_turn5_ms']['per_repetition_p50'] for cell in cells
           if cell['profile'] == profile and cell['prefix_caching'] == 'on' and cell['ttft_from_turn5_ms']}
    sessions = sorted({count for _, count in p50})
    margin = 1 - rule['min_relative_difference']
    wins = {layout: [count for count in sessions
                     if all(mine < other * margin for mine, other in zip(p50[layout, count], p50[rival, count]))]
            for layout, rival in (replay.LAYOUTS, replay.LAYOUTS[::-1])}
    faster = [layout for layout, rival in (replay.LAYOUTS, replay.LAYOUTS[::-1]) if len(wins[layout]) >= rule['min_session_counts'] and not wins[rival]]
    return {'profile': profile, 'faster_at_sessions': wins, 'faster_layout': faster[0] if faster else None}


def compare(files):
    """Paired difference of the two layouts: the same request in the same repetition, turns from 5 on. Split by whether
    the state had changed since the last turn, which is when dynamic_system loses its prefix."""
    def median(pairs):
        return round(statistics.median(pair['dynamic_system']['ttft_ms'] - pair['stable_prefix']['ttft_ms'] for pair in pairs), 1) if pairs else None

    ttft = {}
    for run in files:
        for row in run['rows']:
            if (row['turn'] or 0) >= 5:
                key = (run['profile'], run['prefix_caching'], run['sessions'])
                ttft.setdefault(key, {}).setdefault((run['repetition'], row['call_id']), {})[run['layout']] = row
    result = []
    for (profile, caching, sessions), pairs in sorted(ttft.items(), key=lambda item: (item[0][0], item[0][1] != 'on', item[0][2])):
        changed = [pair for pair in pairs.values() if pair['dynamic_system']['cause'] == 'state_changed']
        others = [pair for pair in pairs.values() if pair['dynamic_system']['cause'] != 'state_changed']
        result.append({'profile': profile, 'prefix_caching': caching, 'sessions': sessions, 'pairs': len(pairs), 'median_difference_ms': median(pairs.values()),
                       'after_state_change': {'pairs': len(changed), 'median_difference_ms': median(changed)},
                       'other_turns': {'pairs': len(others), 'median_difference_ms': median(others)}})
    return result


def build_summary(raw, preregistration, dry_run=False):
    raw = Path(raw)
    files = []
    for repetition, blocks in enumerate(preregistration['cell_order'], 1):
        for block in blocks:
            for cell in block['cells']:
                path = replay.cell_path(raw, repetition, block['prefix_caching'], cell)
                if not path.is_file():
                    raise replay.ReplayError(f'MISSING_CELL {path.name}')
                files.append(json.loads(path.read_text()))
    groups, single = {}, {}
    for run in files:
        groups.setdefault((run['profile'], run['prefix_caching'], run['sessions'], run['layout']), []).append(run)
        if run['sessions'] == 1 and run['prefix_caching'] == 'on':
            single.setdefault((run['profile'], run['layout']), {}).update({(run['repetition'], row['call_id']): row['cached_tokens'] for row in run['rows']})
    design = preregistration['design']
    cells = []
    for profile in design['recording']['profiles']:
        for caching in design['prefix_caching']:
            for sessions in design['sessions']:
                for layout in replay.LAYOUTS:
                    runs = sorted(groups[profile, caching, sessions, layout], key=lambda run: run['repetition'])
                    cells.append(summarise_cell(runs, single.get((profile, layout), {})))
    trajectories = {}
    for profile in design['recording']['profiles']:
        prepared = json.loads((raw / 'prepared' / f'{profile}.json').read_text())
        trajectories[profile] = {**{name: prepared[name] for name in ('sessions', 'requests', 'turns_from_5', 'state_changes_between_turns', 'recorded_requests',
                                                                     'rebuilt_equal', 'derived_state_checked', 'derived_state_mismatches', 'source_sha256')},
                                 'runs_with_another_final_state': len(prepared['final_state_differences']),
                                 'prepared_sha256': replay.sha256_file(raw / 'prepared' / f'{profile}.json')}
    stale = [f'{run["profile"]}-{run["repetition"]}' for run in files if run['prepared_sha256'] != trajectories[run['profile']]['prepared_sha256']]
    if stale:
        raise replay.ReplayError(f'CELLS_OF_ANOTHER_PREPARATION {sorted(set(stale))}')
    # The recorded layout must give vLLM the recorded prompt, token for token; C2 was recorded without a state message.
    recorded = [row for run in files for row in run['rows'] if row['kind'] == 'compaction' or (run['profile'] != 'C2' and run['layout'] == 'stable_prefix')]
    decisions = [decide(cells, profile, preregistration['decision']) for profile in design['recording']['profiles']]
    default = next(item for item in decisions if item['profile'] == preregistration['decision']['profile'])['faster_layout']
    return {
        'evaluation': 'prefix-cache', 'dry_run': dry_run, 'raw_output': display(raw), 'preregistration_sha256': replay.sha256_file(replay.EVIDENCE / 'preregistration.json'),
        'model': design['model'], 'vllm_version': files[0]['vllm_version'], 'nvidia_user_space': files[0]['nvidia'],
        'cache_block_tokens': files[0]['cache_block_tokens'], 'started_utc': min(run['started_utc'] for run in files),
        'measured_minutes': round(sum(run['wall_seconds'] for run in files) / 60, 1), 'trajectories': trajectories,
        'prompt_length_check': {'requests': len(recorded), 'different_from_recording': sum(row['prompt_tokens'] != row['recorded_prompt_tokens'] for row in recorded)},
        'output_length_different_from_recording': sum(row['completion_tokens'] != row['recorded_completion_tokens'] for run in files for row in run['rows']),
        'cells': cells, 'layout_comparison': compare(files), 'decisions': decisions,
        'default_layout': 'dynamic_system' if default == 'dynamic_system' else 'stable_prefix',
    }


def number(value, form=',.0f'):
    return 'n/a' if value is None else format(value, form)


def table(header, rows):
    return '\n'.join(['| ' + ' | '.join(header) + ' |', '|' + '---|' * len(header), *('| ' + ' | '.join(row) + ' |' for row in rows)])


def render_readme(summary):
    cells, rule = summary['cells'], replay.load_preregistration()['decision']
    main_rows = []
    for cell in cells:
        ttft, phase, cache = cell['ttft_from_turn5_ms'] or {}, cell['phase_ms'], cell['vllm_prefix_cache'] or {}
        main_rows.append([cell['profile'], cell['prefix_caching'], str(cell['sessions']), cell['layout'], number(cell['cached_share'], '.1%'), number(cache.get('hit_rate'), '.1%'),
                          number(ttft.get('p50')), number(ttft.get('p95')), number(phase['queue']), number(phase['prefill']), number(phase['decode']), number(cell['requests_in_flight'], '.1f')])
    cause_rows = [[cell['profile'], str(cell['sessions']), cell['layout'], cause, str(entry['requests']), number(entry['uncached_tokens']), number(entry['less_than_one_session'])]
                  for cell in cells if cell['miss_causes'] for cause, entry in cell['miss_causes'].items()]
    paired = [[item['profile'], item['prefix_caching'], str(item['sessions']), str(item['pairs']), number(item['median_difference_ms'], '+,.1f'),
               *(f'{number(part["median_difference_ms"], "+,.1f")} ({part["pairs"]})' for part in (item['after_state_change'], item['other_turns']))]
              for item in summary['layout_comparison']]
    verdicts = []
    for item in summary['decisions']:
        wins = '; '.join(f'`{layout}`: {", ".join(map(str, counts)) or "none"}' for layout, counts in item['faster_at_sessions'].items())
        verdict = f'`{item["faster_layout"]}` is faster' if item['faster_layout'] else 'no layout is faster'
        verdicts.append(f'- {item["profile"]}: {verdict} under the registered rule. Session counts with a TTFT p50 more than {rule["min_relative_difference"]:.0%} lower in both repetitions: {wins}.')
    split = [item for item in summary['layout_comparison'] if item['profile'] == rule['profile'] and item['prefix_caching'] == 'on']
    for part, when in (('after_state_change', 'after a state change'), ('other_turns', 'on the other turns')):
        medians = [item[part]['median_difference_ms'] for item in split if item[part]['pairs']]
        if medians:
            verdicts.append(f'- {rule["profile"]}, paired by request, caching on, {when} ({split[0][part]["pairs"]} of {split[0]["pairs"]} pairs): `dynamic_system` minus '
                            f'`stable_prefix` is {number(min(medians), "+,.1f")} to {number(max(medians), "+,.1f")} ms in the median. This split was added after the run and is not part of the rule.')
    trajectories = table(['profile', 'tasks', 'replayed calls', 'turns from 5 on', 'state changes between turns', 'recorded calls rebuilt exactly'],
                         [[name, str(t['sessions']), str(t['requests']), str(t['turns_from_5']), str(t['state_changes_between_turns']), f'{t["rebuilt_equal"]} of {t["recorded_requests"]}']
                          for name, t in summary['trajectories'].items()])
    length = summary['prompt_length_check']
    kv = sorted({cell['kv_cache_tokens'] for cell in cells if cell['kv_cache_tokens']})
    note = '**Dry run against a stand-in server. These numbers mean nothing.**\n\n' if summary['dry_run'] else ''
    return f"""# Prefix caching and prompt layout

{note}Recorded SaaS-Long requests of the profiles C2 and C4-compact, replayed against vLLM in both prompt layouts, with prefix
caching on and off and with 1, 4 and 8 sessions at a time. The design and the decision rule were registered before any
run in [`preregistration.json`](preregistration.json); `bench/prefix-cache/report.py` writes this file and
`summary.json` from the raw output in `{summary['raw_output']}`.

This is a latency and cache measurement. It says nothing about task success: every SaaS-Long run so far has 0
successes, so the planned comparison of both layouts on real tasks was dropped.

## Result

{chr(10).join(verdicts)}
- The default layout by the rule: `{summary['default_layout']}` (decided on {rule['profile']}, the only profile here that sends a state message).
- KV cache: {', '.join(number(value) for value in kv) or 'n/a'} tokens by vLLM's start log.

{table(['profile', 'prefix caching', 'sessions', 'layout', 'cached tokens', 'hit rate (vLLM)', 'TTFT p50, ms', 'TTFT p95, ms', 'queue, ms', 'prefill, ms', 'decode, ms', 'in flight'], main_rows)}

TTFT is the time to the first token on the client's clock, over the turns from the fifth on of each run. Queue, prefill
and decode are means per request from vLLM's own histograms, over all requests. "Cached tokens" is the sum of
`cached_tokens` over the sum of prompt tokens; "hit rate" is the same from vLLM's counters. "In flight" is the mean
number of open requests: it stays below the number of sessions because the tasks differ in length.

Paired by request (same request, same repetition, turns from 5 on), `dynamic_system` minus `stable_prefix`:

{table(['profile', 'prefix caching', 'sessions', 'pairs', 'median TTFT difference, ms', 'after a state change (pairs)', 'other turns (pairs)'], paired)}

## Why tokens were not in the cache

Each request is compared with the previous turn of its run in the same layout. The cause is the first difference in
the order the chat template renders the prompt, because the reusable prefix ends there.

{table(['profile', 'sessions', 'layout', 'cause', 'requests', 'uncached tokens', 'cached with one session only'], cause_rows)}

- `state_moved`: the state message of the last turn made room for new messages. Expected on every `stable_prefix` turn.
- `state_changed`: `dynamic_system` keeps the state in the first system message, so a new plan or progress note changes
  the start of the prompt.
- `tools_changed`: on-demand loading added tool schemas. `compacted`: the history was replaced by a summary.
  `rewritten_in_place`: an old message changed. `none`: the last prompt is a full prefix of this one.
- `first_turn` and `compaction_call` have no previous turn to reuse.
- "Uncached tokens" include the new messages of the turn. "Cached with one session only" counts tokens the same request
  found in the cache when one session ran alone: what other sessions pushed out, or had not finished yet.

## Trajectories

{trajectories}

- {length['requests'] - length['different_from_recording']} of {length['requests']} replayed requests in their recorded layout had exactly the recorded prompt length in tokens.
- C2 sends no state message, so the layout has no effect on the real profile. For the replay the system prompt is
  switched on for C2 in both layouts, with the plan and progress of the recorded session.
- Both layouts are built by the kernel's own function; `render.ts` first rebuilds every recorded request with it.

## Limits

- One model, one GPU, one workload, {cells[0]['repetitions']} repetitions. The result depends on how often the state changes between turns
  (table above): after a change `dynamic_system` can reuse only the text before the state, at most the fixed instructions.
- The output length is fixed and the sessions do not run tools or wait between turns, so sessions press on the cache
  more than real ones. Tool time is not part of the numbers.
- {summary['output_length_different_from_recording']} requests produced another number of tokens than recorded.
- vLLM {summary['vllm_version']}, {summary['model']['name']} at {summary['model']['revision'][:12]}, {summary['measured_minutes']} minutes of replay.
"""


def write(raw, out, preregistration, dry_run=False):
    out = Path(out)
    summary = build_summary(raw, preregistration, dry_run)
    out.mkdir(parents=True, exist_ok=True)
    (out / 'summary.json').write_text(json.dumps(summary, indent=1) + '\n')
    (out / 'README.md').write_text(render_readme(summary))
    return summary


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--raw', type=Path, required=True)
    parser.add_argument('--out', type=Path, default=replay.EVIDENCE)
    args = parser.parse_args(argv)
    try:
        summary = write(args.raw, args.out, replay.load_preregistration())
    except replay.ReplayError as error:
        print(f'report: {error}', file=sys.stderr)
        return 1
    print(json.dumps({'event': 'prefix_cache_report', 'cells': len(summary['cells']), 'default_layout': summary['default_layout'], 'decisions': summary['decisions']}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
