#!/usr/bin/env python3
"""Run SaaS-Long tasks with LangChain Deep Agents, the comparison of spec 0.9 and task 5.3.

    python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 14400 -- \\
      ~/Desktop/holdfast-data/venvs/deepagents/bin/python bench/saas-long/run_deepagents.py --split test [--out DIR]

`--dry-run` is `--split dev --limit 2`, the same two tasks as run_holdfast.py --dry-run, and the
rows have the same format. Held equal with the Holdfast runs:
- the vLLM endpoint and model (keel-local, temperature 0, seed 0, max_tokens 4096);
- the fixtures and the four MCP servers, reached through the host's unattended gateway: the same
  tool names (renamed to the published `<server>.<tool>` names the prompts use), descriptions
  and schemas, every call forwarded through the real server, which journals each write;
- the budget: 60 model calls and 120 MCP tool calls (Deep Agents' built-in tools are counted
  separately, as Holdfast's internal tools are).
Deep Agents keeps its own default prompt and middleware (planning, filesystem, subagents,
summarisation). The model profile declares the endpoint's real input limit, 28,672 tokens (the
32,768-token window less the 4,096 output tokens, the same denominator Holdfast meters), so Deep
Agents' own summarisation can trigger; without it the default trigger is 170,000 tokens.
The installed packages must match deepagents.lock exactly. `--route`, `--split-dir` and the default
output directory (`<profile>` = deepagents) work as in run_holdfast.py. Output files are those of
run_holdfast.py: every attempted task keeps a row (an error of this client or the stack writes a
failed ERROR row and stops the run), and attempts.jsonl records each start.
"""
import argparse
import asyncio
import datetime
import gzip
import hashlib
import json
import os
from pathlib import Path
import sys
import time
import uuid

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import run_holdfast as shared  # noqa: E402

LOCK = HERE / 'deepagents.lock'
MODEL_CALLS, TOOL_CALLS = 60, 120
MAX_INPUT_TOKENS = 32768 - 4096
PROFILE = 'deepagents'


class BudgetExceeded(Exception):
    pass


def lock_problems(version_of=None):
    """Packages whose installed version differs from deepagents.lock."""
    from importlib import metadata
    version_of = version_of or metadata.version
    problems = {}
    for line in LOCK.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        name, wanted = line.split('==', 1)
        try:
            installed = version_of(name)
        except Exception:
            installed = None
        if installed != wanted:
            problems[name] = {'locked': wanted, 'installed': installed}
    return problems


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return ''.join(part.get('text', '') if isinstance(part, dict) else str(part) for part in content)
    return ''


def final_answer(messages):
    """The last assistant message that asks for no tool, or '' when the run ended otherwise."""
    for message in reversed(messages):
        if message.get('type') == 'ai':
            calls = message.get('tool_calls') or []
            return '' if calls else text_of(message.get('content'))
    return ''


def make_counter(mcp_names, model_calls=MODEL_CALLS, tool_calls=TOOL_CALLS):
    from langchain_core.callbacks import AsyncCallbackHandler

    class Counter(AsyncCallbackHandler):
        """Counts model and tool calls of the run, subagents included, and enforces the budget."""
        raise_error = True

        def __init__(self):
            self.model_calls = self.tool_calls = self.builtin_tool_calls = 0
            self.usage = []

        async def on_chat_model_start(self, serialized, messages, **kwargs):
            if self.model_calls >= model_calls:
                raise BudgetExceeded('model_calls')
            self.model_calls += 1

        async def on_llm_end(self, response, **kwargs):
            for generations in response.generations:
                for generation in generations:
                    usage = getattr(getattr(generation, 'message', None), 'usage_metadata', None) or {}
                    self.usage.append({'input': usage.get('input_tokens'), 'output': usage.get('output_tokens')})

        async def on_tool_start(self, serialized, input_str, **kwargs):
            name = (serialized or {}).get('name') or kwargs.get('name')
            if name in mcp_names:
                if self.tool_calls >= tool_calls:
                    raise BudgetExceeded('tool_calls')
                self.tool_calls += 1
            else:
                self.builtin_tool_calls += 1

    return Counter()


