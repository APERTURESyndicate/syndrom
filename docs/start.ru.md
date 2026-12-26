# Первые шаги в Syndrom

Введение на полчаса: от первой программы до задач и сервера. Все примеры отсюда собирает и запускает тест `start-guide`, так что они работают. Справка о модуле — `synd doc std/fs`, о том, что есть в любой программе без `use`, — `synd doc core`, о типе — `synd doc int` или `synd doc list`.

## Первая программа

Одна команда создаёт проект, следующая запускает его:

```sh
synd new hello
cd hello
synd run
```

В папке лежит маленькая игра `src/main.synd` с тестом (`synd test`) и `AGENTS.md` — страница, по которой ИИ-помощник учится писать на Syndrom. `--template game`, `server`, `window` или `library` начинает с другой заготовки.

Программа может быть и одним файлом. Файл `hello.synd`:

```synd
main
	name "мир"
	print "Привет, {name}!"
```

```text
Привет, мир!
```

`synd run hello.synd` запускает её, `synd build hello.synd --release` делает самостоятельный `.exe`. Отступ — один Tab на уровень, пробелами отступать нельзя. Короткая программа обходится без `main`: пишите код у самого края, строка за строкой, и он выполнится сверху вниз. `use`, функции и типы могут стоять там же.

Если Windows сообщает, что в собранном файле вирус (`Bearfoos.A!ml` и похожие имена на `!ml`), это догадка Защитника о новом неподписанном файле. Иногда хватает собрать заново; программу для других подписывают сертификатом.

## Переменные и вызовы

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

- `имя значение` заводит переменную, `имя = значение` меняет её. Тип пишется в скобках сразу после имени, обычно он не нужен.
- Функцию вызывают без скобок и запятых: `rand (1..6)`. Метод пишется после значения: `text.trim`, `xs add 5`. Если вызов стоит внутри другого выражения, он берётся в скобки: `print (hp max 85)`. Рядом с `and`, `or` и `!` скобки не нужны: `if hp > 0 and is_ready hero`.
- Целые делятся нацело, переполнение и деление на ноль останавливают программу с местом ошибки, а не дают неверное число.
- `float` становится `int`, только если он целый: `x.to_int:safe` откажет числу 2.5, поэтому сначала округлите: `x.floor.to_int:safe`, `ceil` или `round`.
- `"{price:.2}"` пишет дробное число с двумя знаками после запятой, `"{n:>8}"` ставит его в столбец, `"{n:,}"` отделяет тысячи.
- `print a b` пишет несколько значений через пробел. `a, b = b, a` меняет две переменные местами: сначала считаются все значения справа.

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

### Деньги

`float` хранит 0,1 лишь приблизительно, поэтому `0.1 + 0.2 == 0.3` — ложь. Для денег есть `decimal`: он хранит число так, как оно написано, до 18 цифр.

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

Целое рядом с `decimal` само становится `decimal`, а `float` — нет, ведь он уже неточен: напишите `x.to_decimal:safe`. Из текста число читает `"19.99" to_decimal`. `round 2` округляет половину от нуля. Лишние знаки после умножения и деления округляются, а если не помещается целая часть, программа останавливается. Тип понимают JSON, SYNX и `std/db`: `numeric` из PostgreSQL приходит цифра в цифру, SQLite хранит 15 цифр.

### Спросить человека

`input` ждёт строку с клавиатуры. Если после имени написан тип, ответ будет этого типа, а вопрос повторится, пока ответ не подойдёт. `confirm` спрашивает «да или нет», `choose` предлагает список.

```synd check
main
	name input "Name: "
	age(int)<1..120> input "Age: "
	if confirm "Do you like tea? "
		size choose "Cup:" ["small", "big"]
		print "a {size} cup for {name}, {age}"
```


## Условия и циклы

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

Оба конца диапазона входят: `1..3` — это 1, 2, 3. К следующему шагу цикла переходит `next`.

