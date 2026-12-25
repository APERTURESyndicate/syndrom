# First steps in Syndrom

A half-hour introduction that takes you from your first program to tasks and a server. An automated test builds and runs every example on this page, so they work. For a reference on a standard module, run `synd doc` with its name, for example `synd doc std/fs`. `synd doc core` lists what every program has without `use`, and `synd doc int` or `synd doc list` tells what a type can do.

## Your first program

A file named `hello.synd`:

```synd
main
	name "world"
	print "Hello, {name}!"
```

```text
Hello, world!
```

`synd run hello.synd` runs it. `synd build hello.synd --release` makes a standalone `.exe`. Indent with one Tab per level; you cannot indent with spaces. In a short program you can leave out `main`: put `!script` on the first line and write the code without indentation.

## Variables and calls

```synd
main
	hp 100
	hp -= 30
	speed(float) 1.5
	isAlive hp > 0
	print "{hp} {speed} {isAlive}"
	print (hp max 85)
	title "syndrom"
	print "{title.upper} {title.len}"
```

```text
70 1.5 true
85
SYNDROM 7
```

- `name value` creates a variable, and `name = value` changes it. A type goes in parentheses right after the name. Usually you do not need one.
- You call a function without parentheses or commas: `rand (1..6)`. A method goes after the value: `text.trim`, `xs add 5`. When a call is inside another expression, put it in parentheses: `print (hp max 85)`.
- Integer division drops the remainder. Overflow and division by zero stop the program and report where it happened, instead of giving a wrong number.
- `float` becomes `int` only when it is whole: `x.to_int:safe` refuses 2.5, so choose the rounding first: `x.floor.to_int:safe`, `ceil` or `round`.
- `"{price:.2}"` writes a fractional number with two digits after the point.

## Conditions and loops

```synd
main
	for n in 1..15
		if n % 15 == 0
			print "FizzBuzz"
		elif n % 5 == 0
			print "Buzz"
		elif n % 3 == 0
			print "Fizz"

	left 3
	while left > 0
		left -= 1
	loop
		left += 1
		if left == 2
			break
	print left
```

```text
Fizz
Buzz
Fizz
Fizz
Buzz
Fizz
FizzBuzz
2
```

A range includes both ends: `1..3` is 1, 2, 3. Use `next` to skip to the next step of a loop.

`step` takes every tenth number, and `in` asks whether a value is in a range or a list; `!in` is the opposite. To count down, write `(0..20).reverse`.

```synd
main
	for n in 0..20 step 10
		print n
	age 30
	print (age in 18..65)
	print ("tea" in ["coffee", "water"])
```

```text
0
10
20
true
false
```

### One value or another

A value can be chosen on the spot: the first one when the condition holds, otherwise the one after `else`. Only the chosen value is worked out.

```synd
main
	hp 30
	print ("alive" if hp > 0 else "out")
	mood "fine" if hp > 60 else "hurt" if hp > 0 else "out"
	print "Lyra is {mood}"
	print (5 * (2 if hp < 50 else 1))
```

```text
alive
Lyra is hurt
10
```

Inside a call the choice goes in parentheses. What is done only sometimes, with no second value, goes under a line with `if`.

### A variable for one block

A name with a colon in front lives until the end of its block, then the value is freed and the name is gone. It may repeat a name from outside without touching it.

```synd
main
	team ["Lyra", "Bo"]
	for name in team
		:line "{name} joins"
		print line

	if :first team.0
		print "first: {first}"
	if :third team.2
		print "third: {third}"
	else
		print "nobody else"

	jobs ["sweep", "cook"]
	while :job jobs.pop
		print job
```

```text
Lyra joins
Bo joins
first: Lyra
nobody else
cook
sweep
```

In `if`, `elif` and `while` the value on the right may be absent: the branch runs only when there is one, and it has it under the name. A value that has to outlive the block goes into an ordinary variable.

## Functions

```synd
fn damage base(int) crit(bool) false -> int
	if crit
		ret base * 2
	ret base

fn divide a(int) b(int) -> int, int
	ret a / b, a % b

main
	print (damage 10)
	print (damage 10 true)
	whole, rest divide 17 5
	print "{whole} and {rest}"
```

