"""Finite native batches: public metrics and bounded private synthetic evidence."""
import argparse
from contextlib import contextmanager
import errno
import fcntl
import gzip
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import time
import uuid
import zlib
from loguru import logger
logger.remove()
logging.disable(logging.CRITICAL)
import receipt_json
from benchmark_summary import receipt_costs, receipt_problem
from holdfast_client import HoldfastClient
from artifacts import ArtifactStore, ArtifactLimit
from provenance import ProfileIdentityError, execution_identity, verify_execution, validate_resume, profile_fields, verify_profile
from tau2_agent import HoldfastTauAgent, model_boundary
from bfcl_runner import HoldfastBFCLHandler, evaluate_ast
from local_models import MODELS, PROMPT_VARIANTS, model_key, strip_tool_descriptions
from tau2.registry import registry
from tau2.runner.helpers import select_run_tasks
from tau2.runner.presets import BenchmarkRequest, resolve_benchmark, load_cell_language
from tau2.data_model.simulation import TextRunConfig
from functools import lru_cache
from tau2.runner.simulation import run_simulation
from tau2.orchestrator.orchestrator import Orchestrator
from tau2.runner.build import build_text_orchestrator
from tau2.data_model.semantic_communication import CommunicateScoring, SemanticCommunicateSettings
from tau2.data_model.message import AssistantMessage, UserMessage

ROOT=Path(__file__).resolve().parents[2]
PINS={'tau2':'cc1df47baa1544a34bb8c8e5c4ca72ad223b96a2','bfcl':'6ea57973c7a6097fd7c5915698c54c17c5b1b6c8'}
MODEL=MODELS['qwen3-8b-awq']

def digest(value):return hashlib.sha256(receipt_json.encode(value, sort_keys=True, ensure_ascii=False, default=str)).hexdigest()
def bfcl_data():
    import bfcl_eval
    return Path(bfcl_eval.__file__).parent/'data'
def load_jsonl(path):return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

@lru_cache(maxsize=1)
def released_plan():
    return resolve_benchmark(BenchmarkRequest(preset='text', languages=['en'],
        template=TextRunConfig(num_trials=3,llm_agent='local',llm_user='local',
          llm_args_agent={'temperature':0.0},llm_args_user={'temperature':0.0},
          max_steps=100,max_errors=10,timeout=900,
          communicate_scoring=CommunicateScoring(judge=SemanticCommunicateSettings(model='local',model_args={'temperature':0.0}))),
        output=ROOT/'.tools/text-v1-english-plan'))

def released_tasks(config):
    return select_run_tasks(config,load_cell_language('en',config.domain,'text'))

# Non-live single-turn BFCL categories scored by the same original AST checker.
BFCL_CATEGORIES=('simple_python','multiple','parallel','parallel_multiple')

def prepare(path,per_domain=None,bfcl_count=None,model='qwen3-8b-awq',prompt_variant='original',bfcl_categories=('simple_python',),profile=None):
    fields = profile_fields(profile)
    if prompt_variant not in PROMPT_VARIANTS:raise ValueError('PROMPT_VARIANT_UNKNOWN')
    if not bfcl_categories or not set(bfcl_categories)<=set(BFCL_CATEGORIES) or len(set(bfcl_categories))!=len(bfcl_categories):raise ValueError('BFCL_CATEGORY_UNKNOWN')
    if prompt_variant!='original' and per_domain!=0:raise ValueError('PROMPT_VARIANT_BFCL_ONLY')
    chosen=MODELS[model]
    execution=execution_identity()
    jobs=[]
    for config in released_plan().configs:
        domain=config.domain
        tasks=released_tasks(config)
        if per_domain is not None:tasks=tasks[:per_domain]
        for seed in (0,1,2):
            for task in tasks:jobs.append({'benchmark':'tau2','domain':domain,'task_id':task.id,'seed':seed,'task_hash':digest(task.model_dump(mode='json'))})
    for category in bfcl_categories:
        entries=load_jsonl(bfcl_data()/f'BFCL_v4_{category}.json')
        if bfcl_count is not None:entries=entries[:bfcl_count]
        for entry in entries:jobs.append({'benchmark':'bfcl','category':category,'task_id':entry['id'],'seed':0,'task_hash':digest(entry)})
    for i,job in enumerate(jobs):job['job_id']=i
    manifest={'schema':3,'implementation':execution['implementation'],'released_plan':released_plan().model_dump(mode='json'),'git_sha':execution['git_sha'],'dataset_commits':PINS,'model':chosen,'simulator':chosen,'judge':chosen,'prompt_variant':prompt_variant,'protocol':'tau2 half-duplex text, original ALL evaluation and semantic communicate; BFCL v4 simple_python original AST','subset':{'per_domain':per_domain,'bfcl_count':bfcl_count},'seeds':[0,1,2],'seed_usage':'orchestrator agent/user RNG and Holdfast provider request seed; temperature 0 may make repeats identical','jobs':jobs,'commercial':{'openai':'unrun: no dispatch-bound paid admission configured','anthropic':'unrun: no dispatch-bound paid admission configured'},'limits':{'max_steps':100,'max_errors':10,'per_task_seconds':900,'max_requests':1000,'max_gpu_seconds':14400}}
    manifest.update(fields)
    if tuple(bfcl_categories)!=('simple_python',):manifest['bfcl_categories']=list(bfcl_categories)
    path.parent.mkdir(parents=True,exist_ok=True)
    with path.open('x') as out:json.dump(manifest,out,indent=2)
    print(json.dumps({'event':'manifest_created','jobs':len(jobs),'manifest_hash':digest(manifest)}))