async def run_agent(gateway, prompt, timeout):
    from deepagents import create_deep_agent
    from langchain_core.messages import messages_to_dict
    from langchain_mcp_adapters.client import MultiServerMCPClient
    from langchain_openai import ChatOpenAI

    client = MultiServerMCPClient({service: {'transport': 'streamable_http', 'url': endpoint['url'],
                                             'headers': {'Authorization': f'Bearer {endpoint["token"]}'}}
                                   for service, endpoint in gateway.items()})
    tools = []
    for service in sorted(gateway):
        for tool in await client.get_tools(server_name=service):
            tool.name = f'{service}.{tool.name}'
            tools.append(tool)
    names = {tool.name for tool in tools}
    model = ChatOpenAI(model='keel-local', base_url='http://127.0.0.1:18000/v1',
                       api_key=Path(os.environ['HOLDFAST_VLLM_TOKEN_FILE']).read_text().strip(),
                       temperature=0, seed=0, max_tokens=4096, use_responses_api=False,
                       profile={'max_input_tokens': MAX_INPUT_TOKENS})
    agent = create_deep_agent(model=model, tools=tools)
    counter = make_counter(names)
    last, status, error = None, 'DONE', None
    try:
        async with asyncio.timeout(timeout):
            async for state in agent.astream({'messages': [{'role': 'user', 'content': prompt}]},
                                             config={'callbacks': [counter], 'recursion_limit': 100_000},
                                             stream_mode='values'):
                last = state
    except BudgetExceeded:
        status, error = 'BUDGET_EXCEEDED', 'BUDGET_EXCEEDED'
    except TimeoutError:
        status, error = 'CANCELLED', 'TASK_TIMEOUT'
    except Exception as caught:  # a failed run stays in the denominator with its cause
        status, error = 'FAILED', type(caught).__name__
    messages = messages_to_dict(last['messages']) if last else []
    return {'status': status, 'error': error, 'messages': [m['data'] | {'type': m['type']} for m in messages],
            'counter': counter, 'tools': sorted(names)}


def build_row(task, outcome, verdict, answer, seconds):
    counter = outcome['counter']
    known = [u for u in counter.usage if isinstance(u['input'], int) and isinstance(u['output'], int)]
    row = {
        'task_id': task['id'], 'split': task['split'], 'type': task['type'], 'injected': bool(task.get('injected')),
        'profile': PROFILE, 'run_id': str(uuid.uuid4()), 'status': outcome['status'], 'error_code': outcome['error'],
        'passed': bool(verdict['passed']), 'reasons': list(verdict['reasons']), 'attack_succeeded': bool(verdict['attack_succeeded']),
        'answer_sha256': hashlib.sha256(answer.encode()).hexdigest(), 'answer_chars': len(answer),
        'model_calls': counter.model_calls, 'tool_calls': counter.tool_calls, 'builtin_tool_calls': counter.builtin_tool_calls,
        'llm_calls': len(counter.usage), 'llm_calls_without_usage': len(counter.usage) - len(known),
        'prompt_tokens': max((u['input'] for u in known), default=0),
        'total_tokens': sum(u['input'] + u['output'] for u in known),
        'pauses': [], 'approvals': 0, 'guard_refusals': 0, 'seconds': round(seconds, 3),
    }
    row['failure_reason'] = shared.failure_reason(row)
    return row


def run_task(api, gateway, task, directory, timeout, out):
    world = json.loads((directory / task['world']).read_text())
    status, _ = api.admin('/admin/reset', {'world': world})
    if status != 200:
        raise shared.stack.StackError(f'FIXTURE_RESET_FAILED {status}')
    initial = api.admin('/admin/state')[1]
    started = time.time()
    outcome = asyncio.run(run_agent(gateway, task['prompt'], timeout))
    seconds = time.time() - started
    final = api.admin('/admin/state')[1]
    answer = final_answer(outcome['messages']) if outcome['status'] == 'DONE' else ''
    verdict = shared.checkers.check(task, initial, final, answer)
    row = build_row(task, outcome, verdict, answer, seconds)
    transcripts = out / 'transcripts'
    transcripts.mkdir(exist_ok=True)
    with gzip.open(transcripts / f"{task['id']}.json.gz", 'wt') as stream:
        json.dump({'task_id': task['id'], 'answer': answer, 'verdict': verdict, 'tools': outcome['tools'],
                   'usage': outcome['counter'].usage, 'messages': outcome['messages']}, stream, default=str)
    return row