`step` берёт каждое десятое число, `in` спрашивает, есть ли значение в диапазоне или в списке, `!in` — наоборот. Обратный счёт — `(0..20).reverse`.

```synd
main
	for n in 0..20 step 10
		print n
	age 30
	print (age in 18..65)
	print ("чай" in ["кофе", "вода"])
```

```text
0
10
20
true
false
```

### Одно значение или другое

Значение можно выбрать прямо на месте: первое, если условие верно, иначе то, что после `else`. Вычисляется только выбранное.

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

Внутри вызова выбор берут в скобки. Если второго значения нет и что-то делается только иногда, это пишут под строкой с `if`.

### Переменная на один блок

Имя с двоеточием впереди живёт до конца своего блока: потом значение освобождается, и имени больше нет. Оно может повторить имя снаружи и не тронет его.

```synd
main
	team ["Лира", "Боря"]
	for name in team
		:line "{name} с нами"
		print line

	if :first team.0
		print "первый: {first}"
	if :third team.2
		print "третий: {third}"
	else
		print "больше никого"

	jobs ["подмести", "сварить"]
	while :job jobs.pop
		print job
```

```text
Лира с нами
Боря с нами
первый: Лира
больше никого
сварить
подмести
```

В `if`, `elif` и `while` значения справа может не быть: ветка выполняется, только если оно есть, и видит его под этим именем. Для того, что должно пережить блок, нужна обычная переменная.

## Функции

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
	print "{whole} и {rest}"
```

```text
10
20
3 и 2
```

Аргумент можно назвать по имени, в любом порядке после тех, что без имён: `damage 10 crit: true`.

## Списки, словари, множества

```synd
main
	xs [5, 3, 8]
	xs add 1
	xs sort
	print xs
	print "{xs.len}, сумма {xs.sum}"
	for at, x in xs
		if at == 0
			print "первый — {x}"

	ages ["Аня" -> 30]
	ages."Боря" = 25
	print (ages."Аня" or 0)
	print (ages."Вика" or 0)
	for name, age in ages
		print "{name}: {age}"

	seen(set<int>)
	seen add 7
	print (seen has 7)
```

```text
[1, 3, 5, 8]
4, сумма 17
первый — 1
30
0
Аня: 30
Боря: 25
true
```

По номеру и по ключу элемента может не быть, поэтому `xs.0` и `ages."Аня"` дают `option`: его раскрывают через `or запасное`, `if :age ages."Аня"` или `match`.

По номеру пишут там, где компилятор видит, что элемент есть, а новый ключ добавляется сам:

```synd
main
	xs [5, 3, 8]
	for i in 0..(xs.len - 1)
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

Если запасного значения нет, сразу после `or` можно уйти: `break` и `next` выходят из цикла или шага, `ret` — из функции.

```synd
fn first_long names(list<str>) -> str
	name (names | find <x.len > 3>) or ret "никого"
	ret name clone

main
	jobs ["подмести", "сварить"]
	loop
		job jobs.pop or break
		print job
	print (first_long ["Ян", "Лира"])
	print (first_long ["Ян"])
```

```text
сварить
подмести
Лира
никого
```

## Свои типы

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
		Move.Step dx dy -> ret "шаг на {dx}, {dy}"
		Move.Attack target -> ret "удар: {target}"
		Move.Wait -> ret "ждём"

main
	hero Hero "Лира"
	hero.hp -= 25
	print hero
	print (describe (Move.Step 1 -2))
	print (describe Move.Wait)
```

```text
Hero(name: "Лира", hp: 75)
шаг на 1, -2
ждём
```

`match` обязан разобрать все варианты: забытый — ошибка при сборке. `<0..100>` — граница, которую поле не перейдёт: что можно, компилятор доказывает сам, остальное проверяется при запуске. Функция с `:mut` о границе может не знать: после вызова значение проверяется, и только потом попадает в поле. А ссылку, которая осталась бы жить, на такое поле взять нельзя.

У ветви бывает условие: `some name if name.len > 3 -> …`. Пока ветвь не выбрана, в условии на значение только смотрят.

Несколько вариантов через запятую делят одну ветвь, а сам `match` может дать значение:

```synd
main
	day 6
	kind match day
		6, 7 -> "выходной"
		1..5 -> "будни"
		_ -> "нет такого дня"
	print kind
