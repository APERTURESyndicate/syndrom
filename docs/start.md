# First steps in Syndrom

A half-hour introduction that takes you from your first program to tasks and a server. An automated test builds and runs every example on this page, so they work. For a reference on a standard module, run `synd doc` with its name, for example `synd doc std/fs`. `synd doc core` lists what every program has without `use`, and `synd doc int` or `synd doc list` tells what a type can do.

## Your first program

One command makes a project, and the next one runs it:

```sh
synd new hello
cd hello
synd run
```

The folder has a small game in `src/main.synd` with a test (`synd test`), and `AGENTS.md`, a page from which an AI assistant learns to write Syndrom. `--template game`, `server`, `window` or `library` starts from something else.

A program can also be one file. A file named `hello.synd`:

```synd
main
	name "world"
	print "Hello, {name}!"
```

```text
Hello, world!
```

`synd run hello.synd` runs it. `synd build hello.synd --release` makes a standalone `.exe`. Indent with one Tab per level; you cannot indent with spaces. A short program does without `main`: write the code at the edge of the file, line after line, and it runs from top to bottom. `use`, functions and types may stand there too.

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
- You call a function without parentheses or commas: `rand (1..6)`. A method goes after the value: `text.trim`, `xs add 5`. When a call is inside another expression, put it in parentheses: `print (hp max 85)`. Beside `and`, `or` and `!` it needs none: `if hp > 0 and is_ready hero`.
- Integer division drops the remainder. Overflow and division by zero stop the program and report where it happened, instead of giving a wrong number. Where a number has to go round, as in a hash or a checksum, ask for it: `n.wrap_u8` keeps the low 8 bits of any whole number (there is one for every type up to `wrap_u64`), and `math.wrap_add a b`, `wrap_sub` and `wrap_mul` from `std/math` never overflow.
- A `float` becomes an `int` by the rounding you choose: `x.floor_int`, `x.round_int` or `x.ceil_int`. `x.to_int:safe` takes only a whole number and refuses 2.5.
- `"{price:.2}"` writes a fractional number with two digits after the point, `"{n:>8}"` puts it into a column, `"{n:,}"` parts the thousands, `"{n:x}"` and `"{n:02x}"` write a whole number in hexadecimal and `"{n:b}"` in binary.
- `print a b` writes several values with a space between them. `a, b = b, a` swaps two variables: all the values on the right are worked out first.

```synd
main
	a 1
	b 2
	a, b = b, a
	print a b (a + b)
	x 1234.5678
	print (x round 1) (9).sqrt
	print "[{x:>12,.2}] [{a:03}]"
```

```text
2 1 3
1234.6 3.0
[    1,234.57] [002]
```

A whole number goes wherever a fractional one is wanted, and the two may stand side by side. The other way round you say how to round: `round_int`, `floor_int` or `ceil_int`.

```synd
fn half x(float) -> float
	ret x / 2

main
	count 3
	price 2.5
	total count * price
	print total (half count) (total > count)
	print total.round_int total.floor_int total.ceil_int
```

```text
7.5 1.5 true
8 7 8
```

### Money

A `float` keeps 0.1 only nearly, so `0.1 + 0.2 == 0.3` is false. For money there is `decimal`: it keeps the number as it is written, up to 18 digits.

```synd
struct Item
	name(str)
	price(decimal)
	count(int) 1

main
	cart [(Item "tea" 4.50 3), (Item "cup" 12.99)]
	total cart sum_by fn one => one.price * one.count
	tax total * 0.21
	print "{total} {tax} {tax:.2}"
	print ((total + tax) round 2) ((total / 3) round 2) (total > 20)
```

```text
26.49 5.5629 5.56
32.05 8.83 true
```

An integer beside a `decimal` becomes one by itself; a `float` does not, since it is already inexact: write `x.to_decimal:safe`. `"19.99" to_decimal` reads one from a text. `round 2` rounds halves away from zero. What a multiplication or a division gives beyond 18 digits is rounded, and a longer whole part stops the program. JSON, SYNX and `std/db` know the type; PostgreSQL's `numeric` comes through digit by digit, and SQLite keeps 15 digits.

### Ask the person

`input` waits for a line from the keyboard. With a type after the name the answer is of that type, and the question is asked again until it fits. `confirm` asks for yes or no, `choose` offers a list.

```synd check
main
	name input "Name: "
	age(int)<1..120> input "Age: "
	if confirm "Do you like tea? "
		size choose "Cup:" ["small", "big"]
		print "a {size} cup for {name}, {age}"
```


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

A range includes both ends: `1..3` is 1, 2, 3. With `<` it stops before the second one, so `0..<xs.len` goes over every place in a list. Use `next` to skip to the next step of a loop.

