# Changelog

To add an entry: put a new section above the others with the heading `## 1.0.1 — 2027-01-15` (version, dash, ISO date). Write what changes for people who use the language, one line per change, grouped under Language, Library, Tools, Platforms, Packages and Known limits. Start a line with **Breaking** if old code stops building, and say what to write instead. The site shows this file, so the text above the first version is not published.

## 3.0.0 — 2026-12-27

The version jumps from 1.1 to 3.0 so that Syndrom and SYNX come to one number; there is no Syndrom 2. Projects and packages with `language "1.0"` or any other 1.x go on building.

What takes one command in Python takes one command here: a question to the person at the keyboard, a map in one line, a change of an item by its number, and the everyday commands of lists, texts, numbers and files without `use`. Old code builds as before, apart from the three places marked **Breaking**.

### Language

- A function of `extern "c"` marked `fn:pub` is open to other files. The marker used to do nothing there, and the function stayed private to its module.
- `input` needs no type for a text and works inside an expression: `name input "Name: "`, `if (input "More? ") == "yes"`. With a type, `age(int) input "Age: "`, the question is asked again until the answer fits. `age(int):input "Age: "` works as before.
- **Breaking.** `input "text"` on a line of its own asks a question. It used to declare a variable named `input`: give that variable another name.
- `["Ann" -> 7, "Bob" -> 5]` is a map in one line, and `[]` is an empty one where the type is known.
- `ages."Bob" = 7` and `counts.(word) += 1` write by a key. A new key is added; `+=` and `-=` begin with zero then.
- `xs.(i) = v`, `xs.(i) += v` and `heroes.(i).hp -= 5` write by an index, in a list and in an `array`, where the compiler can see that the index is right: in a loop over the indexes, after a check such as `if i >= 0 and i < xs.len`, right after the list is written. Anywhere else the error says what to do, and `set_at:safe` stays.
- `impl Dog` gives a type functions of its own: `rex.bark`, `rex:mut.feed 3`, and without `self` `Dog.puppy "Rex"`. They are closed to other files until they are `fn:pub`.
- `fn + self other(Vec) -> Vec` in `impl` gives a type its own `+`, and so do `-`, `*`, `/` and `%`; `a += b` and `-a` work by them. A second `*` may take another type, `v * 2` beside `v * w`. `==` and `<` still come from `Eq` and `Ord`.
- A function of a `trait` can have a body: a type whose `impl` says nothing of its own gets that one. The body calls the other functions of the contract through `self`, and `dyn` works with it as well.
- `grid.(x, y)` of a type of your own calls its `get`, `grid.(x, y) = 5` its `set`, and with `get_mut` a part can be written: `board.(x, y).hp -= 1`.
- `hurt heroes.(i):mut 5` gives an item of a list to a function that changes it, where the compiler can see that the index is right.
- A call needs no parentheses beside `and`, `or` and `!`: `if n > 0 and is_ready n`, `if !is_ready n or n > 5`, `size find a or make b`, `team filter <is_ready x>`. Beside signs such as `+` and `==` it still does.
- `for (name, age) in people` takes every tuple apart, `for at, (name, age) in people` counts them too, and with `people:mut` the parts are changed in place.
- A lambda needs no types where the function that takes it knows them: `xs map (fn n => n * 10)`, `team sort_by (fn one => one.hp)`. With lines under it, its first `ret` says what it gives.
- A program may do without `main` and without `!script`: the code at the edge of the file runs from top to bottom.
- `:pass` and `fail` work in `main`: the error is written to stderr as `error: …`, what `defer` has put off runs, and the program ends with the code 1.
- `Color.values`, `color.name` and `Color.from_str "Red"` of an enum whose variants hold nothing.
- `to_int`, `to_i64` and the like need no `or` where the value always fits, as a `u8` in an `int`. Old code with `or` builds as before.
- `price(decimal) 19.90`: a number for money that keeps every digit as it is written, up to 18 of them. `+`, `-`, `*`, `/`, `%`, comparisons, `round 2`, `sum`, `sum_by`, `{price:.2}`, JSON, SYNX and `std/db` know it, and an integer beside it needs no conversion. In JSON and `.synx` a number is a `float` and brings 15 digits whole, so a longer `decimal` is written there as a text.
- `struct Grid<N>` with `cells(array<int, N>)` takes a size: `Grid<16>`, or `Grid<SIDE>` with a constant. In its code `N` is a number, and a check against it, `at >= 0 and at < N`, proves the index.
- An `array` of structures and a type with parameters may be left without a value where everything in it has one: `cells(array<Cell, 64>)`, `(Grid<Cell, 64>)`.
- `:json` and `:synx` read and write an `array`; a list of another length is a mistake.
- `5_min`, `2_h` and `1_d` beside `90_s`.
- `team max_by .hp`, `team min_by .hp` and `cart sum_by .price`.
- `a, b = b, a`: all the values on the right are worked out first. The places may be variables, fields, items of a list or keys of a map, and the value may be a call that gives several.
- `print a b` writes several values with a space between them, and `print` alone an empty line.
- `print`, `{…}` and `log` show a value of any type of your own, with everything inside it: `Hero(name: "Ann", hp: 5, pet: Pet(name: "Rex"))`. The marker `:debug` is no longer needed and does no harm. A `Display` of your own still decides, a field with `:secret` is shown as `***`, a function as `…`.
- `fn:safe line` is a lambda that can fail: `:pass` and `fail` work in it, and coming to its end is a success. It goes wherever a `func<…, result<…, Error>>` is wanted, such as a handler of a bot.
- `xs remove_at:safe 0 or unit` on a line of its own ignores the error and also the value, and an `on_fail` under such a line may come to its end without a value.
- `yield` gives values out one by one: `fn squares -> gen<int>` runs only as far as somebody asks, `for one in squares`. `filter`, `map`, `take`, `skip`, `to_list`, `fold`, `count` and `pull` work on it. **Breaking:** `yield` is a reserved word now.
- `embed_text "page.html"`, `embed_file "logo.png"` and `embed_dir "public"` put a file or a whole folder into the program while it is built.
- In a `server` block, `static "/assets" "public"` serves the files of a folder, or of what `embed_dir` has put into the program, with `ETag`, 304, `HEAD` and ranges. The routes of the program come first.
- `dbg x (hp + 1)` writes to stderr what is written, what it is and where: `x = 5, hp + 1 = 6 (main.synd:12)`. `dbg` alone writes the place, `dbg "here"` a note. `dbg 5` declares a variable, as it did.
- `assert a == b` that does not hold shows both sides: `assertion failed: 4 == 5`. Of long values it shows the place where they part. In `assert a and b` each half answers for itself, and what an `assert` has checked, such as `i < xs.len`, the compiler knows further on.
- In a string a value takes a side, a width, zeros, thousands and digits: `{n:>8}`, `{n:<8}`, `{n:03}`, `{n:,}`, `{x:>10,.2}`.