```

```text
выходной
```

Поля при создании можно называть, а `with` делает копию, в которой другие только названные поля:

```synd
struct Hero
	name(str)
	hp(int) 100
	gold(int) 0

fn box width(int) height(int) 1 depth(int) 1 -> int
	ret width * height * depth

main
	hero Hero "Лира" gold: 5
	rich hero with gold: 500
	print hero
	print rich
	print (box 4 depth: 3)
```

```text
Hero(name: "Лира", hp: 100, gold: 5)
Hero(name: "Лира", hp: 100, gold: 500)
12
```

Перечисление, варианты которого ничего не хранят, знает свой список: `Color.values` даёт их все, `color.name` — слово, а `Color.from_str` находит вариант по слову:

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

### Что умеет тип

То, что стоит в `impl`, вызывают через точку после значения. `self` — само значение: `self:ref` на него смотрит, `self:mut` меняет, и тогда в вызове тоже пишут `:mut`. Функция без `self` принадлежит типу: `Dog.puppy`.

```synd
struct Dog
	name(str)
	food(int) 0

impl Dog
	fn bark self:ref -> str
		ret "{self.name}: гав"

	fn feed self:mut amount(int)
		self.food += amount

	fn puppy name(str):own -> Dog
		ret Dog name:own

main
	rex Dog.puppy "Рекс"
	rex:mut.feed 3
	print rex.bark rex.food
```

```text
Рекс: гав 3
```

Обычная функция, `bark rex`, делает то же самое и ничем не хуже. Другим файлам функцию типа открывает `fn:pub`.

Там же типу дают свои `+`, `-`, `*`, `/` и `%`, а `+=` после этого работает сам. `get` и `set` — это то, чем `grid.(x, y)` читает и пишет:

```synd
struct Vec
	x(int)
	y(int)

impl Vec
	fn + self other(Vec) -> Vec
		ret Vec (self.x + other.x) (self.y + other.y)

	fn * self by(int) -> Vec
		ret Vec (self.x * by) (self.y * by)

struct Grid
	width(int)
	cells(list<int>)

impl Grid
	fn get self:ref x(int) y(int) -> int
		ret self.cells.(y * self.width + x) or 0

	fn set self:mut x(int) y(int) value(int)
		self.cells set_at:safe (y * self.width + x) value
			on_fail _
				pass

main
	at Vec 1 2
	at += (Vec 10 0) * 3
	print at
	grid Grid 3 ([0] repeat 9)
	grid.(1, 2) = 7
	grid.(1, 2) += 1
	print grid.(1, 2)
```

```text
Vec(x: 31, y: 2)
8
```

`==` и `<` приходят из контрактов `Eq` и `Ord`, о них дальше.

## Когда что-то может не получиться

Функция с пометкой `:safe` возвращает либо значение, либо ошибку. Забыть про ошибку нельзя, решить нужно на месте:

```synd
fn:safe parse_age text(str) -> int
	age text.to_int:pass
	if age < 0
		fail Error "age" "возраст не бывает отрицательным"
	ret age

main
	print (parse_age:safe "42" or 0)
	print (parse_age:safe "сорок" or 0)

	match parse_age:safe "-5"
		ok age -> print age
		err why -> print "ошибка: {why}"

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
ошибка: возраст не бывает отрицательным
12
```

- `:pass` передаёт ошибку тому, кто вызвал. Он работает внутри `fn:safe` и в `main`: там ошибка завершает программу, печатает `error: …` и даёт код выхода 1.
- `or` ставит запасное значение, `on_fail` выполняет блок, `match` разбирает оба случая.
- `or unit` после вызова в отдельной строке говорит, что ни ошибка, ни само значение не нужны: `xs remove_at:safe 0 or unit`.

### Всё или ничего

`undo` запоминает то, что вы назвали. Если из блока вышли с ошибкой, всё названное становится прежним; при любом другом выходе изменения остаются.

```synd
struct Hero
	gold(int)
	items(list<str>)