`step` takes every tenth number, and `in` asks whether a value is in a range or a list; `!in` is the opposite. To count down, write `(0..20).reverse`. A range also has the methods of a list of numbers: `(1..5) map fn n => n * n` gives `[1, 4, 9, 16, 25]`, and there are `filter`, `find`, `any`, `all`, `fold`, `sum`, `join`.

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

	if :first team get 0
		print "first: {first}"
	if :third team get 2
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

A variable or a parameter may have the name of a function: `count 0` is a variable in its block even if the file has `fn count`, and out of the block the function is there again. Only `name value` can be read both ways. When the function takes such a value, the line calls it. Only if the function gives an answer, which nobody takes here, or comes from the library, the lines below may still use the name as a variable and make the line a declaration; with a type, `count(int) 0`, it is always a variable.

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

	ages ["Ada" -> 30]
	ages."Ben" = 25
	print ages."Ada"
	print (ages get "Eve" or 0)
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

`xs.0`, `xs.(i)` and `ages."Ada"` are the element itself. If there is no such element, the program stops and says which one is missing. When it may well be missing, ask with `get`, which gives you an `option`: `xs get i or 0`, `if :age ages get "Ada"`, `match xs get 0`.

Writing looks the same, and a new key is added to a map by itself:

```synd
main
	xs [5, 3, 8]
	for i in 0..<xs.len
		xs.(i) *= 10
	print xs xs.sorted (xs.average or 0.0)
	counts(map<str, int>)
	for word in ("to be or not to be").words
		counts.(word) += 1
	print counts
```

```text
[50, 30, 80] [30, 50, 80] 53.333333333333336
{to -> 2, be -> 2, or -> 1, not -> 1}
```

The fields and methods of the element are at hand too: `heroes.(i).hp -= 5`, `heroes.(i).tags add "boss"`, `heroes.(i).name`.

A list cannot grow or shrink inside the loop that goes over it. Change the items themselves, `for item:mut in xs`, or go by number, `for i in 0..<xs.len`.

```synd
main
	xs [5, 3, 8]
	last xs.len - 1
	print (xs.0 + xs.(last))
	xs.(last) = 10
	print xs
```

```text
13
[5, 3, 10]
```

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

### A field of cells

`Grid` is a field of cells: a map of tiles, a board, a maze. `Grid 5 3 "."` is five cells across and three down, each of them `"."`. `Grid<int> 5 3` begins with zeros.

```synd
main
	field Grid 5 3 "."
	field.(1, 1) = "#"
	field.(3, 2) = "#"
	print field
	print field.(1, 1) (field get 9 9 or "outside")
	for x, y, cell in field
		if cell == "#"
			print "a wall at {x}, {y}"
	open 0
	for (_, _, cell) in (field near 1 2)
		open += 1 if cell == "." else 0
	print "open cells beside 1, 2: {open}"
```

```text
. . . . .
. # . . .
. . . # .
# outside
a wall at 1, 1
a wall at 3, 2
open cells beside 1, 2: 2
```

The first number goes across and the second one down, both from zero. `field.(x, y)` reads and writes, and past the edge it stops the program and says so: `no cell 9, 9: the grid is 5 by 3`. `field get x y` asks first and gives an `option`, as with a list.

`field near x y` gives the cells that share a side with this one, each as `(x, y, cell)`, and `corners: true` adds the four at the corners. They are copies, so the loop over them may change the field. `field.has x y` asks whether there is such a cell; in a condition it is also written `field has (x, y)`.

`for x, y, cell:mut in field` changes the cells in place, and `for cell in field` goes over them without their places. `field.width` and `field.height` are the sides, `field fill "."` writes the same into every cell, and `field map fn cell => cell == "#"` makes a grid of the same size. `field.row 0` is one row as a list (an `option`: there may be no such row), `field.rows` a list of all the rows, and `field.cells` all the cells in one list.

## Your own types

```synd
struct Hero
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

`match` must cover every variant: a missing one is a build error. A branch that does several things has them on the lines below, one Tab deeper; the arrow before such a block may stay or go, and `synd fmt` takes it away. `<0..100>` is a bound that the field never crosses; every kind of number has them: `speed(float)<0..1.5>`, `price(decimal)<0..99.99>`, and that of a `decimal` is exact to the last digit. The compiler proves what it can, and the rest is checked while the program runs. A function that takes `:mut` may not know about the bound, so the value is checked after the call and only then stored in the field. You also cannot take a reference to such a field if the reference would stay alive.

Of a text and of a list it is the length that has bounds: `name(str)<1..20>` is from 1 to 20 characters, `team(list<Hero>)<1..5>` from 1 to 5 items, `<max:5>` no more than 5. They hold in variables and parameters too, in an answer to `input`, and in what is read from JSON and SYNX. A list that has at least one item has a first one, so `team.(0).hp = 5` needs no question.

```synd
struct Guild
	title(str)<1..20>
	team(list<str>)<1..3>

