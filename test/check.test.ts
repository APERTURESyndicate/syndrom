import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderDiag } from "../compiler/src/diag.ts";
import { checkSource, found, script } from "./check-source.ts";
import { isWindows } from "./host.ts";
import { checkProgram, isSelf } from "./synd.ts";

test("all errors in one pass", () => {
  expect(script("typo = 2", "print other")).toEqual(["E2001:2", "E2001:3"]);
});

test("neighbouring blocks do not interfere", () => {
  expect(script("if true", "\tx 1", "\tprint x", "else", '\tx "a"', "\tprint x")).toEqual([]);
});

describe("names", () => {
  test("a name of the same block cannot be declared again", () => {
    expect(script("a 1", "a 2")).toEqual(["E2001:3"]);
    expect(script("a 1", "while true", "\tfor a in 0..1", "\t\tpass")).toEqual(["E2001:4"]);
    expect(script("for i in 0..1", "\ti 5")).toEqual(["E2001:3"]);
  });

  test("a name of a block is not visible after it", () => {
    expect(script("if true", "\ta 1", "print a")).toEqual(["E2001:4"]);
    expect(script("for i in 0..1", "\tpass", "print i")).toEqual(["E2001:4"]);
    expect(script("if true", "\ta 1", "a 2")).toEqual([]);
  });

  test("a new name is not visible in its own value or in the bounds of its own loop", () => {
    expect(script("x x + 1")).toEqual(["E2001:2"]);
    expect(script("for i in 0..i", "\tpass")).toEqual(["E2001:2"]);
  });

  test("variables of `main` are not visible in functions", () => {
    expect(found("fn f -> int", "\tret a", "main", "\ta 1")).toEqual(["E2001:2"]);
  });

  test("functions are visible before their declaration", () => {
    expect(found("main", "\tprint (f 1)", "fn f a(int) -> int", "\tret g a", "fn g a(int) -> int", "\tret a")).toEqual([]);
  });

  test("a repeated function and parameter", () => {
    expect(script("fn f", "\tpass", "fn f", "\tpass")).toEqual(["E2001:4"]);
    expect(script("fn f a(int) a(int)", "\tpass")).toEqual(["E2001:2"]);
  });

  test("an unknown name is reported once per function", () => {
    expect(script("x = 5", "x += 1", "print x", 'print "{x}"')).toEqual(["E2001:2"]);
    expect(found("fn f", "\tprint x", "\tx = 1", "fn g", "\tprint x", "main", "\tprint x", "\tprint x")).toEqual([
      "E2001:2",
      "E2001:5",
      "E2001:7",
    ]);
  });

  test("the message names the line of the earlier declaration", () => {
    expect(checkSource("!script\na 1\na 2\n").diags[0]?.message).toContain("on line 2");
  });
});

describe("types", () => {
  test("the type of a variable does not change", () => {
    expect(script("a 1", "a = true")).toEqual(["E2101:3"]);
    expect(script("a 1", "a += true")).toEqual(["E2101:3"]);
    expect(script("a(str) 1")).toEqual(["E2101:2"]);
    expect(script("a(int) 1", "a += 2", 'b(str) "x"', 'b = "y"', "c(bool)", "c = !c")).toEqual([]);
  });

  test("conditions and logic take only bool", () => {
    expect(script("while 1", "\tpass")).toEqual(["E2101:2"]);
    expect(script("if true", "\tpass", "elif 1", "\tpass")).toEqual(["E2101:4"]);
    expect(script("b true and 1")).toEqual(["E2101:2"]);
    expect(script("b !1")).toEqual(["E2101:2"]);
  });

  test("arithmetic and ordering are only for numbers", () => {
    expect(script('a "x" + "y"')).toEqual(["E2101:2"]);
    expect(script("a true % 2")).toEqual(["E2101:2"]);
    expect(script("b true", "a -b")).toEqual(["E2101:3"]);
    expect(script('b "a" < 1')).toEqual(["E2101:2"]);
    expect(script("for i in true..2", "\tpass")).toEqual(["E2101:2"]);
    expect(script('for i in 0.."a"', "\tpass")).toEqual(["E2101:2"]);
  });

  test("== and != take the same types", () => {
    expect(script("b 1 == true")).toEqual(["E2101:2"]);
    expect(script('a "x" != "y"', "b (1 < 2) == a", "print b")).toEqual([]);
  });

  test("the literal 2^63 only with a unary minus", () => {
    expect(script("a -9223372036854775808", "b 9223372036854775807")).toEqual([]);
    expect(script("a -(9223372036854775808)")).toEqual(["E2101:2"]);
    expect(script("fn f a(int) 9223372036854775808", "\tpass")).toEqual(["E2101:2"]);
  });

  test("a unit value cannot be stored or printed", () => {
    expect(script("fn f", "\tpass", "x f")).toEqual(["E2101:4"]);
    expect(script("fn f -> unit", "\tpass", "print f")).toEqual(["E2101:4"]);
    expect(script("fn f", "\tpass", 'print "a{f}"')).toEqual(["E2101:4"]);
  });

  test("a line of its own is a call", () => {
    expect(script("fn f -> int", "\tret 1", "f")).toEqual([]);
    expect(script("fn f -> int", "\tret 1", "f + 1")).toEqual(["E1101:4"]);
    expect(script("fn f -> int", "\tret 1", "f == 1")).toEqual(["E1101:4"]);
  });
});