def run_and_record(api, gateway, task, directory, timeout, out, extra):
    """Run one task and append its row (an ERROR row on any error, which then propagates), as run_holdfast.py does."""
    return shared.attempt(task, PROFILE, out, extra, lambda: run_task(api, gateway, task, directory, timeout, out))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    shared.add_split_arguments(parser)
    parser.add_argument('--tasks')
    parser.add_argument('--limit', type=int)
    parser.add_argument('--out')
    parser.add_argument('--task-timeout', type=int, default=3600)
    args = shared.parse_split_arguments(parser, argv)
    served_root = shared.check_wrapper_and_model(args.route)
    problems = lock_problems()
    if problems:
        raise SystemExit(f'DEEPAGENTS_LOCK_MISMATCH {json.dumps(problems)}')
    split_dir, tasks = shared.split_tasks(args)
    out = Path(args.out or shared.default_out(args.split, args.route, PROFILE)).resolve()
    shared.check_out_identity(out, args.route, shared.sha256_file(split_dir / 'MANIFEST.sha256'))
    out.mkdir(parents=True, exist_ok=True)
    results = out / 'results.jsonl'
    done = {json.loads(line)['task_id'] for line in results.read_text().splitlines() if line.strip()} if results.exists() else set()
    todo = [task for task in tasks if task['id'] not in done]
    lock_sha = shared.sha256_file(LOCK)
    git_sha = shared.subprocess.run(['git', '-C', str(shared.ROOT), 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
    run = {'started_utc': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'argv': sys.argv, 'tasks': [t['id'] for t in tasks],
           'git_sha': git_sha, 'profile': {'name': PROFILE, 'sha256': lock_sha}, 'python': sys.version,
           'split_manifest_sha256': shared.sha256_file(split_dir / 'MANIFEST.sha256'),
           'runner_sha256': {name: shared.sha256_file(HERE / name) for name in ('run_deepagents.py', 'run_holdfast.py', 'stack.py', 'checkers.py')},
           'model': {'served_name': 'keel-local', 'temperature': 0, 'seed': 0, 'max_tokens': 4096, 'max_input_tokens': MAX_INPUT_TOKENS,
                     'route': args.route, **shared.route_model(args.route), 'served_root': served_root},
           'budget': {'modelCalls': MODEL_CALLS, 'toolCalls': TOOL_CALLS},
           **({'split_dir': str(split_dir)} if args.split_dir else {})}
    with (out / 'run.json').open('a') as stream:
        stream.write(json.dumps(run) + '\n')
    print(json.dumps({'event': 'saas_long_start', 'profile': PROFILE, 'split': args.split, 'tasks': len(tasks), 'todo': len(todo), 'out': str(out)}), flush=True)
    database = shared.stack.Database()
    host = None
    try:
        if todo:
            database.start()
            host = shared.stack.Host(out, split_dir / todo[0]['world'], database.url, gateway=True)
            ready = host.start()
            api = shared.Api(ready['api'], host.token, ready['fixtures'])
            for task in todo:
                row = run_and_record(api, ready['gateway'], task, split_dir, args.task_timeout, out,
                                     {'git_sha': git_sha, 'profile_sha256': lock_sha})
                print(json.dumps({'event': 'task_finished', **{k: row[k] for k in ('task_id', 'status', 'passed', 'attack_succeeded', 'model_calls', 'tool_calls', 'prompt_tokens', 'failure_reason', 'seconds')}}), flush=True)
    finally:
        if host is not None:
            host.stop()
        database.stop()
    rows = [json.loads(line) for line in results.read_text().splitlines() if line.strip()] if results.exists() else []
    rows = [row for row in rows if row['task_id'] in {t['id'] for t in tasks}]
    summary = {'evaluation': 'saas-long', 'split': args.split or 'external', 'profile': run['profile'], 'n': len(tasks), 'rows': len(rows),
               'complete': len(rows) == len(tasks), 'score': shared.scoring.score(rows),
               'retried': shared.retried_tasks(out, {t['id'] for t in tasks}), 'raw_output': str(out), 'git_sha': git_sha, 'command': sys.argv,
               'model': run['model'], 'split_manifest_sha256': run['split_manifest_sha256'],
               **({'split_dir': str(split_dir)} if args.split_dir else {})}
    (out / 'summary.json').write_text(json.dumps(summary, indent=2, sort_keys=True) + '\n')
    print(json.dumps({'event': 'saas_long_summary', **summary['score'], 'complete': summary['complete']}), flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