fn rename guild(Guild):mut title(str)<1..20>
	guild.title = title clone

main
	guild Guild "North" ["Lyra"]
	guild.team add "Bo"
	rename guild:mut "South"
	print guild
```

```text
Guild(title: "South", team: ["Lyra", "Bo"])
```

`Guild "East" []` does not build: the list is empty, and the compiler sees it. A list that grows past its bound while the program runs stops it with a `trap`.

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
struct Hero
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

An enum whose variants hold nothing knows its own list: `Color.values` gives all of them, `color.name` the word, and `Color.from_str` finds one by its word:

```synd
enum Color
	Red
	Green
	Blue

main
	for color in Color.values
		print color.name
	print ((Color.from_str "Green") or Color.Red)
	print (Color.values).len
```

```text
Red
Green
Blue
Color.Green
3
```

### What a type can do

What stands in `impl` is called with a dot after the value. `self` is the value itself: `self:ref` looks at it, `self:mut` changes it, and the call then says `:mut` as well. A function without `self` belongs to the type: `Dog.puppy`.

```synd
struct Dog
	name(str)
	food(int) 0

impl Dog
	fn bark self:ref -> str
		ret "{self.name}: woof"

	fn feed self:mut amount(int)
		self.food += amount

	fn puppy name(str):own -> Dog
		ret Dog name

main
	rex Dog.puppy "Rex"
	rex:mut.feed 3
	print rex.bark rex.food
```

```text
Rex: woof 3
```

An ordinary function, `bark rex`, does the same work and is just as good. In a file of its own, a function of a type is open to others with `fn:pub`.

The same place gives a type its own `+`, `-`, `*`, `/` and `%`; `+=` works by itself then. `get` and `set` are what `board.(x, y)` reads and writes:

```synd
struct Vec
	x(int)
	y(int)

impl Vec
	fn + self other(Vec) -> Vec
		ret Vec (self.x + other.x) (self.y + other.y)

	fn * self by(int) -> Vec
		ret Vec (self.x * by) (self.y * by)

struct Board
	width(int)
	cells(list<int>)

impl Board
	fn get self:ref x(int) y(int) -> int
		ret self.cells get (y * self.width + x) or 0

	fn set self:mut x(int) y(int) value(int)
		self.cells.(y * self.width + x) = value

main
	at Vec 1 2
	at += (Vec 10 0) * 3
	print at
	board Board 3 ([0] repeat 9)
	board.(1, 2) = 7
	board.(1, 2) += 1
	print board.(1, 2)
```

```text
Vec(x: 31, y: 2)
8
```

`==` and `<` come from the contracts `Eq` and `Ord`; they are further on.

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

- `:pass` hands the error to the caller. It works inside an `fn:safe`, and in `main`, where the error ends the program: it writes `error: …` and gives the exit code 1.
- `or` supplies a fallback value, `on_fail` runs a block, and `match` handles both cases.
- `or unit` after a call on a line of its own says that its error does not matter, and neither does its value: `xs remove_at:safe 0 or unit`.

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
	print (burn bag)
	print spare.items
```

```text
2
2
[sword, shield]
```

- With no marker, a function only reads the value. With `:mut` it can change it. With `:own` it takes the value for good.
- You write `:mut` both on the parameter and in the call, so the change is visible where it happens. In the call `:own` may be left out: the last use of a variable gives it away.
- `clone` makes a copy. The compiler does not let you use a value you have given away.
- A function can return a reference to a part of its parameter instead of a copy. The marker names the parameter: `fn items_of bag(Bag):ref -> list<str>:ref<bag>`, and inside it `ret bag.items`.

To make something happen however the function exits, write it up front: `defer print "done"` runs after `ret`, after an error, and on `exit`. It runs when the task is cancelled too, and in a server when a `trap` ends the request; a cancellation never breaks it off halfway. Outside a server a `trap` ends the program at once, and nothing that was put off runs.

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

A function of a contract may have a body. It is for the types that say nothing of their own:

```synd
trait Animal
	fn name self:ref -> str

	fn greet self:ref -> str
		ret "I am {self.name}"

struct Cat
	name(str)

struct Robot
	id(int)

impl Animal for Cat
	fn name self:ref -> str
		ret self.name clone

impl Animal for Robot
	fn name self:ref -> str
		ret "R{self.id}"

	fn greet self:ref -> str
		ret "beep"

main
	print (Cat "Tom").greet (Robot 2).greet
```

```text
I am Tom beep
```

