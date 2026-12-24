# std/plugin: other people's code without trust

A plugin is a `.syndp` file: a program in Syndrom built to WebAssembly, together with its files. It runs in a machine inside your program and reaches nothing except what is permitted here.

```synd
use std/plugin

main
	mod plugin.load:safe "mods/better_ui.syndp"
		allow fs_read "mods/better_ui/assets"
		limit_mem 64_mb
		limit_steps 10000000
		limit_time 2000_ms
		on_fail err
			print "the plugin was rejected: {err}"
			exit 1
	area(int) mod.call:safe "area" 3 4
		on_fail err
			print err
			exit 1
	print area
```

## Permissions and limits

Under `plugin.load`, one per line. Without an `allow` line there is no permission, `deny` is stronger than `allow`.

| Line | What it gives |
|---|---|
| `allow fs_read "folder" …` | read files in the folder and below |
| `allow fs_write "folder" …` | write and create files there; reading them is a separate permission |
| `deny permission` | forbid completely, whatever the package asks for |
| `limit_mem 64_mb` | the memory of the plugin together with its code, files and answers; 64 MB without the line. A list or JSON in an answer takes several times more in the program than in the plugin, and is counted by the larger figure |
| `limit_time 2000_ms` | the time of one call; 5 seconds without the line |
| `limit_steps 10000000` | the steps of one call; not counted without the line |
| `digest "sha256:…"` | load only this package; `plugin.digest` gives the string. An empty string fits none |

`net`, `proc` and `ui` are reserved names, but they cannot be given yet: E6001. The clock, random numbers and printing are always available. Printing goes to the error stream with the name of the plugin in front, at most 64 KB per call. A plugin does not see the program's arguments, environment variables or input.

- A plugin writes a path the same way it is written in `allow`: `mods/better_ui/assets/icon.png`.
- A file is opened from an open folder step by step. `..`, links and junctions do not lead outside, and the folder cannot be swapped between the check and the opening.
- `fs_write` does not limit its own room on disk: the plugin can take all of it. A write cannot start more than 16 MiB past the end of a file: Windows would fill the gap with zeros, and there would be nothing to interrupt it with.
- Loading is not limited by `limit_time` and `limit_steps` until the plugin's own code starts running: its time grows with the package. An ordinary one opens in milliseconds; the worst one that could be composed, 55 MB of a deliberately fragmented archive, in 6 seconds. Limit the size of packages from strangers before loading them.

## Calls

`mod.call:safe "name" arguments…` calls the plugin's functions marked `fn:export`. The type of the answer is taken from the variable or from `mod.call<int>:safe`. Numbers, `bool`, `str`, `buf<u8>`, lists of numbers and your own `:json` types travel both ways.

`mod.name version digest exports has is_alive close`

| Error | When |
|---|---|
| `Missing` | there is no such function |
| `Convert`, `Range`, `Decode` | the arguments or the answer are wrong; the plugin is alive |
| `Custom` | the function itself answered `fail`; the plugin is alive |
| `Plugin` | a trap, going beyond the permissions or limits. The plugin is stopped, its memory and files are given back, and every further call answers with the same error |

In error texts control characters are replaced with `?`, and the text is no longer than 8000 bytes: it can be printed as it is.

A plugin runs on the thread of whoever called it. Other tasks go on meanwhile, and canceling the task stops it too.

## How to build a plugin

```synx
project
  name better_ui
  version "1.2.0"
  target wasm-plugin
plugin
  needs
    - fs_read
  files
    - assets
```

`synd build` writes `out/better_ui.syndp`. One file without a project: `synd build --target wasm-plugin ui.synd`.

- `needs` are the permissions without which the plugin does not load at all.
- `files` are the files and folders that travel in the package. The plugin reads them as `plugin:assets/icon.png`, no permission is needed for that.
- `main`, if there is one, runs at loading. A nonzero code is a refusal to load.
- There are no external functions (`extern`), tasks, network or windows in a plugin.

A package is a zip: `manifest.synx`, `plugin.wasm`, `files/…`. The manifest records the host version, the needed permissions, the functions with their types and the sha256 of everything else. There is no signature yet: trust rests on the `digest` line. A package with `!active` in the manifest, with two entries of one name or with a plugin name longer than 200 bytes does not load.

## What this is not designed for

The plugin's code is checked and executed step by step by an interpreter (`std/core/_wasm.synd`, `_wasm_run.synd`), about 1 ns per step with `--release` and several times longer without it. A separate process would protect better against bugs in the interpreter itself: if a plugin cannot be trusted at all and the price of a break-in is high, run the program with plugins as another user of the system.