### Library

- `confirm "Sure? "` asks for yes or no, `choose "Level:" levels` shows a list and gives the item that was chosen.
- Lists: `average`, `sorted`, `reversed`, `pick`, `shuffle`, `zip`, `chunks`, `group_by`, `counts`, `flatten`, `position`.
- Texts: `count`, `reversed`, `capitalize`, `title`, `chars`. The methods `words`, `lines`, `index_of`, `pad_left`, `pad_right`, `pad_center`, `trim_start`, `trim_end`, `trim` with signs of your own, `is_digit`, `is_letter`, `is_upper` and `is_lower` need no `use std/text`.
- Numbers: `x round 2`, `x.sqrt`, `n pow 10` for whole numbers and `x pow 0.5` for fractions, `rand_float`, all without `use std/math`.
- Files: `append_file:safe` adds to the end, `read_lines:safe` gives the lines.
- A WebAssembly program has the files that its page gives, `load({ files: { "save.synx": text } })`: `read_file`, `write_file`, `append_file`, `load_synx`, `save_synx` and `std/io` work with them, and the page sees what the program has written. `std/fs` is still not there.
- `std/image`: pictures in memory on every system, WebAssembly included. It reads PNG, JPEG (baseline and progressive, turned as the camera says) and BMP, writes PNG and BMP, and can `crop`, `resize` (smooth, or `smooth false` for pixel art), `flip_x`, `flip_y`, `rotate`, `draw` one picture over another, `fill_rect`, `gray`, `get` and `set` a pixel. A damaged file is an error.
- `net.stream` takes a body, as `net.request` does: the answer to a question comes line by line while it is being written.
- `std/mem`: `Pool<T>` holds many values that come and go, such as enemies and bullets. `add` gives an `Id`, `get` finds the value by it at once, and an `Id` whose value is gone finds nothing. `for id, enemy in enemies` goes over them as fast as over a list.
- `std/simd`: `f32x4`, `f32x8`, `f64x4`, `i32x4` and `i32x8` do one operation on several numbers at once, with masks and `load` and `save` for lists. The longest of 4096 vectors is found 3 times faster than one by one.
- `std/mem`: `Arena` is memory for what lives one frame: `frame put (Spark 1 2)` is several times faster than `shared`, and `frame:mut reset` lets everything go at once. The compiler lets nobody hold a reference over the `reset`.
- `std/gpu`: `gpu.texture:safe picture` makes a texture of a picture, and `draw_sprite` takes `flip_x` and `flip_y`.
- `numbers map_parallel slow` works on a list on all the cores at once and keeps the order, and `enemies:mut each_parallel step` changes the items in place. The compiler does not let the function change what several threads see.
- **Breaking.** A contract of your own that gives a list, a text or a number a method with the name of a new command, such as `average`, no longer decides what `xs.average` means: the command of the language does. Give the method another name.