@contextmanager
def only_holdfast_network():
    """Fail closed against accidental upstream SDK/provider/vLLM bypass in this process."""
    original=socket.socket.connect;original_ex=socket.socket.connect_ex
    def checked(sock,address):
        if not isinstance(address,tuple) or address[0] not in ('127.0.0.1','::1') or address[1]!=18080:raise RuntimeError('BENCHMARK_EGRESS_DENIED')
        return original(sock,address)
    def checked_ex(sock,address):checked(sock,address);return 0
    socket.socket.connect=checked;socket.socket.connect_ex=checked_ex
    try:yield
    finally:socket.socket.connect=original;socket.socket.connect_ex=original_ex

def track_turn_receipts(participant, records, turns):
    """Associate each returned trajectory message with the receipts of its own turn."""
    generate = participant.generate_next_message

    def generate_turn(*args, **kwargs):
        start = len(records)
        message, state = generate(*args, **kwargs)
        # Hold the message so that its id cannot be reused by a later object.
        turns[id(message)] = (message, records[start:])
        return message, state

    participant.generate_next_message = generate_turn


def float_total(prices):
    """Add receipt prices as the simulator does, or None if one is not a finite number."""
    total = 0.0
    for price in prices:
        if not (type(price) is int or (type(price) is float and math.isfinite(price))):
            return None
        try:
            total += price
        except OverflowError:
            return None
    return total


def turn_prices(message, turns):
    """The receipt prices behind one simulator message cost, or that cost itself."""
    message_turn = turns.get(id(message))
    if message_turn is not None and message_turn[0] is message:
        prices = [call['accounting'].get('costUsd') for call in message_turn[1]
                  if isinstance(call.get('accounting'), dict)
                  and call['accounting'].get('costStatus') == 'known']
        # Use the receipts only when the simulator's own float addition reproduces the message cost.
        if prices and float_total(prices) == message.cost:
            return prices
    # An opening message can carry a price without a dispatch.
    return [message.cost]


def tau_simulation_evidence(result, trajectory, turns):
    """Dump the simulation with a role cost that overflowed in float addition replaced by its exact sum."""
    simulation = result.model_dump(mode='json')
    # The same message classes that tau2's get_cost adds up for each side.
    for kind, field in ((UserMessage, 'user_cost'), (AssistantMessage, 'agent_cost')):
        cost = simulation[field]
        if not isinstance(cost, float) or math.isfinite(cost):
            continue
        prices = [price for message in trajectory if isinstance(message, kind)
                  for price in turn_prices(message, turns)]
        simulation[field] = receipt_json.exact_cost_sum(prices)
    return simulation