describe("functions", () => {
  test("arguments follow the signature", () => {
    expect(script("fn f a(int) b(str)", "\tpass", "f 1 2")).toEqual(["E2101:4"]);
    expect(script("fn f a(int) b(int) 2", "\tpass", "f 1", "f 1 3")).toEqual([]);
    expect(script("fn f a(int)", "\tpass", "f")).toEqual(["E2101:4"]);
    expect(script("fn f a(int)", "\tpass", "f 1 2")).toEqual(["E2101:4"]);
  });

  test("a default matches the type of the parameter", () => {
    expect(script("fn f a(int) true", "\tpass")).toEqual(["E2101:2"]);
    expect(script('fn f a(str) "x" b(bool) false c(int) -1', "\tpass")).toEqual([]);
  });

  test("`ret` follows the signature", () => {
    expect(script("fn f -> int", "\tret")).toEqual(["E2101:3"]);
    expect(script("fn f -> int", "\tret true")).toEqual(["E2101:3"]);
    expect(script("fn f", "\tret 1")).toEqual(["E2101:3"]);
    expect(script("fn f -> unit", "\tret")).toEqual([]);
  });

  test("a value on every path", () => {
    const fn = (...body: string[]) => script("fn f a(bool) -> int", ...body);
    expect(fn("\tif a", "\t\tret 1", "\telif a", "\t\tret 2", "\telse", "\t\tret 3")).toEqual([]);
    expect(fn("\tif a", "\t\tret 1", "\telif a", "\t\tpass", "\telse", "\t\tret 3")).toEqual(["E2101:2"]);
    expect(fn("\twhile true", "\t\tret 1")).toEqual(["E2101:2"]);
    expect(fn("\tfor i in 0..1", "\t\tret i")).toEqual(["E2101:2"]);
    expect(fn("\tloop", "\t\tpass")).toEqual([]);
    expect(fn("\tloop", "\t\tif a", "\t\t\tbreak")).toEqual(["E2101:2"]);
    expect(fn("\tloop", "\t\twhile a", "\t\t\tbreak", "\t\tloop", "\t\t\tbreak", "\t\tret 1")).toEqual([]);
  });

  test("`break` and `next` only in a loop", () => {
    expect(script("break", "if true", "\tnext")).toEqual(["E1101:2", "E1101:4"]);
    expect(script("loop", "\tif true", "\t\tnext", "\tbreak", "break")).toEqual(["E1101:6"]);
  });

  test("`ret` in `main` is the exit code", () => {
    expect(found("main", "\tret 0", "\tret 255", "\tret")).toEqual([]);
    expect(found("main", "\tret 256")).toEqual(["E2101:2"]);
    expect(script("ret -1")).toEqual(["E2101:2"]);
    expect(script("ret true")).toEqual(["E2101:2"]);
    expect(script("x 256", "ret x")).toEqual([]);
  });
});

describe("no cascade", () => {
  test("an error in an expression gives one diagnostic", () => {
    expect(script("a (typo + 1) * true")).toEqual(["E2001:2"]);
    expect(script("a true + false")).toEqual(["E2101:2"]);
    expect(script("if typo", "\tpass")).toEqual(["E2001:2"]);
  });

  test("a name with a faulty declaration counts as declared", () => {
    expect(script("a typo", "b a + 1", "a = 2", "print a")).toEqual(["E2001:2"]);
    expect(script("fn f", "\tpass", "x f", "x = 1")).toEqual(["E2101:4"]);
  });

  test("the declared type stays when the value has an error", () => {
    expect(script("a(int) typo", "a = true")).toEqual(["E2001:2", "E2101:3"]);
  });
});

