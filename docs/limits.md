# What is not there yet

Whatever is missing either answers with the error `E6001` at build time or is named here; there are no silent stubs.

## The language

- `while` inside shaders. Foreign code is connected only through `extern "c"`.
- Keys from `.synx` in type bounds; JSON fields whose names are keywords.
- A channel does not close by itself when no senders are left: it needs `close`. If there is nothing and nobody left to wait for, the program stops with `trap: deadlock` and names the place.
- A function cannot hide a reference to its parameter where the type does not show it: in a closure inside someone else's list, in a task, in a field behind a contract. A copy is needed.
- There are no named lifetimes, so the compiler rejects some correct programs with `E3002`:
  - A `:mut` to a value that may hold other references (`mut list<ref str>`) cannot be put into a field, a list or a tuple: pass it as a separate parameter or capture it with a lambda. Into an `option` and a `result` held in a variable it can.
  - A lambda, and a function passed as a value, cannot leave in one parameter a reference to another. Inside an argument, such as `list<ref str>`, a reference can be passed.
  - If a lambda has captured by reference both a list of references and an unrelated text, the text is taken to be possibly in the list. Capture it `:own` or a copy.
  - A generic function that returns a lambda over `T` (`fn collector<T> -> func<T, unit>`) does not accept `T` = `ref …`: the type does not show whether the lambda keeps the reference. Let the lambda take `ref T`. Callbacks that the function only calls (`map`, `filter`) are not affected.
  - Dozens of lambdas that capture each other's mutable lists of references take a long time to check: 60 of them in one function, about half a minute.
- A lambda with `capture […:mut]` called again before it has returned stops the program: this is not ruled out statically.
- A function that was given a bounded field through `:mut` works with a copy of that field. Of a list with a bound that is the whole list; `add` of one item, sorting, a loop and a write into an item copy nothing.
- The stack is 64 MB for the program and 8 MB for a task, and there is no way to ask for more; in WebAssembly it is 1 MB. A debug build takes several times more of it than a release one. When it is over, the whole program stops and names the function that used it up, `trap: stack overflow in parse_value at json.synd:40:4`: count the depth yourself if a stranger's data decides it, in a parser for example.
- Modules cannot `use` each other in a circle.
- Code goes no more than 1000 levels deep: an expression, a type, blocks and strings inside one another, and as many branches of `elif` in a row.
- `undo` returns values and nothing else: files, the network and what has been printed stay as they are.
- A `struct` without fields. `exit` from `drop`, from your own `cmp` under `sort`, and with `--hot` ends the program at once, without `defer`.

## Systems

- macOS arm64: there is no ready compiler for a Mac yet, so programs for it are built on Windows or Linux with `--target macos-arm64`. They need Apple silicon and macOS 13 or newer, and the tests of the language and of the library pass on macOS 15. A compiler that is built there from the sources works too, on macOS 14 or newer.
- On a Mac, `https` needs OpenSSL 3: `brew install openssl@3`. A program that you give to others has a signature without a name, so sign it with your own certificate: macOS may refuse to start what a browser has downloaded without one.
- `std/audio`, `std/gpu`, `std/ui` work on Windows and Linux x64 and [in a browser](std-gpu.md#in-a-browser), not on macOS and in plugins. In a browser the video card draws but does not compute, and the page needs Chrome or Edge 137, Firefox 153, Safari 27 or newer. On Linux a window needs an X server: under Wayland that is XWayland. Tasks, the network and `std/fs` are not available on WebAssembly; `read_file`, `write_file` and `load_synx` work there with the files that the page gives: `load({ files: { "save.synx": text } })`.
- Hot reload works on Windows and Linux; on a Mac `--hot` answers with an error.
- A library for other languages (`synd build --lib`) has no tasks, no network, no sound and no databases, and its functions run one after another; [what it takes and gives back](clib.md).
- Programs for Windows are not signed: Defender now and then takes a fresh `.exe` for a virus (`Bearfoos.A!ml`) and deletes it. Signing cures this.
- In the `.d.ts` for a web page, an `enum` and structs with type parameters appear as `unknown`: the values themselves arrive correctly.

## The library

- A `decimal` out of JSON or `.synx`: 15 digits of a bare number come through for certain. A number with more has to stand there as a text, `"1234567890123.45678"`; that is how Syndrom writes such ones itself.
- `std/db` for PostgreSQL: no `COPY`, no `LISTEN` notifications, no Unix sockets and no client certificates; a response is read whole, up to 256 MiB.
- `std/zip` and `std/tar` keep the whole archive in memory, `std/zip` up to 2 GB; `std/crypto` does not export keys.
- `std/time` has no time zone database; `std/i18n` writes dates of an unknown language as ISO.
- `std/fs` on Linux and macOS holds open every folder on the way down: walking, `remove_all` and watching deeper than the limit of open files (usually about 1000 levels, about 240 on macOS) answer "Too many open files".
- `std/proc` on Linux needs kernel 5.3 or newer (`pidfd_open`).
- `std/gpu` has one window; its 3D has one sun, no shadows, no animated models and no vertex shaders; no color emoji and no Arabic script. `std/ui` is not visible to screen readers.
- `std/plugin` does not check signatures; a plugin cannot be given the permissions `net`, `proc`, `ui`.
- `server` keeps the whole body of a request in memory: up to `max_body` (8 MiB) per request and up to `max_connections` (10,000) connections, with no overall limit. On a machine with little memory, lower both.
- `req.form` takes up to 1000 fields and files, and keeps the files in memory like the rest of the body: for large uploads raise `max_body` or let the page send the file in parts.
- A `trap` in a route ends that request with a 500, but some still stop the whole server: no memory left, a stack that is too deep, and a trap inside `drop` or inside your own `cmp`, `hash`, `fmt` or `clone` while the library is calling it. The same goes for every trap under `synd run --hot`.
- TLS does not ask whether a certificate has been revoked.
- A password that a function took as a parameter is no longer told apart from ordinary text by the log: `:secret` exists for variables and fields, not for parameters.
- SYNX text has no form for some values, so `to_text`, `save_synx` and `append_synxl` answer with an error and never write less than they were given. They are: a text that has an empty line, ends with a line break or has spaces before one; a list inside a list; an empty record in a list; an item of a list of strings with a line break, ` #` or ` //` in it. Put the inner list or the text into a field of a struct, and keep texts with paragraphs as JSON or in a database.
- A `:secret` field is hidden in printing and in the log, and `append_synxl` and `synx.to_text` write `[SECRET]` instead of it, but `to_json` writes the value itself: there is no other way to send it.
- The sandbox, `std/crypto`, TLS, the server and the memory safety of the compiler have had a review apart from the writing of the code, and what it found is fixed. There has been no external audit by people: without one, do not trust it with hostile code or with money.

## Tools

- `fs.watch` does not notice that the watched folder itself has been renamed.
- `synd lsp` is only in the built compiler; the VS Code extension is connected by hand, it is not in the marketplace.
