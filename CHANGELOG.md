# Changelog

To add an entry: put a new section above the others with the heading `## 1.0.1 — 2027-01-15` (version, dash, ISO date). Write what changes for people who use the language, one line per change, grouped under Language, Library, Tools, Platforms, Packages and Known limits. Start a line with **Breaking** if old code stops building, and say what to write instead. The site shows this file, so the text above the first version is not published.

## 1.1.0 — 2026-12-25

Servers that outlive a mistake in one request, deeper recursion, builds and loops that take a part of the time, and many holes closed. Two things ask for a look at old code: a file needs its own `use` line for the methods of a module, and code that could read freed memory no longer builds.

### Language

- A stack overflow names the function that used the stack up: `trap: stack overflow in parse_value at json.synd:40:4`.
- The stack is 64 MB for the program instead of 8, and 8 MB for a task instead of 1: recursion goes eight times deeper. Memory is taken only as the stack grows.
- A `task` or an `every` that the end of its function cuts off is a warning of every build (W8009); before, only `synd lint` said so.
- **Breaking.** A file that calls the methods of a module without its own `use` line does not build (E2002). It was a warning: such a file built only as long as another file had the line. The error says which line to add.
- `assert` takes a message after a comma: `assert left <= hp, "{left} of {hp} left"`. The message is made only when the condition does not hold.
- A function of your own can say that it does not come back: `fn die why(str) -> never`. It ends an `on_fail`, a branch and an `or`, as `exit` does.
- A value can be chosen in place: `color cream if isOwned else dim`. Only the chosen side is worked out, and whoever only reads the result leaves both values where they are.
- After `or` you can leave instead of giving a value: `job jobs.pop or break`, `name names.0 or next`, `user (find id) or ret 404 "no such user"`, `n text.to_int or fail "not a number"`.
- `result<int>` is short for `result<int, Error>`; an error of your own is still written out.
- `%=`, also for a counter shared by tasks.

### Library

- A `trap` in a route (overflow, division by zero, an index out of bounds, a failed `assert`) ends that request with a 500 and a line in the log; the other requests and the server go on. In a chat over WebSocket it closes that one connection with the code 1011. A program without `server` is built as before.
- `retain` keeps a part of a list, a map or a set in place: `ages retain (fn _name(str):ref age(int):ref => age >= 18)`.

### Packages

- `language "1.0"` in `project.synx` means Syndrom 1.0 or any later 1.x, so packages made for 1.0 go on building. A package that needs more says so: `language "1.0.1"`.

### Speed

- Loops that go through lists by index run faster: adding one list to another takes a third of the time it took, blurring a picture 40 %, multiplying matrices two thirds. Every index is still checked.
- `zip.gzip` takes 40 % of the time, for a file that is as small as before.
- A number becomes text up to a quarter faster.
- A large program is built in parts on several processors at once. With `--release` an app of 3,500 lines takes 1.8 seconds instead of 5.5, and one of 1,300 lines 1.1 instead of 2.4. Without it a build takes 13 to 25 % less time.
- After a small change only the parts of a program that are different are compiled again: with `--release` the next build of an app of 3,500 lines takes 1.5 seconds instead of 2.1, and one without a change half a second. What clang has made stays in `~/.synd/objects` for a week, 512 MB of it at most.

### Fixed