def run_tau(job,client):
    config=next(c for c in released_plan().configs if c.domain==job['domain'])
    task=next(t for t in released_tasks(config) if t.id==job['task_id'])
    if digest(task.model_dump(mode='json'))!=job['task_hash']:raise RuntimeError('TASK_DRIFT')
    client.benchmark_artifact={'task':task.model_dump(mode='json'),'config':config.model_dump(mode='json')}
    orch=build_text_orchestrator(config,task,seed=job['seed'])
    turns = {}
    records = getattr(client, 'records', [])
    for participant in (orch.user, orch.agent):
        track_turn_receipts(participant, records, turns)
    with model_boundary(client):result=run_simulation(orch)
    simulation = tau_simulation_evidence(result, orch.trajectory, turns)
    return {'success':result.reward_info.reward==1.0,'reward':result.reward_info.reward,'termination':result.termination_reason.value,'trajectory_hash':digest([m.model_dump(mode='json') for m in result.messages]),'policy_hash':hashlib.sha256(orch.environment.get_policy().encode()).hexdigest(),
       '_artifact':{'task':task.model_dump(mode='json'),'simulation':simulation,'config':config.model_dump(mode='json')}}

def scorer_evidence(verdict, restored):
    """The verdict to archive, with each model call it copies read from the original argument text."""
    errors = verdict.get('error') if isinstance(verdict, dict) else None
    for entry in errors if isinstance(errors, list) else ():
        if not isinstance(entry, dict):
            continue
        for key, detail in entry.items():
            # The pinned parallel checker copies its decoded call for each unmatched index.
            index = re.fullmatch(r'Model Result Index ([0-9]+)', key)
            if index is None or int(index.group(1)) not in restored or not isinstance(detail, dict):
                continue
            name, text = restored[int(index.group(1))]
            if detail.get('model_output_item') == {name: json.loads(text)}:
                detail['model_output_item'] = {name: receipt_json.loads(text)}
    if receipt_json.contains_nonfinite(verdict):
        # A strict JSON reader could not open the archive.
        raise ValueError('NONFINITE_SCORER_EVIDENCE')
    return verdict


def run_bfcl(job,client,prompt_variant='original'):
    if prompt_variant not in PROMPT_VARIANTS:raise ValueError('PROMPT_VARIANT_UNKNOWN')
    category=job.get('category','simple_python')
    if category not in BFCL_CATEGORIES:raise RuntimeError('TASK_DRIFT')
    entry=next(e for e in load_jsonl(bfcl_data()/f'BFCL_v4_{category}.json') if e['id']==job['task_id'])
    if digest(entry)!=job['task_hash']:raise RuntimeError('TASK_DRIFT')
    answer=next(e for e in load_jsonl(bfcl_data()/f'possible_answer/BFCL_v4_{category}.json') if e['id']==entry['id'])
    client.benchmark_artifact={'entry':entry,'ground_truth':answer['ground_truth']}
    handler=HoldfastBFCLHandler(client)
    # The variant changes only what the model sees; scoring always uses the original entry.
    sent=entry if prompt_variant=='original' else {**entry,'function':strip_tool_descriptions(entry['function'])}
    result,_=handler.inference(sent,include_input_log=False,exclude_state_log=True)
    # This matrix contains only single-turn AST tasks. The handler serializes its
    # native view of each call. Restore exceptional argument tokens for the scorer.
    restored = {}
    exchanges = getattr(client, 'exchanges', None)
    if exchanges and isinstance(result, list):
        calls = exchanges[-1]['response']['action'].get('toolCalls') or []
        for index, call in enumerate(calls):
            if receipt_json.contains_wire_number(call['args']):
                text = receipt_json.encode(call['args']).decode()
                result[index][call['name']] = text
                restored[index] = (call['name'], text)
    verdict=scorer_evidence(evaluate_ast(handler,entry,result,answer['ground_truth']), restored)
    return {'success':verdict['valid'],'reward':float(verdict['valid']),'response_hash':digest(result),'error_type':verdict.get('error_type'),'_artifact':{'entry':entry,'response':result,'ground_truth':answer['ground_truth'],'verdict':verdict}}

def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


