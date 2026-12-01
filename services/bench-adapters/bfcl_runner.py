"""BFCL native function-call handler: original orchestration, conversion and AST scoring."""
import json
import sys
from bfcl_eval.model_handler.api_inference.openai_completion import OpenAICompletionsHandler
from bfcl_eval.model_handler.base_handler import BaseHandler
from bfcl_eval.constants.enums import ModelStyle, Language, ReturnFormat
from openai.types.chat import ChatCompletion

class HoldfastBFCLHandler(OpenAICompletionsHandler):
    def __init__(self, client):
        # Intentionally initialize BaseHandler directly: no SDK client/provider transport.
        BaseHandler.__init__(self,'local',0.0,'Holdfast-local-FC',True)
        self.model_style=ModelStyle.OPENAI_COMPLETIONS
        self.holdfast=client

    def _query_FC(self,inference_data):
        messages=[]
        for original in inference_data['message']:
            m=original if isinstance(original,dict) else original.model_dump(exclude_none=True)
            item={'role':m['role'],'content':m.get('content') or ''}
            if m.get('tool_call_id'): item['toolCallId']=m['tool_call_id']
            if m.get('tool_calls'): item['toolCalls']=[{'id':c['id'],'name':c['function']['name'],'args':json.loads(c['function']['arguments'])} for c in m['tool_calls']]
            messages.append(item)
        result=self.holdfast.step(messages,[t['function'] for t in inference_data['tools']])
        action=result['action']; usage=result.get('usage')
        if usage is None: raise RuntimeError('BFCL_USAGE_UNKNOWN')
        calls = action.get('toolCalls')
        if not isinstance(calls, list) or not isinstance(action['content'], str):
            raise RuntimeError('BFCL_INVALID_ACTION')
        # Text and non-object arguments can earn a decoder verdict only after
        # inference has returned a receipt for this exchange.
        if not calls or any(not isinstance(call['args'], dict) for call in calls):
            if action.get('role') != 'assistant':
                raise RuntimeError('BFCL_INVALID_ACTION')
            exchanges = getattr(self.holdfast, 'exchanges', [])
            request = exchanges[-1]['request'] if exchanges else result
            _require_scoring_receipt(result, request)
        # Data model only: no SDK request. Original BaseHandler consumes this structure.
        message = {
            'role': action.get('role', 'assistant'),
            'content': action['content'],
            'tool_calls': [{'id': c['id'], 'type': 'function',
                            'function': {'name': c['name'], 'arguments': json.dumps(c['args'])}}
                           for c in calls] or None,
        }
        response = ChatCompletion(
            id='holdfast', created=0, model='local', object='chat.completion',
            choices=[{'index': 0, 'finish_reason': 'tool_calls' if calls else 'stop', 'message': message}],
            usage={'prompt_tokens': usage['input'], 'completion_tokens': usage['output'],
                   'total_tokens': usage['input'] + usage['output']},
        )
        return response,result['latency_ms']/1000

    def generate_with_backoff(self,**kwargs):
        raise RuntimeError('DIRECT_PROVIDER_DENIED')


def _valid_count(value):
    return type(value) is int and value >= 0


def _valid_usage(usage):
    return (isinstance(usage, dict) and _valid_count(usage.get('input'))
            and _valid_count(usage.get('output')))


def _valid_cost(value):
    return type(value) in (float, int) and 0 <= value <= sys.float_info.max


def _valid_attempt(attempt):
    return (isinstance(attempt, dict)
            and _valid_count(attempt.get('attempt'))
            and attempt.get('outcome') in ('success', 'failed', 'aborted')
            and attempt.get('costStatus') in ('known', 'unknown')
            and ('usage' not in attempt or _valid_usage(attempt['usage']))
            and ('costUsd' not in attempt or _valid_cost(attempt['costUsd'])))


def _records_this_success(receipt, usage):
    """Whether the attempts are the model router's record of the success that returned usage.

    packages/models/src/router.ts records each retried attempt as failed and ends with the
    successful one. An attempt carries usage and a price exactly when its price is known. Only
    the commercial route omits an attempt that never reached its provider. The receipt adds the
    attempt prices in order as doubles and is unknown when any attempt is.
    """
    attempts = receipt['attempts']
    if not attempts:
        return False
    numbers = [attempt['attempt'] for attempt in attempts]
    if receipt['provider'] == 'azureCommercial':
        ordered = 0 < numbers[0] and all(a < b for a, b in zip(numbers, numbers[1:]))
    else:
        ordered = numbers == list(range(1, len(attempts) + 1))
    *retried, final = attempts
    if (not ordered or any(attempt['outcome'] != 'failed' for attempt in retried)
            or final['outcome'] != 'success' or final['costStatus'] != 'known' or final.get('usage') != usage):
        return False
    total = 0.0
    for attempt in attempts:
        known = attempt['costStatus'] == 'known'
        if ('usage' in attempt) != known or ('costUsd' in attempt) != known:
            return False
        # Not the built-in sum, which compensates for rounding.
        total += float(attempt.get('costUsd', 0))
    unknown = any(attempt['costStatus'] == 'unknown' for attempt in attempts)
    return receipt['costUsd'] == total and (receipt['costStatus'] == 'unknown') == unknown


