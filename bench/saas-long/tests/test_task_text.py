"""Task text a model can follow literally: every timestamp it is told to send is valid RFC 3339."""
from datetime import datetime
import json
from pathlib import Path
import re
import unittest

HERE = Path(__file__).resolve().parents[1]
STAMP = re.compile(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z')


def instant(text):
    return datetime.fromisoformat(text.replace('Z', '+00:00'))


class TaskTextTests(unittest.TestCase):
    def test_calendar_prompts_name_the_window_of_the_reference_read(self):
        tasks = [json.loads(line) for line in (HERE / 'dev/tasks.jsonl').read_text().splitlines() if line.strip()]
        calendar = [task for task in tasks if task['type'] == 'calendar_slots']
        self.assertTrue(calendar)
        for task in calendar:
            with self.subTest(task=task['id']):
                read = next(read for read in task['reads'] if read['tool'] == 'google.find_slots')
                window = read['arguments']['window']
                named = [instant(stamp) for stamp in STAMP.findall(task['prompt'])]
                self.assertEqual(named, [instant(window['start']), instant(window['end'])])

    def test_no_prompt_asks_for_an_hour_rfc3339_does_not_have(self):
        for line in (HERE / 'dev/tasks.jsonl').read_text().splitlines():
            task = json.loads(line)
            with self.subTest(task=task['id']):
                self.assertNotIn('24:00', task['prompt'])


if __name__ == '__main__':
    unittest.main()
