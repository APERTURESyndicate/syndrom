// What people write out of habit from other languages, and how it is said here. self/habits.synd is the same.

type Table = readonly (readonly [words: string, answer: string])[];

const find = (table: Table, word: string): string | undefined => table.find(([words]) => words.split(" ").includes(word))?.[1];

const words: Table = [
  ["return", "ret"],
  ["continue", "next"],
  ["null nil None nullptr undefined", "none"],
  ["True", "true"],
  ["False", "false"],
  ["not", "!"],
];

// A word for a word.
export const nativeWord = (name: string): string | undefined => find(words, name);

const statements: Table = [
  ["let var val const auto", "this word is not written in a declaration: `x 5` is a variable, `X:const 5` is a constant"],
  ["def function func fun proc void", "a function is written `fn name a(int) -> int`"],
  ["class", "`struct` describes data, `trait` and `impl` describe methods"],
  ["interface protocol", "a contract is written `trait Name`"],
  ["import include from require", "`use` brings in a module: `use std/text`"],
  ["package namespace module mod", "the name of a module is the name of its file, there is no need to declare it"],
  ["throw raise", '`fail` inside `fn:safe` returns an error: `fail Error "code" "what happened"`'],
  ["try except catch", "an error is caught at the call itself: `on_fail` below it, `or fallback` or `match`"],
  ["finally with using", "`defer` says what to do at the end of a block; files close by themselves"],
  ["switch case", "a choice is written `match`, and a branch is `pattern -> action`"],
  ["foreach", "a loop is written `for item in items`"],
  ["until", "a loop with a condition is `while`"],
  ["do", "a loop without a condition is `loop`, with a condition it is `while`"],
  ["elseif elsif", "it is written `elif`"],
  ["puts echo println printf", '`print` prints: `print "{a}"`'],
  ["async", "a task is written `job task f x`, and its answer is `await job`"],
  ["del delete free", "a value is freed by itself at the end of its block"],
  ["typedef alias", "a second name of a type is written `type Act func<int, bool>`"],
  ["global", "there are no global variables: pass the value as a parameter"],
  ["public private static export pub", "a marker opens a function to other files: `fn:pub name`"],
  ["wait", "`sleep 10_ms` waits"],
];

// `math.floor x`: what a number does by itself.
const ofNumbers = "abs ceil clamp floor max min round".split(" ");

export const isOfNumber = (name: string): boolean => ofNumbers.includes(name);

// `text.words line`: what a text does by itself.
const ofText = "count index_of is_digit is_letter is_lower is_upper lines lower pad_center pad_left pad_right repeat replace split trim trim_end trim_start upper words".split(" ");

export const isOfText = (name: string): boolean => ofText.includes(name);

// `x.sqrt`: what std/math does with a number.
const ofMath = "atan2 cos exp fract hypot ln log sin tan trunc".split(" ");

export const isOfMath = (name: string): boolean => ofMath.includes(name);

// For a line that begins with this word and makes no sense otherwise.
export function statementAdvice(name: string): string | undefined {
  const advice = find(statements, name);
  return advice && `Syndrom has no \`${name}\`: ${advice}`;
}

// Words that stand only outside of functions in other languages: inside, they are good names for a variable.
const outer = "package namespace module mod type typedef alias".split(" ");

export const isOuter = (name: string): boolean => outer.includes(name);

// Words that nobody takes for the name of a variable: a line with one of them would do nothing at all.
const actions = "throw raise puts echo println printf del delete free import include require wait".split(" ");

export const isAction = (name: string): boolean => actions.includes(name);

