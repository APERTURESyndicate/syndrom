// The programs that `test/self-again.test.ts` and `test/self-lsp-again.test.ts` edit at random.
import type { Files } from "./random-edits.ts";

export const shop: Files = {
  "project.synx": 'project\n  name "shop"\n  entry "main.synd"\ndeps\n  notes "path:../notes"\nallow\n  notes "files"\n',
  "motd.txt": "welcome\n",
  "main.synd": `use money
use shapes
use things/stock
use things/words as w
use pkg/notes

GREETING:const (embed_text "motd.txt")
LIMIT:const (money.cents 3)

fn shown total(int) -> str
	if total > LIMIT
		ret "much: {total}"
	ret "little: {total}"

fn greet -> str
	ret GREETING trim

main
	shelf stock.new_shelf
	stock.put shelf:mut "tea" 3
	stock.put shelf:mut "milk" 4
	print (shown (stock.total shelf))
	print greet
	print (shapes.area (shapes.Shape.Square 3))
	print (w.join_all ["a", "b"])
	print (notes.size "motd.txt")
	print "{shapes.biggest [3, 9, 2] or 0} {shapes.rings}"

test "the total"
	shelf stock.new_shelf
	stock.put shelf:mut "tea" 3
	assert (stock.total shelf) == 3

test "much and little"
	assert (shown 1) == "little: 1"
	assert (shown 9999) == "much: 9999"
`,
  "money.synd": `// Whole cents.
RATE:const:pub 100
TABLE:const:pub (powers 5)

fn:pub:comptime cents whole(int) -> int
	ret scaled whole RATE

fn scaled whole(int) by(int) -> int
	ret whole * by

fn:comptime powers count(int) -> list<int>
	made(list<int>) []
	at 1
	for _ in 1..count
		made add at
		at = at * 2
	ret made

fn:pub show_cents it(int) -> str
	spare 1
	ret "{it / RATE}.{it % RATE}"

fn:pub:inline half it(int) -> int
	ret it / 2

test "powers of two"
	assert TABLE.len == 5
	assert TABLE.(4) == 16
`,
  "shapes.synd": `use money

enum:pub Shape
	Square side(int)
	Round radius(float)

trait Named
	fn name self:ref -> str
	fn loud self:ref -> str
		ret (self name) upper

impl Named for Shape
	fn name self:ref -> str
		match self
			Shape.Square _ -> ret "square"
			Shape.Round _ -> ret "round"

fn:pub area it(Shape) -> str
	match it
		Shape.Square side -> ret "{it loud} {side * side}"
		Shape.Round radius -> ret "{it loud} {radius * radius * 3.14}"

fn:pub biggest<T:Ord+Copy> xs(list<T>):ref -> option<T>
	best(option<T>) none
	for x in xs
		match best
			some b
				if x > b
					best = some x
			none
				best = some x
	ret best

fn price it(Shape) -> int
	match it
		Shape.Square side -> ret money.half (side * 100)
		Shape.Round _ -> ret money.TABLE.(2)

struct Ring<N>
	items(array<int, N>)
	at(int)

impl<N> Ring<N>
	fn put self:mut value(int)
		at self.at
		if at >= 0 and at < N
			self.items.(at) = value
		self.at = (at + 1) % N

// Only the body tells that this one is a number, and that the other one is a type.
fn counted<N> by(int) -> int
	ret N * by

fn many<T:Copy> one(T) count(int) -> list<T>
	all(list<T>) []
	for _ in 1..count
		all add one
	ret all

fn:pub rings -> int
	ring Ring<4>
	ring put 3
	ret (counted<16> 2) + (many<int> 1 3).len + ring.at

test "a square has a price"
	assert (price (Shape.Square 2)) == 100
`,
  "things/stock.synd": `use money

struct:pub Item
	name(str)
	count(int)

struct:pub Shelf
	items(list<Item>)

impl Drop for Shelf
	fn drop self:mut
		if self.items.len > 1000
			print "a big shelf"

fn:pub new_shelf -> Shelf
	ret Shelf []

fn:pub put shelf(Shelf):mut name(str) count(int)
	for one:mut in shelf.items:mut
		if one.name == name
			one.count += count
			ret
	shelf.items add (Item (name clone) count)

fn:pub total shelf(Shelf) -> int
	sum 0
	for one:ref in shelf.items
		sum += one.count
	ret sum

fn names shelf(Shelf) -> list<str>
	ret shelf.items map (fn x => x.name clone)

fn:pub sorted_names shelf(Shelf) -> list<str>
	all names shelf
	all sort
	ret all

fn taken shelf(Shelf):own -> list<Item>
	items shelf.items clone
	ret items

test "names come in order"
	shelf new_shelf
	put shelf:mut "milk" 1
	put shelf:mut "bread" 1
	assert (sorted_names shelf) == ["bread", "milk"]
	assert (taken shelf:own).len == 2
`,
  "things/words.synd": `use things/stock

fn:pub join_all all(list<str>) -> str
	made ""
	for one:ref in all
		made add one
		made add " "
	ret made trim

fn:pub first_of all(list<str>):own -> str
	for one:own in all:own
		ret one:own
	ret ""

fn:safe parsed text(str) -> int
	ret text to_int:pass:safe

fn:pub sum_of texts(list<str>) -> int
	sum 0
	for one:ref in texts
		sum += parsed:safe one or 0
	ret sum

fn:pub stocked names(list<str>) -> stock.Shelf
	shelf stock.new_shelf
	for one:ref in names
		stock.put shelf:mut one 1
	ret shelf
`,
};