fn:safe buy hero(Hero):mut item(str) price(int)
	undo hero
		hero.items add (item clone)
		hero.gold -= price
		if hero.gold < 0
			fail Error "shop" "не хватает золота: {item}"

main
	hero Hero 50 []
	buy:safe hero:mut "меч" 40
		on_fail err
			print err
	buy:safe hero:mut "щит" 30
		on_fail err
			print err
	print "{hero.gold} {hero.items}"
```

```text
не хватает золота: щит
10 [меч]
```

Называйте только то, что блок меняет: `undo hero.gold, shop.stock` копирует два числа, а не всего героя. Файлы, сеть и уже напечатанное назад не возвращаются.

## Кому принадлежит значение

Сборщика мусора нет: у каждого значения один хозяин, и оно освобождается, когда хозяин закончился. Числа копируются сами, а строки, списки и структуры передаются по ссылке для чтения. Остальное говорят пометки:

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
	bag Bag ["меч"]
	pack bag:mut "щит"
	print (count bag)
	spare bag clone
	print (burn bag:own)
	print spare.items
```

```text
2
2
[меч, щит]
```

- без пометки — только читает; `:mut` — может изменить; `:own` — забирает насовсем;
- пометка пишется и у параметра, и в вызове, чтобы перемену было видно на месте;
- `clone` делает копию. Обратиться к отданному значению компилятор не даст.
- Функция может вернуть не копию, а ссылку на часть своего параметра. Метка называет параметр: `fn items_of bag(Bag):ref -> list<str>:ref<bag>`, а внутри — `ret bag.items`.

То, что надо сделать при любом выходе из функции, пишут сразу: `defer print "готово"` выполнится и после `ret`, и после ошибки, и при `exit`.

## Обобщённые функции и контракты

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

У функции контракта может быть тело: оно достаётся типам, которые не написали своего.

```synd
trait Animal
	fn name self:ref -> str

	fn greet self:ref -> str
		ret "Я {self.name}"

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
	print (Cat "Том").greet (Robot 2).greet
```

```text
Я Том beep
```

Параметром типа может быть и число — размер массива `array` внутри. Число известно уже при сборке, поэтому `Board<3, 2>` и `Board<8, 8>` — разные типы, а внутри `W` и `H` — обычные числа:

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

## Лямбды и конвейер

```synd
main
	names ["Лира", "Гром", "Эхо"]
	long names filter fn x => x.len > 3
	print long
	print (names map fn x => "{x}!")
	print ([1, 2, 3] | map (fn x => x * x) | sum)
	sizes names map fn x
		if x.len > 3
			ret "длинное"
		ret "короткое"
	print sizes
```

```text
[Лира, Гром]
[Лира!, Гром!, Эхо!]
14
[длинное, длинное, короткое]
```

Там, где функция, которая берёт лямбду, знает типы, писать их не нужно. Лямбде в переменной они нужны: `twice fn x(int) => x * 2`.

Лямбда, которая только берёт поле или зовёт метод без аргументов, пишется коротко — точка и имя:

```synd
struct Hero
	name(str)
	hp(int)

main
	team [Hero "Лира" 40, Hero "Боря" 7]
	team sort_by .hp
	for hero in team
		print hero.name
	print (["Лира", "Боря"] map .len)
```

```text
Боря
Лира
[4, 4]
```

С местом в кортеже так же: `pairs sort_by .0`.

`filter` даёт новый список. `retain` оставляет часть того, который есть, и у словарей с множествами он тоже есть: `scores retain (fn x(int):ref => x > 10)`, `ages retain (fn _name(str):ref age(int):ref => age >= 18)`.