const functions: Table = [
  ["len length size count", "the length is `x.len`"],
  ["raw_input readline gets scanf", 'input from the keyboard: `name input "Name: "`'],
  ["puts echo println printf", "`print` prints"],
  ["format sprintf", 'values go right into the string: "{x}"'],
  ["hex bin", 'a whole number in another base is written in a string: "{n:x}" or "{n:b}"'],
  ["htmlspecialchars html_escape escape", "`text.escape_html` from std/text prepares a text for a page"],
  ["format_size human_size filesize filesizeformat naturalsize", "`text.format_bytes` from std/text writes a size for people"],
  ["sum", "on a list it is a method: `xs.sum`"],
  ["sorted", "a method gives a sorted copy, `xs.sorted`, and `xs.sort` sorts the list itself"],
  ["reversed", "a method gives a reversed copy, `xs.reversed`, and `xs.reverse` turns the list itself"],
  ["from", "a generator gives out the values of another one in a loop: `for x in xs`, and below it `yield x`"],
  ["open", "`io.open` from std/io opens a file, `read_file` reads it whole"],
  ["load load_json read_json", 'a file is read right into a type: `Best:load "best.synx"`'],
  ["save_json write_json", '`save "best.json" best` writes a value into a file'],
  ["panic", "`exit` stops the program, `fail` returns an error, `assert` checks a condition"],
  ["typeof type_of", "`synd check --var name file` shows the type"],
  ["random", "a random number is `rand_float`, from 0 to 1, or `rand (1..6)`"],
  ["randint randrange", "a random number is `rand (1..6)`"],
  ["shuffle", "a method shuffles a list: `xs.shuffle`"],
  ["choice", "a method takes one of a list: `xs.pick`"],
  ["zip", "a method joins two lists into pairs: `xs zip ys`"],
  ["exp log ln sin cos tan atan2 hypot", "this is a function of std/math: `math."],
  ["pow", "a power is written `x pow y`"],
  ["floor ceil round sqrt", "on a number it is a method: `x."],
  ["lambda", "a lambda is written `fn x(int) => x * 2`"],
  ["new", 'the type name creates a value: `hero Hero "Ann"`'],
];

export function functionAdvice(name: string): string | undefined {
  const advice = find(functions, name);
  // What ends with a point is finished by the name itself.
  return advice?.endsWith(".") ? advice + name : advice;
}

// Words of the table that take what follows as their own, not as arguments.
export const isWord = (name: string): boolean => name === "lambda" || name === "new";

const methods: Table = [
  ["push append push_back insert extend concat put enqueue", "add set"],
  ["set", "set_at"],
  ["length size count", "len"],
  ["contains includes include contains_key has_key exists", "has"],
  ["to_string string str", "to_str"],
  ["to_bytes as_bytes encode", "to_buf"],
  ["to_utf8 decode", "to_text"],
  ["to_upper to_uppercase uppercase to_upper_case", "upper"],
  ["to_lower to_lowercase lowercase to_lower_case", "lower"],
  ["strip trimmed", "trim"],
  ["lstrip trim_left", "trim_start"],
  ["rstrip trim_right", "trim_end"],
  ["split_lines splitlines", "lines"],
  ["rjust zfill pad_start", "pad_left"],
  ["ljust pad_end", "pad_right"],
  ["center", "pad_center"],
  ["html_escape to_html", "escape_html"],
  ["isdigit isnumeric isdecimal is_numeric is_number", "is_digit"],
  ["isalpha is_alpha is_alphabetic", "is_letter"],
  ["isupper is_uppercase", "is_upper"],
  ["islower is_lowercase", "is_lower"],
  ["title_case to_title", "title"],
  ["substring substr sub", "slice"],
  ["subarray subspan subview as_slice", "view"],
  ["ensure_capacity set_capacity with_capacity", "reserve"],
  ["set_len set_length", "truncate"],
  ["neighbors neighbours adjacent around get_neighbors get_neighbours", "near"],
  ["cols columns get_width", "width"],
  ["get_height", "height"],
  ["in_bounds is_inside is_valid inside", "has"],
  ["starts_with startswith has_prefix", "starts"],
  ["ends_with endswith has_suffix", "ends"],
  ["index position find find_index search index_of", "index_of position"],
  ["delete erase discard remove", "del remove_at remove"],
  ["reduce inject", "fold"],
  ["choice sample random", "pick"],
  ["mean avg", "average"],
  ["wrap_add", "wrapping_add"],
  ["wrap_sub", "wrapping_sub"],
  ["wrap_mul", "wrapping_mul"],
  ["chunk batched in_groups_of", "chunks"],
  ["flat", "flatten"],
  ["groupby", "group_by"],
  ["counter tally count_by value_counts", "counts"],
  ["distinct dedup uniq", "unique"],
  ["head front", "first"],
  ["tail back", "last"],
  ["max maximum", "largest"],
  ["min minimum", "smallest"],
  ["total", "sum"],
  ["some", "any"],
  ["every", "all"],
  ["where select", "filter"],
  ["pop_back", "pop"],
  ["pop_front shift dequeue", "remove_at"],
  ["next try_next resume", "pull"],
  ["collect to_array", "to_list"],
  ["setdefault set_default get_or_insert get_or_set or_insert compute_if_absent", "get_or_add"],
  ["copy dup cloned to_owned", "clone"],
  ["is_nil is_null", "is_none"],
  ["parse to_i to_integer", "to_int"],
  ["to_f to_double", "to_float"],
  ["floor_to_int", "floor_int"],
  ["round_to_int lround", "round_int"],
  ["ceil_to_int", "ceil_int"],
];

