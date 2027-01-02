# @syndrom/verify

Finds the mistakes that a test does not think of. You say what the state is, which steps can be taken from it and what
must stay true; `verify` takes every step in every order and shows the shortest way that breaks a rule.

```sh
synd add @syndrom/verify
```

An airlock has two doors. Each button first looks whether the other door is shut, and then opens its own:

```synd
use pkg/verify

struct Gate
	inner_seen(bool)
	outer_seen(bool)
	inner_open(bool)
	outer_open(bool)

fn moves gate(Gate):ref out(verify.Moves<Gate>):mut
	if !gate.inner_seen and !gate.outer_open
		out add "check inner" (gate with inner_seen: true)
	if !gate.outer_seen and !gate.inner_open
		out add "check outer" (gate with outer_seen: true)
	if gate.inner_seen and !gate.inner_open
		out add "open inner" (gate with inner_open: true)
	if gate.outer_seen and !gate.outer_open
		out add "open outer" (gate with outer_open: true)
	if gate.inner_open
		out add "close inner" (gate with inner_open: false inner_seen: false)
	if gate.outer_open
		out add "close outer" (gate with outer_open: false outer_seen: false)

main
	gate verify.model (Gate false false false false) moves
	gate:mut.always "one door at a time" (fn g(Gate):ref => !(g.inner_open and g.outer_open))
	print gate.run.text
```

```text
`one door at a time` is broken after 4 steps
  start: Gate(inner_seen: false, outer_seen: false, inner_open: false, outer_open: false)
  1. check inner: inner_seen: false -> true
  2. check outer: outer_seen: false -> true
  3. open inner: inner_open: false -> true
  4. open outer: outer_open: false -> true
```

Both buttons looked while both doors were shut.

## In a test

`check` stops the test and prints the same path:

```synd test
test "the airlock never opens both doors"
	gate verify.model (Gate false false false false) moves
	gate:mut.always "one door at a time" (fn g(Gate):ref => !(g.inner_open and g.outer_open))
	gate.check
```

## Two tasks and one counter

Each task reads the counter and later writes what it has read plus one:

```synd
use pkg/verify

struct Counter
	value(int)
	// What each task has read, and how far it is: 0 before reading, 1 before writing, 2 done.
	read(list<int>)
	at(list<int>)

fn moves now(Counter):ref out(verify.Moves<Counter>):mut
	for i in 0..<2
		after now.clone
		after.at.(i) = now.at.(i) + 1
		if now.at.(i) == 0
			after.read.(i) = now.value
			out add "task {i} reads" after
		elif now.at.(i) == 1
			after.value = now.read.(i) + 1
			out add "task {i} writes" after

main
	counter verify.model (Counter 0 [0, 0] [0, 0]) moves
	counter.deadlock_ok = true
	counter:mut.always "nothing is lost" (fn c(Counter):ref => c.at != [2, 2] or c.value == 2)
	print counter.run.text
```

```text
`nothing is lost` is broken after 4 steps
  start: Counter(value: 0, read: [0, 0], at: [0, 0])
  1. task 0 reads: at: [0, 0] -> [1, 0]
  2. task 1 reads: at: [1, 0] -> [1, 1]
  3. task 0 writes: value: 0 -> 1, at: [1, 1] -> [2, 1]
  4. task 1 writes: at: [2, 1] -> [2, 2]
```

## Something has to happen

`eventually` asks that a rule comes true on every way from the start. A traffic light that may switch to blinking
yellow and stay there never has to show green:

```synd
use pkg/verify

struct Light
	colour(str)

fn moves light(Light):ref out(verify.Moves<Light>):mut
	match light.colour
		"red" -> out add "go" (Light "green")
		"green" -> out add "slow" (Light "yellow")
		"yellow" -> out add "stop" (Light "red")
		_ -> out add "blink" (Light "blinking")
	if light.colour == "red"
		out add "night" (Light "blinking")

main
	light verify.model (Light "red") moves
	light:mut.eventually "green" (fn l(Light):ref => l.colour == "green")
	print light.run.text
```

```text
`green` may never happen
  start: Light(colour: "red")
  1. night: colour: "red" -> "blinking"
  -- from here on it repeats forever --
  2. blink: nothing changes
```

A way that ends, or goes round in a circle, without the rule coming true is a mistake. No step is taken to be sure to
happen some day: if a circle is possible, it can go on forever.

## What there is

| | |
|---|---|
| `verify.model start moves` | a model; `moves` calls `out add "name" next_state` for every step |
| `m:mut.also_start state` | one more start |
| `m:mut.always "name" holds` | true in every state that can be reached |
| `m:mut.eventually "name" holds` | true sooner or later on every way |
| `m.deadlock_ok = true` | a state without a step is not a mistake |
| `m.limit = 5_000_000` | how many states to look at, 1,000,000 at first |
| `m.check` | for a test: stops it with the path |
| `m.run` | a report: `is_ok`, `verdict`, `rule`, `path`, `loop_from`, `states`, `depth`, `text` |

A deadlock, a state from which no step can be taken, is looked for unless `deadlock_ok` is set.

When the limit is reached before everything has been seen, `verify` says so and `check` fails: nothing has been proven.

The state is any type that can be compared, hashed, copied and printed, which a struct of numbers, booleans, texts and
lists is by itself. Keep it small: only what the rules and the steps look at. A release build goes through a million
states of a small struct in about a second; tests build without optimisation and are several times slower.

MIT licence.
