# Writing Syndrom: a card for an AI assistant

Syndrom is a compiled, statically typed language with no garbage collector. Files end in `.synd`. You have not seen it before, so write only what this page shows, and check the code with `synd check`: the errors say what to write instead.

## Rules of the text

- Indent with **one Tab per level**. Spaces at the start of a line are an error.
- A program starts at `main`. A short file may have no `main`: its code stands at the edge and runs from top to bottom. Comments begin with `//`.
- A function is called **without parentheses or commas**, and a call inside a bigger expression goes in parentheses, except beside `and`, `or` and `!`: `if n > 0 and is_ready n`. No `->` means nothing comes back.

```synd
fn damage base(int) isCrit(bool) false -> int
	if isCrit
		ret base * 2
	ret base

main
	print (damage 10) (damage 10 isCrit: true)
```
Prints: `10 20`.

## Variables, numbers, strings

- `x 5` declares, `x = 6` changes. There is no `let`. A type goes in parentheses: `speed(float) 1.5`. A constant is `LIMIT:const 10`. A variable or a parameter may have the name of a function and hides it in its block.
- Booleans are `true`, `false`, `!x`, `and`, `or`.
- `{expression}` inside a string puts a value in; `{x:.2}`, `{n:>8}`, `{n:,}`, `{n:02x}`, `{n:b}` say how. A literal brace is `{{`.
- Money is `decimal`, not `float`: `price(decimal) 19.90`, with a bound `price(decimal)<0..999.99>`; `price * 3`, `price round 2`, `"4.50" to_decimal or 0`.
- The same answer on every machine is `Fx`, an exact number with steps of 1/65536: `morale(Fx) 0.5`, with a bound `morale(Fx)<0..1>`; `attack * 1.25`, `x.sqrt`, `angle.sin`, `dy.atan2 dx`, `x.round_int`.
- Integer division drops the rest. Overflow and division by zero stop the program; `n.wrap_u8`, … `n.wrap_u64` keep the low bits, `math.wrap_add a b`, `wrap_sub`, `wrap_mul` go round. From `float` to `int`: `x.floor_int`, `x.round_int`, `x.ceil_int`.
- A method of a literal needs parentheses: `("to be").words`, not `"to be".words`.
- From the keyboard: `name input "Name: "`, `age(int)<1..120> input "Age: "` (asked again until it fits). Random: `rand (1..6)`, `rand_float`.

```synd
main
	hp 100
	hp -= 30
	speed(float) 2.5
	name "syndrom"
	print "{hp} {speed} {hp > 0} {name.upper} {name.len} [{speed:>6,.2}]"
	text "to be"
	print ((text.words) join "+") ([1, 2] join ", ")
```
Prints: `70 2.5 true SYNDROM 7 [  2.50]`, `to+be 1, 2`.

## Lists, maps, sets

```synd
main
	xs [5, 3, 8]
	xs add 1
	xs sort
	print xs xs.len xs.sum
	print xs.0 (xs get 9 or -1)
	ages ["Ann" -> 7]
	ages."Bob" = 5
	ages."Ann" += 1
	for name, age in ages
		print "{name}: {age}"
	seen(set<int>)
	seen add 4
	print (seen has 4) (8 in xs)
	for i in 0..<xs.len
		xs.(i) *= 10
	print xs xs.(xs.len - 1)
	print (xs | filter <x % 2 == 0> | map (fn x(int) => x + 1))
```
Prints: `[1, 3, 5, 8] 4 17`, `1 -1`, `Ann: 8`, `Bob: 5`, `true true`, `[10, 30, 50, 80] 80`, `[11, 31, 51, 81]`.

`xs.0`, `xs.(i)` and `ages."Ann"` are the element itself, for reading and for writing; when there is none, the program stops with a message. To ask whether it is there use `get`, which gives an `option`: `xs get i or 0`, `if :age ages get "Ann"`, `match xs get 0`. A field or a method goes right after the element: `heroes.(i).hp -= 5`, `heroes.(i).tags add "x"`. A list cannot grow or shrink inside the loop that goes over it: use `for item:mut in xs` or `for i in 0..<xs.len`.