### Packages

- `@syndrom/telegram`: a bot with commands, buttons and pictures, by long polling.
- `@syndrom/discord`: a bot with messages, slash commands and files over gateway version 10; it keeps its session through broken connections.
- `@syndrom/ai`: one way to ask Claude and every service that speaks like OpenAI: chats, answers by pieces, tools and pictures.
- `@syndrom/mail`: letters over SMTP with STARTTLS or TLS, HTML and attachments, names and subjects in any script.

### Tools

- `synd bind sqlite3.h --lib sqlite3.dll` writes the `extern "c"` module of a C library from its header: functions, structs, and enums and simple `#define`s as constants, with a list of what had to be left out and why.
- `synd test --coverage` shows which lines of the program the tests have run, and `--coverage=lcov` writes them to `out/coverage.lcov`.
- `synd` with nothing after it opens a session in a console: an expression prints its value; variables, `fn`, `struct`, `enum` and `use` are remembered; a mistake leaves what there was. A line that reads or writes outside of the program is done once.
- `bench "name"` blocks and `synd bench` measure the time of a piece of code, built as with `--release`: the median of a pass, its spread and the passes in a second.
- `synd completions powershell|bash|zsh` prints a script that completes commands, flags, targets, templates and `.synd` files on Tab.
- `synd build --lib` makes a library of the functions `:export` for C, C++, C#, Unity and Godot: a `.dll`, `.so` or `.dylib` with a header beside it. Numbers, `bool`, texts, bytes, lists of numbers and `:repr_c` structures go both ways, and an error of a function `:safe` is an answer, not the end of the program. `--python` adds a module that is ready for `import`, with type hints and exceptions. See `docs/clib.md`.
- `synd build` gives a program for Windows the version from `project.synx`, and with `build.icon`, `build.title`, `build.company` and `build.copyright` an icon and the names that Windows shows. It needs no other program.
- Under a mistake stands the line of code with a mark below the place.
- Under a trap stand the calls that have led to it, the last one first: `in share, called at game.synd:9:9`. `synd run`, `synd test` and builds without `--release` have it; a release build says only the place, as before.
- `synd test` shows the line on which a test has stopped.
- `synd new hello` starts a project that runs at once, with a test, a `README.md`, a `.gitignore` and `AGENTS.md`, a page from which an AI assistant learns to write Syndrom. `--template game`, `server`, `window` or `library` starts from a small game, an HTTP server, a window with a list or a package for the registry; `synd new .` uses this empty folder.
- `synd fix [files and folders]` puts right what has one reading only: spaces at the start of lines, words of other languages such as `True` and `return`, `&&`, `x = 5` where a variable begins, a colon after `if`, a misspelled name, a forgotten `use std/…`, `:mut` or `:own`. It says each change, and `--dry-run` changes nothing. `check`, `run` and `build` say how many of their errors it can fix.
- A message in JSON carries its edits in the field `fixes`.
- The editor server has quick fixes, types beside variables and `Run` above `main` and tests; the VS Code extension runs, tests and fixes files.
- A debugger. In VS Code a click beside a line sets a breakpoint and F5 starts the program, or `Debug` above `main` and above a test. The program stops there with the variables, their values and the calls that have led to it, and goes on step by step. It needs the extension C/C++ on Windows or CodeLLDB on Linux and macOS: see [docs/debugger.md](docs/debugger.md).
- `synd build --debug` builds a program for any debugger: with a `.pdb` on Windows, with DWARF elsewhere. `--test "name"` builds one test. Other builds are as they were.
- The installer for Windows gives `.synd` and `.synx` files their own icons; with Apeiron they appear after Syndrom is started for the first time.
- `synd update` takes the newest versions that `deps` allows and says what has changed; for what `deps` does not allow it names the command.
- `synd packages` shows what lies on the computer and which projects use it, `synd packages open` opens the folder, `synd packages clean` removes what no project uses.
- On Windows the packages lie in `%LOCALAPPDATA%\APERTURESyndicate\Syndrom Packages`; the folder of the old place moves there by itself.
- `use std/csv` and `use pkg/csv` say which command adds the ready package of the registry, and so do the others of `@syndrom`.
- `uses: APERTURESyndicate/syndrom@v3` puts `synd` on a GitHub runner with Linux or Windows, and `ghcr.io/aperturesyndicate/syndrom` is an image for Docker with `synd` and everything it needs.
- The compiler can work inside of a web page: `bun tools/build-play.ts` makes one file that checks, runs, tests and formats programs there, without a server. The playground of the site is made with it.
- The compiler answers more habits from Python with the way it is written here: `raw_input`, `randint`, `"-" * 20`, `print a, b`, `x ** 2`, `isdigit`, `rjust`.