describe("ownership", () => {
  test("after a move there is no value", () => {
    expect(script("xs [1, 2]", "ys xs", "print xs", "print ys")).toEqual(["E3001:4"]);
    expect(script("xs [1, 2]", "ys xs clone", "print xs", "print ys")).toEqual([]);
    expect(script("xs [1, 2]", "ys xs", "xs = [3]", "print xs", "print ys")).toEqual([]);
  });

  test("a move on one of the paths", () => {
    const eat = ["fn eat xs(list<int>):own", "\tprint xs"];
    expect(script(...eat, "xs [1]", "if 1 > 2", "\teat xs:own", "print xs")).toEqual(["E3001:7"]);
    expect(script(...eat, "xs [1]", "while true", "\teat xs:own")).toEqual(["E3001:6"]);
  });

  test("an error shows even in a function that nobody calls", () => {
    expect(script("fn f xs(list<int>):own", "\tys xs", "\tprint xs", "\tprint ys")).toEqual(["E3001:4"]);
  });

  test("the last use of a variable gives it away", () => {
    const eat = ["fn eat xs(list<int>):own", "\tprint xs", "xs [1]"];
    expect(script(...eat, "eat xs")).toEqual([]);
    expect(script(...eat, "eat xs", "print xs")).toEqual(["E3001:6"]);
    expect(script(...eat, "for i in 0..1", "\teat xs")).toEqual(["E3001:6"]);
    expect(script(...eat, "if xs.len > 5", "\teat xs", "else", "\teat xs")).toEqual([]);
  });

  test("what only looks at a value cannot give it away", () => {
    const eat = ["fn eat xs(list<int>):own", "\tprint xs"];
    expect(script(...eat, "fn show xs(list<int>)", "\teat xs")).toEqual(["E3001:5"]);
    expect(script(...eat, "rows [[1], [2]]", "for row:ref in rows", "\teat row")).toEqual(["E3001:6"]);
    expect(script(...eat, "struct Bag", "\txs(list<int>)", "bag Bag [1]", "eat bag.xs")).toEqual(["E3001:7"]);
  });
});

describe("errors and empty values", () => {
  const half = ["fn:safe half n(int) -> int", "\tif n % 2 != 0", '\t\tfail "odd"', "\tret n / 2"];

  test("a `:safe` result is not unwrapped", () => {
    expect(script(...half, "x half 3", "print (x + 1)")).toEqual(["E2301:6"]);
    expect(script(...half, "print (half 3 or 0)")).toEqual([]);
  });

  test("`on_fail` without `recover` or an exit", () => {
    expect(script(...half, "x half 3", "\ton_fail e", "\t\tprint e", "print x")).toEqual(["E2301:7"]);
    expect(script(...half, "x half 3", "\ton_fail e", "\t\trecover 1", "print x")).toEqual([]);
  });

  test("`match` covers all variants", () => {
    const state = ["enum State", "\tIdle", "\tBusy", "s State.Idle"];
    expect(script(...state, "match s", "\tState.Idle -> pass")).toEqual(["E2401:6"]);
    expect(script(...state, "match s", "\tState.Idle -> pass", "\tState.Busy -> pass")).toEqual([]);
  });
});

const warned = (...lines: string[]) =>
  checkSource(`${lines.join("\n")}\n`).warnings.map(({ code, span }) => `${code} ${span.line}:${span.col}`);

describe("W1101: a variable named like a tag", () => {
  const play = (args: string) => warned("use std/audio", "fn f one(audio.Sound):ref volume(float) pitch(float)", `\taudio.play one ${args}`, "\tprint (volume + pitch)", "main", "\tpass");

  test.skipIf(!isWindows)("a warning only where a tag could have been", () => {
    expect(play("volume 0.5")).toEqual(["W1101 3:17"]);
    expect(play("volume pitch")).toEqual([]);
    expect(play("volume")).toEqual([]);
    expect(play("0.5 pitch 2.0 bus \"music\"")).toEqual([]);
  });
});