```text
10
20
3 and 2
```

An argument can be given by name, in any order after the ones without names: `damage 10 crit: true`.

## Lists, maps, and sets

```synd
main
	xs [5, 3, 8]
	xs add 1
	xs sort
	print xs
	print "{xs.len}, sum {xs.sum}"
	for at, x in xs
		if at == 0
			print "first: {x}"

	ages(map<str, int>)
	ages set "Ada" 30
	ages set "Ben" 25
	print (ages.("Ada") or 0)
	print (ages.("Eve") or 0)
	for name, age in ages
		print "{name}: {age}"

	seen(set<int>)
	seen add 7
	print (seen has 7)
```

```text
[1, 3, 5, 8]
4, sum 17
first: 1
30
0
Ada: 30
Ben: 25
true
```

There may be no element at a given index or key, so `xs.0` and `ages.("Ada")` give you an `option`. You unwrap it with `or fallback`, with `if :age ages.("Ada")` or with `match`.

When there is nothing to fall back on, leave right after `or`: `break` and `next` leave the loop or its step, `ret` leaves the function.

```synd
fn first_long names(list<str>) -> str
	name (names | find <x.len > 3>) or ret "nobody"
	ret name clone

main
	jobs ["sweep", "cook"]
	loop
		job jobs.pop or break
		print job
	print (first_long ["Bo", "Lyra"])
	print (first_long ["Bo"])
```

```text
cook
sweep
Lyra
nobody
```

## Your own types

```synd
struct:debug Hero
	name(str)
	hp(int)<0..100> 100

enum Move
	Step dx(int) dy(int)
	Attack target(str)
	Wait

fn describe move(Move) -> str
	match move
		Move.Step dx dy -> ret "step by {dx}, {dy}"
		Move.Attack target -> ret "attack: {target}"
		Move.Wait -> ret "waiting"

main
	hero Hero "Lyra"
	hero.hp -= 25
	print hero
	print (describe (Move.Step 1 -2))
	print (describe Move.Wait)
```

```text
Hero(name: "Lyra", hp: 75)
step by 1, -2
waiting
```

`match` must cover every variant: a missing one is a build error. `<0..100>` is a bound that the field never crosses. The compiler proves what it can, and the rest is checked while the program runs. A function that takes `:mut` may not know about the bound, so the value is checked after the call and only then stored in the field. You also cannot take a reference to such a field if the reference would stay alive.

A branch can have a condition: `some name if name.len > 3 -> …`. Until the branch is chosen, the condition can only look at the value.

Several variants share a branch when they are separated by commas, and `match` can give a value:

```synd
main
	day 6
	kind match day
		6, 7 -> "weekend"
		1..5 -> "work"
		_ -> "no such day"
	print kind
```

```text
weekend
```

Fields can be named when you create a value, and `with` makes a copy where only the named fields differ:

```synd
struct:debug Hero
	name(str)
	hp(int) 100
	gold(int) 0

fn box width(int) height(int) 1 depth(int) 1 -> int
	ret width * height * depth

main
	hero Hero "Lyra" gold: 5
	rich hero with gold: 500
	print hero
	print rich
	print (box 4 depth: 3)
```

```text
Hero(name: "Lyra", hp: 100, gold: 5)
Hero(name: "Lyra", hp: 100, gold: 500)
12
```

## When something can fail

A function marked `:safe` returns either a value or an error. You cannot forget about the error: you have to decide what to do with it right where you call the function.

```synd
fn:safe parse_age text(str) -> int
	age text.to_int:pass
	if age < 0
		fail Error "age" "age cannot be negative"
	ret age

main
	print (parse_age:safe "42" or 0)
	print (parse_age:safe "forty" or 0)

	match parse_age:safe "-5"
		ok age -> print age
		err why -> print "error: {why}"

	written "12"
	size written.to_int:safe
		on_fail err
			print err
			recover 0
	print size
```

```text
42
0
error: age cannot be negative
12
```

- `:pass` hands the error to the caller. It works inside an `fn:safe`.
- `or` supplies a fallback value, `on_fail` runs a block, and `match` handles both cases.

