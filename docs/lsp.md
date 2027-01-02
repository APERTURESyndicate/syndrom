# The language server

`synd lsp` talks to an editor by the [Language Server Protocol](https://microsoft.github.io/language-server-protocol/) over standard input and output. The server is a part of the built compiler (`self/lsp`): parsing, types, ownership, `fmt` and `lint` are shared, so the errors in the editor are the same as those of `synd check`. The TypeScript version refuses this command.

## Connecting

- **VS Code**: the folder [`editors/vscode`](../editors/vscode/README.md), with highlighting and a client without dependencies.
- **Another editor**: the command `synd lsp` (the `--stdio` flag is accepted and changes nothing), the language `syndrom`, `.synd` files, the root is the folder with `project.synx`. Highlighting comes from the TextMate grammar `editors/vscode/syntaxes/syndrom.tmLanguage.json` or from the server's own `semanticTokens`.

## What it can do

| Request | Answer |
|---|---|
| `publishDiagnostics` | errors, warnings (when there are no errors, as in `synd check`) and the remarks of `synd lint` about open files, as information |
| `hover` | the declaration or the type and the comment above it, as in `synd doc` |
| `definition` | local names, functions, fields, types, variants, constants, modules, `.synx` keys; for the library, its file |
| `references`, `rename`, `prepareRename` | across all the files of the program |
| `completion` | after `name.` and `name ` fields and methods, after `module.` and `Type.` the public names and variants, after `:` markers, after `use ` modules, otherwise the names around and the words of the language |
| `signatureHelp` | the signature and the argument being typed |
| `documentSymbol`, `formatting`, `semanticTokens/full` | the list of declarations, `synd fmt`, the kinds of names |
| `codeAction` | quick fixes: the edits that the messages of the asked lines name (those of `synd fix`), and one action for all of the file |
| `inlayHint` | the type beside a variable that has none written, also in `for` and for several names at once; nothing where the value is a literal or names its type |
| `codeLens` | `Run` and `Debug` above `main`, `Run test` and `Debug test` above every `test`; the commands `syndrom.run`, `syndrom.debug`, `syndrom.test` and `syndrom.debugTest` are the editor's |

Edits are accepted as a whole text and in pieces. Positions are counted in UTF-16 or, if the editor puts it first in `positionEncodings`, in UTF-8.

## How it works

- **Which program.** A file is checked together with its program: the entry of the project from the nearest `project.synx`; without a project, the nearest `main.synd` above, if it really uses this file; otherwise the file on its own. The open text takes priority over the file on disk for everyone who refers to it.
- **When.** A check starts 200 ms after the last edit. First names, types and ownership in the open files, then ownership in the rest, in pieces of 15 ms so that a question does not wait. A small program (up to 100 ms) is rechecked before every answer, a large one answers from the last state, and positions are carried over to the new text.
- **Only what has changed.** After an edit inside the body of a function only this body is checked. What names mean in the others is carried over from the state before, in the lines where they stand now (`self/lsp/carry.synd`). An edit that other functions can see, such as a parameter or a field, is a check of the whole program.
- **Quick fixes** are worked out from what has been said of the file and the text as it is now (`self/fix.synd`), so a text that cannot be read has them too, and one that no longer fits its message has none.
- **Unfinished text.** If a file does not parse, the lines with errors are replaced by `pass` and names are learned from the rest; if that does not work either, the last good state stays. For `completion` and `signatureHelp` one function under the cursor is checked with a question in place of the line being typed, without changing anything in the program.
- **Where names are known from.** The type check itself records what each name means (`self/sema/notes.synd`), only for the editor; nothing changes for ordinary commands.
- **`rename`** first tries the new name: the program is checked with it again, and if an error has appeared or a name has come to mean something else somewhere, there is no edit, but an explanation. The names of the library, of modules and the words of the language are not changed; with errors in the program `rename` refuses.

## What is not there

- `rename` sees the files of its own program. Another program that takes the same module, and keys in `.synx`, are up to you.
- The files of the standard library open and answer `hover` and `definition`, but are not checked themselves.
- There is no search for names across the whole project (`workspace/symbol`) or formatting of a selected piece.
- `$/cancelRequest` is supported just enough not to break the conversation: answers take milliseconds and are not interrupted.

## Speed

`bun tools/lsp-speed.ts [synd] [edits]` edits `self/check/calls.synd` inside the whole compiler and prints times and memory.

200 edits in a row inside the body of one function, release, an ordinary Windows desktop (2027-01):

| What | Median | 90 % | Worst |
|---|---|---|---|
| the first check | 962 ms | | |
| edit → errors, including the pause of 200 ms | 501 ms | 525 ms | 557 ms |
| `hover` | 31 ms | 32 ms | 33 ms |
| `completion` | 12 ms | 18 ms | 19 ms |
| `signatureHelp` | 14 ms | 15 ms | 15 ms |
| `definition` | 16 ms | 16 ms | 17 ms |

Memory stays between 940 and 980 MB from the twentieth edit to the two hundredth.

After an edit that other functions can see the whole program is checked, and the errors come after about a second. The check of names and types is not interrupted: a question that comes in the middle of it waits for its end.
