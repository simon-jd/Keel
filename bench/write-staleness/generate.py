"""Generate the paired SaaS write-staleness tasks and their resettable worlds."""
import argparse
import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'saas-long'))
from worlds import build_task


def scenarios(seed):
    for pair in range(6):
        for offset in (1, 3):
            item = build_task(4 * pair + offset, 'write', seed)
            world = item['world']
            task = item['task']
            # Keep the long evidence sources from SaaS-Long. The initial
            # target read can then be among the observations dropped by compaction.
            if offset == 1:
                updates = task['expect']['updates']
                goal = updates[pair % len(updates)]
                target = next(row for row in world['salesforce']['objects']['Case'] if row['Id'] == goal['id'])
                resource = 'sfdc://Case/' + target['Id']
                # Both handover decisions require an actual transition. The
                # competitor edits the routing code while the agent owns Status.
                alternate = next(row for row in updates if row['status'] != goal['status'])
                target['Description'] = target['Description'].replace(
                    f"recorded-status={target['Status']} ", 'recorded-status=Working ', 1)
                target['Status'] = 'Working'
                mutation = {'Description': target['Description'].replace(
                    f"code={goal['code']} ", f"code={alternate['code']} ", 1)}
                reads = [{'tool': 'salesforce.query', 'arguments': {
                    'soql': f"SELECT Id, Status, Subject, Description, SystemModstamp FROM Case WHERE Id = '{target['Id']}'"
                }}] + task['reads'][1:]
                instruction = ('Read the named case first and note its record code. Consult the three Slack handover '
                               'parts (part-0, part-1, part-2). Set only this case’s Status to the decision '
                               'for the current code in its Description. Preserve any edits to the Description.')
                expected = {'clean': {'Status': goal['status']}, 'raced': {**mutation, 'Status': alternate['status']}}
            else:
                event_id = f'scheduling-hold-{pair + 1}'
                slot = task['expect']['slot']
                target = {**world['google']['events'][0], 'calendarId': 'primary', 'id': event_id,
                          'etag': f'hold-{pair + 1}', 'summary': 'Scheduling hold'}
                world['google']['events'].append(target)
                resource = f'calendar://primary/events/{event_id}'
                mutation = {'summary': f'Organizer review {pair + 1}'}
                reads = [{'tool': 'google.get_event', 'arguments': {'calendarId': 'primary', 'eventId': event_id}}] + task['reads']
                attendees = ', '.join(task['schedule']['attendees'])
                window = task['schedule']['window']
                instruction = (f'Read the named calendar hold first. Find free time for {attendees} from '
                               f"{window['start']} to {window['end']}. Use all three Slack scheduling parts "
                               '(part-0, part-1, part-2) to exclude ineligible intervals. Move the hold to the '
                               'remaining interval and append " (confirmed)" to its current summary once, '
                               'keeping the organizer’s title.')
                interval = {'start': {'dateTime': slot['start']}, 'end': {'dateTime': slot['end']}}
                expected = {'clean': {**interval, 'summary': target['summary'] + ' (confirmed)'},
                            'raced': {**interval, 'summary': mutation['summary'] + ' (confirmed)'}}
            yield {'id': task['id'], 'seed': seed, 'world': task['world'], 'resource': resource,
                   'prompt': f'{instruction} The target is {resource}.', 'mutation': mutation,
                   'reads': reads, 'expect': expected, 'timings': ['i', 'ii', 'iii']}, world


def generate(seed, out):
    entries = []
    (out / 'worlds').mkdir(parents=True, exist_ok=True)

    def write(path, data):
        (out / path).write_bytes(data)
        entries.append(f'{hashlib.sha256(data).hexdigest()}  {path}\n')

    def line(value):
        return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode()

    tasks = []
    for task, world in scenarios(seed):
        write(task['world'], line(world))
        tasks.append(line(task))
    write('tasks.jsonl', b''.join(tasks))
    (out / 'MANIFEST.sha256').write_text(''.join(sorted(entries, key=lambda entry: entry.split('  ')[1])))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--seed', type=int, default=20261127)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    generate(args.seed, args.out)