### All or nothing

`undo` keeps a copy of what you name. If the block is left with an error, everything named goes back to what it was; any other way out keeps the changes.

```synd
struct Hero
	gold(int)
	items(list<str>)

fn:safe buy hero(Hero):mut item(str) price(int)
	undo hero
		hero.items add (item clone)
		hero.gold -= price
		if hero.gold < 0
			fail Error "shop" "not enough gold for {item}"

main
	hero Hero 50 []
	buy:safe hero:mut "sword" 40
		on_fail err
			print err
	buy:safe hero:mut "shield" 30
		on_fail err
			print err
	print "{hero.gold} {hero.items}"
```

```text
not enough gold for shield
10 [sword]
```

Name only what the block changes: `undo hero.gold, shop.stock` copies two numbers and not the whole hero. Files, the network and what has been printed are not taken back.

## Who owns a value

There is no garbage collector. Every value has one owner and is freed when the owner is done. Numbers are copied automatically, while strings, lists, and structs are passed by reference for reading. You state anything else with markers:

```synd
struct Bag
	items(list<str>)

fn count bag(Bag) -> int
	ret bag.items.len

fn pack bag(Bag):mut item(str)
	bag.items add (item clone)

fn burn bag(Bag):own -> int
	ret bag.items.len

main
	bag Bag ["sword"]
	pack bag:mut "shield"
	print (count bag)
	spare bag clone
	print (burn bag:own)
	print spare.items
```

```text
2
2
[sword, shield]
```

- With no marker, a function only reads the value. With `:mut` it can change it. With `:own` it takes the value for good.
- You write the marker both on the parameter and in the call, so the change is visible where it happens.
- `clone` makes a copy. The compiler does not let you use a value you have given away.
- A function can return a reference to a part of its parameter instead of a copy. The marker names the parameter: `fn items_of bag(Bag):ref -> list<str>:ref<bag>`, and inside it `ret bag.items`.

To make something happen however the function exits, write it up front: `defer print "done"` runs after `ret`, after an error, and on `exit`.

## Generic functions and contracts

```synd
trait Shape
	fn area self:ref -> float

struct Circle
	r(float)

struct Square
	side(float)

impl Shape for Circle
	fn area self:ref -> float
		ret 3.0 * self.r * self.r

impl Shape for Square
	fn area self:ref -> float
		ret self.side * self.side

fn largest<T:Copy+Ord> xs(list<T>) or_else(T) -> T
	best or_else
	for x in xs
		if x > best
			best = x
	ret best

main
	shapes(list<dyn<Shape>>) [Circle 1.0, Square 2.0]
	for one in shapes
		print one.area
	print (largest [3, 9, 4] 0)
```

```text
3.0
4.0
9
```

## Lambdas and the pipeline

```synd
main
	names ["Lyra", "Nora", "Max"]
	long names filter (fn x(str):ref => x.len > 3)
	print long
	lengths names map (fn x(str):ref => x.len)
	print lengths
	print ([1, 2, 3] | map (fn x(int) => x * x) | sum)
```

```text
[Lyra, Nora]
[4, 4, 3]
14
```

A lambda that only takes a field or calls a method without arguments has a short form, a dot and the name:

```synd
struct Hero
	name(str)
	hp(int)

main
	team [Hero "Lyra" 40, Hero "Bo" 7]
	team sort_by .hp
	for hero in team
		print hero.name
	print (["Lyra", "Bo"] map .len)
```

```text
Bo
Lyra
[4, 2]
```

A place in a tuple works the same way: `pairs sort_by .0`.

`filter` gives a new list. `retain` keeps a part of the one that is there, and maps and sets have it too: `scores retain (fn x(int):ref => x > 10)`, `ages retain (fn _name(str):ref age(int):ref => age >= 18)`.

To change a variable from outside, a lambda has to name it:

```synd
main
	total 0
	plus fn capture [total:mut] n(int)
		total += n
	plus 5
	plus 6
	print total
```

```text
11
```

If such a lambda calls itself while it is running, the program stops. Otherwise it would be changing data that it is still reading.

## Files and JSON