### Platforms

- `std/gpu`, `std/ui` and `std/audio` work on Linux x64: windows, games, shaders, interfaces and sound build with `--target linux-x64` from the same source, on Windows too. A window goes through X11 (XWayland under Wayland), pictures through OpenGL 4.3, sound through ALSA. The program opens these libraries when it needs them, and where one is missing the error says which.

## 1.1.0 — 2026-12-25

Servers that outlive a mistake in one request, deeper recursion, builds and loops that take a part of the time, and many holes closed. Two things ask for a look at old code: a file needs its own `use` line for the methods of a module, and code that could read freed memory no longer builds.

### Language

- A stack overflow names the function that used the stack up: `trap: stack overflow in parse_value at json.synd:40:4`.
- The stack is 64 MB for the program instead of 8, and 8 MB for a task instead of 1: recursion goes eight times deeper. Memory is taken only as the stack grows.
- A `task` or an `every` that the end of its function cuts off is a warning of every build (W8009); before, only `synd lint` said so.
- **Breaking.** A file that calls the methods of a module without its own `use` line does not build (E2002). It was a warning: such a file built only as long as another file had the line. The error says which line to add.
- `assert` takes a message after a comma: `assert left <= hp, "{left} of {hp} left"`. The message is made only when the condition does not hold.
- A function of your own can say that it does not come back: `fn die why(str) -> never`. It ends an `on_fail`, a branch and an `or`, as `exit` does.
- A value can be chosen in place: `color cream if isOwned else dim`. Only the chosen side is worked out, and whoever only reads the result leaves both values where they are.
- After `or` you can leave instead of giving a value: `job jobs.pop or break`, `name names.0 or next`, `user (find id) or ret 404 "no such user"`, `n text.to_int or fail "not a number"`.
- `result<int>` is short for `result<int, Error>`; an error of your own is still written out.
- `%=`, also for a counter shared by tasks.

### Library

- A `trap` in a route (overflow, division by zero, an index out of bounds, a failed `assert`) ends that request with a 500 and a line in the log; the other requests and the server go on. In a chat over WebSocket it closes that one connection with the code 1011. A program without `server` is built as before.
- `retain` keeps a part of a list, a map or a set in place: `ages retain (fn _name(str):ref age(int):ref => age >= 18)`.

### Packages

- `language "1.0"` in `project.synx` means Syndrom 1.0 or any later 1.x, so packages made for 1.0 go on building. A package that needs more says so: `language "1.0.1"`.

### Speed

