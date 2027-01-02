# The compiler in Syndrom itself

The `self/` folder is the same compiler as the one in `compiler/src`, written in Syndrom. A `synd` built from `self/` builds itself and produces the same code, byte for byte, as the TypeScript compiler, which is needed only for the first step. The files, functions and error texts repeat the TypeScript version one to one. When you change the language, change both versions at once: `test/self-*.test.ts` compares them on every program.

`bun run build` goes the whole way: TypeScript builds `self/`, the resulting compiler builds itself once more, the two files are compared, and the finished one lands in `out/release/` together with the library.

Building: `cd self && bun ../compiler/src/cli.ts build main.synd --release --out out/synd.exe`. Checking one module:
`bun ../compiler/src/cli.ts check sema/solve.synd` (silence means all is well).

## Data

- **Numbers instead of references.** Functions, types, contracts, variables, labels and frames are numbers in tables. `sema/defs.synd` holds the tables of declarations (`Defs`), they do not change after collection. `sema/types.synd` is a type as a value (`==` and a `map` key work by themselves). `sema/hir.synd` is the tree after the type check, `sir/sir.synd` is the intermediate code.
- **One state.** `sema/program.synd`: `Program` goes through all the parts under the name `s`, always `s(Program):mut`. `defs` lies in a `shared`: a function starts with `defs s.defs clone` and can hold references into the tables while it changes `s`.
- **Calls upward.** Modules cannot refer to each other in a circle, so a lower part calls an upper one through `Late` (`p.expr s:mut it want`, `p.sir_of s:mut id`, `p.evaluate …`). If one more such call is needed, add a field and a wrapper.
- **Contracts.** `sema/solve.synd`: `solve.has s.facts:mut s.defs type contract`; `facts` and `defs` are different fields and can be borrowed together. If `defs` has already been taken into a variable: `solve.has s.facts:mut defs type contract`.
- **Errors.** A function that may give up returns `result<T, diag.Wrong>`: `ret err (wrong span "text")` with a small local `wrong`, and from there the error goes through `:pass`. `p.keep s:mut got` writes it into the report (this is `attempt`), `diag.quiet span` means "already reported" (`failQuietly`).
- **Tables.** `table.at items number`, `table.edit items:mut number`, `table.put items:mut number value` when the entry must be there.
- **Habits.** `habits.synd` holds words and signs from other languages and the answer to each one (`let` → how a variable is created, with the line `x 5`). The table is the same as in `compiler/src/habits.ts`; the cases with the expected advice are in `test/self/habits.ts`.
- **Numbers.** `wide.synd` is 128-bit integers instead of `bigint`.
- **Voice.** Everything `synd` says goes through `voice.synd` (`compiler/src/voice.ts`): words from a foreign package, the registry or a manifest can neither recolor the terminal nor start a line of their own. Do not add a direct `print` or `io.print_err` with foreign text. A message is one line; if there are more, the next ones start with a space.
- **Packages.** `packages/` is the registry, the choice of versions, the archive and the commands `add … logout`. Both compilers share the cases in `test/registry-cases.ts`; the fake registry is `test/fake-registry.ts`.

## Comparison with TypeScript

| Command | What it compares |
|---|---|
| `bun tools/self-build.ts` | three generations of the compiler: the files must coincide |
| `bun tools/self-output.ts [parts of paths] [--system windows-x64,linux-x64,macos-arm64,wasm] [--profiled \| --hot]` | the finished text for LLVM and the errors, from file to end |
| `bun tools/self-types.ts [parts of paths] [--tests \| --library] [--fuzz 400 31]` | the trees after the type check; `--fuzz` spoils programs at random |
| `bun tools/self-texts.ts [fmt\|lint\|doc\|page]` | the formatter, the linter, the help |