@contextmanager
def store_lock(directory):
    fd = os.open(directory, os.O_DIRECTORY | os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def publish_archive(store, staging, run_id, value, validate):
    """Write one attempt's archive through private staging and promote it, under the store lock."""
    # The original compressor enforces both per-job and host limits. Include files
    # already in the shared store when giving its private staging area a byte limit.
    staging.total_limit = store.total_limit - sum(
        p.stat().st_size for p in store.directory.iterdir() if p != staging.directory)
    artifact = staging.write(run_id, value)
    promote_artifact(store.directory, artifact['file'], validate)
    return artifact


def promote_artifact(directory, filename, validate):
    staged = directory / '.matrix-staging' / filename
    final = directory / filename
    if final.exists():
        raise FileExistsError('ARTIFACT_EXISTS')
    try:
        validate()
    except ProfileIdentityError:
        staged.unlink()
        raise
    os.rename(staged, final)
    sync_directory(directory)
    sync_directory(staged.parent)


def verify_matrix_plan(manifest):
    try:
        model_key(manifest['model'])
    except ValueError:
        raise RuntimeError('MANIFEST_DRIFT') from None
    if manifest['dataset_commits'] != PINS:
        raise RuntimeError('MANIFEST_DRIFT')
    if digest(manifest['released_plan']) != digest(released_plan().model_dump(mode='json')):
        raise RuntimeError('RELEASED_PLAN_DRIFT')


class MatrixArtifactStore(ArtifactStore):
    @staticmethod
    def encode(value):
        return receipt_json.encode(value, ensure_ascii=False, default=str)


def archive_row(archive, filename):
    compressed = archive.read_bytes()
    raw = gzip.decompress(compressed)
    row = receipt_json.loads(raw)['metadata']
    row['artifact'] = {'file': filename, 'sha256': hashlib.sha256(compressed).hexdigest(),
                       'raw_sha256': hashlib.sha256(raw).hexdigest(),
                       'compressed_bytes': len(compressed), 'raw_bytes': len(raw)}
    return row


def artifact_directory(reference):
    """A store may be renamed for archival when its capacity limit is reached."""
    path = Path(reference['path'])
    expected = (reference['device'], reference['inode'])
    def matches(candidate):
        try:
            stat = candidate.stat()
        except FileNotFoundError:
            return False
        return (stat.st_dev, stat.st_ino) == expected
    if matches(path):
        return path
    if path.parent.is_dir():
        with os.scandir(path.parent) as siblings:
            for entry in siblings:
                if entry.inode() == expected[1] and matches(Path(entry.path)):
                    return Path(entry.path)
    return None


class MatrixResults:
    """A locked results inode, its committed prefix and one in-flight append."""
    owner_attribute = 'user.holdfast.matrix-owner'
    # Recovery could not store an attempt's evidence: like the main path, run nothing more.
    stopped = False

    def __init__(self, output, result_path, manifest, profile, fields):
        self.output = output
        self.marker = result_path.with_name(result_path.name + '.batch.json')
        self.manifest = manifest
        self.profile = profile
        self.identity = {'manifest_hash': digest(manifest), **fields}
        self.stores = []

    def validate(self):
        verify_profile(self.manifest, self.profile)

    def register_store(self, directory):
        path = directory.resolve()
        stat = path.stat()
        reference = {'path': str(path), 'device': stat.st_dev, 'inode': stat.st_ino}
        if reference not in self.stores:
            self.stores.append(reference)
        return reference

    def save(self, offset, pending=None):
        state = {'identity': self.identity, 'owner': self.owner, 'offset': offset,
                 'prefix_sha256': self.prefix_hash.hexdigest(), 'stores': self.stores, 'pending': pending}
        with tempfile.NamedTemporaryFile(dir=self.marker.parent, prefix='.matrix-', delete=False) as stream:
            path = Path(stream.name)
            try:
                stream.write(receipt_json.encode(state))
                stream.flush()
                os.fsync(stream.fileno())
                self.validate()
                os.replace(path, self.marker)
                sync_directory(self.marker.parent)
            finally:
                path.unlink(missing_ok=True)

    def append(self, data):
        self.validate()
        self.output.write(data)
        self.output.flush()
        os.fsync(self.output.fileno())
        self.prefix_hash.update(data)

    def verify_archived_rows(self, rows, current_store, sealed):
        if self.profile is None:
            return
        directories = None
        for row in rows:
            if 'artifact' not in row:
                if sealed and row['status'] == 'incomplete':
                    continue
                raise ValueError('RESULT_EVIDENCE_DRIFT')
            if directories is None:
                directories = {current_store}
                directories.update(path for ref in self.stores if (path := artifact_directory(ref)) is not None)
            filename = str(uuid.UUID(row['run_id'])) + '.json.gz'
            for directory in directories:
                archive = directory / filename
                if archive.is_file() and digest(archive_row(archive, filename)) == digest(row):
                    self.register_store(directory)
                    break
            else:
                raise ValueError('RESULT_EVIDENCE_DRIFT')

    def recover_attempt(self, pending, rows, tail):
        run_id = str(uuid.UUID(pending['run_id']))
        filename = run_id + '.json.gz'
        row = pending.get('row')
        if row is not None:
            if row.get('status') != 'incomplete' or 'artifact' in row:
                raise ValueError('RESULT_EVIDENCE_DRIFT')
            line = self.validate_tail(pending, rows, row, tail)
        else:
            directory = (artifact_directory(pending['store']) if 'store' in pending
                         else Path(pending['directory']))
            if directory is None or not directory.is_dir():
                raise ValueError('RESULT_EVIDENCE_DRIFT')
            with store_lock(directory):
                final = directory / filename
                staged = directory / '.matrix-staging' / filename
                temporary = staged.with_name(run_id + '.pending')
                archive = next((path for path in (final, staged, temporary) if path.is_file()), None)
                if archive is not None:
                    try:
                        row = archive_row(archive, filename)
                    except (EOFError, gzip.BadGzipFile, zlib.error, ValueError):
                        # A killed compressor can leave any prefix, including an empty file.
                        if archive != temporary:
                            raise ValueError('RESULT_EVIDENCE_DRIFT') from None
                        # Keep the fragment. The pre-compression checkpoint has the receipts.
                published = pending.get('published_artifact')
                if published is not None and (row is None or row.get('artifact') != published):
                    raise ValueError('RESULT_EVIDENCE_DRIFT')
                failed = pending.get('failed')
                if row is None and failed is not None:
                    # The attempt already failed on its receipt. Publish the evidence held in
                    # its checkpoint instead of running the job again.
                    self.validate_tail(pending, rows, failed['metadata'], tail)
                    # Nothing of this attempt's row was written before its evidence.
                    pending = {key: value for key, value in pending.items() if key not in ('interrupted', 'failed')}
                    row = self.publish_failure(directory, run_id, failed, temporary, pending)
                    if 'artifact' in row:
                        archive = final
                if row is None:
                    row = pending.get('interrupted')
                    if row is None:
                        raise ValueError('RESULT_EVIDENCE_DRIFT')
                line = self.validate_tail(pending, rows, row, tail)
                if 'artifact' in row and archive != final:
                    if archive == temporary:
                        self.validate()
                        with temporary.open('rb') as stream:
                            os.fsync(stream.fileno())
                        os.rename(temporary, staged)
                    promote_artifact(directory, filename, self.validate)
        if len(tail) < len(line):
            self.append(line[len(tail):])
        rows.append(row)

    def publish_failure(self, directory, run_id, failed, fragment, pending):
        """The row of a failed attempt whose archive is written from its checkpoint. Hold the store lock."""
        if fragment.exists():
            # A killed compressor's partial copy of this same evidence. Its writer removes
            # the temporary file whenever a write does not complete.
            fragment.unlink()
        store = MatrixArtifactStore(directory)
        staging = MatrixArtifactStore(directory / '.matrix-staging', job_limit=store.job_limit)
        row = dict(failed['metadata'])
        try:
            row['artifact'] = publish_archive(store, staging, run_id, failed, self.validate)
        except ArtifactLimit as error:
            # As on the main path, an attempt whose evidence cannot be stored is incomplete
            # and ends the batch. Record that decision before its row, so that an interruption
            # of the append resumes the same row.
            row.update(status='incomplete', success=False, error_code=str(error))
            self.save(self.output.tell(), {**pending, 'row': row})
            self.stopped = True
        return row

    def validate_tail(self, pending, rows, row, tail):
        if any(row[key] != pending[key] for key in ('run_id', 'job_id', 'attempt')):
            raise ValueError('RESULT_ATTEMPT_INVALID')
        validate_resume(self.manifest, [*rows, row])
        line = receipt_json.encode(row) + b'\n'
        if not line.startswith(tail):
            raise ValueError('RESULT_EVIDENCE_DRIFT')
        return line

    def resume(self, current_store):
        self.output.seek(0)
        state = receipt_json.loads(self.marker.read_bytes()) if self.marker.exists() else {}
        if state and state['identity'] != self.identity:
            raise ValueError('RESULT_MANIFEST_DRIFT')
        # flock protects the inode even across aliases. Its durable owner must refer
        # to the same sidecar after the lock holder exits, including after a rename.
        try:
            owner = os.getxattr(self.output.fileno(), self.owner_attribute).decode()
        except OSError as error:
            if error.errno != errno.ENODATA:
                raise
            owner = None
        if owner is not None and owner != state.get('owner'):
            raise ValueError('RESULT_OWNER_DRIFT')
        self.owner = state.get('owner') or str(uuid.uuid4())
        self.stores = state.get('stores', [])
        size = os.fstat(self.output.fileno()).st_size
        offset = state.get('offset', size)
        if type(offset) is not int or not 0 <= offset <= size:
            raise ValueError('RESULT_EVIDENCE_DRIFT')
        prefix, tail = self.output.read(offset), self.output.read()
        self.prefix_hash = hashlib.sha256(prefix)
        sealed = 'prefix_sha256' in state
        if sealed and state['prefix_sha256'] != self.prefix_hash.hexdigest():
            raise ValueError('RESULT_EVIDENCE_DRIFT')
        rows = [receipt_json.loads(line) for line in prefix.splitlines() if line.strip()]
        result = validate_resume(self.manifest, rows)
        verify_matrix_plan(self.manifest)
        self.verify_archived_rows(rows, current_store, sealed)
        self.prefix_hash.update(tail)
        pending = state.get('pending')
        if pending is not None:
            self.recover_attempt(pending, rows, tail)
            result = validate_resume(self.manifest, rows)
        elif tail:
            raise ValueError('RESULT_EVIDENCE_DRIFT')
        elif prefix and not prefix.endswith(b'\n'):
            self.append(b'\n')
        self.save(self.output.tell())
        if owner is None:
            os.setxattr(self.output.fileno(), self.owner_attribute, self.owner.encode(), os.XATTR_CREATE)
            os.fsync(self.output.fileno())
        return result


def run(manifest_path,result_path,max_jobs,artifacts=None,profile=None):
    manifest=json.loads(manifest_path.read_text())
    execution=execution_identity()
    verify_execution(manifest,execution)
    fields = verify_profile(manifest, profile)
    result_path = result_path.resolve()
    with result_path.open('a+b') as output:
        fcntl.flock(output, fcntl.LOCK_EX | fcntl.LOCK_NB)
        ledger = MatrixResults(output, result_path, manifest, profile, fields)
        current_store = Path(artifacts or ROOT/'.tools/benchmark-artifacts')
        done, attempts = ledger.resume(current_store)
        return run_jobs(ledger, execution, done, attempts, 0 if ledger.stopped else max_jobs, artifacts)


def model_count(value):
    """A token count as an evaluator reads it: a nonnegative whole number, not a boolean."""
    if isinstance(value, (dict, list)):
        return False
    if receipt_json.contains_wire_number(value):
        token = receipt_json.encode(value).decode()
        if token.startswith('-'):
            return False
        # A retained wire number: the evaluator gets its nearest double.
        value = float(token)
    return (type(value) in (int, float) and 0 <= value <= sys.float_info.max
            and (type(value) is int or value.is_integer()))


def reply_usage_problem(usage):
    """Why the usage an evaluator would see in one reply is not a pair of counts, or None."""
    if usage is None:
        return None
    if not isinstance(usage, dict) or not all(model_count(usage.get(key)) for key in ('input', 'output')):
        return 'INVALID_REPLY_USAGE'
    try:
        # Every other usage field must have a native value that strict JSON can hold as well.
        receipt_json.native_model_fields({'usage': usage})
    except ValueError:
        return 'INVALID_REPLY_USAGE'
    return None


class MatrixClient(HoldfastClient):
    decode_response = staticmethod(receipt_json.loads)
    allow_nan_in_requests = False
    single_turn_bfcl = False
    receipt_error = None

    def step(self, messages, tools=None):
        before = self.calls
        call_id = f'{self.run_id}:{before + 1}'
        self.checkpoint(call_id)
        try:
            reply = super().step(messages, tools)
            usage_problem = reply_usage_problem(reply.get('usage'))
            problem = usage_problem or receipt_problem(reply.get('accounting'))
            if self.receipt_error is None:
                # The first such reply settles the attempt as failed.
                self.receipt_error = problem
            if usage_problem is not None:
                # The evaluator never receives a usage it cannot count.
                raise ValueError(usage_problem)
            # An unusable receipt does not change the model's reply: the evaluator still gets it.
            visible = receipt_json.native_model_fields(reply, single_turn_bfcl=self.single_turn_bfcl)
            if visible is not reply and isinstance(visible.get('decisions'), list):
                self.decisions = visible['decisions']
            return visible
        finally:
            self.checkpoint(None, unsent=call_id if self.calls == before else None)


def accounting_fields(client):
    # The summary prices saved rows by the same rules. A healthy subtotal is the built-in
    # sum in call order, as before; only an overflowing one is added exactly.
    subtotal, known = receipt_costs(call.get('accounting') for call in client.records)
    known = known and len(client.records) == client.calls
    return {'calls': client.records, 'cost_known_usd': subtotal,
            'cost_status': 'known' if known else 'unknown', 'api_pricing_usd': 0, 'local_gpu_dollars': None}


def run_jobs(ledger, execution, done, attempts, max_jobs, artifacts):
    manifest, profile = ledger.manifest, ledger.profile
    variant = manifest.get('prompt_variant', 'original')
    token=(ROOT/'.secrets/benchmark-token').read_text().strip()
    # A long run gets its own directory (and its own store limit) instead of a larger shared limit.
    store=MatrixArtifactStore(artifacts or ROOT/'.tools/benchmark-artifacts')
    count=0
    finished=0
    dispatched=0
    staging = MatrixArtifactStore(store.directory / '.matrix-staging', job_limit=store.job_limit)
    for job in manifest['jobs']:
        if job['job_id'] in done:
            continue
        if count>=max_jobs or dispatched>=1000:
            break
        verify_profile(manifest, profile)
        count+=1
        start=time.monotonic()
        client=MatrixClient('http://127.0.0.1:18080',token,seed=job['seed'],max_calls=1000-dispatched,session_id=str(job['job_id']),**({'profile':profile} if profile else {}))
        client.single_turn_bfcl = job['benchmark'] == 'bfcl'
        record={
            **job,
            **ledger.identity,
            'model':manifest['model'],
            'dataset_commit':PINS[job['benchmark']],
            'git_sha':manifest['git_sha'],
            'execution_git_sha':execution['git_sha'],
            'implementation_sha256':execution['implementation']['sha256'],
            'attempt':attempts.get(job['job_id'],0)+1,
            'run_id':client.run_id,
            'started_utc':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()),
        }
        offset = ledger.output.tell()
        pending = {'job_id': job['job_id'], 'run_id': client.run_id, 'attempt': record['attempt'],
                   'directory': str(store.directory.resolve())}
        pending['store'] = ledger.register_store(store.directory)

        pending_calls = set()
        def failure_evidence(private):
            """The archive of this attempt as failed on its receipt, from what is known now."""
            failed = {**record, **accounting_fields(client), 'status': 'failed', 'success': False,
                      'error_code': 'ValueError'}
            failed.setdefault('latency_ms', (time.monotonic() - start) * 1000)
            failed.pop('reward', None)
            # As the archive will hold it, so that the checkpoint is strict JSON and a
            # recovered archive has the same bytes.
            return receipt_json.loads(MatrixArtifactStore.encode(
                {'metadata': failed, 'exchanges': client.exchanges, 'benchmark': private, 'human_labels': None}))

        def checkpoint(call_id, *, unsent=None, private=None):
            if call_id is not None and client.receipt_error is not None:
                # An earlier reply reported amounts that cannot be counted. That ends the
                # attempt as failed, so it sends nothing more.
                raise ValueError(client.receipt_error)
            pending_calls.discard(unsent)
            if call_id is not None:
                pending_calls.add(call_id)
            pending_calls.difference_update(receipt.get('call_id') for receipt in client.records)
            interrupted = {**record, **accounting_fields(client), 'status': 'incomplete', 'success': False,
                           'error_code': 'ATTEMPT_INTERRUPTED', 'latency_ms': (time.monotonic() - start) * 1000}
            interrupted.pop('reward', None)
            if pending_calls:
                interrupted.update(pending_call_ids=sorted(pending_calls), cost_status='unknown')
            state = {**pending, 'interrupted': interrupted}
            if client.receipt_error is not None:
                # The failure is settled once the receipt is received. Keep its evidence so that
                # an interruption before the archive cannot turn it into a job to run again.
                if private is None:
                    private = getattr(client, 'benchmark_artifact', {})
                state['failed'] = failure_evidence(private)
            ledger.save(offset, state)

        client.checkpoint = checkpoint
        checkpoint(None)
        stop=False
        try:
            with only_holdfast_network():
                record.update(run_tau(job,client) if job['benchmark']=='tau2' else run_bfcl(job,client,variant))
            record['status']='completed'
        except ProfileIdentityError:
            raise
        except ArtifactLimit as error:
            record.update(status='incomplete',success=False,error_code=str(error))
            stop=True
        except Exception as error:
            record.update(status='failed' if client.calls else 'invalid',success=False,error_code=type(error).__name__)
        if client.receipt_error is not None:
            # Reported amounts that cannot be counted fail the attempt however its evaluator ended.
            record.update(status='failed', success=False, error_code='ValueError')
            record.pop('reward', None)
        dispatched+=client.calls
        record.update(latency_ms=(time.monotonic()-start)*1000, **accounting_fields(client))
        verify_profile(manifest, profile)
        private=record.pop('_artifact',getattr(client,'benchmark_artifact',{}))
        checkpoint(None, private=private)
        with store_lock(store.directory):
            try:
                artifact = publish_archive(store, staging, client.run_id,
                                           {'metadata': dict(record), 'exchanges': client.exchanges,
                                            'benchmark': private, 'human_labels': None}, ledger.validate)
                record['artifact'] = artifact
                # Remember that this attempt published evidence before exposing its row.
                ledger.save(offset, {**pending, 'published_artifact': artifact})
            except ArtifactLimit as error:
                record.update(status='incomplete',success=False,error_code=str(error))
                record.pop('reward',None)
                stop=True
                ledger.save(offset, {**pending, 'row': record})
        ledger.append(receipt_json.encode(record) + b'\n')
        print(json.dumps({'event':'job_finished','job_id':job['job_id'],'status':record['status'],'reward':record.get('reward'),'calls':client.calls,'latency_ms':round(record['latency_ms'])}),flush=True)
        if record['status'] in ('completed','failed'):
            finished+=1
        if stop:
            break
    print(json.dumps({'event':'batch_finished','new_jobs':count,'remaining':len(manifest['jobs'])-len(done)-finished}),flush=True)

def parser():
    parser=argparse.ArgumentParser();sub=parser.add_subparsers(dest='command',required=True)
    prep=sub.add_parser('prepare');prep.add_argument('manifest',type=Path);prep.add_argument('--per-domain',type=int);prep.add_argument('--bfcl-count',type=int)
    prep.add_argument('--model',choices=sorted(MODELS),default='qwen3-8b-awq');prep.add_argument('--prompt-variant',choices=PROMPT_VARIANTS,default='original')
    prep.add_argument('--bfcl-categories',default='simple_python',help='comma-separated: '+','.join(BFCL_CATEGORIES))
    execute=sub.add_parser('run');execute.add_argument('manifest',type=Path);execute.add_argument('results',type=Path);execute.add_argument('--max-jobs',type=int,default=10)
    execute.add_argument('--artifacts',type=Path)
    prep.add_argument('--profile');execute.add_argument('--profile')
    return parser

if __name__=='__main__':
    args=parser().parse_args()
    if args.command=='prepare':prepare(args.manifest,args.per_domain,args.bfcl_count,args.model,args.prompt_variant,tuple(args.bfcl_categories.split(',')),args.profile)
    else:run(args.manifest,args.results,args.max_jobs,args.artifacts,args.profile)