```synd
use std/fs
use std/json

struct:json:debug Settings
	volume(int) 50
	theme(str) "dark"

main
	settings Settings 80 "light"
	text to_json:safe settings or ""
	print text
	again Settings:from_json:safe "{{\"volume\": 10}}" or (Settings)
	print again

	write_file:safe "note.txt" "first\nsecond"
		on_fail err
			print err
	body read_file:safe "note.txt" or ""
	for line in (body split "\n")
		print "- {line}"
	fs.remove:safe "note.txt" or unit
```

```text
{"volume":80,"theme":"light"}
Settings(volume: 10, theme: "dark")
- first
- second
```

SYNX, the format of `.synx` files, works the same way: mark the struct `:synx`. In your own generic function the bound is `<T:Synx>`, and for JSON it is `<T:Json>`.

```synd
use std/fs

struct:synx:debug Server
	host(str) "localhost"
	port(int)<1..65535> 8080

fn:safe keep<T:Synx> path(str) value(T)
	save_synx:pass path value

main
	keep:safe "server.synx" (Server port: 9000)
		on_fail err
			print err
	print (read_file:safe "server.synx" or "")
	match load_synx<Server>:safe "server.synx"
		ok server -> print server
		err why -> print why
	fs.remove:safe "server.synx" or unit
```

```text
host localhost
port 9000

Server(host: "localhost", port: 9000)
```

`load_synxl<T>` and `append_synxl` read and write SYNXL, a file with one record per line. When there is no type for the data, `load_synx` without `<…>` gives a tree of values.

## Tasks

```synd
fn slow_square n(int) -> int
	sleep 10
	ret n * n

main
	first task slow_square 3
	second task slow_square 4
	a await first or 0
	b await second or 0
	print (a + b)

	numbers chan<int> 2
	task
		for n in 1..3
			numbers send:pass n
		numbers close
	total 0
	for n in numbers
		total += n
	print total
```

```text
25
6
```

A task is lighter than a thread: you can have a hundred thousand of them.

- **A task ends together with the function that started it.** A function that starts a `task` block and returns at once cancels it, and the compiler warns about that (W8009). Start it in the function that goes on, or return the job (`job task f x`, a `task<T>`) and keep it.
- In `task slow_square n` the arguments are computed before the task starts, and the function itself runs inside it.
- `task` runs on the same thread and switches when it waits. `task:parallel` runs on another one, for work that keeps the processor busy.
- `every 5_s` with a block under it repeats the block until the function ends.

Tasks on different threads share data through `mutex` and `atomic`, and the compiler does not let you pass a task something it does not own:

```synd
fn count hits(atomic<int>):ref names(mutex<list<str>>) name(str)
	for _ in 1..1000
		hits += 1
	held names lock
	held add (name clone)

main
	hits:atomic 0
	names mutex (list<str>)
	first task:parallel count hits names "first"
	second task:parallel count hits names "second"
	await first or unit
	await second or unit
	done names lock
	print "{hits} {done.len}"
```

```text
2000 2
```

`held names lock` waits its turn, and the lock is let go when `held` ends, here at the end of the function. An `:atomic` number needs no lock.

`select` waits for whichever comes first:

```synd
main
	news chan<str>
	task
		sleep 20
		news send:pass "ready"
	select
		on news.recv text
			print (text or "closed")
		on timeout 1000
			print "too late"
```

```text
ready
```

## A server

```synd check
use std/net

struct:json Note
	text(str)

main
	server 8080
		route get "/hello/{{name}}" req
			name req.params.("name") or "friend"
			ret text_response "Hello, {name}!" 200
		route post "/notes" req
			note Note:from_json:pass req.body
			ret json_response note 201
```

JSON that cannot be parsed is an error inside the route, and `:pass` turns it into a 400 response. Any other error becomes a 500. Each request is served by its own task.

Overflow, division by zero, and other traps end the request in which they happened: the client gets a 500, the log gets the message with its place, and everything the request held is released. The other requests go on. A 500 says that the fault is yours, so still put bounds on numbers that come from strangers (`count(int)<1..100>`): a wrong one then gets a 400. A server that has run out of memory or of stack does stop, so run it under a service manager that restarts it.

