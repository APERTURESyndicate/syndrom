# Syndrom for VS Code

The extension colors `.synd` files and connects the editor to the language server `synd lsp`: errors and remarks as you type, the description of the name under the cursor, going to a declaration (into the standard library too), all the places of use, renaming across the whole program, completion, parameter hints, the list of declarations of a file, and formatting. The server is the compiler itself, so the messages are the same as those of `synd check` and `synd lint`.

The extension is not published and is connected by hand. Build the compiler (`bun run build`, it appears in `out/release`), then copy the folder `editors/vscode` into the extensions folder under the name `aperturesyndicate.syndrom-1.0.0`: on Windows that is `%USERPROFILE%\.vscode\extensions`, on macOS and Linux `~/.vscode/extensions`. Restart the editor. To try it without copying, run `code --extensionDevelopmentPath=<full path to editors/vscode>`.

In the setting `syndrom.path` give the full path to `synd.exe` from `out/release`; if it is already in `PATH`, nothing needs to be given. A per-folder setting of the path takes effect only in a trusted folder. If something goes wrong, look at "Output → Syndrom"; the command "Syndrom: Restart Server" starts it again. Other editors do not need the extension: the command `synd lsp` is enough for them, see `docs/lsp.md`.