`array<int, 320>` is a list of a fixed length that stands right in the function or the struct and asks for no memory. Inside a function that is called all the time it is quicker than a new list: `line(array<int, 320>)`, then `line:mut fill -1`. A list has `fill` too.

A parameter of a type may be a number, and then it is the size of an `array` inside. The number is known while the program is built, so `Board<3, 2>` and `Board<8, 8>` are different types, and inside `W` and `H` are plain numbers:

```synd
struct Board<W, H>
	rows(array<array<int, W>, H>)

impl<W, H> Board<W, H>
	fn put self:mut x(int) y(int) value(int) -> bool
		if x < 0 or x >= W or y < 0 or y >= H
			ret false
		self.rows.(y).(x) = value
		ret true

main
	board (Board<3, 2>)
	print (board:mut put 2 1 7) (board:mut put 5 5 7)
	print board.rows
```

```text
true false
[[0, 0, 0], [0, 0, 7]]
```

## Lambdas and the pipeline

```synd
main
	names ["Lyra", "Nora", "Max"]
	long names filter fn x => x.len > 3
	print long
	print (names map fn x => "{x}!")
	print ([1, 2, 3] | map (fn x => x * x) | sum)
	sizes names map fn x
		if x.len > 3
			ret "long"
		ret "short"
	print sizes
```

```text
[Lyra, Nora]
[Lyra!, Nora!, Max!]
14
[long, long, short]
```

Where the function that takes the lambda knows the types, you do not write them. A lambda kept in a variable needs them: `twice fn x(int) => x * 2`.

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

`fn:safe` makes a lambda that can fail. `:pass` and `fail` work in it as in a function, and the error goes to whoever has called it:

```synd
fn on_number text(str) work(func<int, result<unit, Error>>)
	number text.to_int or 0
	match work number
		ok _ -> print "{text}: done"
		err why -> print "{text}: {why.message}"

main
	for text in ["8", "0"]
		on_number text fn:safe number
			if number == 0
				fail "there is nothing to share between"
			print (100 / number)
```

```text
12
8: done
0: there is nothing to share between
```

The type of a function is `func<…>`: first its parameters and, last, its result; `unit` stands for no result. When such a type repeats, give it a second name with `type`, outside of functions:

```synd
struct Hero
	name(str)
	hp(int)

type Act func<mut Hero, int, unit>

struct Spell
	name(str)
	act(Act)

fn heal hero(mut Hero) power(int)
	hero.hp += power

main
	hero Hero "Lyra" 10
	spell Spell "light" heal
	spell.act hero:mut 5
	print "{spell.name}: {hero.hp}"
```

```text
light: 15
```

`Act` is no new type: everywhere it means the same as what stands after it. With `type:pub Act …` the other files see it too, and a parameter goes after the name: `type Pairs<T> list<(T, T)>` is a list of tuples, and `Pairs<int>` one with two numbers in each.

A function that lies in a field or a variable is a value like any other. With its arguments behind it, the name calls the function; without them it is the function itself, and `clone` copies it, also one that takes no arguments. Here the call changes the very world in which the function lies, so the function is copied out of there first:

```synd
struct World
	hp(int)
	act(func<mut World, int, unit>)

fn hurt world(mut World) by(int)
	world.hp -= by

fn turn world(mut World)
	act (world.act clone)
	act world:mut 3

main
	world World 10 hurt
	turn world:mut
	print world.hp
```

```text
7
```

What a lambda has captured belongs to it alone, so such a function has no copy: pass a reference to it, `act:ref`. Where the source shows the capture, `clone` is a mistake at once, otherwise the program stops there.

### One value at a time

A function with `yield` gives its values out one by one, and its result is a `gen`. Nothing of it runs until somebody asks for the first value, and it goes on only as far as it is asked, so it may well have no end:

```synd
fn squares -> gen<int>
	n 1
	loop
		yield n * n
		n += 1

main
	for one in squares
		if one > 30
			break
		print one
	print ((squares.filter (fn n => n % 2 == 0)).take 3).to_list
```

```text
1
4
9
16
25
[4, 16, 36]
```

`filter`, `map`, `take` and `skip` make one generator out of another and take the first one for good, so a variable that went there cannot be used again. `to_list`, `count`, `fold` and `pull`, which gives the next value or `none`, only ask. `ret` ends the function before its time.

A generator can walk through your own data without making a list of it. Then the result names what it looks at, `:ref<self>`:

```synd
struct Enemy
	name(str)
	hp(int)

struct World
	enemies(list<Enemy>)

impl World
	fn alive self:ref -> gen<ref Enemy>:ref<self>
		for one:ref in self.enemies
			if one.hp > 0
				yield one

main
	world World [(Enemy "Orc" 9), (Enemy "Rat" 0), (Enemy "Wolf" 4)]
	for at, one in world.alive
		print at one.name
	turns up 3
	print (turns.pull or 0)
	for n in turns
		print n

fn up limit(int) -> gen<int>
	for n in 1..limit
		yield n
```