- **Security.** On Windows a certificate could name an address, and the program went there before it knew whether to trust anybody: a stranger chose the address and held the program for up to 22 seconds. Now nobody is asked. A server that leaves out the certificate in the middle of its chain is refused, as it is on Linux.
- **Security.** Messages of TLS with nothing in them, such as endless news about new keys, no longer hold a server up nor get past the time limit of a connection: after a few of them in a row the connection is closed.
- **Security.** The compiler let a list be changed or freed while a reference into it was still read by a `match` with four or more numbers, and the program read freed memory. Such a program is now an error, as it was with fewer numbers.
- **Security.** Reading SYNXL one record at a time went on after a wrong `!fields` line with the fields from before it and wrote past the end of a block of memory. Now the records after such a line are errors.
- **Security.** A database connection and its transaction, held by two tasks, spoke to PostgreSQL at the same time and ended the program with a crash. Now the second one waits until the first has its answer.
- **Security.** `fs.remove_all` on Windows could empty a folder outside of the one it was given: when somebody put a junction on its way while it ran, and also without that when a name that ends with a dot or a space stood beside a junction of the same name. Everything is now deleted through folders that are held open.
- **Security.** `gpu.on_error` took a function that looks at the variables of its caller and went on calling it after they were gone. Such a function is now an error (E3002): write `fn capture [name:own] …`.
- **Security.** `fn capture [x:mut]` could change what may only be read, and `fn capture [x:own]` inside another function took the same value again at every call. Both let a program read freed memory and are now errors (E3002, E3001).
- **Security.** The compiler did not follow a `:mut` reference that a function from elsewhere lets out inside of another one, nor a value whose `Drop` looks through references when a generic function puts it away in a function or a `dyn`. Such programs could read freed memory and are now errors (E3002).
- **Security.** `match o:mut` with `some x:mut` changed a value behind a reference that only looks at it. Now that is an error (E3002).
- **Security.** When the condition of a `match` arm changed the index of the matched element, the arm took its names from another element than the one that had fitted. Now the element is chosen once.
- **Security.** `synx.parse_tool` gave back the name of the tool as a look at memory that had already been freed.
- Code that goes thousands of levels deep is an ordinary error with its place (E1101) and no longer ends the compiler or the language server: an expression, a type, blocks and strings inside one another go no more than 1000 levels deep.
- `project.synx` takes a `description |` with two lines that begin with the same word.
- `count = 1` works for a parameter `count(atomic<int>):ref`, as `count += 1` does.
- `for i in (low..0).reverse step n` ended after 0 when `low` was the lowest number of its type.
- `zip.unpack` refuses an archive whose Zip64 record names a place far outside of it; the program ended with a trap.
- An address with a very long server name in foreign letters is refused at once; before, it kept a processor busy for a time that grew with the square of its length.
- The error of a request that did not get a connection in time no longer shows the question of its address, where a token may stand.
- A file of SYNXL whose bytes are no UTF-8 is an error, as a file of SYNX is; before, they became a text with a broken letter at its end.
- A SYNXB file of a few kilobytes could keep the reader busy for hours: the paths of its records have a limit now.
- The rules of an `!active` SYNX document no longer take memory that grows with the square of its size: eighty kilobytes of it asked for gigabytes.
- A regular expression with `(?i)` and thousands of ranges in one class no longer takes gigabytes to compile.
- A program with `task:parallel` that ended by a trap or by `exit` while another thread was printing could lose a part of the output or write it twice.
- `held flag lock` followed by `held = true` is no longer called a variable that is never read.
- An operation that only some types have, called on a `T` that may be any type, is explained; the error advised to write the same word again.
- `synd add path:../mine` says where a folder of your own is written.
- A `NaN` read from SYNXB or a database into a field with a limit, such as `ratio(float)<0..1>`, ended the program inside of a `:safe` reading. Now it is an error like any other value outside of the limit; `:clamp` takes the lower edge.
- `append_synxl` did not see a line of fields with a tab after `!fields`, and the record came back with its values under other names.
- The longest possible time limit of a process ended the program with an integer overflow.
- Formatting a `.synx` file with Windows line ends and comments in the editor added an empty mark to every line, once more each time.
- A text of an absurd length in a constant, such as `"a" repeat 9223372036854775807`, ended the compiler and the language server. Now it is an error (E4001).
- `child.poll` and `child.wait` gave 0 instead of the exit code after `child.result`.
- `conn.finish` of a TLS connection that another task closes meanwhile no longer uses the closed socket.
- `synd run --hot` took a new version of a function whose result looks at another parameter than before. Now it asks for a restart.
- A function that returns a reference to a number with a limit, such as `-> int<0..3>:ref<a>`, did not build.
- Thousands of misspelled names in one file are reported several times faster.
- `free net.listen "127.0.0.1" 0` named the word `free` as the mistake; now it names the argument that is wrong.
- The last screen of the installer names the command that works: `synd --version`.