All of them take `self/out/synd.exe` (another file goes in `SYND_SELF`) and understand `--part 1/4`, to run side by side. The tests of the commands run with this compiler too: `SYNDROM_SELF=1 bun run test cli project`. `test/self-linux.test.ts` builds it for Linux and checks it there, in WSL: the commands, Ctrl+C, the built programs and the same text for LLVM. `test/self-macos.test.ts` does the same on a Mac, and runs the tests of the library there.

## Checking parts

`bun tools/self-world.ts program.synd out.json` writes a checked program (tables, trees, intermediate code, build-time values) to JSON of exactly the same shape as the Syndrom structures, with a `.ll` next to it. `self/debug/world.synd` reads it: `world.read`, `world.program_of`. So each part is checked before the parts in front of it are ready: it takes from the JSON what they would give, and is compared with what TypeScript gave. `bun tools/json-diff.ts a.json b.json` shows the differences. The numbers of variables and labels in the JSON go in the order of first occurrence.

The commands for comparison live in `self/main.synd` (`synd debug …`), the checks themselves are in `test/self*.test.ts`; the set of programs is `conformance/run`, `conformance/std`, `bench/src`.

## Evaluation at build time

`self/interp/` is a machine that executes the intermediate code while the program is being built; its state is `s.machine`. `prepare.synd` lays out a function with its types substituted into flat operations (`code.synd`) with ready offsets in the frame, once; `machine.synd` turns a `match` loop and knows nothing about `Program`. Whatever an operation is missing (a function is not ready yet, a `dyn` table is needed), the loop stops there; `run.synd` prepares what is missing, writes the answer into the operation itself and continues from it. The check of a function met for the first time may itself start an evaluation: it takes frames above the occupied ones. `evaluate.synd` is what goes into `Late.evaluate`, `freeze.synd` turns the result into `StaticData`.

`bun tools/self-interp.ts [--whole] [--nests] [parts of paths]` compares with TypeScript every evaluation of the programs: the values, data with references, the texts and the places of stops. With `--whole` both machines also execute the tests and `main` up to the first call to the system, with `--nests` the new machine computes something unrelated at every function met for the first time.

## The second check

`driver/again.synd` is `synd check`, `driver/passed.synd` is `synd test --changed`, `lsp/carry.synd` is the editor. What they have in common:

- **A file is an outline and bodies** (`driver/pieces.synd`). The same outline means the same declarations, so a body with the same text need not be read. Functions `:comptime` and `:inline`, shaders and functions with `yield` have no body of their own: others look into it.
- **Only a silent body is left out.** A body about which anything was said is checked every time, so its lines are always right. The same goes for one that has asked for something besides declarations: a value computed at build time, an embedded file. `Again` in `sema/program.synd` counts that; a new thing of this kind has to add to `s.again.reaches`.
- **When in doubt, from the beginning.** A plan that turns out to be wrong is thrown away with everything that was found by it.
- **The store** (`driver/pages.synd`) is `SYND_HOME/checks`: a page belongs to one question, knows its own hash and gets its name in one step. It is kept for a week, and never takes more than 256 MB.

`SYNDROM_AGAIN=show` prints what was done, `SYNDROM_AGAIN=off` leaves nothing out, `off show` does both. `test/self-again.test.ts` and `test/self-lsp-again.test.ts` compare the two after random edits; `SYNDROM_EDITS=10` makes ten times as many and `SYNDROM_SEED=7` other ones.

The TypeScript compiler has `synd test --changed` with the same answers, and always checks the whole program.

## Style

Functions are `snake_case`, fields and variables `camelCase`, booleans `isX`/`hasX`, types start with a capital letter. Comments are short, in English, only the "why". Free functions, not methods. Module aliases are short: `sema/types as t`, `sema/defs as d`, `sema/program as p`, `sir/sir as mid`, `parse/ast`. Code is ported by meaning, not line by line: `match` instead of chains of `kind ===`, loops instead of `flatMap`. Files are UTF-8 without BOM, lines end with `\n`, the indent is a Tab.

