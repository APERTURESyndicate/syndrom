"""Calls the libraries of conformance/clib from Python: test/clib.test.ts starts it with the folder where they are."""

import ctypes
import sys
import threading

sys.path.insert(0, sys.argv[1])
import odd as o
import shapes as s

if len(sys.argv) > 2:
    # What ends the program, asked for past the checks of the module.
    print("before", flush=True)
    if sys.argv[2] == "bound":
        s._lib.level(ctypes.c_int64(11))
    elif sys.argv[2] == "text":
        s._lib.say(b"\xff", ctypes.c_size_t(1))
    elif sys.argv[2] == "length":
        s._lib.sign("日本日本日本".encode(), ctypes.c_size_t(18))
    else:
        s._lib.say(None, ctypes.c_size_t(1))
    print("after")
    sys.exit(0)

for system, name in (("linux", "libuse.so"), ("darwin", "libuse.dylib")):
    # The program in C is a library there, for Python to start it.
    if sys.platform.startswith(system):
        assert ctypes.CDLL(sys.argv[1] + "/" + name).check() == 0


def fails(kind, text, function, *values):
    try:
        got = function(*values)
    except kind as error:
        assert type(error) is kind and text in str(error), repr(error)
        return
    raise AssertionError(f"no {kind.__name__}: {got}")


assert s.__doc__ == "The library shapes."
assert s.add.__doc__.splitlines() == ["Adds two numbers.", '    The second line says "more" with a \\ in it.', "    "] or s.add.__doc__.startswith("Adds two numbers.\n")
assert s.add.__annotations__ == {"a": "int", "b": "int", "return": "int"}
assert s.total.__annotations__ == {"items": "list[float]", "return": "float"}
assert s.Point.__doc__ == "A point on the plane."
assert o.lonely.__doc__ is None and "`long` is within <max:7>." in o.lambda_.__doc__

assert (s.add(2, 3), s.add(-(2**63), 0), s.twice(1.5), s.half(3), s.flip(True), s.i8s(-5, 65535)) == (5, -(2**63), 3.0, 1.5, False, -6)
assert s.hello("日本") == "Hello, 日本!" and s.hello("") == "Hello, !" and s.give("a\0b") == "a\0b"
assert s.total([1, 2.5]) == 3.5 and s.total([]) == 0 and s.total((1,)) == 1
assert s.squares(4) == [1, 4, 9, 16] and s.squares(0) == []
assert s.upper(b"\xff\0a") == b"\xff\0a" and s.upper(bytearray(b"q")) == b"q" and s.upper(b"") == b""
assert s.parse("42") == 42 and s.name_of(7) == "name 7" and s.expect_even(2) is None
half_way = s.middle(s.Point(0, 0), s.Point(2, 4))
assert (half_way.x, half_way.y) == (1, 2) and repr(half_way) == "Point(x=1.0, y=2.0)"
mixed = s.mix(s.Mix(1, 2, s.Point(3, 4), (1, 2, 3, 4), False))
assert (mixed.a, mixed.b, mixed.at.x, list(mixed.four), mixed.yes) == (2, 4, 4, [1, 2, 3, 4], True)
small = s.small(s.Small(1, 2, 3))
assert (small.a, small.b, small.c) == (3, 2, 1)
if not sys.platform.startswith("linux"):
    import packed

    tight = packed.tight(packed.Tight(1, 2))
    assert (tight.a, tight.b, ctypes.sizeof(packed.Tight)) == (2, 3, 5)

fails(RuntimeError, "there is no name zero", s.name_of, 0)
fails(RuntimeError, "the points are above each other", s.middle, s.Point(1, 1), s.Point(1, 2))
fails(RuntimeError, "3 is odd", s.expect_even, 3)
fails(ValueError, "`x` is out of <1..10>: 11", s.level, 11)
assert s.sign("日本日本日") == 5 and s.mean([1, 2, 6]) == 3
fails(ValueError, "the length of `name` is out of <1..5>: 0", s.sign, "")
fails(ValueError, "the length of `items` is out of <1..3>: 4", s.mean, [1, 2, 3, 4])
assert "The length of `name` is within <1..5>." in s.sign.__doc__
fails(OverflowError, "`x` is a number from -128 to 127, not 200", s.i8s, 200, 0)
fails(OverflowError, "`a`", s.add, 2**63, 0)
fails(TypeError, "", s.add, 1.5, 0)
fails(TypeError, "`name` is a str, not bytes", s.hello, b"q")
fails(TypeError, "`data` is bytes, not str", s.upper, "q")
fails(TypeError, "", s.total, ["a"])
fails(TypeError, "name", s.hello)

assert o.lambda_(1, 2, -3, 4) == 4 and o.twins("ab", 10, 100) == 112
fails(ValueError, "`long` is out of <max:7>: 8", o.lambda_, 1, 8, 1, 1)
color = o.brighter(o.Color(0.25, 0, 9), 0.5)
assert (color.red, color.int) == (0.75, 5)
assert o.bright(o.Color(0.5, 0, 3), "soft") == "soft 0.5 3"
fails(ValueError, "`color.red` is out of <0..1>: 1.5", o.bright, o.Color(1.5, 0, 3), "soft")
fails(ValueError, "`mode` is out of <enum: soft, hard>: 'sof'", o.bright, o.Color(0.5, 0, 3), "sof")
assert o.hard("hard") and o.narrow(0.5, 101, 1) == -98.5 and o.narrow(1, 0, 2**64 - 1) > 1e19
room = o.Room()
room.corners[2][1].at[1].b = 77
assert o.near(room, 2).at[1].b == 77 and o.near(room, 0).at[1].b == 0
assert o.keep_in(room, 3).kept_ == 3
fails(RuntimeError, 'nothing "kept" \\ 日本', o.keep_in, room, 0)
room.kept_ = 11
fails(ValueError, "`room.kept_` is out of <-10..10>: 11", o.keep_in, room, 3)
halves = o.Halves(1, 10)
made = o.many(halves, halves, halves, halves, 1000, halves, 0.5, True)
assert (made.a, made.b) == (5.5, 1150)
bytes_made = o.bytes_of(o.nonlocal_(1, 2, 3), o.nonlocal_(4, 5, 6))
assert (bytes_made.a, bytes_made.b, bytes_made.c) == (5, 7, 9)
numbers = (ctypes.c_int32 * 2)(3, 4)
assert o.second(ctypes.addressof(numbers)) == 4 and o.same(None) is None and o.same(4096) == 4096
assert o.flags([4, 2]) == [2.0, 1.0] and o.pack("ab") == b"ab" and o.count("") == 1 and o.heap(3) == 3


def work(number):
    for at in range(2000):
        assert s.hello(str(at)) == f"Hello, {at}!"
        fails(RuntimeError, f"{2 * number + 1} is odd", s.expect_even, 2 * number + 1)
    done.append(number)


# The error of one thread is not that of another.
done = []
threads = [threading.Thread(target=work, args=(number,)) for number in range(8)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()
assert sorted(done) == list(range(8))

s.say("from Python: 日本")