## 1.0.1 — 2026-12-24

Shorter code, clearer errors, faster programs. Everything that built with 1.0.0 still builds.

### Language

- A variable for one block: `:time 5` is freed and forgotten where its block ends, and it may repeat a name from outside.
- `if :hero team.0`, `elif :hero …` and `while :job jobs.pop` run the branch when there is a value and give it a name.
- `undo hero, shop.stock` puts back what you named when the block under it fails.
- `match` gives a value: `kind match day`. Variants with one answer go together: `6, 7 -> "weekend"`.
- `team sort_by .hp`, `names map .len` and `pairs map .0` instead of a lambda that only takes a field or calls a method.
- `"{price:.2}"` writes two digits after the point.
- Arguments of your own functions can be named: `damage 10 crit: true`.
- `hero with hp: 40` makes a copy where only the named fields differ.
- `age in 18..65`, `word !in list`, and `for n in 0..100 step 10`.
- `test "name" hp(int)<0..100>` tries 200 sets of values, the ends of the bounds first, and shows the ones that fail.
- `<T:Json>` and `<T:Synx>` are bounds that your own generic functions can use.

### Library

- `checked_rem` for whole numbers.
- `gpu.key_down`, `gpu.mouse_down` and `gpu.mouse` inside a handler answer for the moment of its event.
- A program that takes in `std/zip` before its first JSON type builds again: it stopped with an empty error.
- An archive on a disk that does not tell upper and lower case apart no longer packs itself.

### Speed

- A debug build runs 12 to 25 % faster, and recursion in it goes 1.6 times deeper.
- The time of a release build no longer grows by the square of the length of a function: one that writes out 2000 pairs builds in 2 seconds instead of 22.
- Lists, trees and words made of many small pieces are built 1.5 to 6 times faster. The memory of small pieces stays with the program until it ends.
- Searching in a long text, reading a file by lines, starting thousands of tasks and base64 are 2 to 3.5 times faster.

### Tools

- Error messages name what is nearby: the module you forgot to `use`, the module next to yours, the bound that is missing, the method you probably meant.
- A circle of modules is shown as a circle: who uses whom.
- A file that uses the methods of a module without its `use` line gets a warning (W2002): it built only because another file had that line.
- `synd test` runs every test of the project, also in the files that nothing uses. They were skipped without a word.
- `synd lint` finds a `task` that the end of its function would cut off (W8009).
- The VS Code extension colors the new words, and Enter after `undo` indents.
- `synd doc core` lists everything that needs no `use`, and `synd doc int` tells about numbers.
- The guide covers `cli` blocks, SYNX files, `select`, `every`, `atomic` and `mutex`.

### Platforms

- Programs for Windows have 8 MB of stack instead of 1 MB.
- Tests now run on a real Mac.

## 1.0.0 — 2026-12-24

The first public release of Syndrom: a compiled language for programs that take in other people's data and code. The compiler is written in Syndrom and builds itself.

### Language

