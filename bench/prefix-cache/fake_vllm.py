"""In-process stand-in for vLLM, for the dry run and the tests only.

It answers the endpoints replay.py uses, counts four characters of the rendered prompt as one token and reuses
leading blocks of 16 tokens it has seen before. It knows nothing about a model, and its times mean nothing.
"""
import http.server
import json
import threading
import time

BLOCK = 16
ROOT_NAME = 'Qwen/Qwen3-8B-AWQ'


def tokens(body):
    """Pieces of the prompt in the order Qwen3's template renders it: first system message, tools, other messages."""
    messages = list(body['messages'])
    first = messages.pop(0)['content'] if messages[0]['role'] == 'system' else ''
    text = first + json.dumps(body.get('tools') or []) + ''.join(json.dumps(message) for message in messages)
    return [text[index:index + 4] for index in range(0, len(text), 4)]


class FakeVllm:
    def __init__(self, prefix_caching=True, port=0, reply=None):
        self.prefix_caching = prefix_caching
        self.reply = reply  # optional: body -> (delta, completion tokens), for recording runs against the stand-in
        self.blocks = set()
        self.values = dict.fromkeys(['vllm:prefix_cache_queries_total', 'vllm:prefix_cache_hits_total', 'vllm:num_preemptions_total',
                                     *(f'vllm:request_{phase}_time_seconds_{part}' for phase in ('queue', 'prefill', 'decode') for part in ('sum', 'count'))], 0.0)
        self.lock = threading.Lock()
        fake = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def answer(self, text, kind='application/json'):
                data = text.encode()
                self.send_response(200)
                self.send_header('content-type', kind)
                self.send_header('content-length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if self.path == '/metrics':
                    with fake.lock:
                        lines = [f'{name}{{engine="0"}} {value}' for name, value in fake.values.items()]
                    config = f'vllm:cache_config_info{{block_size="{BLOCK}",enable_prefix_caching="{fake.prefix_caching}"}} 1.0'
                    self.answer('\n'.join([*lines, config, '']), 'text/plain')
                elif self.path == '/v1/models':
                    self.answer(json.dumps({'data': [{'id': 'keel-local', 'root': ROOT_NAME}]}))
                elif self.path == '/version':
                    self.answer(json.dumps({'version': 'stand-in'}))
                else:
                    self.answer('{}')

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get('content-length') or 0)) or b'{}')
                if self.path == '/reset_prefix_cache':
                    with fake.lock:
                        fake.blocks.clear()
                    self.answer('{}')
                elif self.path == '/tokenize':
                    self.answer(json.dumps({'count': len(tokens(body)), 'max_model_len': 32768}))
                else:
                    self.answer(fake.complete(body), 'text/event-stream')

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', port), Handler)
        self.base = f'http://127.0.0.1:{self.server.server_port}/v1'

    def complete(self, body):
        started = time.perf_counter()
        prompt = tokens(body)
        with self.lock:
            cached = 0
            if self.prefix_caching:
                keys = [hash(tuple(prompt[:end])) for end in range(BLOCK, len(prompt), BLOCK)]
                while cached < len(keys) and keys[cached] in self.blocks:
                    cached += 1
                self.blocks.update(keys)
                self.values['vllm:prefix_cache_queries_total'] += len(prompt)
                self.values['vllm:prefix_cache_hits_total'] += cached * BLOCK
            for phase in ('queue', 'prefill', 'decode'):
                self.values[f'vllm:request_{phase}_time_seconds_count'] += 1
                self.values[f'vllm:request_{phase}_time_seconds_sum'] += time.perf_counter() - started
        deltas, count = [{'content': 'x'}] * body['max_tokens'], body['max_tokens']
        if self.reply:
            delta, count = self.reply(body)
            deltas = [delta]
        usage = {'prompt_tokens': len(prompt), 'completion_tokens': count, 'total_tokens': len(prompt) + count}
        if cached:
            usage['prompt_tokens_details'] = {'cached_tokens': cached * BLOCK}
        finish = 'tool_calls' if 'tool_calls' in deltas[-1] else 'stop'
        choices = [{'index': 0, 'delta': {'role': 'assistant', 'content': ''}, 'finish_reason': None},
                   *({'index': 0, 'delta': delta, 'finish_reason': None} for delta in deltas), {'index': 0, 'delta': {}, 'finish_reason': finish}]
        events = [{'choices': [choice]} for choice in choices] + [{'choices': [], 'usage': usage}]
        return ''.join(f'data: {json.dumps(event)}\n\n' for event in events) + 'data: [DONE]\n\n'

    def __enter__(self):
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
