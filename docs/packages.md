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

`synd add` writes one line into `project.synx`, downloads the package together with those it needs, and writes `synd.lock.synx`.

## Commands

| Command | What it does |
|---|---|
| `synd add @ann/colors` | takes the newest version and writes `^` with it into `deps` |
| `synd add @ann/colors@1.2.0` | takes exactly this version |
| `synd add @ann/text-width --as width` | gives the package another name in your code |
| `synd remove colors` | takes the line out of `deps`, and out of the lock what nobody needs any more; `@ann/colors` works too |
| `synd install` | downloads what the lock names; without a lock, or with changed `deps`, chooses versions first |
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

`synd add` and `synd remove` change only their own line: comments, order and spaces of the file stay.

A project has one version of each package. When two packages ask for versions that do not go together, `synd` says who asks for what:

```text
synd: no version of @z/core suits everybody:
  project.synx asks for ^1.0.0
  @a/one 1.0.0 asks for ^2.0.0
  the registry has 2.0.0, 1.2.0, 1.0.0
```

Packages cannot use each other in a circle.

## The lock

`synd.lock.synx` holds the exact versions and the hashes of their archives. Put it under version control: with it everybody builds from the same sources. Versions change only when you ask for it, with `synd add` or by editing `deps` and running `synd install`.

A version that its author has yanked is not chosen for a project any more, but a lock that names it goes on working.

## Where packages lie

Once for the whole computer, in `~/.synd/packages/@scope/name/<version>/`. `SYND_HOME` names another folder instead of `~/.synd`. The hash of an archive is compared before it is unpacked, and archives that would write outside of their folder are refused. Files in this folder are not for editing: a build stops when they have been changed. To get a package anew, remove its folder.

`SYND_REGISTRY` names another registry. Its address begins with `https://`; `http://` is only for `localhost`.

## Your own package

```synx
project
  name "@ann/colors"
  version "1.0.0"
  language "1.0"
  entry "src/lib.synd"
  description "Colours for the terminal"
  license "MIT"
  repository "https://github.com/ann/colors"
  keywords
    - terminal
    - colour
```

`language` is the oldest Syndrom that the package works with: `"1.0"`, or `"1.0.1"` when it needs something of that version. Every later 1.x builds it too.

What the entry marks with `:pub` is what others see. The first part of the name is your name on the site, the second is up to you: small letters, digits and `-`. `README.md` becomes the page of the package.

```sh
synd login               # names a page, there you copy a token and paste it here
synd publish --dry-run   # shows the files and sends nothing
synd publish
```

Before anything is sent, the program is checked. These files stay at home: `out/`, `node_modules/`, everything that begins with a dot (`.git`, `.env`), `*.env`, `*.lock`, `synd.lock.synx` and files of keys, such as `*.pem` and `id_rsa`. Look at the list all the same: what has been published can be downloaded by everybody. A published version never changes; for a correction raise the number.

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

They live in `packages/` of this repository. `bun tools/packages.ts` puts their archives into `out/packages/`, installs each from a registry on this computer, runs its tests and compares the examples of its README with what they print.