`field Grid 20 14 0` is a field of cells, 20 across and 14 down (`Grid<int> 20 14` begins with zeros). `field.(x, y)` reads, `field.(x, y) = 5` and `+=` write, and past the edge they stop the program; `field get x y or 0` asks first. `for x, y, cell in field`, `for (nx, ny, cell) in (field near x y)` (`corners: true` for all eight), `field.has x y`, `field fill 0`, `field map f`, `field.width`, `field.height`, `field.rows`, `field.row y`.

## if, match, loops

```synd
main
	for n in 1..5
		if n % 2 == 0
			next
		elif n == 5
			break
		print n
	left 3
	while left > 0
		left -= 1
	kind match 6
		6, 7 -> "weekend"
		1..5 -> "work"
		_ -> "no such day"
	print kind ("yes" if left == 0 else "no")
```

Prints: `1`, `3`, `weekend yes`.

A range includes both ends; `0..<n` stops before `n`. `for n in 0..20 step 10` skips, `(0..3).reverse` counts down, `(1..5) map fn n => n * n` makes a list, `loop` repeats until `break`.

## Structs, enums, methods

What stands in `impl Hero` is called with a dot; without `self` it is `Hero.make`. `trait Name` and `impl Name for Hero` are for what several types can do; a function of a `trait` may have a body, for the types that write none. `fn + self other(Vec) -> Vec` in `impl` gives a type its `+` (also `- * / %`), `get` and `set` give `grid.(x, y)`; `==` and `<` come from `Eq` and `Ord`.

```synd
struct Hero
	name(str)
	hp(int)<0..100> 100

impl Hero
	fn speak self:ref -> str
		ret "{self.name}: {self.hp}"

	fn hurt self:mut amount(int)
		self.hp = (self.hp - amount) max 0

enum Move
	Step dx(int)
	Wait

fn heal hero(Hero):mut
	hero.hp = 100

fn describe move(Move) -> str
	match move
		Move.Step dx -> ret "step {dx}"
		Move.Wait -> ret "wait"

main
	hero Hero "Lyra"
	heal hero:mut
	hero:mut.hurt 25
	print hero
	print hero.speak (describe (Move.Step 2)) (describe Move.Wait)
```
Prints: `Hero(name: "Lyra", hp: 75)`, `Lyra: 75 step 2 wait`.

A branch of several lines is a block below its pattern: `Move.Step dx`, and the lines one Tab deeper. `print` and `{…}` show a value of any type; `impl Display for Hero` changes how. `<0..100>` is a bound the value never leaves; of a `str` and a `list` it is the length: `nick(str)<1..20>`, `team(list<Hero>)<max:5>`. `struct Board<N>` with `cells(array<int, N>)` takes a size: `Board<16>`, `Grid<SIDE>`; inside `N` is a number. `type Act func<mut World, int, unit>` outside of functions is a second name of a type, `type Pairs<T> list<(T, T)>` one with a parameter; `(int, str)` is the type of a tuple, and the last type of `func<…>` is its result. A function in a field is called with its arguments, `w.act x`; `w.act clone` is a copy of the function itself (one that has captured nothing), and it is needed before `act w:mut`. `std/mem` has `mem.Pool<Enemy>` (`add` gives an `Id`, `get id` an option; both go into `:json` and `:synx` structures) and `mem.Arena` (`put`, `reset`) for games, `std/simd` has `f32x4`. `hero with hp: 40` is a changed copy.

`fn evens limit(int) -> gen<int>` with `yield n` in it gives values one by one: `for n in evens 10`, `(evens 10).to_list`. One that looks at a parameter says so: `-> gen<ref Enemy>:ref<self>`.

## Errors

A function that can fail is `fn:safe`, and every call of it says `:safe` (handle it here) or `:pass` (hand it to the caller, only inside `fn:safe`). `fail` makes the error.

```synd
fn:safe parse_age text(str) -> int
	age text.to_int:pass
	if age < 0
		fail Error "age" "age cannot be negative"
	ret age

main
	print (parse_age:safe "42" or 0)
	match parse_age:safe "-5"
		ok age -> print age
		err why -> print "error: {why}"
	text "x"
	size text.to_int:safe
		on_fail _
			recover 0
	print size
```
Prints: `42`, `error: age cannot be negative`, `0`.

