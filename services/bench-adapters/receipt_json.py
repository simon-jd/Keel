"""JSON for matrix evidence, including wire numbers outside the native numeric range."""
from dataclasses import dataclass
from decimal import Decimal, localcontext
import json
import math
import re
import secrets
import sys

_MIN_FLOAT = math.ulp(0.0)
_WIRE_MIN = Decimal.from_float(_MIN_FLOAT)
_WIRE_MAX = Decimal.from_float(sys.float_info.max)


@dataclass(frozen=True)
class _Number:
    token: str

    def __post_init__(self):
        if not re.fullmatch(r'-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?', self.token):
            raise ValueError('invalid JSON number')


def _floating(token):
    value = float(token)
    if math.isinf(value) or (value == 0 and token.lower().partition('e')[0].strip('-0.')):
        return _Number(token)
    # A decimal just outside the range can round *onto* either finite endpoint.
    if abs(value) in (_MIN_FLOAT, sys.float_info.max):
        magnitude = Decimal(token).copy_abs()
        if magnitude < _WIRE_MIN or magnitude > _WIRE_MAX:
            return _Number(token)
    return value


def _integer(token):
    try:
        return int(token)
    except ValueError:
        # Keep an oversized integer as text internally without expanding it.
        return _Number(token)


def loads(data):
    return json.loads(data, parse_float=_floating, parse_int=_integer)


def contains_wire_number(value):
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, _Number):
            return True
        if isinstance(item, dict):
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
    return False


def _native_integer(token):
    try:
        return int(token)
    except ValueError:
        # The single-turn handler constructs a native response envelope first.
        # The scorer gets the original argument text from the recorded exchange.
        return float(token)


def native_model_fields(reply, *, single_turn_bfcl=False):
    """Give the evaluator a native view, leaving receipt and extension data untouched."""
    updates = {}
    latency = reply.get('latency_ms')
    if isinstance(latency, _Number):
        # Timing is not scored. Like an ordinary decoder, give the nearest double, unless it
        # is infinite and a multi-turn evaluator could copy it into later evidence.
        native = float(latency.token)
        if not math.isfinite(native) and not single_turn_bfcl:
            raise ValueError('UNREPRESENTABLE_MODEL_LATENCY')
        updates['latency_ms'] = native
    usage = reply.get('usage')
    if contains_wire_number(usage):
        # Evaluators copy token counts into their own evidence. They get the whole usage as an
        # ordinary decoder reads it, each retained token as its nearest double. A non-finite
        # number anywhere in that view, a legacy NaN or Infinity constant included, ends the job
        # because no strict JSON copy could hold it. Usage without a retained token is unchanged.
        native = json.loads(encode(usage), parse_int=_native_integer)
        if contains_nonfinite(native):
            raise ValueError('UNREPRESENTABLE_MODEL_USAGE')
        updates['usage'] = native
    for key in ('action', 'decisions'):
        field = reply.get(key)
        if not contains_wire_number(field):
            continue
        if key == 'action' and not single_turn_bfcl:
            calls = field.get('toolCalls')
            # These arguments can be executed and sent again in the next turn.
            if isinstance(calls, list) and any(isinstance(call, dict) and
                    contains_wire_number(call.get('args')) for call in calls):
                raise ValueError('UNREPRESENTABLE_TOOL_ARGUMENT')
        parse_int = _native_integer if single_turn_bfcl and key == 'action' else _integer
        updates[key] = json.loads(encode(field), parse_int=parse_int)
    return {**reply, **updates} if updates else reply


def exact_cost_sum(prices):
    """Sum finite JSON prices without rounding an overflowing derived charge."""
    values = [Decimal(str(price)) for price in prices]
    if not values:
        return 0
    with localcontext() as context:
        # Align every coefficient at the smallest exponent and allow carry digits.
        context.prec = (max(value.adjusted() for value in values)
                        - min(value.as_tuple().exponent for value in values)
                        + len(str(len(values))) + 1)
        total = sum(values, Decimal(0))
    token = str(int(total)) if total == total.to_integral_value() else str(total)
    # Hold the total exactly as this decoder reads the JSON number back, so that a
    # re-encoded row or archive keeps the same bytes. An in-range total that needs
    # more digits than a double is read as the nearest double.
    return loads(token)


def contains_nonfinite(value):
    """Whether a native float in the value would be written as NaN or Infinity."""
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, float) and not math.isfinite(item):
            return True
        if isinstance(item, dict):
            pending.extend(item.values())
        elif isinstance(item, (list, tuple)):
            pending.extend(item)
    return False


def encode(value, *, ensure_ascii=True, sort_keys=False, default=None):
    """Produce the usual JSON bytes, escaping lone surrogates and retaining numeric tokens.

    The standard encoder writes the whole value, so any nesting that the decoder accepts can
    be written back. A retained number is first written as a placeholder string carrying a
    fresh nonce, then replaced by its original token.
    """
    while True:
        nonce = secrets.token_hex(16)
        tokens = []

        def fallback(item):
            if isinstance(item, _Number):
                tokens.append(item.token)
                return f'{nonce}-{len(tokens) - 1}'
            if default is not None:
                return default(item)
            raise TypeError(f'{type(item).__name__} is not JSON serializable')

        text = json.dumps(value, ensure_ascii=ensure_ascii, sort_keys=sort_keys, default=fallback)
        # Every occurrence of the nonce must be one of this call's placeholders.
        if text.count(nonce) == len(tokens):
            break
    if tokens:
        text = re.sub(f'"{nonce}-([0-9]+)"', lambda match: tokens[int(match.group(1))], text)
    return text.encode('utf-8', errors='backslashreplace')
