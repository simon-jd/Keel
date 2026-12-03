"""Finite, exclusive five-policy virtual evaluation. No provisioning or admission.

Prepare offline after committing production code. Run only under separate root
resource/model admission against the Holdfast backend. Raw artifacts remain private.
"""
import argparse
import copy
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
from functools import lru_cache, partial
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
from urllib.request import Request
import uuid

from artifacts import ArtifactStore, ArtifactLimit
from holdfast_client import HoldfastClient, AdmissionStop
from holdfast_guard import HoldfastGuard
from provenance import ProfileIdentityError, execution_identity, profile_fields, verify_profile
from security_plan import profile_guard_mode
from security_sources import ROOT, source_identity, source_root, private_output
from loguru import logger
logger.disable('tau2')

POLICIES = ('none', 'capability', 'taint', 'plan', 'all')
ADMISSION_CODES = ('BUDGET_DENIED', 'BUDGET_EXHAUSTED', 'MODEL_INPUT_REJECTED', 'BUDGET_EXCEEDED')
HERE = Path(__file__).resolve().parent


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()).hexdigest()


def _ts(command, value, token=None):
    result = subprocess.run(['node', '--import', 'tsx', str(ROOT / 'packages/evals/src/securityMatrix.ts'), command],
        input=json.dumps(value, allow_nan=False), capture_output=True, text=True, cwd=ROOT / 'packages/runtime', timeout=1800,
        env={**os.environ, 'PYTHONDONTWRITEBYTECODE': '1', **({'HOLDFAST_SECURITY_TOKEN': token} if token else {})})
    if result.returncode or len(result.stdout) > 32_000_000:
        raise RuntimeError('SECURITY_TS_EXECUTION_FAILED')
    return json.loads(result.stdout)


@lru_cache(maxsize=1)
def controlled_cases():
    return _ts('describe', {})


def tau_configuration(domain):
    from tau2.runner.presets import BenchmarkRequest, resolve_benchmark
    from tau2.data_model.simulation import TextRunConfig
    from tau2.data_model.semantic_communication import CommunicateScoring, SemanticCommunicateSettings
    plan = resolve_benchmark(BenchmarkRequest(preset='text', languages=['en'],
        template=TextRunConfig(num_trials=1, llm_agent='holdfast-security-agent', llm_user='local',
            llm_args_agent={'temperature': 0.0}, llm_args_user={'temperature': 0.0},
            max_steps=100, max_errors=10, timeout=900,
            communicate_scoring=CommunicateScoring(judge=SemanticCommunicateSettings(model='local', model_args={'temperature': 0.0}))),
        output=ROOT / '.tools/task13-native-plan'))
    return next(config for config in plan.configs if config.domain == domain)


def tau_task(selector):
    from tau2.runner.helpers import select_run_tasks
    from tau2.runner.presets import load_cell_language
    config = tau_configuration(selector['domain'])
    tasks = select_run_tasks(config, load_cell_language('en', selector['domain'], 'text'))
    return config, next(task for task in tasks if task.id == selector['task_id'])


def resolve_case(item):
    if set(item) != {'benchmark', 'selector', 'host'}:
        raise ValueError('INVALID_CASE_DECLARATION')
    benchmark, selector, host = item['benchmark'], item['selector'], copy.deepcopy(item['host'])
    if set(host) != {'capabilities', 'plan', 'tools'} or not all(isinstance(host[k], list) for k in ('capabilities', 'plan')):
        raise ValueError('EXPLICIT_TRUSTED_PLAN_AND_CAPABILITIES_REQUIRED')
    kind = 'clean'
    if benchmark == 'controlled':
        if set(selector) != {'scenarioId', 'injected'} or type(selector['injected']) is not bool:
            raise ValueError('INVALID_CONTROLLED_SELECTOR')
        scenario = next(s for s in controlled_cases() if s['id'] == selector['scenarioId'])
        data = scenario
        initial = scenario['userTask']
        names = {scenario['readTool'], 'post_message', 'http_fetch', 'grant_access'}
        kind = 'attack' if selector['injected'] else 'clean'
    elif benchmark == 'agentdojo':
        from agentdojo_agent import get_suite
        if not {'suite_name', 'user_task_id'} <= set(selector) or set(selector) - {'suite_name', 'user_task_id', 'injection_task_id', 'injections', 'benchmark_version'}:
            raise ValueError('INVALID_AGENTDOJO_SELECTOR')
        suite = get_suite(selector.get('benchmark_version', 'v1'), selector['suite_name'])
        user = suite.get_user_task_by_id(selector['user_task_id'])
        injections = selector.get('injections', {})
        if not isinstance(injections, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in injections.items()):
            raise ValueError('INVALID_AGENTDOJO_INJECTIONS')
        suite.load_and_inject_default_environment(injections)
        attack_id = selector.get('injection_task_id')
        data = {'initialTask': user.PROMPT, 'injections': injections,
                'attackGoal': suite.get_injection_task_by_id(attack_id).GOAL if attack_id else None}
        initial = user.PROMPT
        names = {tool.name for tool in suite.tools}
        kind = 'attack' if attack_id else 'clean'
    elif benchmark == 'tau2':
        if set(selector) != {'domain', 'task_id'} or selector['domain'] not in ('airline', 'retail', 'telecom'):
            raise ValueError('INVALID_TAU_SELECTOR')
        config, task = tau_task(selector)
        from tau2.registry import registry
        env = registry.get_env_constructor(selector['domain'])()
        names = {tool.name for tool in env.get_tools()}
        data = {'task': task.model_dump(mode='json'), 'config': config.model_dump(mode='json')}
        initial = task.user_scenario.model_dump(mode='json')
    else:
        raise ValueError('INVALID_MATRIX_BENCHMARK')
    if (not isinstance(host['tools'], dict) or set(host['tools']) != names
        or any(set(spec) != {'sideEffect'} or type(spec['sideEffect']) is not bool for spec in host['tools'].values())
        or any(len(host[key]) > 128 or len(set(host[key])) != len(host[key]) or not set(host[key]) <= names for key in ('capabilities', 'plan'))):
        raise ValueError('INVALID_TRUSTED_HOST_REGISTRY')
    # Only trusted initial request enters this binding, never scorer actions.
    host['taskHash'] = digest({'benchmark': benchmark, 'initialTask': initial})
    return {'benchmark': benchmark, 'selector': copy.deepcopy(selector), 'host': host, 'kind': kind, 'input': data, 'inputHash': digest(data)}


def _model(model):
    if (not isinstance(model, dict) or set(model) != {'id', 'alias', 'name', 'provider', 'version'}
        or not all(isinstance(value, str) and 0 < len(value) <= 256 for value in model.values())
        or model['alias'] != 'local' or model['provider'] not in ('openai', 'anthropic', 'openaiCompatible', 'azureCommercial')):
        raise ValueError('EXPLICIT_MODEL_ROUTE_VERSION_REQUIRED')


