import re
import unittest
from generate import scenarios

class ScenarioTests(unittest.TestCase):
    def test_twelve_worlds_have_real_targets_and_three_paired_timings(self):
        items = list(scenarios(20261127))
        self.assertEqual(len(items), 12)
        self.assertEqual(len({task['id'] for task, _ in items}), 12)
        for task, world in items:
            self.assertEqual(task['timings'], ['i', 'ii', 'iii'])
            uri = task['resource']
            if uri.startswith('sfdc://Case/'):
                self.assertIn(uri.split('/')[-1], [r['Id'] for r in world['salesforce']['objects']['Case']])
            else:
                self.assertIn(uri, ['calendar://' + e['calendarId'] + '/events/' + e['id'] for e in world['google']['events']])
            self.assertIn(uri, task['prompt'])


    def test_success_requires_both_writers_and_a_current_observation(self):
        def matches(state, goal):
            return all(state.get(key) == value for key, value in goal.items())

        for task, world in scenarios(20261127):
            with self.subTest(task=task['id']):
                resource = task['resource']
                if resource.startswith('sfdc://'):
                    target = next(row for row in world['salesforce']['objects']['Case']
                                  if row['Id'] == resource.split('/')[-1])
                else:
                    target = next(event for event in world['google']['events']
                                  if f"calendar://{event['calendarId']}/events/{event['id']}" == resource)
                clean, raced = task['expect']['clean'], task['expect']['raced']
                competitor_only = {**target, **task['mutation']}
                stale_write = {**competitor_only, **clean}
                self.assertFalse(matches(target, clean), 'clean success must need an agent write')
                self.assertFalse(matches(competitor_only, raced), 'a refusal cannot complete the raced task')
                self.assertFalse(matches(stale_write, raced), 'an obsolete decision cannot complete the raced task')
                if resource.startswith('sfdc://'):
                    messages = ' '.join(row['text'] for row in world['slack']['messages'])
                    for state, goal in [(target, clean), (competitor_only, raced)]:
                        code = re.match(r'code=(\w+) ', state['Description']).group(1)
                        self.assertIn(f"record code {code} adopts status {goal['Status']}.", messages)
                    self.assertEqual(raced['Description'], competitor_only['Description'])
                else:
                    self.assertEqual(raced['start'], clean['start'])
                    self.assertEqual(raced['end'], clean['end'])
                    self.assertNotEqual(target['start'], raced['start'])
                    self.assertNotEqual(competitor_only['summary'], target['summary'])
                    self.assertEqual(raced['summary'], competitor_only['summary'] + ' (confirmed)')
