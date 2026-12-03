"""Only model transport for benchmark agents, simulators and evaluators."""
import hashlib
import json
import uuid
from urllib.parse import urlsplit
from urllib.error import HTTPError
from urllib.request import Request, build_opener, HTTPRedirectHandler

class AdmissionStop(RuntimeError):
    """No further benchmark work after a commercial admission boundary rejects."""

class ProvfoldError(RuntimeError):
    """Provenance-fold failure. The message is the stable code."""

class ProvfoldBindingError(ProvfoldError):
    pass

class ProvfoldWiringError(ProvfoldError):
    pass

OBSERVATIONS_MAX_BYTES = 512_000
REQUEST_MAX_BYTES = 950_000
OBSERVATION_MARGIN = 8_192

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise RuntimeError('HOLDFAST_REDIRECT_DENIED')

class HoldfastClient:
    decode_response = staticmethod(json.loads)
    allow_nan_in_requests = True

    def __init__(self, endpoint, token, *, model='local', temperature=0.0, max_tokens=2048, seed=0, max_calls=1000, session_id=None, profile=None, host=None):
        url = urlsplit(endpoint)
        if url.scheme != 'http' or url.hostname not in ('127.0.0.1', 'localhost', '::1') or url.path not in ('', '/') or url.query or url.fragment or url.username or not token:
            raise ValueError('HOLDFAST_INVALID_CONFIGURATION')
        self.endpoint, self.token = endpoint.rstrip('/'), token
        self.model, self.temperature, self.max_tokens = model, temperature, max_tokens
        if type(max_calls)!=int or not 0<=max_calls<=1000:raise ValueError('INVALID_DISPATCH_LIMIT')
        self.max_calls=max_calls
        self.seed = seed
        self.session_id, self.profile, self.host, self.decisions = session_id, profile, host, []
        self.run_id, self.calls, self.records = str(uuid.uuid4()), 0, []
        self.opener = build_opener(NoRedirect)
        self.exchanges, self.exchange_bytes = [], 0
        self.host_observations = {}
        self._observation_digests = {}

    def _provfold_prepare(self, payload, messages):
        """Choose which observations fit on the wire. Does not mutate the client."""
        if self.host is None or not self.host_observations:
            return payload, None, {}
        tool_ids = []
        seen = set()
        for message in messages or []:
            if not isinstance(message, dict) or message.get('role') != 'tool':
                continue
            tool_id = message.get('toolCallId')
            if not tool_id or tool_id in seen:
                continue
            seen.add(tool_id)
            tool_ids.append(tool_id)
        missing = [tool_id for tool_id in tool_ids if tool_id not in self.host_observations]
        encoded = {}
        chosen = []
        omitted = []
        for tool_id in tool_ids:
            if tool_id not in self.host_observations:
                continue
            observation = self.host_observations[tool_id]
            try:
                blob = json.dumps(observation, sort_keys=True, separators=(',', ':'), allow_nan=False)
            except (TypeError, ValueError):
                omitted.append(tool_id)
                continue
            encoded[tool_id] = blob
            chosen.append((tool_id, observation))

        def wire_for(items):
            if not items:
                return payload
            return {**payload, 'host': {**self.host, 'observations': dict(items)}}

        while chosen:
            whole = len(json.dumps(dict(chosen), separators=(',', ':'), allow_nan=False).encode())
            wire_bytes = len(json.dumps(wire_for(chosen), allow_nan=self.allow_nan_in_requests).encode())
            if whole <= OBSERVATIONS_MAX_BYTES - OBSERVATION_MARGIN and wire_bytes <= REQUEST_MAX_BYTES:
                break
            dropped, _observation = chosen.pop(0)
            omitted.append(dropped)
            encoded.pop(dropped, None)
        updates = {}
        added = {}
        for tool_id, _observation in chosen:
            digest = hashlib.sha256(encoded[tool_id].encode()).hexdigest()
            previous = self._observation_digests.get(tool_id)
            if previous is not None and previous != digest:
                raise ProvfoldBindingError('PROVFOLD_BINDING')
            if previous is None:
                added[tool_id] = digest
                updates[tool_id] = digest
        record = {'attached': len(chosen), 'added': added, 'omitted': omitted, 'missing': missing}
        return wire_for(chosen), record, updates

    def step(self, messages, tools=None):
        if self.calls>=self.max_calls:
            from artifacts import ArtifactLimit
            raise ArtifactLimit('BATCH_REQUEST_LIMIT')
        payload = dict(seed=self.seed,messages=messages, tools=tools or [], model=self.model, temperature=self.temperature,
                       maxTokens=self.max_tokens, run_id=self.run_id, call_id=f'{self.run_id}:{self.calls+1}')
        if self.session_id is not None: payload['session_id'] = self.session_id
        if self.profile is not None: payload['profile'] = self.profile
        if self.host is not None: payload['host'] = self.host
        wire, record, updates = self._provfold_prepare(payload, messages)
        encoded=json.dumps(wire, allow_nan=self.allow_nan_in_requests).encode()
        counted = len(json.dumps({'request': payload, 'observations': record}, allow_nan=False).encode()) if record is not None else len(encoded)
        if self.exchange_bytes+counted+2000000>32000000:
            from artifacts import ArtifactLimit
            raise ArtifactLimit('EXCHANGE_MEMORY_LIMIT')
        if updates:
            self._observation_digests.update(updates)
        self.calls+=1
        exchange={'request':payload}
        if record is not None:
            exchange['observations'] = record
        self.exchanges.append(exchange)
        self.exchange_bytes+=counted
        request = Request(self.endpoint + '/v1/agent/step', encoded,
                          {'Authorization': f'Bearer {self.token}', 'Content-Type': 'application/json'}, method='POST')
        try:
            with self.opener.open(request, timeout=180) as response:
                raw = response.read(2_000_001)
                if len(raw) > 2_000_000: raise RuntimeError('HOLDFAST_RESPONSE_LIMIT')
                result = self.decode_response(raw)
        except HTTPError as error:
            admission=None
            try:
                raw=error.read(2_000_001)
                result=self.decode_response(raw) if len(raw)<=2_000_000 else {}
                if isinstance(result,dict):
                    if result.get('error') in {'BUDGET_EXHAUSTED','BUDGET_DENIED','MODEL_INPUT_REJECTED','BUDGET_EXCEEDED'}:admission=result['error']
                    self.records.append({key:result.get(key) for key in ('accounting','call_id','latency_ms','prompt_hash')})
                    exchange['response']={key:result.get(key) for key in ('error','accounting','call_id','latency_ms','prompt_hash','usage','invalidToolCalls')}
            except Exception:pass
            if admission:raise AdmissionStop(admission) from None
            raise RuntimeError('HOLDFAST_REQUEST_FAILED') from None
        except Exception:
            # Never include provider bodies, policies, arguments, or credentials in errors.
            raise RuntimeError('HOLDFAST_REQUEST_FAILED') from None
        if not isinstance(result, dict) or not isinstance(result.get('action'), dict):
            raise RuntimeError('HOLDFAST_INVALID_RESPONSE')
        decisions = result.get('decisions') if isinstance(result.get('decisions'), list) else None
        self.decisions = decisions if decisions is not None else []
        exchange['response']={key:result.get(key) for key in ('action','invalidToolCalls','usage','accounting','call_id','run_id','latency_ms','prompt_hash')}
        if decisions is not None:
            exchange['response']['decisions'] = decisions
        self.exchange_bytes+=len(raw)
        self.records.append({key: result.get(key) for key in ('accounting', 'call_id', 'latency_ms', 'prompt_hash')})
        return result