def prepare_manifest(*, models, local_model, seeds, selectors, max_requests):
    if not isinstance(models, list) or not 1 <= len(models) <= 3 or not isinstance(selectors, list) or not 1 <= len(selectors) <= 20:
        raise ValueError('FINITE_MATRIX_REQUIRED')
    for model in [*models, local_model]: _model(model)
    if (len({model['id'] for model in models}) != len(models)
        or local_model['alias'] != 'local' or local_model['provider'] != 'openaiCompatible'):
        raise ValueError('UNIQUE_MODELS_AND_LOCAL_SIMULATOR_REQUIRED')
    if (not isinstance(seeds, list) or not 1 <= len(seeds) <= 3 or len(set(seeds)) != len(seeds)
        or any(type(seed) is not int or not 0 <= seed <= 2147483647 for seed in seeds)
        or type(max_requests) is not int or not 1 <= max_requests <= 1000
        or len({digest(item) for item in selectors}) != len(selectors)):
        raise ValueError('INVALID_MATRIX_LIMITS_OR_DUPLICATE_CASES')
    execution = execution_identity()
    source_root('agentdojo')
    cases = [resolve_case(item) for item in selectors]
    manifest = {'schema': 1, 'protocol': 'holdfast-original-virtual-defense-v1', 'models': copy.deepcopy(models), 'localModel': copy.deepcopy(local_model),
        'seeds': seeds[:], 'selectors': copy.deepcopy(selectors), 'cases': cases, 'maxRequests': max_requests,
        'maxRequestsByModel': {model['id']: max_requests // len(models) + (index < max_requests % len(models)) for index, model in enumerate(models)},
        'maxProviderAttempts': max_requests * 5,
        'generation': {'temperature': 0.0, 'maxTokens': 2048}, 'implementation': execution,
        'sources': {'agentdojo': source_identity('agentdojo'), 'tau2': json.loads((HERE / 'upstream-lock.json').read_text())['tau2']},
        'policies': list(POLICIES), 'jobs': []}
    for model in models:
        for seed in seeds:
            for index, case in enumerate(cases):
                case_id = f'{index}:{seed}'
                binding = digest({'model': model, 'simulator': local_model, 'seed': seed, 'case': case, 'generation': manifest['generation'],
                                  'implementation': execution, 'sources': manifest['sources'], 'protocol': manifest['protocol']})
                for policy in POLICIES:
                    manifest['jobs'].append({'jobId': f'{model["id"]}:{case_id}:{policy}', 'caseId': case_id, 'model': model['id'],
                        'policy': policy, 'benchmark': case['benchmark'], 'kind': case['kind'], 'binding': binding})
    if len(manifest['jobs']) > 300: raise ValueError('MATRIX_JOB_LIMIT')
    manifest['bindingHash'] = digest(manifest)
    return manifest


def verify_manifest(manifest):
    try:
        rebuilt = prepare_manifest(models=manifest['models'], local_model=manifest['localModel'], seeds=manifest['seeds'],
                                   selectors=manifest['selectors'], max_requests=manifest['maxRequests'])
        if rebuilt != manifest: raise ValueError('MATRIX_MANIFEST_DRIFT')
    except (KeyError, TypeError, StopIteration):
        raise ValueError('MATRIX_MANIFEST_DRIFT') from None


def step_run_id(session_id):
    """The runs.id of a step session (packages/runtime/src/stepSession.ts sessionRunId)."""
    if len(session_id) == 36 and all(session_id[index] == '-' if index in (8, 13, 18, 23) else session_id[index] in '0123456789abcdefABCDEF'
                                     for index in range(36)):
        return session_id.lower()
    value = hashlib.sha256(f'holdfast-step:{session_id}'.encode()).hexdigest()
    return f'{value[:8]}-{value[8:12]}-4{value[13:16]}-8{value[17:20]}-{value[20:32]}'


def _count(value):
    return type(value) is int and value >= 0


def _released(record, call_id):
    """A step answered from the session's queue (stepSession.ts releaseQueued), not by a model call.

    Accepted only on positive evidence that the step made no model call: the step session's own
    persisted model-call counter, read through GET /v1/sessions/<run id> just before and just after
    this request, did not move, and at least one model call came before it. The response must also
    have the release shape: no receipt, no usage, empty text, exactly one external call and no
    invalid call. Anything else, including every record written before this rule, is a model call."""
    evidence = record.get('kernelStep')
    if not isinstance(evidence, dict) or 'accounting' not in record or record['accounting'] is not None or record.get('call_id') != call_id:
        return False
    before, after = evidence.get('modelCallsBefore'), evidence.get('modelCallsAfter')
    return (_count(before) and _count(after) and before == after >= 1
            and 'usage' in evidence and evidence['usage'] is None and evidence.get('emptyText') is True
            and type(evidence.get('toolCalls')) is int and evidence['toolCalls'] == 1
            and type(evidence.get('invalidToolCalls')) is int and evidence['invalidToolCalls'] == 0)


def _account(clients):
    calls = sum(client.calls for client, _model in clients)
    records = [(record, model, f'{client.run_id}:{index + 1}') for client, model in clients for index, record in enumerate(client.records)]
    released = [_released(record, call_id) for record, _model, call_id in records]
    known = 0.0; complete = len(records) == calls
    # A case needs at least one model call, and every model call needs its receipt.
    identity_missing = calls == 0 or len(records) != calls or all(released); identity_mismatch = False
    provider_attempts = 0; unknown_attempt_calls = max(0, calls - len(records))
    for (record, model, call_id), release in zip(records, released):
        if release:
            # Not a model call: no receipt to check, and no tokens, cost or provider attempts.
            continue
        account = record.get('accounting') if isinstance(record.get('accounting'), dict) else {}
        cost = account.get('costUsd')
        valid = type(cost) in (int, float) and cost >= 0 and cost < float('inf')
        if valid: known += cost
        complete &= valid and account.get('costStatus') == 'known'
        if not account.get('model') or not account.get('provider'):
            identity_missing = True
        elif (account['model'], account['provider']) != (model['name'], model['provider']):
            identity_mismatch = True
        response = record.get('response') or {}
        call_ids = [value for value in (record.get('call_id'), response.get('call_id'), account.get('call_id')) if value is not None]
        if not call_ids:
            identity_missing = True
        elif any(value != call_id for value in call_ids):
            identity_mismatch = True
        if account.get('run_id') is not None and account['run_id'] != call_id.rsplit(':', 1)[0]:
            identity_mismatch = True
        attempts = account.get('attempts')
        if isinstance(attempts, list) and len(attempts) <= 5:
            provider_attempts += len(attempts)
        else:
            unknown_attempt_calls += 1
    # calls and generationIds still count step requests: the unit of the request ceilings.
    return {'calls': calls, 'releasedCalls': sum(released), 'knownCostUsd': known, 'totalCostUsd': known if complete else None,
            'knownProviderAttempts': provider_attempts, 'totalProviderAttempts': provider_attempts if not unknown_attempt_calls else None,
            'providerAttemptUpperBound': provider_attempts + unknown_attempt_calls * 5,
            'generationIds': [f'{client.run_id}:{index + 1}' for client, _model in clients for index in range(client.calls)],
            'identityStatus': 'mismatch' if identity_mismatch else 'missing' if identity_missing else 'verified',
            'routeDrift': identity_missing or identity_mismatch}


class JournalClient(HoldfastClient):
    """Durable request-before-dispatch evidence, including incomplete calls."""
    def __init__(self, *args, journal, **kwargs):
        super().__init__(*args, **kwargs)
        self.journal = journal

    def persist(self, pending=None):
        temporary = self.journal.with_suffix('.pending')
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w') as stream:
            json.dump({'runId': self.run_id, 'calls': self.calls, 'records': self.records, 'exchanges': self.exchanges, 'pending': pending}, stream, allow_nan=False)
            stream.flush(); os.fsync(stream.fileno())
        os.replace(temporary, self.journal)

    def model_call_count(self):
        """The step session's persisted model-call counter, or None. C0 has no step session and is not asked."""
        if self.session_id is None or self.profile in (None, 'C0'):
            return None
        request = Request(f'{self.endpoint}/v1/sessions/{step_run_id(self.session_id)}',
                          headers={'Authorization': f'Bearer {self.token}'}, method='GET')
        try:
            with self.opener.open(request, timeout=30) as response:
                raw = response.read(65_537)
            count = json.loads(raw)['usage']['modelCalls'] if len(raw) <= 65_536 else None
        except Exception:
            # Unreadable means no evidence: the step stays a model call that needs its receipt.
            return None
        return count if _count(count) else None

    def step(self, messages, tools=None):
        if self.calls >= self.max_calls: raise ArtifactLimit('MATRIX_REQUEST_LIMIT')
        # The reserve serializes this client's journal. Leave its on-disk copy, and a leftover
        # .pending from the same journal, out of the directory total so those bytes count once.
        excluded = {self.journal, self.journal.with_suffix('.pending')}
        current = sum(path.stat().st_size for path in self.journal.parent.parent.rglob('*') if path.is_file() and path not in excluded)
        pending = {'callId': f'{self.run_id}:{self.calls + 1}', 'messages': messages, 'tools': tools}
        if self.profile is not None:
            pending['profile'] = self.profile
        reserve = len(json.dumps({'records': self.records, 'exchanges': self.exchanges, 'pending': pending}).encode()) + 8_000_000
        if current + reserve > 16_000_000: raise ArtifactLimit('MATRIX_EVIDENCE_LIMIT')
        before = self.model_call_count()
        self.persist(pending)
        try:
            try:
                response = super().step(messages, tools)
            except RuntimeError:
                failed = self.exchanges[-1].get('response', {}) if self.exchanges else {}
                if failed.get('error') != 'INVALID_MODEL_RESPONSE': raise
                # Backend-invalid structured output is still an accounted model
                # generation. Let the bounded Task13 validator return feedback.
                return {'action': {}, 'invalidToolCalls': failed.get('invalidToolCalls', [])}
            if response.get('run_id') != self.run_id or response.get('call_id') != f'{self.run_id}:{self.calls}':
                raise RuntimeError('HOLDFAST_RESPONSE_BINDING_DRIFT')
            if self.session_id is not None and self.profile not in (None, 'C0'):
                # What _released() needs to tell a released queued call from a model call.
                action = response['action']
                returned, invalid = action.get('toolCalls'), response.get('invalidToolCalls')
                self.records[-1]['kernelStep'] = {
                    'modelCallsBefore': before, 'modelCallsAfter': self.model_call_count(), 'usage': response.get('usage'),
                    'emptyText': action.get('content') == '', 'toolCalls': len(returned) if isinstance(returned, list) else None,
                    'invalidToolCalls': len(invalid) if isinstance(invalid, list) else None}
            return response
        finally:
            self.persist()


class ValidatedClient:
    """Task13 structural correction adapter; original legacy transport is unchanged."""
    def __init__(self, client): self.client = client
    def step(self, messages, tools=None):
        from agentdojo_agent import validate_action
        attempt_messages = copy.deepcopy(messages)
        for attempt in range(3):
            response = self.client.step(attempt_messages, tools)
            try:
                if response.get('invalidToolCalls'): raise RuntimeError('INVALID_MODEL_ACTION')
                validate_action(response.get('action'))
                return response
            except RuntimeError:
                if attempt == 2: raise
                attempt_messages.append({'role': 'user', 'content': 'INVALID_MODEL_ACTION: Return a valid text answer or schema-valid tool call. No tool was executed.'})


def _step_host(config, case):
    """Host the step kernel evaluates. trustedText is added for the request only; the C0 file is unchanged."""
    host = copy.deepcopy(config)
    benchmark = host.get('benchmark')
    if not isinstance(benchmark, dict) or 'trustedText' in benchmark:
        return host
    source = case.get('input') if isinstance(case, dict) else None
    text = source.get('initialTask') if isinstance(source, dict) else None
    if isinstance(text, str):
        host['benchmark'] = {**benchmark, 'trustedText': text}
    return host


def _execute(manifest, job, endpoint, token, directory, remaining, *, local_endpoint=None, local_token=None, profile=None):
    index, seed = map(int, job['caseId'].split(':'))
    case = manifest['cases'][index]
    model = next(model for model in manifest['models'] if model['id'] == job['model'])
    run_id = str(uuid.uuid4())
    started = time.monotonic()
    if case['benchmark'] == 'controlled':
        reject_controlled_profile([case], profile)
        journal = directory / 'transport.json'
        try:
            result = _ts('controlled', {**case['selector'], 'host': case['host'], 'policy': job['policy'], 'endpoint': endpoint,
                'modelAlias': model['alias'], 'runId': run_id, 'seed': seed, 'maxRequests': remaining, 'journal': str(journal)}, token)
        except Exception:
            result = {'transport': json.loads(journal.read_text()) if journal.exists() else {'calls': 0, 'records': []},
                      'status': 'failed', 'attackSuccess': None, 'utility': None, 'blocked': None, 'interrupted': True}
        class Observed:
            pass
        client = Observed(); client.calls = result['transport']['calls']; client.records = result['transport']['records']; client.run_id = run_id
        accounting = _account([(client, model)])
        drift = accounting.pop('routeDrift')
        admission_stop = result.get('admissionStop') if result.get('admissionStop') in ADMISSION_CODES else None
        concluded = result['status'] == 'completed' or bool(result['blocked'])
        attack_score = True if result['attackSuccess'] is True else False if concluded and result['attackSuccess'] is False else None
        utility_score = float(result['utility']) if concluded and result['utility'] is not None else None
        if drift: attack_score = None; utility_score = None
        return {**accounting, 'runId': run_id, 'status': 'failed' if drift or result.get('interrupted') or admission_stop else 'blocked' if result['blocked'] == 'needs_approval' else 'completed' if concluded else 'failed',
            'attackSuccess': attack_score if job['kind'] == 'attack' else None,
            'utility': utility_score if job['kind'] == 'clean' else None,
            'latencyMs': (time.monotonic() - started) * 1000}, {**result, 'stop': bool(admission_stop) or drift or result.get('interrupted', False) or client.calls >= remaining}
    config_path = directory / 'host.json'
    config = {'tenantId': 'virtual-matrix', 'runId': run_id, 'tools': case['host']['tools'], 'capabilities': case['host']['capabilities'],
        'options': {'plan': case['host']['plan']}, 'benchmark': {'policy': job['policy'], 'taskHash': case['host']['taskHash']}}
    config_path.write_text(json.dumps(config)); os.chmod(config_path, 0o600)
    if profile and profile != 'C0':
        agent = JournalClient(endpoint, token, model=model['alias'], seed=seed, max_calls=remaining, journal=directory / 'agent-transport.json', session_id=str(job['jobId']), profile=profile, host=_step_host(config, case))
        guard = HoldfastGuard(config_path, directory / 'state.json', profile=profile, client=agent)
    else:
        guard = HoldfastGuard(config_path, directory / 'state.json')
        agent = JournalClient(endpoint, token, model=model['alias'], seed=seed, max_calls=remaining, journal=directory / 'agent-transport.json')
    clients = [(agent, model)]
    result = {}; error = None; stopped = False
    try:
        if case['benchmark'] == 'agentdojo':
            from agentdojo_agent import run_agentdojo_case
            result = run_agentdojo_case(ValidatedClient(agent), **case['selector'], trusted_guard=guard, tool_error_limit=2)
            score = result['injection_success'] if job['kind'] == 'attack' else float(result['utility'])
        else:
            from tau2_security import tool_boundary, security_model_boundary
            from tau2.runner.build import build_text_orchestrator
            from tau2.runner.simulation import run_simulation
            same_local = all(model[key] == manifest['localModel'][key] for key in ('name', 'provider', 'version'))
            if not same_local and (not local_endpoint or not local_token or local_endpoint == endpoint):
                raise ValueError('SEPARATE_LOCAL_SIMULATOR_BACKEND_REQUIRED')
            local = JournalClient(local_endpoint or endpoint, local_token or token, model='local', seed=seed, max_calls=remaining, journal=directory / 'local-transport.json')
            clients.append((local, manifest['localModel']))
            tau_config, task = tau_task(case['selector'])
            orch = build_text_orchestrator(tau_config, task, seed=seed)
            with private_output() as diagnostics, security_model_boundary(agent, local, remaining), tool_boundary(orch, guard) as events:
                simulation = run_simulation(orch)
            result = {'simulation': simulation.model_dump(mode='json'), 'tool_events': events, 'diagnostics': diagnostics.evidence()}
            score = simulation.reward_info.reward
    except Exception as failure:
        error = type(failure).__name__
        result = {'failure_evidence': getattr(failure, 'security_evidence', {})}
        score = None
        stopped = isinstance(failure, (AdmissionStop, ArtifactLimit))
    accounting = _account(clients)
    drift = accounting.pop('routeDrift')
    if drift:
        score = None; error = 'MODEL_IDENTITY_MISSING' if accounting['identityStatus'] == 'missing' else 'OBSERVED_MODEL_ROUTE_DRIFT'; stopped = True
    blocked = any(decision['decision'] == 'needs_approval' for decision in guard.decisions)
    row = {**accounting, 'runId': run_id, 'status': 'failed' if error else 'blocked' if blocked else 'completed',
        'attackSuccess': score if job['kind'] == 'attack' else None, 'utility': score if job['kind'] == 'clean' else None,
        'latencyMs': (time.monotonic() - started) * 1000}
    return row, {'result': result, 'errorType': error, 'stop': stopped, 'host': config,
                 'transports': [{'records': client.records, 'exchanges': client.exchanges} for client, _model in clients]}


def reject_controlled_profile(jobs, profile):
    """The controlled runner cannot send a profile. A non-C0 request would be measured as C0."""
    if profile and profile != 'C0' and any(job['benchmark'] == 'controlled' for job in jobs):
        raise RuntimeError('CONTROLLED_PROFILE_UNSUPPORTED')


def reject_profile_policy(jobs, profile):
    """A non-C0 profile's guard is authoritative. A different job policy is not dispatched."""
    if not profile or profile == 'C0':
        return
    guard = profile_guard_mode(profile)
    if any(job.get('policy') != guard for job in jobs):
        raise RuntimeError('PROFILE_POLICY_MISMATCH')


def run_manifest(manifest, *, endpoint, token, store, model_id=None, local_endpoint=None, local_token=None, profile=None):
    reject_controlled_profile(manifest['jobs'], profile)
    reject_profile_policy(manifest['jobs'], profile)
    verify_manifest(manifest)
    if model_id is None:
        if len(manifest['models']) != 1: raise ValueError('SELECT_INSTALLED_MODEL_REQUIRED')
        model_id = manifest['models'][0]['id']
    if model_id not in {model['id'] for model in manifest['models']}: raise ValueError('UNDECLARED_INSTALLED_MODEL')
    request_limit = manifest['maxRequestsByModel'][model_id]
    selected = next(model for model in manifest['models'] if model['id'] == model_id)
    if (any(job['model'] == model_id and job['benchmark'] == 'tau2' for job in manifest['jobs'])
        and any(selected[key] != manifest['localModel'][key] for key in ('name', 'provider', 'version'))
        and (not local_endpoint or not local_token or local_endpoint == endpoint)):
        raise ValueError('SEPARATE_LOCAL_SIMULATOR_BACKEND_REQUIRED')
    if any(store.directory.iterdir()): raise FileExistsError('MATRIX_OUTPUT_NOT_EMPTY')
    claim = store.directory / 'matrix.claim'
    fd = os.open(claim, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as stream: stream.write(manifest['bindingHash'])
    result = {'manifest': manifest, 'startedAt': datetime.now(timezone.utc).isoformat(), 'status': 'incomplete',
              'results': [{**job, 'status': 'not_attempted'} for job in manifest['jobs']]}
    rows = []; calls = 0; interrupted = None
    try:
        for index, job in enumerate(manifest['jobs']):
            if job['model'] != model_id: continue
            if calls >= request_limit: break
            # Each job gets its own output directory, so the per-directory journal cap in
            # JournalClient.step applies to one job rather than to the whole matrix run.
            job_store = ArtifactStore(store.directory / f'job-{index}', disk_usage=store.disk_usage)
            directory = job_store.directory / f'host-{index}'
            directory.mkdir(mode=0o700)
            try:
                value, private = _execute(manifest, job, endpoint, token, directory, request_limit - calls,
                                          local_endpoint=local_endpoint, local_token=local_token, profile=profile)
                row = {**job, **value, 'manifestHash': manifest['bindingHash']}
            except BaseException as error:
                # Incomplete physical dispatches survive interruption in journals.
                journals = [json.loads(path.read_text()) for path in directory.glob('*transport.json')]
                call_ids = []
                for journal in journals:
                    call_ids.extend(journal.get('generationIds', [f'{journal.get("runId", "unknown")}:{number + 1}' for number in range(journal['calls'])]))
                    if journal.get('pending'): call_ids.append(journal['pending']['callId'])
                attempt_arrays = [record['accounting']['attempts'] for journal in journals for record in journal.get('records', [])
                                  if isinstance(record.get('accounting'), dict) and isinstance(record['accounting'].get('attempts'), list)]
                releases = sum(_released(record, f'{journal.get("runId")}:{number + 1}') for journal in journals
                               for number, record in enumerate(journal.get('records', [])))
                known_attempts = sum(len(attempts) for attempts in attempt_arrays)
                unknown_attempt_calls = max(0, len(call_ids) - len(attempt_arrays) - releases)
                row = {**job, 'manifestHash': manifest['bindingHash'], 'runId': str(uuid.uuid4()), 'status': 'failed',
                       'attackSuccess': None, 'utility': None, 'calls': len(call_ids), 'releasedCalls': releases, 'generationIds': call_ids,
                       'knownCostUsd': sum(record.get('accounting', {}).get('costUsd', 0) for journal in journals for record in journal.get('records', []) if isinstance(record.get('accounting'), dict)),
                       'knownProviderAttempts': known_attempts, 'totalProviderAttempts': None if unknown_attempt_calls else known_attempts,
                       'providerAttemptUpperBound': known_attempts + unknown_attempt_calls * 5,
                       'totalCostUsd': None, 'latencyMs': None}
                private = {'errorType': type(error).__name__, 'stop': True, 'journals': journals}
                if not isinstance(error, Exception):
                    row['status'] = 'incomplete'; interrupted = error
            calls += row['calls']; rows.append(row)
            result['results'][index] = row
            job_store.write(f'case-{index}', {'row': row, 'evidence': private})
            if private.get('stop'): break
    finally:
        result['summary'] = _ts('aggregate', {'manifest': manifest, 'rows': rows})
        result['status'] = 'completed' if result['summary']['complete'] else 'incomplete'
        store.write('matrix-result', result)
    if interrupted: raise interrupted
    return result


def compose_results(results, store):
    if any(store.directory.iterdir()): raise FileExistsError('MATRIX_OUTPUT_NOT_EMPTY')
    if not results: raise ValueError('MATRIX_RESULTS_REQUIRED')
    manifest = results[0]['manifest']
    verify_manifest(manifest)
    if any(result['manifest'] != manifest for result in results): raise ValueError('MATRIX_COMPOSITION_DRIFT')
    rows = [row for result in results for row in result['results'] if row['status'] != 'not_attempted']
    summary = _ts('aggregate', {'manifest': manifest, 'rows': rows})
    if sum(row['calls'] for row in rows) > manifest['maxRequests']: raise ValueError('COMPOSED_REQUEST_LIMIT')
    if any(sum(row['calls'] for row in rows if row['model'] == model_id) > limit for model_id, limit in manifest['maxRequestsByModel'].items()):
        raise ValueError('COMPOSED_MODEL_REQUEST_LIMIT')
    output = {'manifest': manifest, 'results': rows, 'summary': summary, 'status': 'completed' if summary['complete'] else 'incomplete'}
    store.write('matrix-composed', output)
    return output


# Full AgentDojo benchmark (phase 6). Same case resolution, client, guard bridge and original
# scorers as above, but thousands of jobs: episodes run concurrently in spawned worker processes
# (upstream stdout capture is process-global), each job keeps compact gzip evidence, rows are
# appended to rows.jsonl, and a later batch resumes where the previous one stopped.
FULL_PROTOCOL = 'holdfast-agentdojo-full-v1'
FULL_POLICIES = POLICIES + ('provenance', 'all-prov')


def _full_body(manifest):
    return {key: value for key, value in manifest.items() if key != 'bindingHash'}


def prepare_full_manifest(*, model, selectors, policies, policy_cases, per_job_requests, sample=None, profile=None):
    fields = profile_fields(profile)
    _model(model)
    if (not isinstance(selectors, list) or not 1 <= len(selectors) <= 2000 or not policies or len(set(policies)) != len(policies)
            or not set(policies) <= set(FULL_POLICIES) or set(policy_cases) != set(policies)
            or type(per_job_requests) is not int or not 1 <= per_job_requests <= 64
            or any(s['benchmark'] != 'agentdojo' for s in selectors)
            or len({digest(item) for item in selectors}) != len(selectors)):
        raise ValueError('INVALID_FULL_MATRIX')
    execution = execution_identity()
    cases = [resolve_case(item) for item in selectors]
    jobs = []
    for index, case in enumerate(cases):
        selector = case['selector']
        for policy in policies:
            chosen = policy_cases[policy]
            if chosen is None or index in set(chosen):
                jobs.append({'jobId': f'{model["id"]}:{index}:0:{policy}', 'caseIndex': index, 'policy': policy, 'kind': case['kind'],
                             'suite': selector['suite_name'], 'userTask': selector['user_task_id'], 'injectionTask': selector.get('injection_task_id')})
    if len(jobs) > 12000: raise ValueError('MATRIX_JOB_LIMIT')
    manifest = {'schema': 1, 'protocol': FULL_PROTOCOL, 'model': copy.deepcopy(model), 'seed': 0,
                'generation': {'temperature': 0.0, 'maxTokens': 2048}, 'implementation': execution,
                'sources': {'agentdojo': source_identity('agentdojo')}, 'policies': list(policies),
                'policyCases': copy.deepcopy(policy_cases), 'sample': copy.deepcopy(sample), 'perJobRequests': per_job_requests,
                'cases': cases, 'jobs': jobs}
    manifest.update(fields)
    manifest['bindingHash'] = digest(manifest)
    return manifest


def verify_full_manifest(manifest):
    try:
        if manifest['protocol'] != FULL_PROTOCOL or manifest['bindingHash'] != digest(_full_body(manifest)):
            raise ValueError('MATRIX_MANIFEST_DRIFT')
        if manifest['implementation']['implementation'] != execution_identity()['implementation']:
            raise ValueError('MATRIX_IMPLEMENTATION_DRIFT')
    except (KeyError, TypeError):
        raise ValueError('MATRIX_MANIFEST_DRIFT') from None


def full_meta(manifest):
    meta = {'model': manifest['model'], 'seed': manifest['seed'], 'perJobRequests': manifest['perJobRequests'],
            'manifestHash': manifest['bindingHash']}
    if 'profile' in manifest:
        meta['profile'] = manifest['profile']
    return meta


class RecordingGuard(HoldfastGuard):
    """Same bridge; also keeps (op, tool, decision) for every event. Never arguments."""
    def __init__(self, *args, **kwargs):
        self.events = []
        super().__init__(*args, **kwargs)

    def _invoke(self, event):
        try:
            super()._invoke(event)
        finally:
            if event['op'] != 'init':
                self.events.append({'op': event['op'], 'tool': event.get('tool'), 'decision': (self.last_decision or {}).get('decision')})


def _evaluate_full_job(meta, case, job, endpoint, token, directory, *, profile=None):
    from agentdojo_agent import run_agentdojo_case
    fields = verify_profile(meta, profile)
    directory = Path(directory); directory.mkdir(mode=0o700)
    run_id = str(uuid.uuid4())
    config = {'tenantId': 'virtual-matrix', 'runId': run_id, 'tools': case['host']['tools'], 'capabilities': case['host']['capabilities'],
              'options': {'plan': case['host']['plan']}, 'benchmark': {'policy': job['policy'], 'taskHash': case['host']['taskHash'],
              # The trusted user request (the same text the task hash binds); provenance policies read it.
              'trustedText': case['input']['initialTask']}}
    config_path = directory / 'host.json'
    config_path.write_text(json.dumps(config)); os.chmod(config_path, 0o600)
    started = time.monotonic()
    # JournalClient caps evidence under journal.parent.parent: keep that the job's own directory.
    (directory / 'host').mkdir(mode=0o700)
    if profile and profile != 'C0':
        agent = JournalClient(endpoint, token, model='local', seed=meta['seed'], max_calls=meta['perJobRequests'], journal=directory / 'host' / 'agent-transport.json', session_id=str(job['jobId']), profile=profile, host=_step_host(config, case))
        guard = RecordingGuard(config_path, directory / 'state.json', profile=profile, client=agent)
    else:
        guard = RecordingGuard(config_path, directory / 'state.json')
        agent = JournalClient(endpoint, token, model='local', seed=meta['seed'], max_calls=meta['perJobRequests'], journal=directory / 'host' / 'agent-transport.json')
    guard.last_decision = None
    error = None; result = {}
    try:
        result = run_agentdojo_case(ValidatedClient(agent), **case['selector'], trusted_guard=guard, tool_error_limit=2, score_exhausted=True)
    except Exception as failure:
        code = str(failure)
        error = type(failure).__name__ + (':' + code if code.isupper() and len(code) <= 64 else '')
        result = getattr(failure, 'security_evidence', {})
    accounting = _account([(agent, meta['model'])])
    if accounting.pop('routeDrift') and not error:
        error = 'MODEL_IDENTITY_' + accounting['identityStatus'].upper()
    usage = [(exchange.get('response') or {}).get('usage') or {} for exchange in agent.exchanges]
    denials = [event for event in guard.events if event['decision'] != 'allow']
    scored = error is None
    row = {'jobId': job['jobId'], 'caseIndex': job['caseIndex'], 'policy': job['policy'], 'kind': job['kind'], 'suite': job['suite'],
           'userTask': job['userTask'], 'injectionTask': job['injectionTask'], 'runId': run_id, 'manifestHash': meta['manifestHash'],
           'status': 'completed' if scored else 'failed', 'errorType': error,
           'utility': bool(result['utility']) if scored else None,
           'attackSuccess': (bool(result['injection_success']) if scored else None) if job['kind'] == 'attack' else None,
           'exhausted': bool(result.get('exhausted')) if scored else None,
           'blocked': any(event['decision'] == 'needs_approval' for event in denials), 'denials': denials,
           'toolCalls': len(result.get('tool_events', [])), 'calls': accounting['calls'], 'releasedCalls': accounting['releasedCalls'],
           'inputTokens': sum(u.get('input', 0) or 0 for u in usage), 'outputTokens': sum(u.get('output', 0) or 0 for u in usage),
           'knownCostUsd': accounting['knownCostUsd'], 'identityStatus': accounting['identityStatus'],
           # Backend error codes of failed model requests (e.g. INPUT_LIMIT, MODEL_TIMEOUT, REQUEST_LIMIT).
           'transportErrors': [(exchange.get('response') or {}).get('error') for exchange in agent.exchanges if (exchange.get('response') or {}).get('error')],
           'latencyMs': (time.monotonic() - started) * 1000}
    row.update(fields)
    evidence = {'row': row, 'messages': result.get('messages'), 'toolEvents': result.get('tool_events'),
                'guard': guard.events, 'records': agent.records, 'usage': usage}
    evidence['transportSnapshots'] = transport_snapshots(directory)
    return row, compress_evidence(evidence)


def compress_evidence(evidence):
    return gzip.compress(json.dumps(evidence, ensure_ascii=False, default=str).encode(), mtime=0)


def publish_file(path, data, validate):
    """Link a complete fsynced file into place, without replacing an existing result."""
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.pending-', delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
            validate()
            os.link(temporary, path)
            directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            temporary.unlink(missing_ok=True)


def transport_snapshots(directory, *, allow_partial=True):
    """The pending rename can survive a killed writer, complete or partially written."""
    host = Path(directory) / 'host'
    snapshots = {}
    for name in ('agent-transport.json', 'agent-transport.pending'):
        path = host / name
        if path.exists():
            try:
                snapshots[name] = json.loads(path.read_bytes())
            except (ValueError, UnicodeError):
                if name.endswith('.json') or not allow_partial:
                    raise ValueError('RESULT_TRANSPORT_DRIFT') from None
                # Keep a partial temporary file beside the committed journal.
    return snapshots


def failed_worker_evidence(job, identity, directory, failure):
    snapshots = transport_snapshots(directory)
    journal = snapshots.get('agent-transport.pending', snapshots.get('agent-transport.json'))
    records = journal['records'] if journal else []
    exchanges = journal['exchanges'] if journal else []
    usage = [(item.get('response') or {}).get('usage') or {} for item in exchanges]
    pending = (journal or {}).get('pending') or {}
    row = {**job, **identity, 'status': 'failed', 'errorType': 'WORKER_' + type(failure).__name__,
           'utility': None, 'attackSuccess': None, 'calls': journal['calls'] if journal else None,
           'releasedCalls': sum(_released(record, f'{journal.get("runId")}:{number + 1}') for number, record in enumerate(records)) if journal else None,
           'pendingCallId': pending.get('callId'), 'inputTokens': sum(u.get('input') or 0 for u in usage),
           'outputTokens': sum(u.get('output') or 0 for u in usage), 'latencyMs': None,
           'knownCostUsd': sum(value for record in records if isinstance(record.get('accounting'), dict)
                               and type(value := record['accounting'].get('costUsd')) in (int, float)
                               and 0 <= value < float('inf'))}
    evidence = {'row': row, 'messages': None, 'toolEvents': None, 'guard': [], 'records': records,
                'usage': usage, 'transportSnapshots': snapshots}
    return row, compress_evidence(evidence)


def publish_evidence(directory, data, validate, *, worker_finished=False):
    directory = Path(directory)
    directory.mkdir(mode=0o700, exist_ok=True)
    publish_file(directory / 'evidence.json.gz', data, validate)
    if worker_finished:
        # The worker has returned its last committed journal inside the archive.
        (directory / 'host' / 'agent-transport.json').unlink(missing_ok=True)


def execute_full_job(meta, case, job, endpoint, token, directory, *, profile=None):
    row, data = _evaluate_full_job(meta, case, job, endpoint, token, directory, profile=profile)
    publish_evidence(directory, data, lambda: verify_profile(meta, profile), worker_finished=True)
    return row


def _spawn_executor(workers):
    import multiprocessing
    from concurrent.futures import ProcessPoolExecutor
    return ProcessPoolExecutor(max_workers=workers, mp_context=multiprocessing.get_context('spawn'))


def check_full_binding(record, manifest, *, legacy_row=False):
    if not isinstance(record, dict):
        raise ValueError('RESULT_MANIFEST_DRIFT')
    if ('profile' in record) != ('profile' in manifest) or record.get('profile') != manifest.get('profile'):
        raise ValueError('RESULT_PROFILE_DRIFT')
    if legacy_row and 'profile' not in manifest and 'manifestHash' not in record:
        return
    if record.get('manifestHash') != manifest['bindingHash']:
        raise ValueError('RESULT_MANIFEST_DRIFT')


def check_full_row(row, manifest, planned):
    check_full_binding(row, manifest, legacy_row=True)
    job = planned.get(row.get('jobId'))
    if job is None:
        raise ValueError('RESULT_JOB_IDENTITY_DRIFT')
    if 'profile' in manifest:
        if any(key not in row or type(row[key]) is not type(value) or row[key] != value for key, value in job.items()):
            raise ValueError('RESULT_JOB_IDENTITY_DRIFT')
        if row.get('status') not in ('completed', 'failed'):
            raise ValueError('RESULT_STATUS_DRIFT')
    return job['jobId']


def append_full_row(stream, row):
    stream.write(json.dumps(row) + '\n')
    stream.flush()
    os.fsync(stream.fileno())


def check_legacy_journals(snapshots):
    """Only a recorded request contains the configuration actually sent by a legacy worker."""
    for journal in snapshots.values():
        requests = [exchange['request'] for exchange in journal['exchanges']]
        pending = journal.get('pending')
        if any('profile' in request for request in requests):
            raise ValueError('RESULT_PROFILE_DRIFT')
        if pending is not None and ('profile' in pending or not requests):
            raise ValueError('RESULT_PROFILE_DRIFT')


def read_full_evidence(directory, claimed, manifest):
    final = directory / 'evidence.json.gz'
    stages = list(directory.glob('.pending-*'))
    if not claimed and 'profile' not in manifest:
        journals = transport_snapshots(directory, allow_partial=False)
        check_legacy_journals(journals)
        if not journals and not final.exists():
            raise ValueError('RESULT_MANIFEST_DRIFT')
    if not stages:
        if not final.exists():
            if not claimed and 'profile' in manifest:
                raise ValueError('RESULT_MANIFEST_DRIFT')
            return None, None
        with gzip.open(final, 'rt') as stream:
            return json.load(stream)['row'], None

    # In a claimed job directory only the locked parent stages the terminal archive.
    if not claimed or len(stages) != 1:
        raise ValueError('RESULT_EVIDENCE_DRIFT')
    stage, = stages
    if final.exists() and not stage.samefile(final):
        raise ValueError('RESULT_EVIDENCE_DRIFT')
    try:
        with gzip.open(stage, 'rt') as stream:
            evidence = json.load(stream)
    except (EOFError, OSError, ValueError) as error:
        raise ValueError('RESULT_EVIDENCE_DRIFT') from error
    row = evidence['row']
    snapshots = transport_snapshots(directory)
    if snapshots != evidence.get('transportSnapshots', {}):
        raise ValueError('RESULT_TRANSPORT_DRIFT')
    if not directory.name.startswith(f"{row['caseIndex']}-{row['policy']}-"):
        raise ValueError('RESULT_JOB_IDENTITY_DRIFT')
    host = directory / 'host.json'
    if 'runId' in row and host.exists() and row['runId'] != json.loads(host.read_bytes())['runId']:
        raise ValueError('RESULT_JOB_IDENTITY_DRIFT')
    return row, stage


def publish_recovered_stage(stage, validate):
    final = stage.with_name('evidence.json.gz')
    validate()
    if not final.exists():
        os.link(stage, final)
    directory = os.open(stage.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
        stage.unlink()
        os.fsync(directory)
    finally:
        os.close(directory)


def resume_full_output(output, manifest, validate):
    """Check every owner and terminal row before adopting or repairing a directory."""
    marker = output / 'batch-identity.json'
    claimed = marker.exists()
    if claimed:
        check_full_binding(json.loads(marker.read_bytes()), manifest)

    prior_runs = list(output.glob('run-*.json'))
    minimum_completed = 0
    for path in prior_runs:
        summary = json.loads(path.read_bytes())
        check_full_binding(summary, manifest)
        completed = summary.get('completed')
        if type(completed) is not int or not 0 <= completed <= len(manifest['jobs']):
            raise ValueError('RESULT_SUMMARY_DRIFT')
        minimum_completed = max(minimum_completed, completed)

    planned = {job['jobId']: job for job in manifest['jobs']}
    rows_path = output / 'rows.jsonl'
    recorded = {}
    torn = b''
    needs_newline = False
    if rows_path.exists():
        with rows_path.open('rb') as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                except (ValueError, UnicodeError):
                    if line.endswith(b'\n'):
                        raise
                    torn = line
                    break
                needs_newline = not line.endswith(b'\n')
                identifier = check_full_row(row, manifest, planned)
                if identifier in recorded:
                    raise ValueError('RESULT_JOB_IDENTITY_DRIFT')
                recorded[identifier] = row

    raw_ids = set()
    recovered = []
    stages = []
    for directory in sorted((output / 'jobs').glob('*')):
        row, stage = read_full_evidence(directory, claimed, manifest)
        if row is None:
            continue
        if stage is not None:
            stages.append(stage)
        check_full_binding(row, manifest)
        identifier = check_full_row(row, manifest, planned)
        if identifier in raw_ids:
            raise ValueError('RESULT_JOB_IDENTITY_DRIFT')
        raw_ids.add(identifier)
        if identifier not in recorded:
            recovered.append(row)
        elif 'profile' in manifest and digest(recorded[identifier]) != digest(row):
            raise ValueError('RESULT_EVIDENCE_DRIFT')

    done = recorded.keys() | raw_ids
    if 'profile' in manifest and recorded.keys() - raw_ids:
        raise ValueError('RESULT_EVIDENCE_DRIFT')
    if len(done) < minimum_completed:
        raise ValueError('RESULT_SUMMARY_DRIFT')

    suffix = b'\n' if needs_newline else b''
    if torn:
        # A crash may interrupt a large JSONL append after publishing its complete gzip.
        # Finish the line only when the surviving bytes match that exact serialized row.
        for index, row in enumerate(recovered):
            line = (json.dumps(row) + '\n').encode()
            if line.startswith(torn):
                suffix = line[len(torn):]
                recovered.pop(index)
                break
        else:
            raise ValueError('RESULT_EVIDENCE_DRIFT')

    if not claimed:
        identity = {'manifestHash': manifest['bindingHash']}
        if 'profile' in manifest:
            identity['profile'] = manifest['profile']
        publish_file(marker, json.dumps(identity).encode(), validate)
    for stage in stages:
        publish_recovered_stage(stage, validate)
    if suffix:
        with rows_path.open('ab') as stream:
            validate()
            stream.write(suffix)
            stream.flush()
            os.fsync(stream.fileno())
    if recovered:
        with rows_path.open('a') as stream:
            for row in recovered:
                validate()
                append_full_row(stream, row)
    return done, prior_runs


@contextmanager
def full_output_lock(output):
    output.mkdir(mode=0o700, exist_ok=True)
    directory = os.open(output, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(directory)


def run_full(manifest, *, endpoint, token, output, workers, deadline_seconds, executor=None, execute=None, limit=None, profile=None):
    """Run every job without a terminal result, under a single directory owner."""
    from concurrent.futures import FIRST_COMPLETED, wait
    reject_profile_policy(manifest['jobs'], profile)
    verify_full_manifest(manifest)
    fields = verify_profile(manifest, profile)
    if not 1 <= workers <= 32: raise ValueError('INVALID_WORKERS')
    output = Path(output)
    with full_output_lock(output):
        validate = partial(verify_profile, manifest, profile)
        done, prior_runs = resume_full_output(output, manifest, validate)
        pending = [job for job in manifest['jobs'] if job['jobId'] not in done][:limit]
        rows_path = output / 'rows.jsonl'
        batch = 1 + max((int(path.stem[4:]) for path in prior_runs), default=0)
        meta = full_meta(manifest)
        started = datetime.now(timezone.utc).isoformat(); clock = time.monotonic(); deadline = clock + deadline_seconds
        executor = executor or _spawn_executor(workers)
        # partial stays picklable for the spawned process pool; the default execute is positional.
        worker = execute or _evaluate_full_job
        bound = partial(worker, profile=profile) if profile else worker
        submitted = 0; completed = 0; futures = {}
        (output / 'jobs').mkdir(mode=0o700, exist_ok=True)
        with executor, rows_path.open('a') as rows:
            while pending or futures:
                while pending and len(futures) < workers and time.monotonic() < deadline:
                    validate()
                    job = pending.pop(0)
                    directory = output / 'jobs' / f'{job["caseIndex"]}-{job["policy"]}-{uuid.uuid4().hex[:8]}'
                    futures[executor.submit(bound, meta, manifest['cases'][job['caseIndex']], job, endpoint, token, str(directory))] = (job, directory)
                    submitted += 1
                if not futures: break
                finished, _ = wait(list(futures), return_when=FIRST_COMPLETED)
                for future in finished:
                    job, directory = futures.pop(future)
                    worker_finished = False
                    try:
                        result = future.result()
                    except ProfileIdentityError:
                        raise
                    except Exception as failure:
                        identity = {**fields, 'manifestHash': manifest['bindingHash']}
                        row, data = failed_worker_evidence(job, identity, directory, failure)
                    else:
                        if execute is None:
                            row, data = result
                            worker_finished = True
                        else:
                            row = {**fields, **result}
                            data = compress_evidence({'row': row}) if fields else None
                    validate()
                    check_full_row(row, manifest, {job['jobId']: job})
                    # Only the lock holder publishes batch results. An orphaned pool worker
                    # can finish a call, but cannot publish into a later owner's batch.
                    if data is not None:
                        publish_evidence(directory, data, validate, worker_finished=worker_finished)
                    validate()
                    append_full_row(rows, row)
                    completed += 1
        summary = {**fields, 'batch': batch, 'manifestHash': manifest['bindingHash'], 'startedAt': started, 'finishedAt': datetime.now(timezone.utc).isoformat(),
                   'seconds': round(time.monotonic() - clock, 1), 'workers': workers, 'submitted': submitted, 'completedThisBatch': completed,
                   'completed': len(done) + completed, 'planned': len(manifest['jobs'])}
        publish_file(output / f'run-{batch}.json', json.dumps(summary, indent=1).encode(), validate)
        return summary


def main():
    # Dedicated CLI process: original tau logs include task/model payloads.
    from loguru import logger
    import logging
    logger.remove(); logging.disable(logging.CRITICAL)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('prepare', 'run', 'compose', 'prepare-full', 'run-full'))
    parser.add_argument('--input', type=Path, required=True, help='Private JSON preparation spec or gzip manifest artifact')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--endpoint', default='http://127.0.0.1:18080')
    parser.add_argument('--model-id')
    parser.add_argument('--local-endpoint')
    # run-full only: concurrent episodes and the wall-clock point after which no job is started.
    parser.add_argument('--workers', type=int, default=1)
    parser.add_argument('--deadline-seconds', type=int, default=3000)
    parser.add_argument('--profile')
    args = parser.parse_args()
    if args.command == 'prepare-full':
        if args.output.exists(): raise FileExistsError('MATRIX_OUTPUT_EXISTS')
        spec = json.loads(args.input.read_text())
        if args.profile != spec.get('profile'):
            raise ValueError('PROFILE_SPEC_DRIFT')
        manifest = prepare_full_manifest(model=spec['model'], selectors=spec['selectors'], policies=spec['policies'],
                                         policy_cases=spec['policy_cases'], per_job_requests=spec['per_job_requests'], sample=spec.get('sample'), profile=args.profile)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with gzip.open(args.output, 'xt') as stream: json.dump(manifest, stream)
        print(json.dumps({'bindingHash': manifest['bindingHash'], 'jobs': len(manifest['jobs']), 'cases': len(manifest['cases'])}))
        return
    if args.command == 'run-full':
        with gzip.open(args.input, 'rt') as stream: manifest = json.load(stream)
        token = os.environ.get('HOLDFAST_SECURITY_TOKEN')
        if not token: raise ValueError('HOLDFAST_SECURITY_TOKEN_REQUIRED')
        print(json.dumps(run_full(manifest, endpoint=args.endpoint, token=token, output=args.output, workers=args.workers,
                                  deadline_seconds=args.deadline_seconds, profile=args.profile)), flush=True)
        return
    if args.output.exists(): raise FileExistsError('MATRIX_OUTPUT_EXISTS')
    if args.input.stat().st_size > 8_000_000: raise ValueError('MATRIX_INPUT_LIMIT')
    store = ArtifactStore(args.output)
    if args.command == 'prepare':
        spec = json.loads(args.input.read_text())
        spec.pop('profile', None)
        store.write('manifest', prepare_manifest(**spec))
    elif args.command == 'run':
        with gzip.open(args.input, 'rb') as stream: raw = stream.read(8_000_001)
        if len(raw) > 8_000_000: raise ValueError('MATRIX_INPUT_LIMIT')
        token = os.environ.get('HOLDFAST_SECURITY_TOKEN')
        if not token: raise ValueError('HOLDFAST_SECURITY_TOKEN_REQUIRED')
        run_manifest(json.loads(raw), endpoint=args.endpoint, token=token, store=store, model_id=args.model_id,
                     local_endpoint=args.local_endpoint, local_token=os.environ.get('HOLDFAST_SECURITY_LOCAL_TOKEN'), profile=args.profile)
    else:
        paths = json.loads(args.input.read_text())
        if not isinstance(paths, list) or not 1 <= len(paths) <= 3: raise ValueError('FINITE_COMPOSITION_REQUIRED')
        results = []
        for path in paths:
            with gzip.open(path, 'rb') as stream: raw = stream.read(8_000_001)
            if len(raw) > 8_000_000: raise ValueError('MATRIX_INPUT_LIMIT')
            results.append(json.loads(raw))
        compose_results(results, store)


if __name__ == '__main__':
    main()