- Loops that go through lists by index run faster: adding one list to another takes a third of the time it took, blurring a picture 40 %, multiplying matrices two thirds. Every index is still checked.
- `zip.gzip` takes 40 % of the time, for a file that is as small as before.
- A number becomes text up to a quarter faster.
- A large program is built in parts on several processors at once. With `--release` an app of 3,500 lines takes 1.8 seconds instead of 5.5, and one of 1,300 lines 1.1 instead of 2.4. Without it a build takes 13 to 25 % less time.
- After a small change only the parts of a program that are different are compiled again: with `--release` the next build of an app of 3,500 lines takes 1.5 seconds instead of 2.1, and one without a change half a second. What clang has made stays in `~/.synd/objects` for a week, 512 MB of it at most.

### Fixed

- **Security.** On Windows a certificate could name an address, and the program went there before it knew whether to trust anybody: a stranger chose the address and held the program for up to 22 seconds. Now nobody is asked. A server that leaves out the certificate in the middle of its chain is refused, as it is on Linux.
- **Security.** Messages of TLS with nothing in them, such as endless news about new keys, no longer hold a server up nor get past the time limit of a connection: after a few of them in a row the connection is closed.
- **Security.** The compiler let a list be changed or freed while a reference into it was still read by a `match` with four or more numbers, and the program read freed memory. Such a program is now an error, as it was with fewer numbers.
- **Security.** Reading SYNXL one record at a time went on after a wrong `!fields` line with the fields from before it and wrote past the end of a block of memory. Now the records after such a line are errors.
- **Security.** A database connection and its transaction, held by two tasks, spoke to PostgreSQL at the same time and ended the program with a crash. Now the second one waits until the first has its answer.
- **Security.** `fs.remove_all` on Windows could empty a folder outside of the one it was given: when somebody put a junction on its way while it ran, and also without that when a name that ends with a dot or a space stood beside a junction of the same name. Everything is now deleted through folders that are held open.
- **Security.** `gpu.on_error` took a function that looks at the variables of its caller and went on calling it after they were gone. Such a function is now an error (E3002): write `fn capture [name:own] …`.
- **Security.** `fn capture [x:mut]` could change what may only be read, and `fn capture [x:own]` inside another function took the same value again at every call. Both let a program read freed memory and are now errors (E3002, E3001).
- **Security.** The compiler did not follow a `:mut` reference that a function from elsewhere lets out inside of another one, nor a value whose `Drop` looks through references when a generic function puts it away in a function or a `dyn`. Such programs could read freed memory and are now errors (E3002).
- **Security.** `match o:mut` with `some x:mut` changed a value behind a reference that only looks at it. Now that is an error (E3002).
- **Security.** When the condition of a `match` arm changed the index of the matched element, the arm took its names from another element than the one that had fitted. Now the element is chosen once.
- **Security.** `synx.parse_tool` gave back the name of the tool as a look at memory that had already been freed.
- Code that goes thousands of levels deep is an ordinary error with its place (E1101) and no longer ends the compiler or the language server: an expression, a type, blocks and strings inside one another go no more than 1000 levels deep.
- `project.synx` takes a `description |` with two lines that begin with the same word.
- `count = 1` works for a parameter `count(atomic<int>):ref`, as `count += 1` does.
- `for i in (low..0).reverse step n` ended after 0 when `low` was the lowest number of its type.
- `zip.unpack` refuses an archive whose Zip64 record names a place far outside of it; the program ended with a trap.
- An address with a very long server name in foreign letters is refused at once; before, it kept a processor busy for a time that grew with the square of its length.
- The error of a request that did not get a connection in time no longer shows the question of its address, where a token may stand.
- A file of SYNXL whose bytes are no UTF-8 is an error, as a file of SYNX is; before, they became a text with a broken letter at its end.
- A SYNXB file of a few kilobytes could keep the reader busy for hours: the paths of its records have a limit now.
- The rules of an `!active` SYNX document no longer take memory that grows with the square of its size: eighty kilobytes of it asked for gigabytes.
- A regular expression with `(?i)` and thousands of ranges in one class no longer takes gigabytes to compile.
- A program with `task:parallel` that ended by a trap or by `exit` while another thread was printing could lose a part of the output or write it twice.
- `held flag lock` followed by `held = true` is no longer called a variable that is never read.
- An operation that only some types have, called on a `T` that may be any type, is explained; the error advised to write the same word again.
- `synd add path:../mine` says where a folder of your own is written.
- A `NaN` read from SYNXB or a database into a field with a limit, such as `ratio(float)<0..1>`, ended the program inside of a `:safe` reading. Now it is an error like any other value outside of the limit; `:clamp` takes the lower edge.
- `append_synxl` did not see a line of fields with a tab after `!fields`, and the record came back with its values under other names.
- The longest possible time limit of a process ended the program with an integer overflow.
- Formatting a `.synx` file with Windows line ends and comments in the editor added an empty mark to every line, once more each time.
- A text of an absurd length in a constant, such as `"a" repeat 9223372036854775807`, ended the compiler and the language server. Now it is an error (E4001).
- `child.poll` and `child.wait` gave 0 instead of the exit code after `child.result`.
- `conn.finish` of a TLS connection that another task closes meanwhile no longer uses the closed socket.
- `synd run --hot` took a new version of a function whose result looks at another parameter than before. Now it asks for a restart.
- A function that returns a reference to a number with a limit, such as `-> int<0..3>:ref<a>`, did not build.
- Thousands of misspelled names in one file are reported several times faster.
- `free net.listen "127.0.0.1" 0` named the word `free` as the mistake; now it names the argument that is wrong.
- The last screen of the installer names the command that works: `synd --version`.

