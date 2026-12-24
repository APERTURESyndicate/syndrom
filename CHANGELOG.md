# Changelog

To add an entry: put a new section above the others with the heading `## 1.0.1 — 2027-01-15` (version, dash, ISO date). Write what changes for people who use the language, one line per change, grouped under Language, Library, Tools, Platforms, Packages and Known limits. Start a line with **Breaking** if old code stops building, and say what to write instead. The site shows this file, so the text above the first version is not published.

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