Чтобы менять переменную снаружи, лямбда называет её:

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

Если такая лямбда во время работы вызовет сама себя, программа остановится: иначе она меняла бы то, что сама сейчас читает.

`fn:safe` — лямбда, которая может ответить ошибкой. `:pass` и `fail` работают в ней так же, как в функции, а ошибка уходит тому, кто её вызвал:

```synd
fn on_number text(str) work(func<int, result<unit, Error>>)
	number text.to_int or 0
	match work number
		ok _ -> print "{text}: готово"
		err why -> print "{text}: {why.message}"

main
	for text in ["8", "0"]
		on_number text fn:safe number
			if number == 0
				fail "делить не на кого"
			print (100 / number)
```

```text
12
8: готово
0: делить не на кого
```

### По одному значению

Функция с `yield` отдаёт значения по одному, и её результат — `gen`. Она не начинает работать, пока у неё не спросят первое значение, и идёт ровно настолько, насколько её спрашивают, поэтому может и не иметь конца:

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

`filter`, `map`, `take` и `skip` делают из одного генератора другой и забирают первый насовсем, поэтому переменная идёт туда с `:own`: `turns:own.take 3`. `to_list`, `count`, `fold` и `pull`, который даёт следующее значение или `none`, только спрашивают. `ret` заканчивает функцию раньше времени.

Генератор может идти по вашим данным, не собирая из них список. Тогда в результате сказано, на что он смотрит, `:ref<self>`:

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

Цикл по переменной берёт, сколько ему нужно, а остальное можно спросить позже. Функция с `yield` не бывает `:safe`: она работает, когда вызов уже закончился. Ошибки она тоже отдаёт как значения: `-> gen<result<int, Error>>`.

## Файлы и JSON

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

	write_file:safe "note.txt" "первая\nвторая"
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
- первая
- вторая
```

SYNX, формат файлов `.synx`, работает так же: структуру помечают `:synx`. В своей обобщённой функции граница — `<T:Synx>`, а для JSON — `<T:Json>`.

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

`load_synxl<T>` и `append_synxl` читают и пишут SYNXL — файл, где каждая запись на своей строке. Если типа для данных нет, `load_synx` без `<…>` даёт дерево значений.

### Файлы внутри программы

Страницу, картинку или целую папку можно вложить в программу, и рядом с ней ничего не нужно носить:

```text
page embed_text "page.html"    // str
logo embed_file "logo.png"     // buf<u8>
site embed_dir "public"        // map<str, buf<u8>>: "css/main.css" и так далее
```

Путь пишут готовым текстом, и считается он от папки файла, в котором стоит. Выйти за папку проекта нельзя, по ссылке тоже. Если файла нет, сборка останавливается и называет похожее имя. Имена с точки в начале в папку не входят. `synd run --hot` и `check --watch` видят изменение файла. Один файл — до 64 МБ.

## Задачи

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

Задача легче потока: их может быть сто тысяч.

- **Задача кончается вместе с функцией, которая её начала.** Если функция начала блок `task` и сразу вернулась, задача отменяется. Начинайте её в той функции, которая работает дальше, или верните задачу (`job task f x`, тип `task<T>`) и храните её.
- В `task slow_square n` аргументы считаются до начала задачи, а сама функция — уже внутри неё.
- `task` работает в том же потоке и уступает место, когда ждёт. `task:parallel` работает в другом потоке: он для долгих вычислений.
- `every 5_s` с блоком под ним повторяет блок, пока функция не кончится. Единицы времени: `ns`, `us`, `ms`, `s`, `min`, `h`, `d`.
- Работу над каждым элементом длинного списка `numbers map_parallel slow` раздаёт сразу всем ядрам, а `enemies:mut each_parallel step` меняет элементы на месте. Ответы стоят в порядке элементов. Для горстки быстрых шагов обычный `map` быстрее.

Задачи в разных потоках делят данные через `mutex` и `atomic`; передать задаче то, что ей не принадлежит, компилятор не даст:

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

`held names lock` ждёт своей очереди, а замок открывается, когда кончается `held`, — здесь в конце функции. Числу с `:atomic` замок не нужен.

`select` ждёт того, что случится первым:

```synd
main
	news chan<str>
	task
		sleep 20
		news send:pass "готово"
	select
		on news.recv text
			print (text or "закрыт")
		on timeout 1000
			print "слишком долго"