There are no exceptions. After `or` you may also leave: `name names get 0 or ret`, `job jobs.pop or break`.

## Who owns a value

Every value has one owner. Text, lists and structs are lent for reading unless a marker says otherwise, **on the parameter and in the call**: `:mut` may change it, `:own` takes it for good. In the call `:own` may be left out: the last use of a variable gives it away, and a later use is an error. `clone` makes a copy.

```synd
fn put bag(list<str>):mut item(str):own
	bag add item

fn weigh bag(list<str>):own -> int
	ret bag.len

main
	bag ["sword"]
	rope "rope"
	put bag:mut rope
	spare bag clone
	print (weigh bag)
	print spare
```
Prints: `2`, `[sword, rope]`.

To store a lent value, store a copy: `list add (item clone)`. `if :part xs.view 2 5` looks at a part of a list without a copy, and `part` is used like a list that cannot change. `defer print "bye"` runs when the block ends, however it ends.

## Tasks

```synd
fn square n(int) -> int
	sleep 10
	ret n * n

main
	job task square 3
	numbers chan<int> 2
	task
		for n in 1..3
			numbers send:pass n
		numbers close
	for n in numbers
		print n
	print (await job or 0)
```

Prints: `1`, `2`, `3`, `9`.

A task ends with the function that started it, so keep the job and `await` it there. `task:parallel` runs on another core, `numbers map_parallel slow` uses them all; share data with `chan`, `mutex`, `atomic`. `every 5_s` repeats the block under it.

## Files and JSON

```synd
struct:json Settings
	volume(int) 50
	theme(str) "dark"

main
	save "settings.json" (Settings 80 "light")
		on_fail err
			print err
	again Settings:load "settings.json" or (Settings)
	print again (to_json:safe again or "")
```
Prints: `Settings(volume: 80, theme: "light") {"volume":80,"theme":"light"}`.

The end of the name says the format, `.json` or `.synx`, and the struct needs that mark, `:json` or `:synx`; `list<Note>:load "notes.json"` reads a list. `Settings:from_json:safe text` reads a text. `read_file:safe`, `read_lines:safe`, `write_file:safe`, `append_file:safe` are built in too, `read_bytes:safe` and `write_bytes:safe` do the same with bytes, a `buf<u8>`; `use std/fs` has folders and `fs.remove:safe`. Binary formats: with `use std/io`, `r io.reader (read_bytes:pass "a.dat")`, then `r.u32:pass`, `r.i16:pass`, `r.f32:pass`, `r.text:pass 8`, `r.skip:pass 4`, `r.seek:pass 0`, `r.left`; the other way `w io.writer`, `w.u32 5`, `w.text "END"`, `write_bytes:safe "a.dat" w.to_buf`; `order "big"` puts the highest byte first.

## A server

```synd check
use std/net

struct:json Note
	text(str)

main
	server 8080
		route get "/hello/{{name}}" req
			name req.params get "name" or "friend"
			ret "Hello, {name}!"
		route post "/notes" req
			note Note:from_json:pass req.body
			ret json_response note 201
```

A form of a page: `form req.form:pass`, then `form.text "who"` and `form.file "photo"` (an `option`; a file has `name`, `kind`, `data`). `static "/" "public"` in the block serves a folder; `ret (file_response "a.mp3")` one file, or `(file_response data "a.csv" download: true)` a `buf<u8>`. `Ctrl+C` stops it and the code after the block runs. For a window and a game use `std/gpu` (2D in pixels; 3D with `gpu.camera (vec3 4 3 6) (vec3 0 0 0)`, `gpu.draw_cube at 1.0 red`, `gpu.load_mesh:pass "ship.glb"`), for buttons and fields `std/ui` (both on Windows and Linux). A stranger's text goes into a page through `text.escape_html` of `std/text`.

## Tests

