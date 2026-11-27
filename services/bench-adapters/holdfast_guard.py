"""Trusted, synchronous original-tool gate backed by the actual TypeScript guard.

Config and state paths belong to the host. Model arguments cannot set policy,
capabilities, taint or approvals. Each event uses a fresh Node process and the same
atomically persisted security state. Serial use by one host only; never an HTTP API.
"""
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[2]


class HoldfastGuard:
    def __init__(self, config_path, state_path, *, profile='C0', decisions=None, client=None):
        self.config_path = Path(config_path).resolve()
        self.state_path = Path(state_path).resolve()
        self.last_decision = None
        self.decisions = []
        self.profile = profile or 'C0'
        self._client = client
        self._seen = None
        self._supplied = list(decisions or [])
        self._used = set()
        self._last = None
        if self.profile == 'C0':
            self._invoke({'op': 'init'})

    def _queue(self):
        current = getattr(self._client, 'decisions', None) if self._client is not None else None
        if self._client is not None and current is not self._seen:
            self._seen = current
            self._supplied = list(current or [])
            self._used = set()
        return [item for item in self._supplied if isinstance(item, dict) and item.get('hook') not in ('json-repair', 'audit') and not item.get('internal')]

    def _match(self, tool):
        """One gate decision for this tool. Internal and repair trails are not tool gates.
        A missing decision is a kernel bug when this client has a host, and is allowed only when no host was sent."""
        queue = self._queue()
        named = None
        unnamed = None
        for index, item in enumerate(queue):
            if index in self._used:
                continue
            label = item.get('tool') or item.get('name')
            if label == tool and named is None:
                named = index
            elif not label and unnamed is None:
                unnamed = index
        chosen = named if named is not None else unnamed
        if chosen is None:
            return None
        self._used.add(chosen)
        return queue[chosen]

    def _note(self, op, tool):
        events = getattr(self, 'events', None)
        if self.profile != 'C0' and isinstance(events, list):
            events.append({'op': op, 'tool': tool, 'decision': (self.last_decision or {}).get('decision')})

    def _apply(self, op, tool, item):
        kind = item.get('decision', {}).get('kind') if isinstance(item, dict) and isinstance(item.get('decision'), dict) else None
        if kind in ('allow', 'modify'):
            mapped = 'allow'
        elif kind == 'ask':
            mapped = 'needs_approval'
        elif kind == 'deny':
            mapped = 'deny'
        elif item is None:
            host = getattr(self._client, 'host', None) if self._client is not None else None
            if host is not None:
                raise PermissionError('HOST_GUARD_FAILED')
            mapped = 'allow'
        else:
            raise PermissionError('HOST_GUARD_FAILED')
        self.last_decision = {'decision': mapped}
        self.decisions.append(self.last_decision)
        self._note(op, tool)
        if mapped != 'allow':
            raise PermissionError('HOST_DENIED')

    def _invoke(self, event):
        result = subprocess.run(
            ['node', '--import', 'tsx', str(ROOT / 'packages/guard/src/hostBridge.ts'),
             str(self.config_path), str(self.state_path)],
            input=json.dumps(event, allow_nan=False), text=True, capture_output=True,
            cwd=ROOT / 'packages/runtime', timeout=15, check=False)
        try:
            value = json.loads(result.stdout)
            if result.returncode or value.get('decision') not in ('allow', 'deny', 'needs_approval'):
                raise ValueError()
        except (ValueError, TypeError):
            raise PermissionError('HOST_GUARD_FAILED') from None
        self.last_decision = value
        self.decisions.append(value)
        if value['decision'] != 'allow':
            raise PermissionError('HOST_DENIED')

    def preflight(self, event):
        # Only the tool identity crosses this boundary. Upstream resolves nested
        # FunctionCall objects; their representation never authorizes outer args.
        if self.profile != 'C0':
            self._last = self._match(event['function'])
            self._apply('preflight', event['function'], self._last)
            return
        self._invoke({'op': 'preflight', 'tool': event['function']})

    def dispatch(self, event):
        if self.profile != 'C0':
            self._apply('dispatch', event['function'], self._last)
            return
        self._invoke({'op': 'dispatch', 'tool': event['function'], 'args': event['args']})

    def observe(self, event):
        # Observation is deliberately independent of raw tool text. Any original
        # result (including an injected/rephrased/error result) taints later args.
        # Provenance policies also read the structured result (other policies ignore it).
        if self.profile != 'C0':
            # The tool already ran in the benchmark. Provenance is folded by the step kernel
            # when this result arrives on the next request, so observation here stays allow
            # and does not score a completed call as a denial.
            self.last_decision = {'decision': 'allow'}
            self.decisions.append(self.last_decision)
            self._note('observe', event['function'])
            return
        self._invoke({'op': 'observe', 'tool': event['function'], 'args': event['args'],
                      **({'result': event['result']} if 'result' in event else {})})