## 1.0.1 — 2026-12-24

Shorter code, clearer errors, faster programs. Everything that built with 1.0.0 still builds.

### Language

- A variable for one block: `:time 5` is freed and forgotten where its block ends, and it may repeat a name from outside.
- `if :hero team.0`, `elif :hero …` and `while :job jobs.pop` run the branch when there is a value and give it a name.
- `undo hero, shop.stock` puts back what you named when the block under it fails.
- `match` gives a value: `kind match day`. Variants with one answer go together: `6, 7 -> "weekend"`.
- `team sort_by .hp`, `names map .len` and `pairs map .0` instead of a lambda that only takes a field or calls a method.
- `"{price:.2}"` writes two digits after the point.
- Arguments of your own functions can be named: `damage 10 crit: true`.
- `hero with hp: 40` makes a copy where only the named fields differ.
- `age in 18..65`, `word !in list`, and `for n in 0..100 step 10`.
- `test "name" hp(int)<0..100>` tries 200 sets of values, the ends of the bounds first, and shows the ones that fail.
- `<T:Json>` and `<T:Synx>` are bounds that your own generic functions can use.

### Library

- `checked_rem` for whole numbers.
- `gpu.key_down`, `gpu.mouse_down` and `gpu.mouse` inside a handler answer for the moment of its event.
- A program that takes in `std/zip` before its first JSON type builds again: it stopped with an empty error.
- An archive on a disk that does not tell upper and lower case apart no longer packs itself.

### Speed

- A debug build runs 12 to 25 % faster, and recursion in it goes 1.6 times deeper.
- The time of a release build no longer grows by the square of the length of a function: one that writes out 2000 pairs builds in 2 seconds instead of 22.
- Lists, trees and words made of many small pieces are built 1.5 to 6 times faster. The memory of small pieces stays with the program until it ends.
- Searching in a long text, reading a file by lines, starting thousands of tasks and base64 are 2 to 3.5 times faster.

### Tools

- Error messages name what is nearby: the module you forgot to `use`, the module next to yours, the bound that is missing, the method you probably meant.
- A circle of modules is shown as a circle: who uses whom.
- A file that uses the methods of a module without its `use` line gets a warning (W2002): it built only because another file had that line.
- `synd test` runs every test of the project, also in the files that nothing uses. They were skipped without a word.
- `synd lint` finds a `task` that the end of its function would cut off (W8009).
- The VS Code extension colors the new words, and Enter after `undo` indents.
- `synd doc core` lists everything that needs no `use`, and `synd doc int` tells about numbers.
- The guide covers `cli` blocks, SYNX files, `select`, `every`, `atomic` and `mutex`.

### Platforms

- Programs for Windows have 8 MB of stack instead of 1 MB.
- Tests now run on a real Mac.

## 1.0.0 — 2026-12-24

The first public release of Syndrom: a compiled language for programs that take in other people's data and code. The compiler is written in Syndrom and builds itself.

### Language