def _require_scoring_receipt(reply, request):
    receipt = reply.get('accounting')
    usage = reply['usage']
    # Harness receipts follow captureDelivery in packages/runtime/src/cost.ts.
    # The C0 step API forwards CallAccounting directly from the model router.
    providers = ('openai', 'anthropic', 'openaiCompatible')
    if request.get('profile', 'C0') == 'C0':
        providers += ('azureCommercial',)
    if (not isinstance(receipt, dict) or not isinstance(receipt.get('model'), str)
            or receipt.get('provider') not in providers or receipt.get('status') != 'success'
            or receipt.get('costStatus') not in ('known', 'unknown') or not _valid_cost(receipt.get('costUsd'))
            or not _valid_usage(usage) or not _valid_usage(receipt.get('usage')) or receipt['usage'] != usage
            or not isinstance(receipt.get('attempts'), list) or not all(map(_valid_attempt, receipt['attempts']))
            or not _records_this_success(receipt, usage)):
        raise RuntimeError('BFCL_ACCOUNTING_INVALID')
    if not isinstance(reply.get('call_id'), str) or not reply['call_id']:
        raise RuntimeError('BFCL_RECEIPT_MISMATCH')
    for key in ('call_id', 'run_id'):
        if any(key in source and source[key] != request.get(key) for source in (receipt, reply)):
            raise RuntimeError('BFCL_RECEIPT_MISMATCH')


def _check_argument_json(text):
    # Cross-check the argument at the scanner boundary. Calling loads/decode here
    # would send valid input through the same failing raw_decode a second time.
    if text.startswith('\ufeff'):
        raise json.JSONDecodeError('Unexpected UTF-8 BOM (decode using utf-8-sig)', text, 0)
    whitespace = json.decoder.WHITESPACE.match
    start = whitespace(text).end()
    try:
        _, end = json.JSONDecoder().scan_once(text, start)
    except StopIteration as empty:
        raise json.JSONDecodeError('Expecting value', text, empty.value) from None
    end = whitespace(text, end).end()
    if end != len(text):
        raise json.JSONDecodeError('Extra data', text, end)


def _input_caused_decode_error(raw, error):
    # Only an independently confirmed input diagnostic earns the pinned verdict.
    try:
        for call in raw:
            name = list(call.keys())[0]
            arguments = call[name]
            if not isinstance(arguments, str):
                # Stored BFCL responses are JSON. Every non-string argument is
                # rejected by loads before it reaches the parser.
                return (type(error) is TypeError and str(error) ==
                        f'the JSON object must be str, bytes or bytearray, not {type(arguments).__name__}')
            _check_argument_json(arguments)
    except json.JSONDecodeError as actual:
        return (isinstance(error, json.JSONDecodeError) and
                (error.doc, error.pos, error.msg) == (actual.doc, actual.pos, actual.msg))
    except (AttributeError, IndexError, TypeError, RecursionError) as actual:
        return type(error) is type(actual) and str(error) == str(actual)
    except ValueError as actual:
        # CPython limits decimal integer conversion. Other reader failures are
        # operational errors even when they occur on more than one parse.
        return (type(error) is ValueError and str(actual).startswith('Exceeds the limit (')
                and str(actual) == str(error))
    return False


def evaluate_ast(handler,entry,result,answers):
    from bfcl_eval.eval_checker.ast_eval.ast_checker import ast_checker
    from bfcl_eval.constants.model_config import MODEL_CONFIG_MAPPING, ModelConfig
    from bfcl_eval.utils import is_function_calling_format_output
    # Original scorer uses is_fc_model; preserve function-calling type semantics. The OpenAI
    # tool compilation sends "math.factorial" as "math_factorial", so the checker must map
    # dotted names the same way, as upstream does for every OpenAI-style FC model.
    MODEL_CONFIG_MAPPING[handler.registry_name]=ModelConfig(model_name='local',display_name='Holdfast local',url='',org='Holdfast',license='model-dependent',model_handler=HoldfastBFCLHandler,is_fc_model=True,underscore_to_dot=True)
    functions = entry['function']
    category = entry['id'].rsplit('_', 1)[0]
    if not handler.is_fc_model:
        raise RuntimeError('BFCL_FC_HANDLER_REQUIRED')
    # BFCL's single-entry runner grades decoding and format before calling the AST
    # checker. A text-only completion is a legitimate response from inference.
    try:
        decoded = handler.decode_ast(result, ReturnFormat.PYTHON, False)
    except (AttributeError, IndexError, TypeError, ValueError, RecursionError) as error:
        if not _input_caused_decode_error(result, error):
            raise
        return {'valid': False, 'error_type': 'ast_decoder:decoder_failed',
                'error': [f'Invalid syntax. Failed to decode AST. {error}']}
    if not is_function_calling_format_output(decoded):
        return {'valid': False, 'error_type': 'ast_decoder:decoder_wrong_output_format',
                'error': ['Did not output in the specified format. Note: the model_result is wrapped in a string to ensure json serializability.']}
    return ast_checker(functions, decoded, answers, Language.PYTHON, category, handler.registry_name)
