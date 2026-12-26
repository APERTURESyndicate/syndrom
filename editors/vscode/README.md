# Syndrom for VS Code

Support for [Syndrom](https://syndrom.aperturesyndicate.com/), a programming language that guards your data: limits are part of a type, and a program is built into native code.

```
struct Player
	name(str)
	level(int)<1..100>

main
	hero Player "ann" 42
	print "{hero.name} is at level {hero.level}"
```

## What you get

- **Colors** for `.synd` files.
- **Errors and warnings as you type**, the same ones that `synd check` and `synd lint` print.
- **Quick fixes**: the light bulb puts right what has one reading only, such as spaces at the start of a line, `True` or a forgotten `use`. It can fix the whole file at once, as `synd fix` does.
- **Types beside variables** that have none written.
- **Run** above `main` and **Run test** above every `test`, a play button in the title of the editor, and the commands **Syndrom: Run File**, **Run Tests** and **Fix File**. The file is saved first and runs in a terminal of the editor. They work in trusted folders only.
- **Debugging**: breakpoints, F5, steps, variables with their values and the chain of calls. **Debug** above `main` and **Debug test** above every `test` do the same.
- **Hover**: the type and the description of the name under the cursor.
- **Completion and parameter hints**: names, fields, methods, arguments.
- **Go to definition and find references**, into the standard library too.
- **Rename** across the whole program.
- **Formatting**, the same as `synd fmt`.
- **Tab for indentation.** Syndrom does not take spaces at the start of a line, so the extension turns them off for `.synd` files.

## Before you start

The extension talks to the compiler, so Syndrom has to be installed: [download it](https://syndrom.aperturesyndicate.com/versions/). If VS Code was open during the installation, close all of its windows and open it again, otherwise it does not see `synd`.

Then open a `.synd` file. There is nothing to set up.

## Debugging

Syndrom brings what a debugger has to know about a program, and the debugger itself comes from another extension:

- Windows: [C/C++](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cpptools);
- Linux and macOS: [CodeLLDB](https://marketplace.visualstudio.com/items?itemName=vadimcn.vscode-lldb).

Click to the left of a line number and press F5. There is no need for a `launch.json`: the file in front starts, or its project if the file has no `main`. For arguments, choose **Add Configuration… → Syndrom: Debug** in `launch.json`: it takes `program`, `test`, `args`, `cwd`, `env` and `stopOnEntry`.

Each start builds the program into a temporary folder, which goes away at the end. More is in [the guide to the debugger](https://github.com/APERTURESyndicate/syndrom/blob/main/docs/debugger.md).

## Settings

| Setting | What it does |
|---|---|
| `syndrom.path` | the path to the compiler, if `synd` is not in `PATH` |
| `syndrom.inlayHints` | the types beside variables, on by default |
| `syndrom.debugger` | the debugger, if several are installed: `cppvsdbg`, `lldb`, `lldb-dap` or `cppdbg` |

In a folder that you have not marked as trusted, the path from the settings of that folder is ignored.

If something goes wrong, look at **Output → Syndrom**. The command **Syndrom: Restart Server** starts the server again.

## Links

- [Guide](https://syndrom.aperturesyndicate.com/guide/)
- [Packages](https://syndrom.aperturesyndicate.com/packages/)
- [Forum](https://syndrom.aperturesyndicate.com/forum/)
- [Source code and issues](https://github.com/APERTURESyndicate/syndrom)
