"""/* about */"""

# Written by synd. The next build writes it anew.

from __future__ import annotations

import array as _array
import ctypes as _c
import operator as _operator
import os as _os
import sys as _sys

# A function of the library may be called `len` or `str`: what is needed here has names of its own.
from builtins import OverflowError as _OverflowError, RuntimeError as _RuntimeError, TypeError as _TypeError, ValueError as _ValueError
from builtins import bytearray as _bytearray, bytes as _bytes, getattr as _getattr, isinstance as _isinstance
from builtins import len as _len, list as _list, memoryview as _memoryview, str as _str, type as _type, zip as _zip

_FILES = /* files */
_lib = _c.CDLL(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), _FILES.get(_sys.platform, _FILES["linux"])))


class _Plain:
    """A fraction, a bool, an address or a structure: ctypes knows what to do with it."""

    is_row = False

    def __init__(self, kind, code=""):
        self.kind = kind
        self.kinds = [kind]
        self.code = code

    def give(self, name, value):
        return [value]


class _Whole(_Plain):
    def __init__(self, kind, code, low, high):
        _Plain.__init__(self, kind, code)
        self.low = low
        self.high = high

    def give(self, name, value):
        # ctypes would cut off what does not fit.
        value = _operator.index(value)
        if not self.low <= value <= self.high:
            raise _OverflowError(f"`{name}` is a number from {self.low} to {self.high}, not {value}")
        return [value]


class _Bytes:
    is_row = True
    kinds = [_c.c_char_p, _c.c_size_t]
    size = 1

    def give(self, name, value):
        if not _isinstance(value, (_bytes, _bytearray, _memoryview)):
            raise _TypeError(f"`{name}` is bytes, not {_type(value).__name__}")
        data = _bytes(value)
        return [data, _len(data)]

    def back(self, data):
        return data


class _Text(_Bytes):
    def give(self, name, value):
        if not _isinstance(value, _str):
            raise _TypeError(f"`{name}` is a str, not {_type(value).__name__}")
        data = value.encode()
        return [data, _len(data)]

    def back(self, data):
        return data.decode()


class _List:
    is_row = True

    def __init__(self, item):
        self.item = item
        self.kinds = [_c.POINTER(item.kind), _c.c_size_t]
        self.size = _c.sizeof(item.kind)

    def give(self, name, value):
        # An array would take bytes for its own memory and not for numbers.
        row = _array.array(self.item.code, _list(value) if _isinstance(value, (_bytes, _bytearray)) else value)
        return [(self.item.kind * _len(row)).from_buffer(row), _len(row)]

    def back(self, data):
        row = _array.array(self.item.code)
        row.frombytes(data)
        return row.tolist()


_I8 = _Whole(_c.c_int8, "b", -(2**7), 2**7 - 1)
_I16 = _Whole(_c.c_int16, "h", -(2**15), 2**15 - 1)
_I32 = _Whole(_c.c_int32, "i", -(2**31), 2**31 - 1)
_I64 = _Whole(_c.c_int64, "q", -(2**63), 2**63 - 1)
_U8 = _Whole(_c.c_uint8, "B", 0, 2**8 - 1)
_U16 = _Whole(_c.c_uint16, "H", 0, 2**16 - 1)
_U32 = _Whole(_c.c_uint32, "I", 0, 2**32 - 1)
_U64 = _Whole(_c.c_uint64, "Q", 0, 2**64 - 1)
_F32 = _Plain(_c.c_float, "f")
_F64 = _Plain(_c.c_double, "d")
_BOOL = _Plain(_c.c_bool)
_PTR = _Plain(_c.c_void_p)
_STR = _Text()
_BUF = _Bytes()


class _Limit:
    """What the library would end the program for: here it is an exception. `path` leads to a field of a structure."""

    def __init__(self, path, low, high, shown):
        self.path = path
        self.low = low
        self.high = high
        self.shown = shown

    def __call__(self, name, value):
        for field in self.path:
            value = _getattr(value, field)
            name = f"{name}.{field}"
        if (self.low is None or value >= self.low) and (self.high is None or value <= self.high):
            return
        raise _ValueError(f"`{name}` is out of {self.shown}: {value}")


class _Length(_Limit):
    def __call__(self, name, value):
        count = _len(value)
        if (self.low is None or count >= self.low) and (self.high is None or count <= self.high):
            return
        raise _ValueError(f"the length of `{name}` is out of {self.shown}: {count}")


class _Among:
    def __init__(self, texts, shown):
        self.texts = texts
        self.shown = shown

    def __call__(self, name, value):
        if value not in self.texts:
            raise _ValueError(f"`{name}` is out of {self.shown}: {value!r}")


class _Struct(_c.Structure):
    def __repr__(self):
        fields = ", ".join(f"{name}={_getattr(self, name)!r}" for name, _ in self._fields_)
        return f"{_type(self).__name__}({fields})"


_free = _lib./* name */_free
_free.argtypes = [_c.c_void_p]
_free.restype = None
_last_error = _lib./* name */_last_error
_last_error.argtypes = []
_last_error.restype = _c.c_char_p


# `params` are names, kinds and limits. A function that may fail returns whether it has gone well, and its result goes
# where the last arguments say; so does the size of a text, of bytes and of a list.
def _bind(name, params, result, may_fail=False):
    call = _getattr(_lib, name)
    is_row = result is not None and result.is_row
    places = [] if result is None else [_c.c_void_p, _c.c_size_t] if is_row else [result.kind]
    if not may_fail:
        places = places[1:]
    call.argtypes = [kind for param in params for kind in param[1].kinds] + [_c.POINTER(kind) for kind in places]
    call.restype = _c.c_bool if may_fail else None if result is None else _c.c_void_p if is_row else result.kind

    def run(*values):
        args = []
        for (param, kind, *limits), value in _zip(params, values):
            for limit in limits:
                limit(param, value)
            args += kind.give(param, value)
        slots = [kind() for kind in places]
        made = call(*args, *[_c.byref(slot) for slot in slots])
        if may_fail:
            if not made:
                raise _RuntimeError(_last_error().decode())
            if result is None:
                return None
            made = slots[0] if _isinstance(slots[0], _Struct) else slots[0].value
        if not is_row:
            return made
        try:
            return result.back((_c.c_char * (slots[-1].value * result.size)).from_address(made).raw)
        finally:
            _free(made)

    return run


/* functions */