// Here bodies need other bodies: their values are computed while the program is built.
export const values: Files = {
  "main.synd": `use parts/sizes
use parts/words as w

ROW:const (sizes.steps 2)
FIRST:const (w.letter 0)
NAMES:const (w.names)

fn row_sum -> int
	row(array<int, ROW>) [1, 2, 3, 4]
	sum 0
	for one in row
		sum += one
	ret sum

fn last_of_row -> int
	row(array<int, 4>) [1, 2, 3, 4]
	ret row.(ROW - 1)

fn split_evenly -> int
	ret sizes.share 12 3

fn called_early -> int
	ret sizes.share 9 (sizes.steps 1)

fn greeting -> str
	ret "{FIRST}{NAMES get 1 or ""}"

fn chosen -> str
	match ROW
		4 -> ret "four"
		_ -> ret "other"

main
	print row_sum
	print last_of_row
	print (split_evenly + called_early)
	print greeting
	print chosen
	print (sizes.area (sizes.new_field 3))

test "the row"
	assert row_sum == 10
	assert last_of_row == 4

test "a value of the build in a test"
	row(array<int, 4>) [0, 0, 0, 0]
	assert row.(sizes.steps 1) == 0
`,
  "parts/sizes.synd": `// Everything here is somebody's number while the program is built.
SIDE:const:pub 5

struct:pub Field
	cells(array<int, SIDE>)

fn:pub:comptime steps times(int) -> int
	ret grown times 1

fn grown times(int) by(int) -> int
	ret times + by + extra

fn extra -> int
	ret 1

fn:pub:comptime share whole(int) parts(int) -> int
	ret whole / parts

fn:pub new_field value(int) -> Field
	cells(array<int, SIDE>)
	cells.(4) = value
	ret Field cells

fn:pub area field(Field) -> int
	ret field.cells.(0) + (half SIDE)

fn:inline half a(int) -> int
	ret a / 2
`,
  "parts/words.synd": `use parts/sizes

ALL:const ["a", "b", "c"]

fn:pub:comptime letter at(int) -> str
	ret (ALL get_clone at) or ""

fn:pub:comptime names -> list<str>
	made(list<str>) []
	for at in 0..(sizes.steps 0)
		made add (letter at)
	ret made

fn:pub longest -> int
	best 0
	for one:ref in ALL
		if one.len > best
			best = one.len
	ret best
`,
};

export const notes: Files = {
  "project.synx": 'project\n  name "notes"\n  entry "src/lib.synd"\n',
  "src/lib.synd": `use std/fs

fn:pub size path(str) -> int
	ret fs.size:safe path or 0

fn:pub about -> str
	ret "notes"
`,
};