- Programs compile to native code through LLVM and need no runtime to be installed.
- Memory is managed by ownership and borrowing, checked at build time. There is no garbage collector, and values are freed in a fixed order.
- Limits live in the type: `hp(int)<0..100>`. The compiler removes the check where it can prove the value fits and keeps it everywhere else. `:strict`, `:clamp` and `:wrap` say what happens at the edge.
- An error has to be answered. A function that can fail returns a result, and the caller picks a default with `or`, handles it with `on_fail`, or passes it on with `:pass`.
- Integer overflow, division by zero and access outside a list stop the program and name the place. A release build keeps these checks.
- Fields and variables marked `:secret` are hidden in printed text and in the log.
- Structs, enums with data, `match` that must cover every case, generics, traits, closures and `defer`.
- Tasks and channels with cancellation. A program where every task waits for another stops and says so.
- `server` describes routes, `cli` describes commands and flags, and `test` keeps tests next to the code.
- `.synx` files can be read into the program at build time. Missing keys and wrong types are build errors.
- Code in C is called through `extern "c"`.

### Library

- **Files and system:** `io`, `fs`, `proc`, `time`, `sync`, `mem`.
- **Text and data:** `text`, `regex` with no backtracking, `json`, `synx`, `log` in the SYNXL format, `i18n`.
- **Numbers:** `math` with vectors, noise and a seeded random generator.
- **Network:** `net` with sockets, HTTP, WebSocket and TLS.
- **Security:** `crypto` with SHA, HMAC, AES-GCM, BLAKE2b and Argon2id.
- **Databases:** `db` with a built-in key-value store, SQLite and PostgreSQL. A connection to PostgreSQL checks the server certificate by default.
- **Archives:** `zip` for ZIP, Zstandard, gzip and zlib, `tar` for tar.
- **Plugins:** `plugin` runs other people's code in a sandbox. It gets the files you allow and nothing else, with limits on memory, time and steps.
- **Windows, graphics and sound:** `ui`, `gpu` on Direct3D 11, and `audio`.

### Tools

- `synd run`, `build`, `check` and `test` for everyday work; `check --var` tells what is known about a variable before the program runs.
- `synd fmt`, `lint`, `doc` and `profile`.
- `synd run --hot` replaces functions marked `:hot` in a running program.
- `synd lsp`, a language server with errors as you type, hover, go to definition, references, rename, completion, signature help and formatting.
- An extension for VS Code. It is not in the marketplace yet, so you add it by hand.

### Installation

- An installer for Windows with LLVM inside. It needs no administrator rights and is signed by APERTURESyndicate. The same package goes to winget.
- An archive for Linux x64, which needs clang 18 or newer.

### Platforms

| Target | Result | Not available |
|---|---|---|
| `windows-x64` | A standalone `.exe` | |
| `linux-x64` | A program for systems with glibc, tested on Ubuntu 24.04 | `ui`, `gpu`, `audio` |
| `macos-arm64` | A program for Apple Silicon. It builds, but has not been run on a real Mac yet | `ui`, `gpu`, `audio`, `--hot` |
| `wasm` | A module with `.js` and `.d.ts` files for a web page | tasks, network, files, processes, databases, windows, sound |
| `wasm-plugin` | A `.syndp` package for `std/plugin` | the same as `wasm`; files need permission |

### Packages

- A public registry at [syndrom.aperturesyndicate.com/packages](https://syndrom.aperturesyndicate.com/packages/). Official packages live under `@syndrom`.
- `synd add` picks a version, writes it to `project.synx` and downloads the package with everything it needs.
- The lock file keeps exact versions and hashes, and `synd install` checks each archive before unpacking it.
- `synd publish --dry-run` shows what would be sent. `synd login` takes a token from the [token page](https://syndrom.aperturesyndicate.com/packages/token/).

### Known limits

- There are no named lifetimes, so the compiler refuses some correct programs with `E3002`.
- An overflow or an out-of-range access inside a route stops the whole server, not one request.
- TLS does not check whether a certificate has been revoked.
- The programs you build for Windows are not signed, and Windows Defender sometimes mistakes a fresh `.exe` for a virus.
- Plugins cannot be given access to the network, processes or windows, and their signatures are not checked.
- Hot reload keeps the data of the program but cannot change its shape.
- `ui` is not visible to screen readers.
- There has been no external security audit. Do not rely on Syndrom alone to guard money or to run hostile code.
