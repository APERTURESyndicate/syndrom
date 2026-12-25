# Первые шаги в Syndrom

Введение на полчаса: от первой программы до задач и сервера. Все примеры отсюда собирает и запускает тест `start-guide`, так что они работают. Справка о модуле — `synd doc std/fs`, о том, что есть в любой программе без `use`, — `synd doc core`, о типе — `synd doc int` или `synd doc list`.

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
- Функцию вызывают без скобок и запятых: `rand (1..6)`. Метод пишется после значения: `text.trim`, `xs add 5`. Если вызов стоит внутри другого выражения, он берётся в скобки: `print (hp max 85)`.
- Целые делятся нацело, переполнение и деление на ноль останавливают программу с местом ошибки, а не дают неверное число.
- `float` становится `int`, только если он целый: `x.to_int:safe` откажет числу 2.5, поэтому сначала округлите: `x.floor.to_int:safe`, `ceil` или `round`.
- `"{price:.2}"` пишет дробное число с двумя знаками после запятой.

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

По номеру и по ключу элемента может не быть, поэтому `xs.0` и `ages.("Аня")` дают `option`: его раскрывают через `or запасное`, `if :age ages.("Аня")` или `match`.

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
struct:debug Hero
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

SYNX, формат файлов `.synx`, работает так же: структуру помечают `:synx`. В своей обобщённой функции граница — `<T:Synx>`, а для JSON — `<T:Json>`.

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

`load_synxl<T>` и `append_synxl` читают и пишут SYNXL — файл, где каждая запись на своей строке. Если типа для данных нет, `load_synx` без `<…>` даёт дерево значений.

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
- `every 5_s` с блоком под ним повторяет блок, пока функция не кончится.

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

## Тесты и проект

Тесты лежат рядом с кодом. `synd test` запускает все тесты проекта, в каком бы файле они ни лежали:

```synd test
fn is_even n(int) -> bool
	ret n % 2 == 0

test "чётные числа"
	assert (is_even 4)
	assert !(is_even 7)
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

Когда файлов больше одного, рядом кладут `project.synx`, а другой файл подключают строкой `use`: `use game/hero` открывает `game/hero.synd`, и его функция с пометкой `:pub` зовётся `hero.имя`. Пути в любом файле проекта считаются от папки, где лежит `project.synx`. Два модуля не могут подключать друг друга: то, что нужно обоим, выносят в третий.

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
| `a ? b : c` | `b if a else c` |
| `x => x * 2` | `fn x(int) => x * 2` |
| `x => x.name` | `.name` |
| `if let Some(x) = y`, `if (x := y)` | `if :x y` |
| `{...hero, hp: 40}` | `hero with hp: 40` |
| `x in range(1, 51)` | `x in 1..50` |
| `async`/`await` | `job task f x`, потом `await job` |

Писать можно и по привычке: компилятор узнаёт чужие слова и отвечает, как это пишется в Syndrom.