```

```text
готово
```

## Сервер

```synd check
use std/net

struct:json Note
	text(str)

main
	server 8080
		route get "/hello/{{name}}" req
			name req.params.("name") or "друг"
			ret text_response "Привет, {name}!" 200
		route post "/notes" req
			note Note:from_json:pass req.body
			ret json_response note 201
```

Непонятный JSON — ошибка внутри маршрута, и `:pass` превращает её в ответ 400, а любую другую ошибку — в 500. Каждый запрос обслуживает своя задача.

Переполнение, деление на ноль и другие `trap` кончают только тот запрос, в котором случились: клиент получает 500, в журнал идёт сообщение с местом, а всё, что запрос держал, освобождается. Остальные запросы идут дальше. Ответ 500 значит «виноват сервер», поэтому числам от чужих людей всё равно ставьте границы (`count(int)<1..100>`): на неверное число тогда придёт 400. Если кончились память или стек, сервер останавливается, так что держите его под присмотром службы, которая запустит его снова.

`static "/assets" "public"` в блоке отдаёт файлы папки: текст — это папка на диске, её ищут в папке, где запущена программа, а `static "/" site` отдаёт то, что `site embed_dir "public"` положил внутрь программы.

```synd check
use std/net

server 8080
	route get "/api/time" req
		ret "…"
	static "/" "public"
```

Сначала идут маршруты программы. В ответах есть `Content-Type` и `ETag` (с диска ещё `Last-Modified`); браузер, у которого файл уже есть, получает 304; `HEAD` и `Range` работают, поэтому видео можно перематывать. Папка отвечает своим `index.html`. Скрытые файлы (имя начинается с точки), выходы из папки и имена устройств Windows получают 404.

## Программа для командной строки

```synd check
!script

cli "greet" version "1.0"
	command "hello" "Здоровается"
		arg name(str) "Кого приветствовать"
		flag times(int)<1..10> 1 "Сколько раз" short "-t"
		flag loud(bool) "Заглавными буквами"

		run
			text "Привет, {name}!"
			if loud
				text = text upper
			for _ in 1..times
				print text
```

`greet hello Ada -t 2` здоровается дважды. `--help` и `--version` появляются сами, а на ошибку программа отвечает, чего ждала: ``--times: expected an integer from 1 to 10, not `20` ``.

- `arg` — слово на своём месте, `flag` — слово с чёрточками. Тип, граница и значение по умолчанию пишутся как в структуре, потом идёт текст для справки. `arg files(list<str>)` берёт все оставшиеся слова.
- После текста флага бывают `short "-t"` и `aliases ["--count"]`. `exclusive json xml` пропускает только один из двух.
- Программе с одним делом `command` не нужен: `arg`, `flag` и `run` пишутся прямо под `cli`.

`synd` дополняет по Tab команды, флаги и файлы `.synd`. Подключается один раз: в профиле PowerShell `synd completions powershell | Out-String | Invoke-Expression`, в `.bashrc` `eval "$(synd completions bash)"`, в `.zshrc` `eval "$(synd completions zsh)"`.

`synd` без аргументов в консоли пробует строки кода по одной: выражение печатает значение, переменные, `fn`, `struct`, `enum` и `use` запоминаются, блок продолжается с приглашением `. ` до пустой строки. Есть `:help`, `:clear`, `:quit` и Ctrl+D. Сеанс — это одна программа, которая на каждую строку собирается заново, поэтому строка занимает около секунды. Прежние строки выполняются заново молча, кроме тех, что читают или пишут что-то снаружи программы: такая строка выполняется один раз, и из её значений сохраняются только числа, `bool`, тексты и списки из них.

## Тесты и проект

Тесты лежат рядом с кодом. `synd test` запускает все тесты проекта, в каком бы файле они ни лежали:

```synd test
fn is_even n(int) -> bool
	ret n % 2 == 0