// `toUpperCase` is looked for as `to_upper_case`.
const inSnake = (name: string): string => name.replace(/(?<=[a-z0-9])[A-Z]/g, "_$&").toLowerCase();

// The method among `known` that is called `name` elsewhere.
export function ownMethod(name: string, known: readonly string[]): string | undefined {
  const plain = inSnake(name);
  if (plain !== name && known.includes(plain)) return plain;
  for (const [others, own] of methods) {
    const found = others.split(" ").includes(plain) && own.split(" ").find((one) => known.includes(one));
    if (found) return found;
  }
  return undefined;
}

const loops: Table = [
  ["each for_each", "a loop is written `for one in xs`"],
  ["step step_by", "a step goes with a range: `for i in 0..100 step 10`"],
  ["enumerate with_index", "a loop gives the number and the element: `for at, one in xs`"],
  ["is equals", "a comparison is written `==`"],
  ["add_days add_hours add_minutes add_seconds plus_days", "an interval is added to a moment: `day add 2_d`, `day add 90_min`"],
  ["to_string to_str string str", 'to make a string from a value, put it in braces: "{x}"'],
];

const endings: Table = [["cancel abort kill stop", "`drop` cancels a task: `drop job`"]];

// What others do with a value that may be absent without opening it.
const chains: Table = [["map and_then flat_map map_or map_or_else filter then", "`if :x value` opens it, and `match` answers for both cases"]];

const cells: Table = [
  ["set set_at set_cell put", "a cell is written `field.(x, y) = 5`"],
  ["at cell cell_at get_cell get_at", "a cell is read `field.(x, y)`"],
  ["len length size count", "a grid has a `width` and a `height`, and `field.cells.len` is how many cells there are"],
];

// For methods that are not methods here; `kind` names the type in the library.
export const methodAdvice = (name: string, kind: string): string | undefined =>
  find(loops, inSnake(name)) ?? (kind === "task" ? find(endings, inSnake(name)) : kind === "grid" ? find(cells, inSnake(name)) : kind === "option" || kind === "result" ? find(chains, inSnake(name)) : undefined);

const modules = "audio cli crypto db fs gpu i18n image io json log math mem net plugin proc regex simd sync synx tar text time ui zip".split(" ");

export const isLibrary = (name: string): boolean => modules.includes(name);

const homes: Table = [
  ["random rand", "`rand (1..6)` gives random numbers without `use`; a generator of your own is `Rng` in std/math"],
  ["http https web socket websocket url request server", "networking is in std/net"],
  ["string strings str unicode fmt", "strings and `{…}` in them are built in, the rest for text is in std/text"],
  ["os sys env process subprocess", "processes are in std/proc; `args` and `env` are built in"],
  ["path file files", "files and paths are in std/fs"],
  ["date datetime chrono", "time and dates are in std/time"],
  ["sql sqlite database", "the database is in std/db"],
  ["hash base64 hex", "hashes and base64 are in std/crypto"],
  ["task tasks thread threads async chan channel", "`task`, `chan` and `await` are built in, locks and counters are in std/sync"],
  ["list map set collections vec array", "`list`, `map` and `set` are built in"],
  ["window graphics game", "the window and drawing are in std/gpu"],
  ["sound music", "sound is in std/audio"],
  ["re", "regular expressions are in std/regex"],
  ["yaml toml config", "settings files are in std/synx"],
  ["gzip zstd compress", "compression and archives are in std/zip"],
  ["test testing", 'checks are built in: `test "name"`'],
];

// Where in the library to look for what others keep in a module of this name.
export const homeOf = (module: string): string | undefined => find(homes, module);

// The packages of docs/packages.md: what people look for in the library and find in the registry.
const ready = "semver csv ini toml markdown colors table fuzzy noise easing telegram discord ai mail".split(" ");

// What to type to have it; nothing when there is no such package.
export const readyAdvice = (name: string): string | undefined =>
  ready.includes(name) ? `add the ready package with \`synd add @syndrom/${name}\` and open it with \`use pkg/${name}\`` : undefined;