Speed matters: the compiler builds itself. Do not copy lists and trees without need (`ref`, `shared`), do not search linearly for what is asked thousands of times.

## The language: what is easy to forget

- A call inside an expression is always in parentheses: `if (f a) == (g b)`, `ret some (f a)`, `!(is_x a)`. A method without arguments can go without parentheses: `xs.len`, `text.is_empty`. After a string or list literal a method is in parentheses too.
- Passing: a plain parameter of simple types is a copy, of the others a reference. `x(T):own` takes away (at the call the last use of a variable gives it, without a mark), `x(T):mut` changes (at the call `f x:mut`). A field of a structure is not given away on its own: `x.field clone`, `mem.take x.field:mut` (`std/mem`: `take`, `replace`, `swap`) or `match x:own` with a structure pattern.
- `x clone` for a `ref shared<T>` copies the `shared`. A copy of the `T` itself goes through a typed function: `t.copy`, `t.list_of`, `hir.copy`. A `shared<T>` fits where a `ref T` is expected.
- Returning a reference: `-> T:ref<defs>`, `-> T:mut<items>`, `-> option<ref T>:ref<defs>`. The type is `ref T`, `mut T`.
- `match`: a branch `pattern -> one action`; a branch with a block has no arrow, the block is on the next line, one Tab deeper. Variants with one answer are joined by a comma: `A, B -> …`. On the right side of a line `match` gives a value. `match x:own` gives out the parts; its last branch can only be `_`. `match x:mut` changes the parts in place.
- One block: `:found table.at items 0`, `if :found maybe`, `while :job jobs.pop`. The name ends with the block.
- Loops: `for item:ref in items`, `for at, item:ref in items` (the number first), `for item:own in items:own`, `for i in 0..n` (both ends included), `while`, the endless `loop`; `next`, `break`.
- `items.3`, `items.(i)` and `map.(key)` are the element itself, and the program stops when there is none; `items get i` and `map get key` give an `option`: `items get i or fallback`. `slice start count`, `span from to`.
- `map`: `set`, `del`, `has`, `get`, `get_mut`, `get_clone`; the order of insertion is kept. There is no literal; an empty one is created by the line `seen(map<str, int>)`. Lists: `add` (also with a list), `pop`, `reverse`, `sort`, `unique`, `index_of`, `set_at`, `remove_at`, `join`. The first and the last are `items.0`, `items.(items.len - 1)`.
- Texts: `"{x}"`, `{{` and `}}`; `text.len` is characters, `text.bytes` bytes; `starts`, `ends`, `has`, `split`, `add`.
- Closures: `fn x(int) => x + 1`, `fn s(mut Program) id(ref T) => f s:mut id`, `fn capture [x:own] …`. The type of a function is `func<A, B, Result>`.
- Words that cannot be taken as names: `raw next drop on task select test unit use ret main match fail pass trait`. The name of a variable cannot coincide with a function or a module of the same file. An unused name begins with `_`.
- Tuples: `fn f -> int, bool`, `ret a, b`, `a, b f x`. `ret ok (a, b)`.
- `fn:pub f<T:Eq> items(list<T>)`; type parameters at a call: `f<T> x`.
- Arithmetic checks overflow (it ends the program). There are no shifts: divide and multiply; unsigned is `u64`.
- `:json` on a structure gives `to_json:safe` and `Type:from_json:safe`.
- Your own structures get methods only through a `trait`; in `self/` this is not needed.
- The [introduction](start.md) describes the language, the library is `std/` (`synd doc std/fs`), the guide to it is `docs/std-guide.md`. Good examples of style are `self/parse/parser.synd` and `self/sema/solve.synd`.

If the language cannot do something or the compiler is wrong about a correct program, that is a finding: fix `compiler/` or `std/` in a separate commit with a check in `conformance/`, and do not set up workarounds in `self/`.