test "чётные числа"
	assert (is_even 4)
	assert !(is_even 7)
```

Если сравнение не выполнилось, видны обе его стороны:

```text
trap: assertion failed: Pet(name: "Rex", age: 3) == Pet(name: "Rex", age: 2) at pets.synd:12:2
```

Если программа остановилась внутри других вызовов, `synd run`, `synd test` и сборка без `--release` говорят, кто кого вызвал, начиная с последнего вызова:

```text
trap: division by zero at game.synd:4:12
  in share, called at game.synd:9:9
  in turn, called at game.synd:14:3
```

После запятой пишут сообщение на случай, если `assert` не выполнится; текст вычисляется только тогда: `assert left <= hp, "{left} из {hp}"`.

Тест с параметрами запускается 200 раз с разными значениями: сначала края границ, потом случайные числа, каждый раз одни и те же. Если он упал, в сообщении есть эти значения.

```synd test
fn hit hp(int) damage(int) -> int
	ret (hp - damage) max 0

test "урон не лечит" hp(int)<0..100> damage(int)<0..50>
	left hit hp damage
	assert left in 0..100
	assert left <= hp
```

`synd test --coverage` показывает для каждого файла программы, какую долю его строк выполнили тесты и какие строки они не выполнили; библиотека, пакеты и строки самих тестов не считаются. `--coverage=lcov` вдобавок пишет `out/coverage.lcov`, который читают редакторы и сервисы. Файла, которым не пользуются ни программа, ни тесты, в списке нет.

Блок `bench "имя"` стоит рядом с тестами и меряет скорость. `synd bench` собирает его как с `--release`, повторяет тело, пока не наберётся достаточно времени, и печатает время одного прохода, разброс замеров и число проходов в секунду. Значение последнего выражения всегда вычисляется, а то, что тело печатает, выбрасывается. `--filter` выбирает замеры по имени.

```synd test
fn fib n(int) -> int
	if n < 2
		ret n
	ret (fib (n - 1)) + (fib (n - 2))

bench "fib 20"
	fib 20
```

Когда файлов больше одного, рядом кладут `project.synx`, а другой файл подключают строкой `use`: `use game/hero` открывает `game/hero.synd`, и его функция с пометкой `:pub` зовётся `hero.имя`. Пути в любом файле проекта считаются от папки, где лежит `project.synx`. Два модуля не могут подключать друг друга: то, что нужно обоим, выносят в третий.

Программе для Windows `synd build` даёт версию из `project.synx`, а с этими ключами ещё значок и названия, которые Windows показывает в свойствах файла; все ключи необязательны. Значок — это `.ico` или `.png` не больше 256 на 256 пикселей. На программы для Linux и macOS это не действует.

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

`--target linux-x64` собирает программу для Linux, в том числе на Windows: `synd build --release --target linux-x64`. Окна, игры и звук (`std/gpu`, `std/ui`, `std/audio`) работают там из того же исходника. Что для них нужно на компьютере человека, сказано в [std/gpu](std-gpu.md#on-linux).

## Для игр и быстрых циклов

Враги, пули и эффекты всё время появляются и исчезают и при этом ссылаются друг на друга. `mem.Pool` держит их рядом в памяти и выдаёт каждому `Id` — маленький номер, который можно хранить где угодно. Когда врага больше нет, его `Id` ничего не находит, даже если место занял новый, поэтому указателей на мёртвых не бывает.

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

`get` и `get_mut` дают значение или `none`, `for enemy in enemies:mut` меняет всех сразу, `retain` оставляет тех, про кого вы сказали «да». На место удалённого встаёт последний, так что порядок меняется.

`mem.Arena` — память для того, что живёт один кадр. `put` в несколько раз быстрее, чем `shared`, а `reset` отпускает всё разом и оставляет память следующему кадру. Держать значение из прошлого кадра после `reset` компилятор не даст.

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

`std/simd` считает сразу несколько чисел: `f32x4`, `f32x8`, `f64x4`, `i32x4` и `i32x8`. Сравнение `a less b` даёт маску, а `mask pick a b` выбирает по ней каждое число. Простые циклы компилятор часто ускоряет так сам, поэтому сравните время до и после.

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

## Функции на C

Чужую библиотеку подключает `extern "c"`: имя файла (в Linux — `"libc"` или имя `.so`) и функции с типами C. Компилятор не видит, что внутри, поэтому вызов пишут в блоке `unsafe`, а модулю нужна строка `!unsafe`.

```synd
!unsafe
use std/mem

