<img src="editors/vscode/icon.svg" width="96" height="96" alt="The Syndrom mark">

# Syndrom 3.2

**Rust protects memory. Syndrom protects data too.** A language for programs that take in other people's data and other people's code: games with mods, servers, applications with plugins.

The compiler of Syndrom turns `.synd` files into a standalone program through its own intermediate code (SIR), LLVM IR, `clang` and `lld`. The runtime and the library are written in Syndrom itself, with no garbage collector and no C. The compiler is written in Syndrom too (`self/`) and builds itself; the first step of the build uses a TypeScript version (`compiler/`), and both produce the same code.

```synd
!script
use std/fs

struct Hero
	name(str)
	hp(int)<0..100> 100

heroes(list<Hero>)
	- Hero "Lyra"
	- Hero "Thorn" 40

for hero:mut in heroes
	hero.hp -= 25
	print "{hero.name}: {hero.hp}"

names fs.list:safe "saves"
	on_fail err
		print "no saves: {err}"
		recover []
print "saves: {names.len}"
```

## Installing

On Windows take the installer from the [versions page](https://syndrom.aperturesyndicate.com/versions/). LLVM is inside, and no administrator rights are needed. Syndrom is not in winget yet: the page will show the command on the day it starts to work. For Linux x64 the same page has an archive; it needs clang 18 or newer. There is no archive for a Mac yet: programs for it are built on Windows or Linux. The [guide](https://syndrom.aperturesyndicate.com/guide/) starts from there.

```sh
synd new hello
cd hello
synd run
```

On GitHub Actions one step puts `synd` on the runner, with Linux or Windows:

```yaml
- uses: APERTURESyndicate/syndrom@v3
- run: synd test
```

For Docker there is an image with `synd` and everything it needs:

```sh
docker run --rm -v "$PWD:/src" ghcr.io/aperturesyndicate/syndrom synd test
```

Start with the [half-hour introduction](docs/start.md) ([in Russian](docs/start.ru.md)). Examples are in `conformance/run`.

## Targets

| `--target` | What you get | What doesn't work |
|---|---|---|
| `windows-x64` | an `.exe` that needs only the libraries of Windows | — |
| `linux-x64` | a program for systems with glibc, checked on Ubuntu 24.04 | — |
| `macos-arm64` | a program for a Mac on Apple Silicon, checked on macOS 15 | `std/gpu`, `std/ui`, `std/audio`, `--hot` |
| `wasm` | `.wasm`, `.js` and `.d.ts` for a web page; its files are those that the page gives. A program with a window becomes a whole page, `.html` | tasks, network, `std/fs`, processes, databases |
| `wasm-rules` | the rules of a game, a small `.wasm` that the game loads and calls | the same as `wasm`; `float`, files, time, windows, sound |
| `wasm-plugin` | a `.syndp` package for [`std/plugin`](docs/std-plugin.md) | the same as `wasm`; files go by permissions |

## Building the compiler

You need [Bun](https://bun.sh) and LLVM 22 in `C:\Program Files\LLVM\bin` (`SYNDROM_LLVM` names another folder).

`synd` works on Linux too: it looks for LLVM in `/usr/lib/llvm-22/bin`, `/usr/local/bin` and `/usr/bin`. clang 18 is enough there, and without `ld.lld` it takes the ordinary `ld`: the program is the same, only a little bigger. On a Mac `bash tools/macos-llvm.sh <folder>` brings the two programs of LLVM that are needed, and `SYNDROM_LLVM=<folder>/bin` names them.

```
bun install
bun run build --llvm   # a ready compiler in out/release: synd.exe, the library and LLVM side by side, about 185 MB
bun run test           # all the tests, in parallel; bun run test fmt runs only those with "fmt" in the name
bun run typecheck
```

The folder in `out/release` can be moved anywhere: it needs neither Bun nor the repository, and the documentation and the VS Code extension are inside it. Without `--llvm` it weighs a few megabytes, but LLVM 22 has to be installed.

## Commands

`synd help` shows all of them. Without a file name a command takes the project: the nearest folder with a `project.synx`.

| Command | What it does |
|---|---|
| `synd new <name> [--template console\|game\|server\|window\|library]` | start a project: code, a test and [a page for AI assistants](docs/ai-card.md); `.` is this empty folder |
| `synd` | try lines of code one by one |
| `synd run`, `synd build [--release] [--target …]` | run, build |
| `synd build --lib [--python]` | a [library](docs/clib.md) for C, C++, C#, Unity, Godot and Python |
| `synd build --debug` | build for a [debugger](docs/debugger.md); in VS Code, F5. With `--release`, for a profiler |
| `synd run --hot` | change `:hot` functions in a [running program](docs/hot.md) |
| `synd check [--watch] [--var name]` | check the program and the files next to it that nothing uses yet; tell about a variable before running |
| `synd test [--filter …] [--output] [--coverage]` | every test of the project: next to the code and in the `tests` folder; what they have printed, which lines they have run |
| `synd fix` | put right what the errors say how to put right |
| `synd lint`, `synd fmt [--check]` | suspicious places; one look for all code |
| `synd doc`, `synd doc std/fs`, `synd doc list` | a page about the project; help on a module or a type in the terminal |
| `synd profile`, `synd bench` | where the time went; how long the `bench "name"` blocks take |
| `synd bind sqlite3.h --lib sqlite3.dll` | the module of a C library, made from its header |
| `synd add @syndrom/table`, `synd remove table` | add a [package from the registry](docs/packages.md), take it out |
| `synd install`, `synd update` | download everything the lock names; choose newer versions |
| `synd packages` | where the packages lie, what they weigh and who uses them; `clean` removes the rest |
| `synd publish [--dry-run]`, `synd login`, `synd logout` | publish a package of your own; sign in to the registry and out |
| `synd lock` | write down which packages the project is built from |
| `synd completions powershell` | the commands by Tab in PowerShell, bash and zsh |
| `synd lsp` | a [server for the editor](docs/lsp.md): errors, hints, navigation, renaming |

The machine code that a build has made stays in `~/.synd/objects` for a week, so after a small change only the parts of the program that are different are compiled again. The folder takes no more than 512 MB, and it can be removed at any time. `SYND_HOME` names another folder instead of `~/.synd`.

## Packages

A package is a ready library: one command puts it into the project together with everything it needs.

```sh
synd add @syndrom/table
```

```synd
use pkg/table

main
	heroes table.new ["name", "hp"]
	table.add heroes:mut ["Lyra", "100"]
	print (table.show heroes)
```

`@syndrom/semver`, `csv`, `ini`, `toml`, `markdown`, `colors`, `table`, `fuzzy`, `noise`, `easing`, `telegram`, `discord`, `ai` and `mail` are already there; their sources are in [`packages/`](packages). How to use packages and publish your own: [Packages](docs/packages.md). To check and pack the ones in this repository, run `bun tools/packages.ts`.

## Editor

`synd lsp` is a language server inside the compiler: errors as you type, the type and the description under the cursor, going to a declaration, completion, renaming across the whole program and formatting. There is an [extension for VS Code](editors/vscode/README.md) with highlighting, connected by hand; any other editor with LSP only needs this command. The server is only in the built compiler (`bun run build`).

## Further reading

- [How to write a library](docs/std-guide.md), [tasks and the scheduler](docs/design-tasks.md)
- [`std/ui`](docs/std-ui.md), [`std/gpu`](docs/std-gpu.md), [`std/image`](docs/std-image.md), [`std/plugin`](docs/std-plugin.md), [`std/db`](docs/std-db.md); for the other modules see `synd doc std`
- [Syndrom from C, C++, C#, Unity, Godot and Python](docs/clib.md)
- [The compiler in Syndrom](docs/self.md) and how it is compared with the TypeScript version
- [Speed next to Rust](docs/speed.md): measurements, hardware and flags
- [What is not there yet](docs/limits.md)