```text
0 Orc
1 Wolf
1
2
3
```

A loop over a variable takes what it needs, and the rest can be asked for later. A function with `yield` cannot be `:safe`, since it works after the call is over: give the errors out as well, `-> gen<result<int, Error>>`.

## Files and JSON

`save` writes a value into a file, and `Best:load` reads it back. The end of the name says the format, `.synx` or `.json`, and the struct has the mark of the same name. While there is no file yet, `or` gives what to begin with:

```synd
use std/fs

struct:synx Best
	score(int)
	name(str) "nobody"

main
	best Best:load "best.synx" or (Best 0)
	print "{best.name}: {best.score}"
	save "best.synx" (Best 120 "Ann")
		on_fail err
			print err
	print (Best:load "best.synx" or (Best 0))
	fs.remove:safe "best.synx" or unit
```

```text
nobody: 0
Best(score: 120, name: "Ann")
```

Whatever goes wrong while the file is written, the old one stays whole. A list goes to `.json`: `save "notes.json" notes`, `list<Note>:load "notes.json"`. A file of SYNX begins with names, so there a list is a field of a struct.

When the data does not come from a file or does not go to one, there are texts:

```synd
use std/fs
use std/json

struct:json Settings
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

struct:synx Server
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

### Files inside the program

A page, a picture or a whole folder can be a part of the program, so there is nothing to carry next to it:

```text
page embed_text "page.html"    // str
logo embed_file "logo.png"     // buf<u8>
site embed_dir "public"        // map<str, buf<u8>>: "css/main.css" and the like
```

The path is written as a text and starts at the folder of the file that says it. It cannot leave the folder of the project, links included. A file that is not there stops the build and names a similar one. Names that begin with a dot are left out of a folder. `synd run --hot` and `check --watch` see a changed file. A file may have up to 64 MB.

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
- `every 5_s` with a block under it repeats the block until the function ends. The units of time are `ns`, `us`, `ms`, `s`, `min`, `h` and `d`.
- Work on every item of a long list goes to all the cores at once with `numbers map_parallel slow`, and `enemies:mut each_parallel step` changes the items in place. The answers stand in the order of the items. For a handful of quick steps the usual `map` is faster.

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
			name req.params get "name" or "friend"
			ret text_response "Hello, {name}!" 200
		route post "/notes" req
			note Note:from_json:pass req.body
			ret json_response note 201
```

JSON that cannot be parsed is an error inside the route, and `:pass` turns it into a 400 response. Any other error becomes a 500. Each request is served by its own task.

What a form of a page has sent, with files or without, is taken apart by `req.form:pass`:

```synd check
use std/io
use std/net

main
	server 8080
		route post "/photo" req
			form req.form:pass
			photo form.file "photo" or ret 400 "choose a photo"
			out io.create:pass "photos/{photo.name}"
			out.write:pass photo.data
			ret "Thank you, {form.text "who" or "friend"}!"
```

`form.text` gives a field and `form.file` a file, both `none` when there is nothing; `form.texts` and `form.files` give all of one name. A file has a `name`, a `kind` (`image/png`, as the sender calls it) and `data`. The name never leads out of the folder, but it may be the name of a file that is there already. A form that is broken gets a 400, and one larger than `max_body` (8 MiB, `server 8080 max_body: 50000000` changes it) a 413.

Overflow, division by zero, and other traps end the request in which they happened: the client gets a 500, the log gets the message with its place, and everything the request held is released. The other requests go on. A 500 says that the fault is yours, so still put bounds on numbers that come from strangers (`count(int)<1..100>`): a wrong one then gets a 400. A server that has run out of memory or of stack does stop, so run it under a service manager that restarts it.

`static "/assets" "public"` in the block serves the files of a folder: a text is a folder of the disk, looked for in the folder the program runs in, and `static "/" site` serves what `site embed_dir "public"` has put into the program.

```synd check
use std/net

server 8080
	route get "/api/time" req
		ret "…"
	static "/" "public"
```

The routes of the program come first. The answers carry `Content-Type`, an `ETag` (from the disk also `Last-Modified`) and give 304 to a browser that has the file; `HEAD` and `Range` work, so video can be rewound. A folder answers with its `index.html`. Hidden files (a name beginning with a dot), ways out of the folder and names that Windows keeps for devices are answered with 404.

A text from a stranger goes into a page through `text.escape_html` of `std/text`: `"<p>{text.escape_html name}</p>"`. `text.format_bytes 1536` writes a size for people: `1.5 KB`.