extern "c" "msvcrt.dll"
	fn strlen text(ptr<u8>) -> u64

main
	text mem.c_text:safe "привет" or (buf<u8>)
	unsafe
		print (strlen (mem.items text:mut))

		numbers(ptr<int>) alloc 2
		ptr_write numbers 20
		ptr_write (mem.step numbers 1) 22
		print ((ptr_read numbers) + (ptr_read (mem.step numbers 1)))
		free numbers 2
```

```text
12
42
```

Текст C кончается нулём — его готовит `mem.c_text`, а обратно читает `mem.from_c`. `alloc`, `free`, `ptr_read` и `ptr_write` работают с памятью напрямую: здесь за неё отвечает программа, а не компилятор. Структуру для C помечают `:repr_c`.

Писать эти объявления руками не нужно. `synd bind sqlite3.h --lib sqlite3.dll` читает заголовок C тем `clang`, что идёт с Syndrom, и пишет модуль `src/sqlite3.synd`: функции, структуры, а перечисления и простые `#define` — константами. Указатель на тип, который C не показывает (`sqlite3 *`), и указатель на функцию там — `ptr<unit>`. Что записать нельзя, перечислено с причиной и в выводе, и в файле. Параметры — в `synd bind --help`.

## Если вы пришли из другого языка

| Там | Здесь |
|---|---|
| `x = 5`, `let x = 5` | `x 5`, а изменить — `x = 6` |
| `f(a, b)` | `f a b` |
| `input("Имя: ")`, `int(input("Возраст: "))` | `name input "Имя: "`, `age(int) input "Возраст: "` |
| `{"Аня": 7}`, `ages["Боря"] += 1` | `["Аня" -> 7]`, `ages."Боря" += 1` |
| `xs[i] = 5` | `xs.(i) = 5` |
| `return`, `continue`, `else if` | `ret`, `next`, `elif` |
| `range(10)`, `0..<10` | `0..9` |
| `null`, `None`, `undefined` | `option<T>`: `none` или `some x` |
| `try`/`catch`, `throw` | `:safe`, `on_fail`, `fail` |
| `class` с методами | `struct Dog`, а его функции — в `impl Dog` |
| `__add__`, `operator+`, `__getitem__` | `fn + self other(Vec) -> Vec`, `fn get self:ref …` в `impl` |
| `a ? b : c` | `b if a else c` |
| `x => x * 2` | `fn x(int) => x * 2` |
| `x => x.name` | `.name` |
| `yield x`, `def f() -> Iterator[int]` | `yield x`, `fn f -> gen<int>` |
| `if let Some(x) = y`, `if (x := y)` | `if :x y` |
| `{...hero, hp: 40}` | `hero with hp: 40` |
| `x in range(1, 51)` | `x in 1..50` |
| `async`/`await` | `job task f x`, потом `await job` |

Писать можно и по привычке: компилятор узнаёт чужие слова и отвечает, как это пишется в Syndrom.
