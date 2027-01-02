# Syndrom from C, C++, C#, Unity, Godot and Python

`synd build --lib` turns functions marked `:export` into an ordinary shared library. A program in another language calls them like functions of C and needs nothing of Syndrom.

```synd
struct:repr_c Hit
	damage(int)
	isCritical(bool)

// Damage after armor.
fn:export hit power(int) armor(int)<0..100> -> Hit
	ret Hit (power * (100 - armor) / 100) (power > 50)

fn:export:safe parse_level text(str) -> int
	level text.to_int:pass
	if level < 1
		fail "a level begins with 1"
	ret level

fn:export greet name(str) -> str
	ret "Hello, {name}!"
```

```
synd build score.synd --lib --python
```

| System | In `out` |
|---|---|
| Windows | `score.dll`, `score.lib` for the linker, `score.h` |
| Linux | `libscore.so`, `score.h` |
| macOS | `libscore.dylib`, `score.h` |

`--python` adds `score.py`. In a project no file is named, and the library is called like the project. `--out made/other.dll` gives another place and another name, and `--target linux-x64` or `macos-arm64` builds for another system. The build is always a release one. A `main` block is left out.

## C and C++

The header has everything: the functions with the comments above them, the structures, the limits of the parameters.

```c
#include <stdio.h>
#include "score.h"

int main(void) {
    Hit made = hit(80, 25);
    printf("%lld %d\n", (long long)made.damage, made.isCritical);

    int64_t level;
    if (!parse_level("0", 1, &level)) printf("%s\n", score_last_error());

    size_t length;
    char *text = greet("Ann", 3, &length);
    fwrite(text, 1, length, stdout);
    score_free(text);
    return 0;
}
```

```
cl main.c score.lib                 Windows, Visual Studio
gcc main.c score.dll                Windows, MinGW
cc main.c -L. -lscore -Wl,-rpath,.  Linux, macOS
```

| In Syndrom | A parameter in C | A result in C |
|---|---|---|
| `int`, `i8` … `u64` | `int64_t`, `int8_t` … `uint64_t` | the same |
| `float`, `f32` | `double`, `float` | the same |
| `bool` | `bool` | the same |
| `str` | `const char *text, size_t text_len`, UTF-8 | `char *` and `size_t *result_len` |
| `buf<u8>` | `const uint8_t *data, size_t data_len` | `uint8_t *` and `size_t *result_len` |
| `list<f64>` and lists of other numbers | `const double *items, size_t items_len` | `double *` and `size_t *result_len` |
| `struct:repr_c` | the structure by value | the same |
| `ptr<T>` | `T *` | the same |

- What comes in is copied: the memory of the caller is not kept after the call.
- A text, bytes and a list that a function returns belong to the caller, who gives them back with `score_free`. A zero stands behind the last byte, so a text without zeros inside is also an ordinary string of C. `result_len` may be `NULL`.
- A name that C or C++ takes for itself gets a `_` at its end when it belongs to a parameter or a field. A function or a structure with such a name is an error of the build.

### Errors

A function `:export:safe` returns `true` when it has gone well, and its result goes where the last arguments say; either of them may be `NULL`. After `false` nothing is written there, and `score_last_error()` says what has happened. That text is not given back: it stays until the next error on the same thread.

```c
char *name;
size_t length;
if (find_name(7, &name, &length)) score_free(name);
```

What the types of C cannot rule out is checked at the call: a text that is not UTF-8, `NULL` with a length that is not zero, a number or a length out of its limit. In a function `:safe` it is an error like any other. Everywhere else it is a trap.

**A trap ends the whole program**, as it does in Syndrom: the message and the place go to stderr, and the exit code is 101. Give a function `:safe` if its arguments come from outside, and check there what may be wrong. A stack overflow inside a library is a crash without a message: the stack belongs to the program around it.

## Python

`score.py` lies beside the library and needs only Python 3.8 or newer, no headers and no compiler.

```python
import score

print(score.hit(80, 25))       # Hit(damage=60, isCritical=True)
print(score.greet("Ann"))      # Hello, Ann!
score.parse_level("0")         # RuntimeError: a level begins with 1
score.hit(1, 101)              # ValueError: `armor` is out of <0..100>: 101
```

