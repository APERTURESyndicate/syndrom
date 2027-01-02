# Debugger

A program can be stopped at a line, with its variables and the calls that have led there on the screen.

## In VS Code

1. Install the extension [Syndrom](../editors/vscode/README.md) and a debugger for native programs: **C/C++** on Windows, **CodeLLDB** on Linux and macOS.
2. Click to the left of a line number: a red dot is a breakpoint.
3. Press F5.

No `launch.json` is needed. F5 runs the file in front if it has a `main`, otherwise the project around it. `Debug` stands above `main`, `Debug test` above every `test`. If there is no debugger, a message says which extension to install; Syndrom installs nothing itself.

With arguments or another folder, `.vscode/launch.json` has:

```json
{
  "version": "0.2.0",
  "configurations": [
    { "type": "synd", "request": "launch", "name": "Debug Syndrom", "program": "${file}", "args": ["one", "two"] }
  ]
}
```

| Field | What it is |
|---|---|
| `program` | a `.synd` file or a folder with `project.synx`; `${file}`, `${fileDirname}` and `${workspaceFolder}` work in it |
| `test` | the name of one test of the file, which runs instead of `main` |
| `args`, `cwd`, `env` | the arguments, the folder and more environment variables |
| `stopOnEntry` | stop before the program does anything |

The setting `syndrom.debugger` names the debugger if several are installed.

## With another debugger

```
synd build --debug game.synd                     # out/game.exe with out/game.pdb beside it
synd build --debug --test "adds" game.synd       # one test instead of main
```

A program with one test runs it when the environment variable `SYNDROM_TEST` is `0`.

- **Windows:** Visual Studio and WinDbg read the `.pdb`. It also tells them how to show `str`, `list`, `map`, `option` and enums.
- **Linux:** LLDB and GDB. The information is in the program.
- **macOS:** LLDB. `dsymutil` puts the information into `game.dSYM` beside the program. It comes with the command line tools of Apple, `xcode-select --install`, so build on a Mac.

LLDB shows lists and enums by their contents after `command script import editors/vscode/debugger/synd_lldb.py`. GDB shows the fields as they lie in memory.

## A release for a profiler

```
synd build --release --debug game.synd
```

This is the code of the release, as fast as without `--debug`, and it knows the functions and lines it came from, those of the library too. Open it in a profiler that reads `.pdb` or DWARF: the one in Visual Studio, Windows Performance Analyzer, `samply`, `perf` on Linux, Instruments on macOS. There are no variables in it. `synd profile` needs no other program, but measures only the blocks and functions you have marked.

## Good to know

- Only `synd build --debug` writes this information. `synd run`, `synd test` and other builds are as fast and as small as before, and leave no `.pdb`.
- With `--release` beside it there is nothing to stop at, only names for a profiler: see below.
- Steps go over the standard library, not into it.
- After a step into a function, Visual Studio's debugger stands where it begins, and the parameters have no values yet. One more step shows them. LLDB shows them at once.
- There is nothing for WebAssembly, `--hot` and `--plugin`.