Tests stand next to the code; `synd test` runs all of them. `assert a == b` shows both sides when it does not hold; a message may follow after a comma. A test with parameters runs 200 times with different values: numbers (`share(Fx)<0..1>` and `price(decimal)` too), `bool`, `str`, lists, maps, sets, `option`, structs and enums; when it fails, it shows the simplest values that fail at the same place. In a `test:instant "…"` waiting (`sleep`, `timeout`, `every`) takes no time, and the tasks take turns in 200 different orders.

```synd test
test "doubles are even" n(int)<0..1000>
	assert (n * 2) % 2 == 0, "{n} doubled is odd"
```

To look at values while you search for a mistake write `dbg hp (x + 1)`: it prints `hp = 5, x + 1 = 3 (main.synd:12)` to stderr. Remove it afterwards. What a passing test prints is shown by `synd test --output`. In a big project `synd test --changed` runs only the tests that the edits since the last run reach.

## Projects and packages

A project is a folder with `project.synx`; the code is in `src/main.synd` (a library: `src/lib.synd`). `use game/hero` opens `game/hero.synd` from that folder, and `fn:pub` opens a function to other files, called `hero.name`. `struct:pub Hero` opens a struct with all its fields, and `:private` after a field closes that one.

`synd add @syndrom/semver` writes the package into `deps` of `project.synx`, then:

```synd
use pkg/semver

main
	print (semver.is_version "1.4.0") (semver.suits:safe "1.4.0" "^1.2.0" or false)
```
Prints: `true true`.

`synd add` asks before it takes a package that reads files, goes to the network, starts programs, reads environment variables or calls C. Without a terminal write the answer yourself: `synd add @ann/web --allow net,env`. It stands in `project.synx` as `web "net env"` in the section `allow`, and `synd allow web net env` changes it. Error E9001 means that a package does more than that line says.

## The synd command

| Command | Does |
|---|---|
| `synd new <name> [--template console\|game\|server\|window\|library]` | a new project |
| `synd run`, `synd build [--release]` | run, make a program |
| `synd check` | errors and warnings only |
| `synd test [--changed]`, `synd fmt`, `synd lint` | tests, one code style, suspicious places |
| `synd build --target wasm-rules` | the rules of a game: its functions stand under `extern host "game"`, yours are `fn:export`, a fraction is an `Fx`; in a mod `use before` gives what your function has replaced, `before.growth 1` |
| `synd add`, `synd allow`, `synd remove`, `synd install`, `synd publish --dry-run` | packages |
| `synd bind x.h --lib x.dll` | the `extern "c"` module of a C library |
| `synd doc std/fs`, `synd doc list` | help on a module or a type |

## What does not exist here

| You may write (Python, Rust, C++) | Write |
|---|---|
| `f(a, b)`, `x.push(1)` | `f a b`, `x add 1` |
| `x = 5` for a new variable, `let`, `auto` | `x 5` |
| `def`, `function`, `-> None` | `fn name a(int) -> int`, no `->` when nothing comes back |
| `return`, `continue`, `else if`, `switch` | `ret`, `next`, `elif`, `match` |
| `None`, `null`, `not` | `none` and `some x` of `option<T>`, `!` |
| `range(n)`, `for (i = 0; i < n; …)` | `for i in 0..<n` |
| `len(xs)`, `str(n)`, `f"{n}"` | `xs.len`, `"{n}"` |
| `xs[i]`, `{"a": 1}` | `xs.(i)`, or `xs get i or 0` when it may be missing, `["a" -> 1]` |
| `try`/`except`, `throw`, `?` | `:safe`, `:pass`, `on_fail`, `or`, `fail` |
| `class`, inheritance | `struct`, `impl`, `trait` |
| `&x`, `&mut x`, `std::move` | nothing, `x:mut`, nothing or `x:own` |
| `lambda x: x * 2`, `\|x\| x * 2` | `fn x => x * 2` in a call, `fn x(int) => x * 2` in a variable |
| `a ? b : c` | `b if a else c` |
| `async`/`await`, threads | `job task f x`, `await job` |
| `x ** 2`, `"-" * 20` | `x pow 2`, `"-".repeat 20` |
| global variables, `new`, `delete`, `null` pointers | parameters, `Type a b`, nothing |