## A program for the command line

```synd check
!script

cli "greet" version "1.0"
	command "hello" "Says hello"
		arg name(str) "Whom to greet"
		flag times(int)<1..10> 1 "How many times" short "-t"
		flag loud(bool) "In capital letters"

		run
			text "Hello, {name}!"
			if loud
				text = text upper
			for _ in 1..times
				print text
```

`greet hello Ada -t 2` prints the greeting twice. `--help` and `--version` are there by themselves, and a mistake is answered with what was expected: ``--times: expected an integer from 1 to 10, not `20` ``.

- `arg` is a word in its place and `flag` is a word with dashes. A type, a bound and a default value are written as in a struct, then goes the text for the help. `arg files(list<str>)` takes all the words that are left.
- After the text of a flag there can be `short "-t"` and `aliases ["--count"]`. `exclusive json xml` lets in only one of the two.
- A program that does one thing needs no `command`: write `arg`, `flag` and `run` right under `cli`.

## Tests and projects

Tests live next to the code. `synd test` runs every test of the project, in whichever file it is:

```synd test
fn is_even n(int) -> bool
	ret n % 2 == 0

test "even numbers"
	assert (is_even 4)
	assert !(is_even 7)
```

What stands after a comma is the message of a failed `assert`, and it is only made then: `assert left <= hp, "{left} of {hp}"`.

A test with parameters is run 200 times with different values. The ends of the bounds go first, then random numbers, the same ones every time. When it fails, the message has the values.

```synd test
fn hit hp(int) damage(int) -> int
	ret (hp - damage) max 0

test "damage never heals" hp(int)<0..100> damage(int)<0..50>
	left hit hp damage
	assert left in 0..100
	assert left <= hp
```

When you have more than one file, put a `project.synx` next to them and bring in another file with a `use` line. `use game/hero` opens `game/hero.synd`, and you call a function marked `:pub` in it as `hero.name`. Paths start at the folder of `project.synx`, in every file of the project. Two modules cannot `use` each other: move what both need into a third one.

## C functions

`extern "c"` connects a foreign library: you give the file name (on Linux, `"libc"` or the name of an `.so`) and the functions with their C types. The compiler cannot see what is inside, so you write the call in an `unsafe` block, and the module needs an `!unsafe` line.

```synd
!unsafe
use std/mem

extern "c" "msvcrt.dll"
	fn strlen text(ptr<u8>) -> u64

main
	text mem.c_text:safe "hello" or (buf<u8>)
	unsafe
		print (strlen (mem.items text:mut))

		numbers(ptr<int>) alloc 2
		ptr_write numbers 20
		ptr_write (mem.step numbers 1) 22
		print ((ptr_read numbers) + (ptr_read (mem.step numbers 1)))
		free numbers 2
```

```text
5
42
```

A C string ends with a zero byte: `mem.c_text` prepares one, and `mem.from_c` reads one back. `alloc`, `free`, `ptr_read`, and `ptr_write` work with memory directly. Here your program is responsible for that memory, not the compiler. Mark a struct that you share with C as `:repr_c`.

## If you come from another language

| Elsewhere | In Syndrom |
|---|---|
| `x = 5`, `let x = 5` | `x 5`, and `x = 6` to change it |
| `f(a, b)` | `f a b` |
| `return`, `continue`, `else if` | `ret`, `next`, `elif` |
| `range(10)`, `0..<10` | `0..9` |
| `null`, `None`, `undefined` | `option<T>`: `none` or `some x` |
| `try`/`catch`, `throw` | `:safe`, `on_fail`, `fail` |
| `class` with methods | `struct`, `trait`, and `impl` |
| `a ? b : c` | `b if a else c` |
| `x => x * 2` | `fn x(int) => x * 2` |
| `x => x.name` | `.name` |
| `if let Some(x) = y`, `if (x := y)` | `if :x y` |
| `{...hero, hp: 40}` | `hero with hp: 40` |
| `x in range(1, 51)` | `x in 1..50` |
| `async`/`await` | `job task f x`, then `await job` |

You can also write out of habit: the compiler recognizes words from other languages and tells you how to say the same thing in Syndrom.