describe("W2001: a variable is never read", () => {

  test("a write is not a read", () => {
    expect(warned("!script", "x 5", "x = 6", "x += 1")).toEqual(["W2001 2:1"]);
    expect(warned("!script", "x(int)", "y x", "print y")).toEqual([]);
    expect(warned("!script", "x 5", "x = x + 1")).toEqual([]);
  });

  test("what a lock gives is written through", () => {
    expect(warned("!script", "flag mutex false", "held flag lock", "held = true")).toEqual([]);
    expect(warned("!script", "flag mutex false", "held flag lock")).toEqual(["W2001 3:1"]);
  });

  test("parameters, the `for` variable and names with `_` are left alone", () => {
    expect(warned("fn f a(int)", "\tpass", "main", "\tfor i in 0..1", "\t\tpass", "\t_x 5", "\t_y(int)")).toEqual([]);
  });

  test("a constant of a script is read by a function too", () => {
    expect(warned("!script", "x:const 5", "y:const 6", "fn f", "\tprint x", "f")).toEqual(["W2001 3:1"]);
  });

  test("the same name in different blocks means different variables", () => {
    expect(warned("!script", "if true", "\tx 1", "\tprint x", "else", "\tx 2")).toEqual(["W2001 6:2"]);
  });

  test("in the order of the file", () => {
    const { warnings } = checkSource("main\n\tpritn 5\nfn f\n\ttotl(int) 5\n\tb 1\n");
    expect(warnings.map(({ span }) => [span.line, span.col, span.len])).toEqual([
      [2, 2, 5],
      [4, 2, 4],
      [5, 2, 1],
    ]);
    expect(warnings.map(renderDiag)[0]).toMatch(/t\.synd:2:2: warning\[W2001\]: variable `pritn` [^\n]+$/);
  });

  test("a similar name asks whether this is a call", () => {
    const asked = (name: string) => {
      const { warnings } = checkSource(`!script\nfn calc a(int)\n\tpass\n${name} 5\n`);
      return /did you mean to call `(\S+)`\?$/.exec(warnings[0]?.message ?? "")?.[1];
    };
    for (const name of ["pritn", "prnt", "Print", "pint"]) expect([name, asked(name)]).toEqual([name, "print"]);
    for (const name of ["clac", "calk"]) expect([name, asked(name)]).toEqual([name, "calc"]);
    for (const name of ["total", "x"]) expect([name, asked(name)]).toEqual([name, undefined]);
  });

  test("a program with errors has no warnings", () => {
    expect(checkSource("!script\nx 5\nprint typo\n").warnings).toEqual([]);
  });
});

describe("modules", () => {
  test("what is foreign is only visible with `:pub`", () => {
    const others = { "lib/math.synd": "fn:pub twice x(int) -> int\n\tret x * 2\n\nfn hidden -> int\n\tret 1\n" };
    const codes = (text: string) => checkSource(text, others).diags.map(({ code }) => code);
    expect(codes("use lib/math.synd\nmain\n\tprint (math.twice 2)\n")).toEqual([]);
    expect(codes("use lib/math.synd\nmain\n\tprint math.hidden\n")).toEqual(["E2001"]);
    expect(codes("use lib/none.synd\nmain\n\tpass\n")).toEqual(["E2001"]);
  });

  test("modules in a cycle: every one of them is named", () => {
    const { diags } = checkSource("use a.synd\nmain\n\tpass\n", { "a.synd": "use b.synd\n", "b.synd": "use c.synd\n", "c.synd": "use a.synd\n" });
    expect(diags.map(({ code, message }) => [code, message])).toEqual([["E2001", "modules use each other in a cycle: a -> b -> c -> a"]]);
  });

  test("a module next to the file that nobody brought in", () => {
    const others = { "render/mesh.synd": "fn:pub empty -> int\n\tret 0\n", "parts.synd": "fn:pub empty -> int\n\tret 0\n" };
    const said = (text: string) => checkSource(text, others).diags[0]?.message;
    expect(said("main\n\tprint parts.empty\n")).toBe("unknown name `parts`; if it is the module next to this file, `use parts` brings it in");
    expect(said("main\n\tprint mesh.empty\n")).toBe("unknown name `mesh`");
  });
});

test("an error in a .synx file is reported once, not for every name from it", () => {
  const source = "!script\nuse app.synx\nprint app.port\nprint app.name\n";
  expect(checkSource(source, { "app.synx": "!active\nport:prompt 5\n" }).diags.map(({ message }) => message)).toEqual([
    "SYNX, line 2: the marker `:prompt` on the key `port` is not supported",
  ]);
});

describe("a file", () => {
  test("the path in a diagnostic has forward slashes", () => {
    expect(checkSource("!script\ntypo = 1\n").diags[0]?.span.file).toMatch(/^[^\\]+\/t\.synd$/);
  });

  test("not UTF-8 is E1001 at 1:1 with advice", () => {
    const text = '!script\nprint "Hello"\n';
    const cp1251 = Buffer.concat([
      Buffer.from('!script\nprint "'),
      Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]),
      Buffer.from('"\n'),
    ]);
    for (const bytes of [cp1251, Buffer.from(`\uFEFF${text}`, "utf16le"), Buffer.from(text, "utf16le").swap16()]) {
      const [diag, ...rest] = checkSource(bytes).diags;
      expect(rest).toEqual([]);
      expect(diag).toMatchObject({ code: "E1001", span: { line: 1, col: 1 } });
      expect(diag?.message).toContain("UTF-8");
    }
  });

  test("UTF-8 with a BOM is read", () => {
    expect(checkSource('\uFEFF!script\nprint "Hello"\n').diags).toEqual([]);
  });

  // The compiler of self/ has no exceptions: there it is E1001 with the words of the system.
  test.skipIf(isSelf)("an unreadable file is an exception, not a diagnostic", () => {
    expect(() => checkProgram(join(tmpdir(), "synd-no-such-file.synd"))).toThrow("ENOENT");
  });
});

