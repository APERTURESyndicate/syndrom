# Hot reload

A function marked `:hot` changes in a running program: you fix the code, save the file, and the next call already goes into the new version. The program's data stays.

```synd
struct Hero
	x(float)
	speed(float) 120.0

fn:hot move hero(Hero):mut time(float)
	hero.x += hero.speed * time
```

```
synd run --hot            # build, run and watch the files
```

`hot_reload true` in the `project` section of `project.synx` does the same: then `synd run` is enough. With `--release` this line has no effect, while the `--hot` flag does. In an ordinary build the marker changes nothing and costs nothing.

## What happens on an edit

1. `synd` checks the whole program. If there is an error, it prints it, and the program goes on with the old code.
2. All `:hot` functions and everything they call are built into a separate library. This usually takes 0.2–0.5 s.
3. The program sees the library no later than 0.1 s after it appears and takes it at the next call of a `:hot` function from the rest of the code.

A call runs entirely in one version: if a `:hot` function calls another, there will be no replacement between them. Whoever is already inside the old version finishes in it. Old libraries are not unloaded, so strings, functions and `dyn` values from them stay valid.

## The interface

A `ui:hot Name` component changes the same way: save the file, and in the next frame the window draws the new tree, with the new handlers. The data it shows and edits stays.

Focus, scrolling, the cursor and undo in a field live with the element and hold on to its place in the tree: the kind of the element and which one it is among the same ones under the same parent, or its `key`. The place in the file does not matter. While the place is the same, all of this stays; an element in a new place (for example, a field that has moved inside a `row`) starts over.

A component without the marker that is drawn inside a `ui:hot` one comes along with it.

## What cannot be changed on the fly

- **Parameters, the result and the types visible through them.** For a component these are its parameters. An extra field in `Hero` means another size, and the new code would read the old data wrongly. `synd` names the function and keeps the old version; a restart is needed.
- **Code outside `:hot`.** `main` and everything called from outside `:hot` works the old way until a restart; `synd` says so.
- **Removing a `:hot` function or its marker.** The program still calls it, so `synd` names the function and keeps the old version.
- **Constants and helpers** change only where a `:hot` function itself takes them.
- A `:hot` function has no type parameters and cannot be `:comptime`, `:shader` or `:export`.

Old data is not carried over into a new structure.

## In parts: for editors

```
synd build --hot main.synd                      # out/main.exe, which waits for replacements
synd build --plugin main.synd --out new/1.dll   # all the :hot functions as a separate library
```

A program started with `SYNDROM_HOT=<folder>` takes `1.dll`, `2.dll` and so on from there (`.so` on Linux). A file must appear whole: write it under another name first, then rename it. A library is connected only if the same compiler built it and all the `:hot` functions look the same from outside; otherwise the program writes the reason to stderr and stays on the old version. Libraries are not signed, only these two conditions are checked.

Such a library is ordinary machine code with the rights of the program itself. It is no place for other people's code; for that there is [`std/plugin`](std-plugin.md).

Works on Windows and Linux, not on macOS and WebAssembly.
