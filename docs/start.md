# First steps in Syndrom

A half-hour introduction that takes you from your first program to tasks and a server. An automated test builds and runs every example on this page, so they work. For a reference on a standard module, run `synd doc` with its name, for example `synd doc std/fs`.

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
- You call a function without parentheses or commas: `rand 1 6`. A method goes after the value: `text.trim`, `xs add 5`. When a call is inside another expression, put it in parentheses: `print (hp max 85)`.
- Integer division drops the remainder. Overflow and division by zero stop the program and report where it happened, instead of giving a wrong number.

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

There may be no element at a given index or key, so `xs.0` and `ages.("Ada")` give you an `option`. You unwrap it with `or fallback` or with `match`.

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

A task is lighter than a thread: you can have a hundred thousand of them. Put shared data in a `mutex` from `std/sync`. The compiler does not let you pass a task something it does not own.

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

Overflow, division by zero, and other traps are errors of the program, not of a request: they stop the whole server, not just one response. Put bounds on numbers that come from strangers (`count(int):<min:1, max:100>`) or do the arithmetic with `checked_add:safe`. Also run the server under a service manager that restarts it.

## Tests and projects

Tests live next to the code, and you run them with `synd test`:

```synd test
fn is_even n(int) -> bool
	ret n % 2 == 0

test "even numbers"
	assert (is_even 4)
	assert !(is_even 7)
```

When you have more than one file, put a `project.synx` next to them and bring in another file with a `use` line. `use game/hero` opens `game/hero.synd`, and you call a function marked `:pub` in it as `hero.name`.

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
| `x => x * 2` | `fn x(int) => x * 2` |
| `async`/`await` | `job task f x`, then `await job` |

You can also write out of habit: the compiler recognizes words from other languages and tells you how to say the same thing in Syndrom.