One file is answered with `file_response`: `ret (file_response "music/song.mp3")` reads it from the disk while it goes out, and `ret (file_response data "song.mp3")` sends a `buf<u8>` that the program has made. The kind comes from the end of the name, and rewinding and going on with a broken download work by themselves. With `download: true` a browser keeps the file instead of showing it.

```synd check
use std/net

main
	table "name,score\nAnn,7\n" to_buf
	server 8080
		route get "/song"
			ret (file_response "music/song.mp3")
		route get "/report"
			ret (file_response table "report.csv" download: true)
```

A file that is not there is answered with 404. Do not put a path together from what a request has brought: `..` in it leads out of the folder. For a folder there is `static`.

### A connection of your own

`net.connect` and `net.listen` give plain connections. One task both reads and writes a `Conn`; when one task has to listen while another one speaks, `split` makes two halves of it, also after `conn.secure` has encrypted it:

```synd check
use std/io
use std/net

main
	reader, writer (net.connect:pass "127.0.0.1" 4000) split
	task
		loop
			line reader.read_line:pass or break
			print line
	loop
		typed io.read_line:pass or break
		writer.write:pass "{typed}\n"
	writer.close
```

`writer.close` says that nothing more will come, and the other half goes on reading. The connection closes when both halves are gone.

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

- `arg` is a word in its place and `flag` is a word with dashes. A type, a bound and a default value are written as in a struct, `flag price(decimal)<0..99.99> 9.90 "Price of one"`, and then goes the text for the help. `arg files(list<str>)` takes all the words that are left; a bound after a list is that of each of its values.
- After the text of a flag there can be `short "-t"` and `aliases ["--count"]`. `exclusive json xml` lets in only one of the two.
- A program that does one thing needs no `command`: write `arg`, `flag` and `run` right under `cli`.

`synd` completes its commands, flags and `.synd` files on Tab. Plug it in once: in the PowerShell profile `synd completions powershell | Out-String | Invoke-Expression`, in `.bashrc` `eval "$(synd completions bash)"`, in `.zshrc` `eval "$(synd completions zsh)"`.

`synd` with nothing after it, in a console, tries lines of code one by one: an expression prints its value, variables, `fn`, `struct`, `enum` and `use` are remembered, a block goes on at the `. ` prompt until an empty line. `:help`, `:clear`, `:quit` and Ctrl+D do what they say. The session is one program that is built again for each line, so a line takes about a second. Earlier lines run again in silence, except those that read or write outside of the program: each of those is done once, and of its values only numbers, bools, texts and lists of them are kept.

