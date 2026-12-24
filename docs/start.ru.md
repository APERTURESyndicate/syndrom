# Первые шаги в Syndrom

Введение на полчаса: от первой программы до задач и сервера. Все примеры отсюда собирает и запускает тест `start-guide`, так что они работают. Справка о модуле — `synd doc std/fs`.

## Первая программа

Файл `hello.synd`:

```synd
main
	name "мир"
	print "Привет, {name}!"
```

```text
Привет, мир!
```

`synd run hello.synd` запускает её, `synd build hello.synd --release` делает самостоятельный `.exe`. Отступ — один Tab на уровень, пробелами отступать нельзя. Для короткой программы вместо `main` можно поставить первой строкой `!script` и писать без отступа.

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
- Функцию вызывают без скобок и запятых: `rand 1 6`. Метод пишется после значения: `text.trim`, `xs add 5`. Если вызов стоит внутри другого выражения, он берётся в скобки: `print (hp max 85)`.
- Целые делятся нацело, переполнение и деление на ноль останавливают программу с местом ошибки, а не дают неверное число.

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

	ages(map<str, int>)
	ages set "Аня" 30
	ages set "Боря" 25
	print (ages.("Аня") or 0)
	print (ages.("Вика") or 0)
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

По номеру и по ключу элемента может не быть, поэтому `xs.0` и `ages.("Аня")` дают `option`: его раскрывают через `or запасное` или `match`.

## Свои типы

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

- `:pass` передаёт ошибку тому, кто вызвал, — работает внутри `fn:safe`.
- `or` ставит запасное значение, `on_fail` выполняет блок, `match` разбирает оба случая.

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

## Лямбды и конвейер

```synd
main
	names ["Лира", "Гром", "Эхо"]
	long names filter (fn x(str):ref => x.len > 3)
	print long
	lengths names map (fn x(str):ref => x.len)
	print lengths
	print ([1, 2, 3] | map (fn x(int) => x * x) | sum)
```

```text
[Лира, Гром]
[4, 4, 3]
14
```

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

## Файлы и JSON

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

Задача легче потока: их может быть сто тысяч. Общие данные кладут в `mutex` из `std/sync`; передать задаче то, что ей не принадлежит, компилятор не даст.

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

Переполнение, деление на ноль и другие `trap` — ошибка программы, а не запроса: они останавливают весь сервер, а не один ответ. Числам от чужих людей ставьте границы (`count(int):<min:1, max:100>`) или считайте через `checked_add:safe`, а сам сервер держите под присмотром службы, которая запустит его снова.

## Тесты и проект

Тесты лежат рядом с кодом и запускаются командой `synd test`:

```synd test
fn is_even n(int) -> bool
	ret n % 2 == 0

test "чётные числа"
	assert (is_even 4)
	assert !(is_even 7)
```

Когда файлов больше одного, рядом кладут `project.synx`, а другой файл подключают строкой `use`: `use game/hero` открывает `game/hero.synd`, и его функция с пометкой `:pub` зовётся `hero.имя`.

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

## Если вы пришли из другого языка

| Там | Здесь |
|---|---|
| `x = 5`, `let x = 5` | `x 5`, а изменить — `x = 6` |
| `f(a, b)` | `f a b` |
| `return`, `continue`, `else if` | `ret`, `next`, `elif` |
| `range(10)`, `0..<10` | `0..9` |
| `null`, `None`, `undefined` | `option<T>`: `none` или `some x` |
| `try`/`catch`, `throw` | `:safe`, `on_fail`, `fail` |
| `class` с методами | `struct`, `trait` и `impl` |
| `x => x * 2` | `fn x(int) => x * 2` |
| `async`/`await` | `job task f x`, потом `await job` |

Писать можно и по привычке: компилятор узнаёт чужие слова и отвечает, как это пишется в Syndrom.
