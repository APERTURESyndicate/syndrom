# Packages

A package is a library that somebody has written and you can use: `synd add` brings it from the registry, and `use pkg/…` opens it in your code. The registry is <https://syndrom.aperturesyndicate.com/packages/>.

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

`synd add` shows [what the package does](#what-a-package-may-do) and asks whether it may, writes one line into `project.synx`, downloads the package together with those it needs, and writes `synd.lock.synx`.

## Commands

| Command | What it does |
|---|---|
| `synd add @ann/colors` | takes the newest version and writes `^` with it into `deps` |
| `synd add @ann/colors@1.2.0` | takes exactly this version |
| `synd add @ann/text-width --as width` | gives the package another name in your code |
| `synd add @ann/web --allow net,env` | answers beforehand what the package may do, for scripts and servers |
| `synd allow` | shows what the packages of the project do without being allowed to, and asks |
| `synd allow web net env` | writes down what one package may do; `synd allow web none` allows nothing |
| `synd remove colors` | takes the line out of `deps`, and out of the lock what nobody needs any more; `@ann/colors` works too |
| `synd install` | downloads what the lock names; without a lock, or with changed `deps`, chooses versions first |
| `synd update [name] [--dry-run]` | takes the newest versions that `deps` allows, of everything or of one package, and writes the lock anew |
| `synd packages` | shows what the packages of this project do and may do, then what lies on this computer and which of it your projects use |
| `synd packages open` | opens that folder |
| `synd packages clean [--dry-run]` | removes the versions that no project uses |
| `synd publish [--dry-run]` | sends your project to the registry; with `--dry-run` only shows what would go |
| `synd login`, `synd logout` | keep the token for `publish`, and forget it |

`build`, `run`, `check` and `test` download by themselves what the lock names and the computer does not have yet. When everything is there, they never go to the network.

## `deps`

```synx
deps
  colors "@ann/colors ^1.0.0"   # 1.0.0 or later, but not 2.0.0
  width "@syndrom/text-width 1.0.2"   # exactly this one
  gpu "path:../gpu"   # a folder on this computer
```

The key is the name in the code: `use pkg/colors`. Other files of the package are `use pkg/colors/palette`: the path starts at the folder of its `project.synx`, so a file in `src` is `use pkg/colors/src/palette`. If others are to open the files of your package, keep them next to `project.synx`. For versions below 1.0 `^` keeps the second number: `^0.3.1` takes 0.3.5, but not 0.4.0. A version with a tag, like `2.0.0-beta.1`, is chosen only when `deps` name a tag of the same version.

`synd add`, `synd allow` and `synd remove` change only their own lines: comments, order and spaces of the file stay.

A project has one version of each package. When two packages ask for versions that do not go together, `synd` says who asks for what:

```text
synd: no version of @z/core suits everybody:
  project.synx asks for ^1.0.0
  @a/one 1.0.0 asks for ^2.0.0
  the registry has 2.0.0, 1.2.0, 1.0.0
```

Packages cannot use each other in a circle.

## What a package may do

A package that draws tables has no business with your files. `synd` looks through the code of every package in `deps`, together with the packages that it uses itself, down to the standard library, and finds which of these five things it does:

| Right | The package |
|---|---|
| `files` | reads and writes files |
| `net` | uses the network |
| `programs` | starts other programs |
| `env` | reads environment variables |
| `native` | calls C or works with raw memory: `extern "c"`, `!unsafe` |

The author writes nothing for this. `synd add` shows the list, with the first line of the code for each, and asks:

```text
notes wants to do this:
  files     reads and writes files (src/lib.synd:4)
  net       uses the network (@ann/web: src/lib.synd:20)
allow it? y or n:
```

The answer goes into `project.synx`:

```synx
deps
  notes "@eve/notes ^1.0.0"
  geo "path:../geo"
allow
  notes "files net"
  geo "none"
```

Where nobody can answer, in a script or on a server, write `synd add @eve/notes --allow files,net`. A package that does none of this is added without a question, and its line says `none`.

A project is not built when a package does more than its line says:

```text
geo/src/lib.synd:6:8: error[E9001]: the package `geo` starts other programs, and project.synx does not say that it may; to allow it: synd allow geo programs
```

`synd update` asks again when a newer version wants more than the old one, also where the older one wanted nothing. A package that needs a right and has no line in `allow` is a mistake as well: `synd allow` asks about all the packages at once and writes a line for each.

When it is not clear whether a call happens, it counts. Methods count always, even if you never call them. `synd add`, `synd allow` and `synd packages` look at every module that you could `use`; a build looks at those that your program takes. A window and sound are not in the list.

When the code of a package has a mistake, nobody can say what it does. `synd add` and `synd update` show the mistake and what the other modules of the package do, and take it only after a `y`, or with `--allow` in `synd add`.

`synd test` and `synd check` count the tests of a package from your disk, `path:`, because `synd test` runs them together with yours. The tests of a package from the registry never run in your project and do not count.

**This is a check of the code before it is built, not a sandbox.** It shows what a package is able to do, so that you can decide whether you trust it. It says nothing about which files or addresses a package opens, and a program that has been built is held back by nothing. `native` is the strongest right: such code can do all the rest without being seen.

## The lock

`synd.lock.synx` holds the exact versions and the hashes of their archives. Put it under version control: with it everybody builds from the same sources. Versions change only when you ask for it, with `synd add` or by editing `deps` and running `synd install`.

A version that its author has yanked is not chosen for a project any more, but a lock that names it goes on working.

## Updating

`synd update` chooses anew and says what has changed, such as `~ @ann/colors 1.0.0 -> 1.5.0`. `synd update colors` or `synd update @ann/colors` does it for one package and keeps the others where they are, as far as they suit. It never touches `deps`: when the registry has a newer version than `deps` allows, it says so and names the `synd add` that takes it. With `--dry-run` nothing is downloaded or written.

## Where packages lie

Once for the whole computer, one folder for every version:

| System | Folder |
|---|---|
| Windows | `%LOCALAPPDATA%\APERTURESyndicate\Syndrom Packages\@scope\name\<version>\` |
| Linux and macOS | `~/.synd/packages/@scope/name/<version>/` |

When `SYND_HOME` names a folder, they lie in its `packages/` on every system. On Windows they used to lie in `~/.synd/packages`: the first command that needs them moves that folder to the new place. If it cannot be moved, the locks bring the packages again. The token stays in `~/.synd`.

The hash of an archive is compared before it is unpacked, and archives that would write outside of their folder are refused. Files in this folder are not for editing: a build stops when they have been changed. To get a package anew, remove its folder.

`synd packages` names the folder, the size and every version in it. In a project it begins with the packages of that project:

```text
the packages of this project:
  colors  @ann/colors 1.2.0  may env
  geo     path:../geo        does files, which is not allowed: synd allow geo files
/home/ann/.synd/packages: 1 package, 2.6 KB
  @ann/colors 1.0.0  1.3 KB  no project uses it
  @ann/colors 1.2.0  1.3 KB  used by 2 projects
```

For this `synd` keeps a list of the projects that it has installed or built with packages, in `~/.synd/projects`, and reads their locks. A project whose folder is gone leaves the list. `synd packages clean` removes the versions that no lock of these projects names; `--dry-run` only shows them. It removes nothing that `synd` has not put there and does not follow links. A project that has not been built since Syndrom 3.0 is not in the list yet, so what only it uses counts as unused: its next build downloads it again.

`SYND_REGISTRY` names another registry. Its address begins with `https://`; `http://` is only for `localhost`.

## Your own package

```synx
project
  name "@ann/colors"
  version "1.0.0"
  language "3.2"
  entry "src/lib.synd"
  description "Colours for the terminal"
  license "MIT"
  repository "https://github.com/ann/colors"
  keywords
    - terminal
    - colour
```

`language` is the oldest Syndrom that the package works with, `"3.2"` for a new one. An older Syndrom takes an earlier version of the package by itself. A package written before 3.2 may need a few edits, and `synd fix` makes most of them.

The section `build` is for programs, a package has no use for it: [Tests and projects](start.md#tests-and-projects) shows the icon, the names of the file and `console`, which says whether there is a terminal beside the program.

What the entry marks with `:pub` is what others see. The first part of the name is your name on the site, the second is up to you: small letters, digits and `-`. `README.md` becomes the page of the package.

```sh
synd login               # names a page, there you copy a token and paste it here
synd publish --dry-run   # shows the files and sends nothing
synd publish
```

Before anything is sent, the program is checked. These files stay at home: `out/`, `node_modules/`, everything that begins with a dot (`.git`, `.env`), `*.env`, `*.lock`, `synd.lock.synx` and files of keys, such as `*.pem` and `id_rsa`. Look at the list all the same: what has been published can be downloaded by everybody. A published version never changes; for a correction raise the number.

A file that `embed_text`, `embed_file` or `embed_dir` puts into the program travels with the package, as every file that is not left out. When an embedded file is one of those that stay at home, `publish` refuses and names it.

The section `allow` stays at home too: what you allow the packages in your `deps` is your answer. Whoever takes your package is asked about everything that it does, those packages included.

A package may use other packages of the registry, but not folders on your disk. Its tests and warnings are for you: those who use the package do not see them.

The token lies in `~/.synd/token`, and only you can read that file. It is sent to the registry that it was made for and nowhere else, and lives 30 days.

## Ready ones

| Package | What it is for |
|---|---|
| [`@syndrom/semver`](../packages/semver/README.md) | version numbers and ranges |
| [`@syndrom/csv`](../packages/csv/README.md) | tables in CSV |
| [`@syndrom/ini`](../packages/ini/README.md) | INI files, with their comments kept |
| [`@syndrom/toml`](../packages/toml/README.md) | TOML 1.0 |
| [`@syndrom/markdown`](../packages/markdown/README.md) | Markdown into safe HTML |
| [`@syndrom/colors`](../packages/colors/README.md) | colours in the terminal, width of a text |
| [`@syndrom/table`](../packages/table/README.md) | tables in the terminal |
| [`@syndrom/fuzzy`](../packages/fuzzy/README.md) | similar words and search by a few letters |
| [`@syndrom/noise`](../packages/noise/README.md) | noise in layers for worlds of games |
| [`@syndrom/easing`](../packages/easing/README.md) | curves for animations |
| [`@syndrom/telegram`](../packages/telegram/README.md) | Telegram bots |
| [`@syndrom/discord`](../packages/discord/README.md) | Discord bots |
| [`@syndrom/ai`](../packages/ai/README.md) | Claude and OpenAI-compatible models |
| [`@syndrom/mail`](../packages/mail/README.md) | sending mail by SMTP |
| [`@syndrom/verify`](../packages/verify/README.md) | model checking: every reachable state and the shortest way to break a rule |
| [`@syndrom/mcp`](../packages/mcp/README.md) | a program as a tool for Claude and other assistants (MCP) |
| [`@syndrom/film`](../packages/film/README.md) | films from code: scenes, sound, one frame to try, an mp4 through ffmpeg |

They live in `packages/` of this repository. `bun tools/packages.ts` puts their archives into `out/packages/`, installs each from a registry on this computer, runs its tests and compares the examples of its README with what they print. `bun tools/published.ts` takes everything that is in the registry now, whoever wrote it, and runs its tests with this compiler: a new Syndrom does not come out while a published package fails.
