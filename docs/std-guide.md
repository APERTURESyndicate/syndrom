# How to write modules of the standard library

The library is written in Syndrom itself and is built into the compiler (`std/index.ts`). The core (`std/core/*`) is visible in every program, the other modules are connected with `use std/<name>`. The [introduction](start.md) describes the language; live examples are `std/core/*.synd` and `conformance/run/*.synd`.

## Files

- `std/<name>.synd` is the module itself, and a line about it is in `std/index.ts` (an import and an entry in `stdFiles`).
- Calls to Windows go only in `std/os/*.synd`: the core's are in `win64.synd`, a module has a file of its own, `std/os/<name>_win64.synd`, listed in `stdFiles` as `std/core/_os_<name>`. The rest of the module's code does not depend on the system. The `_os_<name>` parts are read together with their module; for those who need another module's there is the `moreParts` table in `compiler/src/driver/load.ts`.
- Calls to Linux are the same, but in two layers: `posix*.synd` is what any system with POSIX has, `linux*.synd` and `macos*.synd` are the numbers, the shapes of structures and the calls of the system itself (`_sys_…`), with the same names in both. An external C function with a variable number of arguments (`open`, `fcntl`, `printf`) must be added to `variadic` in `compiler/src/llvm/abi.ts`: on Apple silicon such arguments travel differently, and the declaration does not show it. The part for a new system provides the same `_os_…` functions with the same meaning; what does not exist there it decides by itself, not the shared code.
- A program cannot find out the system, so a shared test asks for the path separator: `(fs.join ["a", "b"]) == "a\\b"`. A test about Windows alone is a separate file whose first line is `// only windows`.
- `extern` functions without a leading `_` are visible only in their own file: give out `_os_…` wrappers from `std/os`.
- Names starting with `_` are shared by the whole library: give a module's helpers a prefix (`_zip_…`), or you will collide with a neighbor. `:pub` functions of one name from different core files form an overload.
- A hidden module for large tables and helpers is `std/_<name>`: a program does not see it, and modules connect it with `use`.
- Words that live as long as the program (locks, shared lists) are written only in `std/core/_words.synd`: take the next free number there.
- The blocks of the language over the library (`server`, `cli`, `on`, `fs.watch`) are turned by the compiler into calls of its functions that start with `_`: `_server_…`, `_cli_…`, `_on_<event>`, `_gpu_…` (the window loop and shader parameters), `_ui_…` (interface elements).
- COM objects are `extern "com"`: `fn:slot<8> name self(ptr<u8>) …`, the number is the place of the operation in the object's table. `extern "hlsl"` (`std/_shader.synd`) declares functions that exist only in `fn:shader`; how they are written in HLSL and in GLSL is in `compiler/src/shader/builtins.ts`.
- `std/gpu`, `std/ui` and `std/audio` have two sets of parts for the system: `std/os/{gpu,window,wic,glyphs,ui,audio}_win64.synd` and the same names with `_linux`, and for a web page `{gpu,window,glyphs,ui,audio}_page.synd`, which call `runtime/wasm/page.js`. What all of them need of a window is in `std/core/_gpu_window.synd`. Shapes for 3D and the files `.obj` and `.glb` are in the hidden module `std/_mesh`.
- `std/gpu` is described for programs in `docs/std-gpu.md`, `std/ui` in `docs/std-ui.md`, `std/image` in `docs/std-image.md`. The codecs of `std/image` are the hidden modules `std/_png`, `std/_jpeg` and `std/_bmp`.
- `ui`: the elements, their tags and events are the table `compiler/src/parse/elements.ts`, the number of an element is its place in it, and the same numbers are in `std/core/_ui_tree.synd`. A line of the tree becomes calls of `_ui_begin…`, `_ui_tag_<tag>` and functions with an answer (`_ui_clicked`, `_ui_toggle`…), which record the tree; `_ui_draw_end` lays it out and draws it.
- Tests are `conformance/std/<name>.synd` with `test "…"` blocks; `bun run test std-modules` runs them. One file by hand: `bun compiler/src/cli.ts test conformance/std/<name>.synd`.
- PostgreSQL: `bun run test db-postgres` starts a temporary server on 127.0.0.1 by itself (`test/postgres.ts`) from the newest `initdb` on the computer, and is skipped without one; `SYNDROM_POSTGRES=folder with initdb` names another. The tests are `conformance/postgres` and `conformance/std/db-pool.synd`; the hostile server is `conformance/std/db-fake.synd`.
- Memory: `bun run test heap` runs the examples on a heap that watches itself (`test/watched-heap.ts`): a block freed twice, a write past its edge, a read after the end and everything left at exit stop the program with code 101. Tasks keep up to 1024 free fibers per thread, so they have a remainder, but it does not grow.
- Small blocks: up to 512 bytes the runtime cuts blocks from pieces of 64 KB and hands freed ones out again by their size (`heap_alloc` in `runtime/common.ll`). `_free` and `_realloc` therefore need exactly the count that the block was taken with; the heap of `bun run test heap` checks that too. The memory of small blocks is reused for blocks of the same size and stays with the program until it ends.
- What `test "…" x(T)` makes is in `std/core/_tries.synd`; `Fx` and `decimal` have their own parts, `_fx_tried.synd` and `_decimal_tried.synd`, which are read only together with the type (`sharedParts` in `compiler/src/driver/load.ts`). The first values are those where code breaks: the ends, zero, the numbers one step away from them. The value that fails is made simpler from a list of cuts: zero, then whole numbers, then fewer digits.
- Random programs: `bun tools/random-programs.ts [from which number] [how many]` composes functions with loops, lists, bounds and refusals and compares the answers at build time, in debug and in release. Any difference is a compiler bug; the number in the message repeats the case.
- macOS: `bun test test/macos.test.ts` builds the same programs and looks at the finished files, including whether there are unfamiliar names among the external ones (find a new one in `libSystem.tbd` from Apple's SDK first). They can only be run on a Mac: `bun tools/macos-pack.ts` puts everything into `out/macos`, and there you run `bash run.sh`. What macOS lacks (`/proc`, `stat -c`, names that are not UTF-8) the test goes around by itself.
- `test/std.test.ts` checks types, ownership and borrows in all the functions of the library, even those that nobody calls.

## Names

- `:pub` is visible to programs. A name with `_` is visible to the whole library and never to programs.
- `struct:pub` shows all of its fields. Close what a program must not touch with `:private`: a structure with such a field is created only by the functions of the module.
- Comments are short, in English, and only about what the code does not show. Error texts meant for a person are in English too: lowercase, no trailing period, names in backticks.

## How library code differs from ordinary code

- Allowed: overloads (the first fitting one in the order of declaration is taken), `impl Type` with its own methods, calls from `_intrinsics.synd` without `unsafe`, private fields of other structures, the markers `:inline`, `:cold`, `:track`, `:unsafe` (called only inside `unsafe`), the `:take` parameter (like `:own`, but no marker is written at the call).
- `:track`: the function learns the place of the call, so `_trap "reason"` inside it points at the user's line. Put it on everything that can stop a program. `_trap` texts are in English, like all trap texts.
- **Arithmetic in `std/core` is not checked for overflow** (except in functions with `:track`). In the other modules it is checked as usual; where modular arithmetic is needed, use `_wrap_add`, `_wrap_mul`.
- `:cut`: the function waits (a sleep, a channel, the network), and its task can be canceled right at that point. `:racy` on a type: different threads change its fields.
- A value to JSON or SYNX and back is the `_Data` contract (`std/core/_derive.synd`): `T._from_data:safe tree`, `value._to_data:safe`; for your own structures the compiler writes it from the `:json` and `:synx` markers.
- An expected error is `fn:pub:safe` and `fail Error.IO "…"` (there are `Custom`, `Missing`, `Convert`, `Range`, `IO`, `Decode` and others, see `std/core/result.synd`); a trap is only for a programmer's mistake.

- `_blocking (fn => …)` moves a call that holds a thread onto a helper thread, so that the other tasks go on. A long wait must be cancelable: ask `_must_leave`.
- Databases (`std/db`): `Sql` holds the address of either SQLite (`std/core/_sqlite.synd`) or PostgreSQL (`std/_pg.synd`, the protocol over `std/net`), and the fork is `_is_pg` in `_DbSql`. A call of SQLite holds the thread and goes through `_aside`; it is interrupted by a callback of SQLite itself, inside which tasks must not be switched. A pointer for C is `_ask_proc`, and a `func<int>` closure goes to it as data. Whoever began a query to PostgreSQL holds a `_PgTurn`: however the function ends, it brings the conversation to the point where the server waits for the next query, or closes the connection. The description for programs is `docs/std-db.md`.
- A socket that has moved to another thread is first handed to its port: `_os_net_move`. It must have no unfinished orders.
- Any argument can be named at the call: `server 8080 idle: 5_s`. So the names of parameters in `:pub` functions are part of what a program relies on: do not rename them.
- `:pass` inside `test "…"` fails the test with the error, and so does `assert`.

## Passing and references

- A parameter without a marker: a Copy type by value, anything else by `ref`. `:ref`, `:mut`, `:own` are explicit. `:mut` is repeated at the call: `sort xs:mut`; the last use of a variable gives it away by itself, so `:own` is written there only where the value is not needed any more but a loop or a `match` has to know it, `for x in xs:own`; the receiver of a method is taken by itself.
- A result that is a reference always names its source: `-> T:ref<self>`, `-> option<ref T>:ref<self>`, `-> T:mut<self>`.
- A string owns its memory. `_view address length` is a string without memory of its own: it lives while the owner does, do not give such a string out.
- A new text is collected into one string: `out _str_new 64`, then `out._put data length`, `out._put_byte`, `out._put_code`, `value.fmt out:mut`.
- A resource of the system is a structure with a private field and `impl Drop`; closing it explicitly is a separate `:safe` function.

## Pitfalls

- `use`, `next`, `test`, `unit`, `on`, `task`, `select`, `raw`, `drop` are keywords and cannot be names.
- A call inside an expression is always in parentheses: `(len a) + 1`, `a max (b max c)`; for `print` too: `print (x + 1)`, `assert (f x) == 2`.
- A range `a..b` includes both ends, `a..<b` stops before `b`; backwards it is `for i in (a..b) reverse`. `xs.0` and `xs.(i)` are the element itself, or the program stops; `xs get i` gives an option; without the check, `_load (_at xs.data i)`.
- A lambda is `(fn x(int) => x * 2)`, the type of the parameter is required. A literal cannot stand to the left of a method (`5 min 3`): put it in a variable first.
- A line loses neither an error nor an option (`E2301`): an unwanted answer is discarded explicitly, `_ xs pop`.
- `match` sees what lies in `box`, `shared` and under a lock, as a field or a function does; the value itself is taken out of a `box` by `take`: `(name:own take)`.
- A `.synx` file taken through `use` is written into the program: a repeated key in it is E5001, and `:env` and `:secret` do not go there, `load_synx:safe` reads them.
- A loop is left with `break`.
- There is no `else if`, there is `elif`; `ret` and `next` instead of `return` and `continue`.
- In a string `{` is an interpolation, literal braces are `{{` and `}}`; the escapes are `\n`, `\t`, `\"`, `\\`, `\u{1F600}`; without interpolations, `raw "…"`.
- A structure is taken apart with `match value` with the fields in order. A value that is not Copy cannot be taken out of a field of `self` (`E3001`): you need `option.take`, `_load (_addr …)` with `_forget`, or an `:own` parameter and `match self:own`.
- An empty container keeps a nonzero address: `_alloc<T> 0`, not `_null<T>` (the zero address is `none`).
- `n(u64) 5` is the type after the name; a conversion without a check is `_cast<To, From> x`, with a check it is `to_int`, `to_u8` and others.
- Empty collections: `xs(list<int>) []`, `m(map<str, int>)`. A map with contents is `["key" -> value]`, or `m:map` and `"key" -> value` lines as a block.
- `xs.(i) = v` checks the index while the program runs; inside the library, after a check of your own, write `_store (_at xs.data i) v`.

- A local variable cannot be named like a function of its own module (`E2001`); the name of an unused one begins with `_`.
- A marker stands at the name of the function, before the arguments: `parse:pass text`, `parse<int>:safe text`. A dot with a method cannot follow a string or a `[…]` in quotes: put it in a variable first.
- A value of type `result` in a variable needs a type: `made(result<int>) f:safe x`.
- `match x:own` is the only way to take a structure apart into pieces that stay with you.
- A loop over your own type: `_iter_len` and `_iter_at` (by number), or `_iter` and `_next`, or `_drain` for `:own`.

## If the compiler gets in the way

First make sure that the code is right. Do not fix a compiler bug in `compiler/src` on the side: work around it and report it, with a short program, what happened and what should have happened.