// What a person mistypes or brings from another language is named at its own place, once.
describe("typos and words of other languages", () => {
  const cases: [name: string, lines: string[], message: string][] = [
    ["a variable before an operation", ['name "a"', "print (nme upper)"], "3:8 unknown name `nme`; did you mean `name`?"],
    ["a variable at the start of a line", ["xs [1]", "xz add 5"], "3:1 unknown name `xz` before `add`; did you mean `xs`?"],
    ["a variable in a text", ["items [1]", 'print "{itms len}"'], "3:9 unknown name `itms`; did you mean `items`?"],
    ["unknown function", ["print (foo 5)"], "2:8 unknown function `foo`"],
    ["a call turned into a variable", ["xs [1]", "prnt xs", "print xs.len"], "4:7 `xs` was already moved on line 3 to the variable `prnt`: copy it with `xs clone` or pass a reference"],
    ["struct", ["stuct P", "\tx(int)", "p P 1"], "2:1 unknown word `stuct`; did you mean `struct`?"],
    ["main", ["maim", "\tprint 1"], "2:1 unknown word `maim`; did you mean `main`?"],
    ["while", ["x 1", "whle x < 3", "\tx += 1"], "3:1 unknown word `whle`; did you mean `while`?"],
    ["function", ["function f a(int) -> int", "\tret a"], "2:1 `function` is written `fn` in Syndrom"],
    ["return", ["fn f a(int) -> int", "\treturn a + 1"], "3:2 `return` is written `ret` in Syndrom"],
    ["switch", ["x 1", "switch x", '\t1 -> print "a"'], "3:1 `switch` is written `match` in Syndrom"],
    ["foreach", ["foreach x in [1]", "\tprint x"], "2:1 `foreach` is written `for` in Syndrom"],
    ["not", ["x true", "if not x", "\tprint x"], "3:4 `not` is written `!` in Syndrom"],
    ["++", ["i 0", "i++"], "3:2 `+=` changes a number by one: `a += 1`"],
    ["&&", ["if true && false", "\tpass"], "2:9 invalid character `&&`: \"and\" is written as a word: `a and b`"],
    [";", ["x 5;"], "2:4 invalid character `;`: a statement ends where its line ends"],
    ["a variable marker", ["x:cosnt 5", "print x"], "2:2 calls have no `:cosnt` marker; did you mean `:const`?"],
    ["a parameter marker", ["fn f xs(list<int>):mtu", "\txs add 1"], "2:19 the parameter has no `:mtu` marker; did you mean `:mut`?"],
    ["your own function", ["fn put xs(list<int>):mut n(int)", "\txs add n", "ys [1]", "putt ys:mut 5"], "5:1 unknown function `putt`; did you mean `put`?"],
    ["ret", ["fn f a(int) -> int", "\trett a", "print (f 1)"], "2:4 `f` returns `int`, but not every path has a `ret`; maybe line 3 needs `ret`"],
    [
      "recover",
      ["fn:safe f -> int", "\tret 1", "x f", "\ton_fail _e", "\t\trecovr 0", "print x"],
      "5:2 the handler must give `int` with `recover` or leave with `ret`, `fail` or `exit`; maybe line 6 needs `recover`",
    ],
    ["a type in a pattern", ["enum Event", "\tQuit", "e Event.Quit", "match e", "\tEvnt.Quit -> pass"], "6:2 unknown type `Evnt`; did you mean `Event`?"],
    ["a variant without a type", ["enum Event", "\tMoved x(int)", "e Event.Moved 1", "match e", "\tMoved x -> print x"], "6:2 a variant is written with the type name: `Event.Moved`"],
  ];
  test.each(cases)("%s", (_name, lines, message) => {
    const { diags } = checkSource(`${["!script", ...lines].join("\n")}\n`);
    expect(diags.map((diag) => `${diag.span.line}:${diag.span.col} ${diag.message}`)).toEqual([message]);
  });
});
