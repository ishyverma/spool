"""JSON as the engine stores it: protobuf Values on the wire, plain Python values in code."""

from __future__ import annotations

import json
import math
from typing import Any

from google.protobuf import struct_pb2

#: What the engine stores: the result of json.loads.
Json = Any

#: Integers past this are not exact as doubles, which is how JSON numbers travel.
_MAX_SAFE_INTEGER = 2**53 - 1


def to_stored(value: object, what: str) -> Json:
    """The value as JSON stores it, which is what a replay returns: tuples become lists,
    and anything JSON cannot hold (NaN, sets, objects, non-string keys) is refused."""
    try:
        return json.loads(json.dumps(value, allow_nan=False))
    except (TypeError, ValueError) as error:
        raise TypeError(f"{what} must be JSON: {error}") from None


def to_value(value: Json) -> struct_pb2.Value:
    message = struct_pb2.Value()
    if value is None:
        message.null_value = struct_pb2.NULL_VALUE
    elif isinstance(value, bool):
        message.bool_value = value
    elif isinstance(value, int | float):
        message.number_value = float(value)
    elif isinstance(value, str):
        message.string_value = value
    elif isinstance(value, list):
        message.list_value.values.extend(to_value(item) for item in value)
    elif isinstance(value, dict):
        for key, item in value.items():
            message.struct_value.fields[key].CopyFrom(to_value(item))
    else:
        raise TypeError(f"not JSON: {type(value).__name__}")
    return message


def from_value(message: struct_pb2.Value) -> Json:
    """Plain JSON from a Value; whole numbers come back as int, as json.loads reads them."""
    kind = message.WhichOneof("kind")
    if kind == "number_value":
        number = message.number_value
        if math.isfinite(number) and number.is_integer() and abs(number) <= _MAX_SAFE_INTEGER:
            return int(number)
        return number
    if kind == "string_value":
        return message.string_value
    if kind == "bool_value":
        return message.bool_value
    if kind == "list_value":
        return [from_value(item) for item in message.list_value.values]
    if kind == "struct_value":
        return {key: from_value(item) for key, item in message.struct_value.fields.items()}
    return None