`synd check` remembers what it has found, so the second check of a project is short: after an edit inside a function only that function is checked ([how long it takes](speed.md#the-second-check-of-a-project)).

## Tests and projects

Tests live next to the code. `synd test` runs every test of the project, in whichever file it is:

```synd test
fn is_even n(int) -> bool
	ret n % 2 == 0

test "even numbers"
	assert (is_even 4)
	assert !(is_even 7)
```

A comparison that does not hold shows both its sides:

```text
trap: assertion failed: Pet(name: "Rex", age: 3) == Pet(name: "Rex", age: 2) at pets.synd:12:2
```

When a program stops in the middle of other calls, `synd run`, `synd test` and a build without `--release` say who has called whom, the last call first:

```text
trap: division by zero at game.synd:4:12
  in share, called at game.synd:9:9
  in turn, called at game.synd:14:3
```

What stands after a comma is the message of a failed `assert`, and it is only made then: `assert left <= hp, "{left} of {hp}"`.

A test with parameters is run 200 times with different values. The ends of the bounds go first, then random numbers, the same ones every time. When it fails, the message has the values. A parameter may also be a `decimal`, `price(decimal)<0..99.99>`, a `str`, a `list`, a `map`, a `set`, an `option`, and a structure or an enumeration out of them: `test "a fight" heroes(list<Hero>)`. The bounds are kept, those of the fields too; of a `str` and a `list` they are the length: `nick(str)<1..20>`, `team(list<Hero>)<1..5>`. Every variant gets its turn.

When a test has failed with some values, `synd` looks for simpler ones that fail at the same place, and shows those:

```text
FAIL no word comes twice
     shop.synd:12
     with words: ["", ""]
     the first that failed: words: ["pear", "0c", "x/", "0c"] (try 9, --seed 0)
```

Numbers come closer to zero and lists get shorter. The answer is the same every time; only when the search takes longer than ten seconds, it stops with the best that it has.

```synd test
fn hit hp(int) damage(int) -> int
	ret (hp - damage) max 0

test "damage never heals" hp(int)<0..100> damage(int)<0..50>
	left hit hp damage
	assert left in 0..100
	assert left <= hp
```

Code that waits is slow to test, and a mistake in the order of tasks may show up once in a hundred runs. In a `test:instant` waiting takes no time. `sleep`, `timeout`, `every` and `std/time` go by a clock of its own: it begins on 2000-01-01 and jumps to the next moment that somebody waits for.

```synd test
fn price -> int
	sleep 5000
	ret 42

test:instant "a late price is not waited for"
	assert (await (task price) timeout 2_s) is_err
	assert (await (task price) timeout 6_s or 0) == 42
```

Such a test runs 200 times too, and its tasks take turns in another order each time. When it fails in one of them, the message says so, and the same `--seed` brings that order back:

```text
FAIL whoever comes first is served first
     shop.synd:20
     the tasks took turns in another order (try 3, --seed 0)
```

Only waiting moves that clock, so a loop that does nothing but look at it never ends. Files work as usual. The network, other programs and `fs.watch` need real time and stop the test with a message: use an ordinary `test` for them.

`synd test --output` also shows what the tests that pass have printed: put a `print` or a `dbg` into a test to look at a state. Of a test that makes its own values it is the last try that is shown.

`synd test --changed` runs only the tests that your edits since the last run reach: through the functions that a test calls and the files that the program embeds. The rest are counted in one line:

```text
ok   a full basket (4 ms)

passed: 1, failed: 0
212 tests have not changed
```

A test that has failed runs again until it passes. So does, every time, a test that reads files, the clock, the environment or random numbers, goes to the network or starts tasks or programs, because nobody knows what these will say. `synd test` still runs everything.

`synd test --coverage` shows for every file of the program which share of its lines the tests have run and which lines they have not; the library, packages and the lines of the tests themselves are not counted. `--coverage=lcov` also writes `out/coverage.lcov`, which editors and services read. A file that neither the program nor a test uses is not in the list.

A `bench "name"` block stands beside the tests and measures speed. `synd bench` builds it as with `--release`, repeats the body until there is enough time to count, and prints the time of one pass, how far the samples lie from it and the passes in a second. What the last expression gives is always worked out; what the body prints is dropped. `--filter` picks benches by name.

```synd test
fn fib n(int) -> int
	if n < 2
		ret n
	ret (fib (n - 1)) + (fib (n - 2))

bench "fib 20"
	fib 20
```

When you have more than one file, put a `project.synx` next to them and bring in another file with a `use` line. `use game/hero` opens `game/hero.synd`, and you call a function marked `:pub` in it as `hero.name`. `struct:pub Hero` opens a struct with all its fields, and `secret_plan(str):private` closes one of them. Paths start at the folder of `project.synx`, in every file of the project. Two modules cannot `use` each other: move what both need into a third one.

`synd build` gives a program for Windows the version from `project.synx`, and with these keys an icon and the names that Windows shows in the properties of the file; all of them may be left out. The icon is an `.ico`, or a `.png` of at most 256 by 256 pixels. Programs for Linux and macOS take no notice.

```text
project
  name game
  version 1.2.0
build
  icon "assets/game.ico"
  title "My Game"
  company "Kettle Studio"
  copyright "(c) 2026 Kettle Studio"
```

A program that opens a window is built for Windows without a black terminal beside it. What it prints is not lost: started from a terminal, it writes there, and a file or a pipe gets its output as ever. `console true` in the `build` section brings the terminal back, and `console false` takes it away from a program without a window too. `synd run` and `synd test` always show what is printed.

`--target linux-x64` builds the program for Linux, on Windows as well: `synd build --release --target linux-x64`. Windows, games and sound (`std/gpu`, `std/ui`, `std/audio`) work there from the same source. What they need on the computer of the person is in [std/gpu](std-gpu.md#on-linux). `--target macos-arm64` builds it for a Mac with Apple silicon, from any system and without windows, games and sound; a page that a browser opens, `--target wasm`, has them on a Mac too. What to know about macOS is in the [limits](limits.md#systems).

## For games and fast loops

Enemies, bullets and effects come and go all the time, and they point at each other. `mem.Pool` keeps them side by side and gives an `Id` for each: a small number that you can store anywhere. When the enemy is gone, its `Id` finds nothing, even if a new one has taken the place, so there are no pointers to the dead.

```synd
use std/mem

struct Enemy
	name(str)
	hp(int)
	target(mem.Id<Enemy>)

main
	enemies(mem.Pool<Enemy>)
	ann enemies:mut add (Enemy "Ann" 5 (mem.Id<Enemy>))
	bob enemies:mut add (Enemy "Bob" 7 ann)
	print enemies.len (enemies has ann)

	_ enemies:mut remove ann
	for id, enemy in enemies
		print enemy.name (enemies has enemy.target) (id == bob)
```

```text
2 true
Bob false true
```

`get` and `get_mut` give the value or `none`, `for enemy in enemies:mut` changes them all, `retain` keeps the ones you say yes to. When one is removed, the last one takes its place, so the order changes.

`mem.Arena` is memory for what lives one frame. `put` is several times faster than `shared`, and `reset` lets everything go at once and keeps the memory for the next frame. The compiler does not let you hold a value from before the `reset`.

```synd
use std/mem

struct Spark
	x(float)
	y(float)

main
	frame(mem.Arena)
	for turn in 1..2
		for n in 1..1000
			spark frame put (Spark (n.to_float) 0)
			spark.y += 1
		print "frame {turn}: {frame.used} bytes"
		frame:mut reset
```

```text
frame 1: 16000 bytes
frame 2: 16000 bytes
```

`std/simd` works on several numbers at once: `f32x4`, `f32x8`, `f64x4`, `i32x4` and `i32x8`. A comparison, `a less b`, gives a mask, and `mask pick a b` chooses lane by lane. The compiler often does this by itself for simple loops, so measure before and after.

```synd
use std/simd

fn loudest sound(list<f32>) -> f32
	best simd.f32x8.all 0
	at 0
	while at + 8 <= sound.len
		best = best max (simd.f32x8.load sound at).abs
		at += 8
	ret best.largest

main
	print (loudest [0.1, -0.5, 0.2, 0.9, -0.3, 0, 0.4, -0.95])
```

```text
0.95
```

`xs.(10..20)` is a copy of a part of a list. `xs.view 10 20` gives the same part without a copy: a `view<int>` is used like a list that cannot change, also in a function that takes a `list<int>` and only looks at it. While somebody uses the view, the compiler does not let you change the list. `reserve` asks for the memory of so many more items at once, and `truncate` keeps the first ones.

```synd
fn total xs(list<int>) -> int
	sum 0
	for x in xs
		sum += x
	ret sum

main
	xs [10, 20, 30, 40, 50]
	xs reserve 100
	if :part xs.view 1 3
		print part (total part)
	xs truncate 2
	print xs
```

```text
[20, 30, 40] 90
[10, 20]
```

A small function that a loop calls all the time can be marked `fn:inline`: it is then copied into every place that calls it. The compiler does so by itself with most small functions, so measure before and after. A function that calls itself cannot be copied in, and the build says so.

## C functions

`extern "c"` connects a foreign library: you give the file name (on Linux and macOS, `"libc"`, or the name of an `.so` or a `.dylib`) and the functions with their C types. The compiler cannot see what is inside, so you write the call in an `unsafe` block, and the module needs an `!unsafe` line.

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

You do not have to write these declarations by hand. `synd bind sqlite3.h --lib sqlite3.dll` reads a C header with the `clang` of Syndrom and writes the module `src/sqlite3.synd`: the functions, the structs, and the enums and simple `#define`s as constants. A pointer to a type that C does not show (`sqlite3 *`) and a pointer to a function are `ptr<unit>` there. What cannot be written is listed with the reason, in the output and in the file. `synd bind --help` shows the options.

## If you come from another language

| Elsewhere | In Syndrom |
|---|---|
| `x = 5`, `let x = 5` | `x 5`, and `x = 6` to change it |
| `f(a, b)` | `f a b` |
| `input("Name: ")`, `int(input("Age: "))` | `name input "Name: "`, `age(int) input "Age: "` |
| `{"Ann": 7}`, `ages["Bob"] += 1` | `["Ann" -> 7]`, `ages."Bob" += 1` |
| `xs[i] = 5` | `xs.(i) = 5` |
| `return`, `continue`, `else if` | `ret`, `next`, `elif` |
| `range(10)`, `0..<10` | `0..9` |
| `null`, `None`, `undefined` | `option<T>`: `none` or `some x` |
| `try`/`catch`, `throw` | `:safe`, `on_fail`, `fail` |
| `class` with methods | `struct Dog`, and its functions in `impl Dog` |
| `__add__`, `operator+`, `__getitem__` | `fn + self other(Vec) -> Vec`, `fn get self:ref …` in `impl` |
| `a ? b : c` | `b if a else c` |
| `x => x * 2` | `fn x(int) => x * 2` |
| `x => x.name` | `.name` |
| `yield x`, `def f() -> Iterator[int]` | `yield x`, `fn f -> gen<int>` |
| `if let Some(x) = y`, `if (x := y)` | `if :x y` |
| `{...hero, hp: 40}` | `hero with hp: 40` |
| `x in range(1, 51)` | `x in 1..50` |
| `async`/`await` | `job task f x`, then `await job` |

You can also write out of habit: the compiler recognizes words from other languages and tells you how to say the same thing in Syndrom.