- Programs compile to native code through LLVM and need no runtime to be installed.
- Memory is managed by ownership and borrowing, checked at build time. There is no garbage collector, and values are freed in a fixed order.
- Limits live in the type: `hp(int)<0..100>`. The compiler removes the check where it can prove the value fits and keeps it everywhere else. `:strict`, `:clamp` and `:wrap` say what happens at the edge.
- An error has to be answered. A function that can fail returns a result, and the caller picks a default with `or`, handles it with `on_fail`, or passes it on with `:pass`.
- Integer overflow, division by zero and access outside a list stop the program and name the place. A release build keeps these checks.
- Fields and variables marked `:secret` are hidden in printed text and in the log.
- Structs, enums with data, `match` that must cover every case, generics, traits, closures and `defer`.
- Tasks and channels with cancellation. A program where every task waits for another stops and says so.
- `server` describes routes, `cli` describes commands and flags, and `test` keeps tests next to the code.
- `.synx` files can be read into the program at build time. Missing keys and wrong types are build errors.
- Code in C is called through `extern "c"`.

### Library

- **Files and system:** `io`, `fs`, `proc`, `time`, `sync`, `mem`.
- **Text and data:** `text`, `regex` with no backtracking, `json`, `synx`, `log` in the SYNXL format, `i18n`.
- **Numbers:** `math` with vectors, noise and a seeded random generator.
- **Network:** `net` with sockets, HTTP, WebSocket and TLS.
- **Security:** `crypto` with SHA, HMAC, AES-GCM, BLAKE2b and Argon2id.
- **Databases:** `db` with a built-in key-value store, SQLite and PostgreSQL. A connection to PostgreSQL checks the server certificate by default.
- **Archives:** `zip` for ZIP, Zstandard, gzip and zlib, `tar` for tar.
- **Plugins:** `plugin` runs other people's code in a sandbox. It gets the files you allow and nothing else, with limits on memory, time and steps.
- **Windows, graphics and sound:** `ui`, `gpu` on Direct3D 11, and `audio`.

### Tools

- `synd run`, `build`, `check` and `test` for everyday work; `check --var` tells what is known about a variable before the program runs.
- `synd fmt`, `lint`, `doc` and `profile`.
- `synd run --hot` replaces functions marked `:hot` in a running program.
- `synd lsp`, a language server with errors as you type, hover, go to definition, references, rename, completion, signature help and formatting.
- An extension for VS Code. It is not in the marketplace yet, so you add it by hand.

### Installation

- An installer for Windows with LLVM inside. It needs no administrator rights and is signed by APERTURESyndicate. The same package goes to winget.
- An archive for Linux x64, which needs clang 18 or newer.

### Platforms

| Target | Result | Not available |
|---|---|---|
| `windows-x64` | A standalone `.exe` | |
| `linux-x64` | A program for systems with glibc, tested on Ubuntu 24.04 | `ui`, `gpu`, `audio` |
| `macos-arm64` | A program for Apple Silicon. It builds, but has not been run on a real Mac yet | `ui`, `gpu`, `audio`, `--hot` |
| `wasm` | A module with `.js` and `.d.ts` files for a web page | tasks, network, files, processes, databases, windows, sound |
| `wasm-plugin` | A `.syndp` package for `std/plugin` | the same as `wasm`; files need permission |

### Packages

- A public registry at [syndrom.aperturesyndicate.com/packages](https://syndrom.aperturesyndicate.com/packages/). Official packages live under `@syndrom`.
- `synd add` picks a version, writes it to `project.synx` and downloads the package with everything it needs.
- The lock file keeps exact versions and hashes, and `synd install` checks each archive before unpacking it.
- `synd publish --dry-run` shows what would be sent. `synd login` takes a token from the [token page](https://syndrom.aperturesyndicate.com/packages/token/).

### Known limits

- There are no named lifetimes, so the compiler refuses some correct programs with `E3002`.
- An overflow or an out-of-range access inside a route stops the whole server, not one request.
- TLS does not check whether a certificate has been revoked.
- The programs you build for Windows are not signed, and Windows Defender sometimes mistakes a fresh `.exe` for a virus.
- Plugins cannot be given access to the network, processes or windows, and their signatures are not checked.
- Hot reload keeps the data of the program but cannot change its shape.
- `ui` is not visible to screen readers.
- There has been no external security audit. Do not rely on Syndrom alone to guard money or to run hostile code.