- Numbers, `bool`, `str`, `bytes` and `list` are those of Python; `score_free` is called for you. A `struct:repr_c` is a class: `score.Hit(60, True).damage`.
- Functions have type hints, and the comments above them are their documentation: `help(score.hit)`.
- An error of a function `:safe` is a `RuntimeError`. A number that does not fit is an `OverflowError`, one out of its limit a `ValueError`, a wrong type a `TypeError`: no trap comes from them.
- A `ptr<T>` is an address as an `int`, or `None`.
- A name that Python takes for itself, such as `lambda`, gets a `_` at its end. Underscores at the start of a name move to its end.
- One `score.py` does for all systems: put `score.dll`, `libscore.so` and `libscore.dylib` beside it.
- ctypes on Linux cannot pass a structure `:packed` by value, so `--python` refuses a function that takes one there.

## C#

The same file does for .NET, Unity and Godot. Three things are easy to miss: a `bool` needs `UnmanagedType.I1`, since C# takes it for four bytes; in a structure it is a `byte`; and a text goes as bytes with a length.

```csharp
using System;
using System.Runtime.InteropServices;
using System.Text;

[StructLayout(LayoutKind.Sequential)]
public struct Hit
{
    public long damage;
    public byte isCritical;
}

public static class Score
{
    const string Library = "score";

    [DllImport(Library)]
    public static extern Hit hit(long power, long armor);

    [DllImport(Library)]
    [return: MarshalAs(UnmanagedType.I1)]
    static extern bool parse_level(byte[] text, UIntPtr textLength, out long result);

    [DllImport(Library)]
    static extern IntPtr greet(byte[] name, UIntPtr nameLength, out UIntPtr length);

    [DllImport(Library)]
    static extern void score_free(IntPtr block);

    [DllImport(Library)]
    static extern IntPtr score_last_error();

    public static string Greet(string name)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(name);
        UIntPtr length;
        IntPtr block = greet(bytes, (UIntPtr)bytes.Length, out length);
        byte[] made = new byte[(int)length];
        Marshal.Copy(block, made, 0, made.Length);
        score_free(block);
        return Encoding.UTF8.GetString(made);
    }

    public static long ParseLevel(string text)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(text);
        long level;
        if (!parse_level(bytes, (UIntPtr)bytes.Length, out level)) throw new InvalidOperationException(LastError());
        return level;
    }

    static string LastError()
    {
        IntPtr text = score_last_error();
        int length = 0;
        while (Marshal.ReadByte(text, length) != 0) length++;
        byte[] bytes = new byte[length];
        Marshal.Copy(text, bytes, 0, length);
        return Encoding.UTF8.GetString(bytes);
    }
}
```

.NET does not let a function return a structure with a C# `bool` or an array in it, hence the `byte`. For an array in a structure make the function `:safe`: through `out Hit result` both work.

**Unity.** Put the library into `Assets/Plugins/x86_64` (`score.dll`, `libscore.so`) or `Assets/Plugins/macOS` (`libscore.dylib`), and the C# file anywhere in `Assets`. The editor holds a library that it has loaded, so close it before you replace the file. Libraries for phones and for the web are not made.

**Godot.** Take the .NET edition: GDExtension is not needed, since C# calls the library itself. Put the library and the C# file into the project and let the build copy the library beside the program, in the `.csproj`:

```xml
<ItemGroup>
  <None Include="score.dll" CopyToOutputDirectory="PreserveNewest" />
</ItemGroup>
```

GDScript then calls the class in C#: make it a `Node` or a `RefCounted` with ordinary methods. After an export see that the library lies in the folder with the other `.dll` files of the game.

## Threads and the output

- The library prepares itself in the first call, on whatever thread that is. There is nothing to start and nothing to close.
- Functions may be called from any thread, and they run one after another: a second call waits until the first is over. For work that has to go side by side, start several programs.
- What `print` writes goes to the stdout of the program and is there when the call returns.
- Do not unload the library: whoever has an error text from it would be left with a wrong address.

## What does not work

Each of these is an error of the build that names the place.

- `enum`, `option`, tuples, maps, lists of anything but numbers, and structures without `:repr_c`. Return several values as a `struct:repr_c`, a list of records as JSON in a `str`.
- Parameters `:mut`: whoever calls gives a copy. Return the new value.
- `:repr_c` structures with `:align`, with type parameters, or with limits inside an array.
- `task`, `await`, `chan`, `select`, `every`, and the modules `std/net`, `std/audio` and `std/db`, which are built on them. A `mutex` works and is not needed.
- `exit`: the program around the library is not yours to end. Return an error.
