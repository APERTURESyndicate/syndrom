import { describe, expect, test } from "bun:test";
import { DiagError, type Diag } from "../compiler/src/diag.ts";
import { lex, lexFile } from "../compiler/src/lex/lexer.ts";
import type { Program } from "../compiler/src/parse/ast.ts";
import { buildLines, type Line } from "../compiler/src/parse/lines.ts";
import { parseBlock, parseEntries, parseProgram, type Entry } from "../compiler/src/parse/parser.ts";
import { expr, item, stmt } from "./tree.ts";

const parse = (src: string): Program => parseProgram("t.synd", lex("t.synd", src));

function diagsFrom(run: () => unknown): Diag[] {
  try {
    run();
  } catch (error) {
    if (error instanceof DiagError) return error.diags;
    throw error;
  }
  return [];
}
const diagsOf = (src: string): Diag[] => diagsFrom(() => parse(src));
const codes = (src: string): string[] => diagsOf(src).map((d) => d.code);
const places = (src: string): string[] => diagsOf(src).map((d) => `${d.code} ${d.span.line}:${d.span.col}`);

// The statements of a script and the items of a module, one string each.
const main = (src: string): string[] => parse(`!script\n${src}`).main.map(stmt);
const items = (src: string): string[] => parse(src).items.map(item);

describe("the line tree", () => {
  const shape = (lines: Line[]): unknown[] => lines.map((l) => [l.tokens.map((t) => t.text).join(" "), shape(l.children)]);

  test("nesting by indentation, service tokens dropped", () => {
    expect(shape(buildLines(lex("t.synd", "if a\n\tb\n\t\tc\nd (\n\te)\n")))).toEqual([
      ["if a", [["b", [["c", []]]]]],
      ["d ( e )", []],
    ]);
  });

  test("the span of a line continued in parentheses is the first token", () => {
    expect(buildLines(lex("t.synd", "abc (\n\td)"))[0]?.span.len).toBe(3);
  });

  test("the span of a line is from the first token to the last", () => {
    expect(buildLines(lex("t.synd", "if a\n\tprint  x"))[0]?.children[0]?.span).toEqual({
      file: "t.synd",
      line: 2,
      col: 2,
      len: 8,
    });
  });
});

describe("declarations, lines and assignments", () => {
  test("a declaration with a type", () => {
    expect(main("port(int) 8080\nn(int)\nint(int) 5")).toEqual(["decl port(int) 8080", "decl n(int)", "decl int(int) 5"]);
    expect(main('level(int)<0..100>:clamp 90\np(int)<min:1> 2\nr(str)<enum: a, b> "a"')).toEqual([
      "decl level(int)<0..100>:clamp 90",
      "decl p(int)<1..> 2",
      "decl r(str)<enum a b> 'a'",
    ]);
    expect(main('xs(list<int>) []\nslots(array<int, 3>) [1]\nplayer(str):input "Name: "')).toEqual([
      "decl xs(list<int>) []",
      "decl slots(array<int, 3>) [1]",
      "decl player(str):input 'Name: '",
    ]);
    expect(main("MAX:const 1000")).toEqual(["decl MAX:const 1000"]);
  });

  test("a list of pairs, several places at once and the shape of a value", () => {
    expect(main('a(map<str, int>) ["x" -> 1, "y" -> 2]\nb []\na, b.c = b.c, a\nprint "{n:>8}{n:<8,}{n:08}{x:,.2}{s:5}"')).toEqual([
      "decl a(map<str, int>) [-> 'x' 1 'y' 2]",
      "line b init=[] call=(b [])",
      "(tuple a b.c) = (tuple b.c a)",
      "line print init='{n:>8}{n:<8,}{n:08}{x:,.2}{s:5}' call=(print '{n:>8}{n:<8,}{n:08}{x:,.2}{s:5}')",
    ]);
    expect(codes('main\n\ta(map<str, int>) ["x" -> 1, 2]')).toEqual(["E1101"]);
    expect(codes("main\n\ta, b += 1, 2")).toEqual(["E1101"]);
  });

  test("a line without a type keeps both readings", () => {
    expect(main('a "x"\nb (a)\nf\ncalc 1 2\ntotal (calc 25) + 10')).toEqual([
      "line a init='x' call=(a 'x')",
      "line b init=a call=(b a)",
      "line f init=- call=f",
      "line calc init=!E1101@8 call=(calc 1 2)",
      "line total init=(+ (calc 25) 10) call=!E1101@17",
    ]);
  });

  test("an impossible reading is not a parse error", () => {
    expect(main("a )")).toEqual(["line a init=!E1101@3 call=!E1101@3"]);
    expect(main("print add(1, 2)")).toEqual(["line print init=!E1101@10 call=!E1101@10"]);
  });

  test("a path, a generic or a marker right against it means only a call", () => {
    expect(main('log.err "x"\nfirst<int> pool\nhero:mut.heal 5')).toEqual([
      "expr (log.err 'x')",
      "expr (first<int> pool)",
      "expr (hero:mut.heal 5)",
    ]);
  });

  test("all the assignment operators", () => {
    expect(main("a = 1\na += 1\na -= 1\na *= b\na /= true")).toEqual(["a = 1", "a += 1", "a -= 1", "a *= b", "a /= true"]);
    expect(main('h.hp = 0\nxs.0 = 1\nm."k" = 2\nm.(i) += 1')).toEqual([
      "h.hp = 0",
      "xs.0 = 1",
      "(at m 'k') = 2",
      "(at m i) += 1",
    ]);
  });

  test("unpacking", () => {
    expect(main("w, h get_size\nq, _ divmod 7 2")).toEqual(["unpack w h get_size", "unpack q _ (divmod 7 2)"]);
    expect(codes("!script\nw, 5 f")).toEqual(["E1101"]);
    expect(codes("!script\nw, h")).toEqual(["E1101"]);
  });

  test("the entries under a declaration stay lines", () => {
    expect(main('quests\n\t- "a"\n\t- "b"\nscores:map\n\t"Ann" -> 95')).toEqual([
      'line quests init=- call=quests entries { - "a"; - "b" }',
      'decl scores:map entries { "Ann" -> 95 }',
    ]);
  });

  test("`on_fail` under a declaration, an assignment and an unpacking", () => {
    const h = "\n\ton_fail e\n\t\trecover 0";
    expect(main(`share split 1${h}\nx = f 1${h}\nn(int) f${h}\nlog.go 1${h}`)).toEqual([
      "line share init=(split 1) call=(share split 1) on_fail e { recover 0 }",
      "x = (f 1) on_fail e { recover 0 }",
      "decl n(int) f on_fail e { recover 0 }",
      "expr (log.go 1) on_fail e { recover 0 }",
    ]);
  });

  test("`on_fail` out of place", () => {
    expect(places("!script\non_fail e\n\tpass")).toEqual(["E1101 2:1"]);
    expect(places("!script\nif a\n\tpass\n\ton_fail e\n\t\tpass")).toEqual(["E1101 4:2"]);
    expect(codes("!script\nx f\n\ton_fail\n\t\tpass")).toEqual(["E1101"]);
    expect(codes("!script\nbreak\n\ton_fail e\n\t\tpass")).toEqual(["E1001"]);
  });

  test("a second `on_fail` under one line is an error", () => {
    for (const line of ["x y", "x(int) y", "(y)", "x = y"]) {
      const src = `!script\n${line}\n\ton_fail a\n\t\tpass\n\ton_fail b\n\t\tpass`;
      expect([line, places(src)]).toEqual([line, ["E1101 5:2"]]);
    }
  });

  test("a pipeline on the line below", () => {
    expect(main("top scores\n\t| filter <x >= 50>\n\t| sort_desc | take 3")).toEqual([
      "line top init=(| scores (filter <(>= x 50)>) sort_desc (take 3)) " +
        "call=(| (top scores) (filter <(>= x 50)>) sort_desc (take 3))",
    ]);
    expect(main("top(list<int>) scores | sort\n\t| take 3")).toEqual(["decl top(list<int>) (| scores sort (take 3))"]);
    expect(places("!script\nx(int)\n\t| sum")).toEqual(["E1101 2:1"]);
    expect(places("!script\nx y\n\t| sort\n\t- 1")).toEqual(["E1101 4:2"]);
    expect(codes("!script\nx y\n\t|")).toEqual(["E1101"]);
  });

  test("a lambda with a block body", () => {
    expect(main("double fn x(int) -> int\n\tret x * 2")).toEqual([
      "line double init=(fn x(int) -> int => { ret (* x 2) }) call=(double (fn x(int) -> int => { ret (* x 2) }))",
    ]);
    expect(main("t(func<int, int>) fn x(int)\n\tret x\nret fn\n\tpass")).toEqual([
      "decl t(func<int, int>) (fn x(int) => { ret x })",
      "ret (fn => { pass })",
    ]);
    expect(codes("!script\nret fn x(int)")).toEqual(["E1101"]);
  });

  test("the body of a lambda as a block under a call, an assignment and a stage", () => {
    expect(main("a.map fn x(int)\n\tret x")).toEqual(["expr (a.map (fn x(int) => { ret x }))"]);
    expect(main("x = fn a(int)\n\tret a")).toEqual(["x = (fn a(int) => { ret a })"]);
    expect(main("(xs)\n\t| map fn a(int)\n\t\tret a")).toEqual(["expr (| xs (map (fn a(int) => { ret a })))"]);
  });

  test("interpolation is parsed into a part", () => {
    expect(main('print "n={(n)}!"')).toEqual(["line print init='n={n}!' call=(print 'n={n}!')"]);
  });

  test("the span of a statement starts at its first token", () => {
    expect(parse("!script\nif true\n\tport(int) 80").main).toMatchObject([
      { span: { line: 2, col: 1, len: 7 }, arms: [{ body: [{ span: { line: 3, col: 2, len: 12 } }] }] },
    ]);
  });
});

describe("!typed", () => {
  const typed = (src: string): string[] => parse(`!script\n!typed\n${src}`).main.map(stmt);

  test("the type before the name", () => {
    expect(typed("int num 5\nint<0..100> hp 90\nlist<str> names\nstr s:const \"a\"\nnum(int) 5")).toEqual([
      "decl num(int) 5",
      "decl hp(int)<0..100> 90",
      "decl names(list<str>)",
      "decl s(str):const 'a'",
      "decl num(int) 5",
    ]);
  });

  test("without `!typed` this is an ordinary line; a name after a type is required", () => {
    expect(main("int num 5")).toEqual(["line int init=(num 5) call=(int num 5)"]);
    expect(codes("!script\n!typed\nint 5")).toEqual(["E1101"]);
  });
});

describe("functions", () => {
  test("parameters, a default, the result type", () => {
    expect(items("fn f a(int) b(int) 10 -> int\n\tret a")).toEqual(["fn f a(int) b(int)=10 -> int { ret a }"]);
    expect(items('fn f a(int) -5 b(bool) true c(str) "x" d(int) -9223372036854775808\n\tpass')).toEqual([
      "fn f a(int)=-5 b(bool)=true c(str)='x' d(int)=-9223372036854775808 { pass }",
    ]);
  });

  test("markers, generics, bounds, self, a tuple", () => {
    const src = [
      "fn:pub:safe first<T:Eq+Hash, U> xs(list<T>):ref v(int)<min:0, max:9>:mut -> T:ref<xs>",
      "\tpass",
      "fn size -> int, int",
      "\tret 1920, 1080",
      "fn volume self:ref -> int<0..5>",
      "\tpass",
    ].join("\n");
    expect(items(src)).toEqual([
      "fn:pub:safe first<T:Eq+Hash, U> xs(list<T>):ref v(int)<0..9>:mut -> T:ref<xs> { pass }",
      "fn size -> (int, int) { ret 1920 1080 }",
      "fn volume self(Self):ref -> int<0..5> { pass }",
    ]);
  });

  test("a default is an atom; a complex one without parentheses is E1101", () => {
    expect(items("fn f a(int) (x + 1)\n\tpass")).toEqual(["fn f a(int)=(+ x 1) { pass }"]);
    for (const bad of ["- 5", "-", "5 6", "x + 1", "g 1"]) {
      expect([bad, codes(`fn f a(int) ${bad}\n\tpass`)]).toEqual([bad, ["E1101"]]);
    }
  });

  test("a default not at the tail is E1101", () => {
    expect(places("fn f a(int) 1 b(int)\n\tpass")).toEqual(["E1101 1:15"]);
  });

  test("header errors", () => {
    const bad = ["fn", "fn 5", "fn main", "fn f a", "fn f a (int)", "fn f (int)", "fn f(a(int))", "fn f ->", "fn f -> int 5"];
    for (const header of bad) expect([header, codes(`${header}\n\tpass`)]).toEqual([header, ["E1101"]]);
  });

  test("a bad header does not hide the errors of the body", () => {
    expect(places("fn 5\n\tbreak 1")).toEqual(["E1101 1:4", "E1101 2:8"]);
  });

  test("a reserved word is a name only in a public one", () => {
    expect(items("fn:pub loop times(int)\n\tpass")).toHaveLength(1);
    expect(places("fn loop times(int)\n\tpass")).toEqual(["E1101 1:4"]);
  });

  test("`fn` and `main` not at the top level are E1101", () => {
    expect(places("!script\nif true\n\tfn f\n\t\tpass")).toEqual(["E1101 3:2"]);
    expect(places("main\n\tmain\n\t\tpass")).toEqual(["E1101 2:2"]);
  });
});

describe("top-level declarations", () => {
  test("use", () => {
    expect(items("use std/io\nuse config/app.synx as app\nuse pkg/a/b as m")).toEqual([
      "use std/io",
      "use config/app.synx as app",
      "use pkg/a/b as m",
    ]);
    for (const bad of ["use", "use a b", "use a as", "use a as 5", "use a as b c"]) {
      expect([bad, codes(bad)]).toEqual([bad, ["E1101"]]);
    }
    expect(codes("use a\n\tpass")).toEqual(["E1001"]);
  });

  test("struct", () => {
    expect(items("struct:pub Player<T>\n\tname(str)\n\thp(int)<0..100> 100\n\titems(list<T>):private []")).toEqual([
      "struct:pub Player<T> { name(str); hp(int)<0..100>=100; items(list<T>):private=[] }",
    ]);
    expect(items("struct P\n\tpass")).toEqual(["struct P {  }"]);
    for (const bad of ["struct P", "struct\n\tx(int)", "struct P\n\tx int", "struct P\n\tx: int", "struct P\n\tx(int<0..5>)"]) {
      expect([bad, codes(bad)]).toEqual([bad, ["E1101"]]);
    }
  });

  test("enum", () => {
    expect(items("enum Event\n\tConnected id(int)\n\tMoved x(int) y(int)\n\tQuit")).toEqual([
      "enum Event { Connected id(int); Moved x(int) y(int); Quit }",
    ]);
    expect(codes("enum E")).toEqual(["E1101"]);
    expect(places("enum E\n\tA, B")).toEqual(["E1101 2:3"]);
  });

  test("`trait` and `impl`", () => {
    const src = "trait Drawable\n\tfn draw self:ref\nimpl<T> Drawable for Button<T>\n\tfn draw self:ref\n\t\tpass";
    expect(items(src)).toEqual([
      "trait Drawable { fn draw self(Self):ref }",
      "impl<T> Drawable for Button<T> { fn draw self(Self):ref { pass } }",
    ]);
    expect(codes("trait T\n\tx 1")).toEqual(["E1101"]);
    // A function with a body is there for the types that have none of their own.
    expect(items("trait T\n\tfn f\n\t\tpass")).toEqual(["trait T { fn f { pass } }"]);
    expect(codes("impl A for B\n\tx 1")).toEqual(["E1101"]);
  });

  test("extern", () => {
    expect(items('extern "c" "user32.dll"\n\tfn beep ms(u32) -> i32')).toEqual([
      "extern c user32.dll { fn beep ms(u32) -> i32 }",
    ]);
    for (const bad of ['extern c\n\tfn f', 'extern "c"', 'extern "c" "a" "b"\n\tfn f', 'extern "c"\n\tx 1']) {
      expect([bad, codes(bad)]).toEqual([bad, ["E1101"]]);
    }
  });

  test("test", () => {
    expect(items('test "sum"\n\tassert (add 1 2) == 3')).toEqual(["test 'sum' { assert (== (add 1 2) 3) }"]);
    for (const bad of ["test\n\tpass", 'test "a{b}"\n\tpass', 'test "a" x\n\tpass', 'test "a"']) {
      expect([bad, codes(bad)]).toEqual([bad, ["E1101"]]);
    }
  });
});

describe("blocks", () => {
  test("if/elif/else", () => {
    expect(main("if a\n\tpass\nelif b\n\tif c\n\t\tbreak\nelse\n\tnext\nret")).toEqual([
      "if a { pass } elif b { if c { break } } else { next }",
      "ret",
    ]);
  });

  test("while, loop, unsafe", () => {
    expect(main("while true\n\tloop\n\t\tpass\n\t\tbreak\nunsafe\n\tpass")).toEqual([
      "while true { loop { pass; break } }",
      "unsafe { pass }",
    ]);
  });

  test("for", () => {
    expect(main("for i in 0..n\n\tpass\nfor i, item:mut in items:own\n\tpass")).toEqual([
      "for i in (.. 0 n) { pass }",
      "for i,item:mut in items:own { pass }",
    ]);
  });

  test("match: patterns, a guard, a block", () => {
    const src = [
      "match x",
      "\tsome v -> print v",
      "\tnone -> pass",
      "\tEvent.Message text",
      "\t\tprint text",
      "\t(0, y) if y > 0 -> ret y",
      "\t-1 -> break",
      "\t_ if a -> next",
      "\t_ -> pass",
    ].join("\n");
    expect(main(src)).toEqual([
      "match x [(some v) { line print init=v call=(print v) } | none { pass } | " +
        "(Event.Message text) { line print init=text call=(print text) } | " +
        "(tuple 0 y) if (> y 0) { ret y } | -1 { break } | _ if a { next } | _ { pass }]",
    ]);
  });

  test("match: several patterns of one branch", () => {
    expect(main("match x\n\t1, 2 if a -> pass\n\tA.B, A.C _ -> pass\n\t_ -> pass")).toEqual([
      "match x [1, 2 if a { pass } | A.B, (A.C _) { pass } | _ { pass }]",
    ]);
  });

  test("match with a value", () => {
    expect(main('word match n\n\t1 -> "a"\n\t_ -> ret 5')).toEqual(["line word init=(match n [1 { expr 'a' } | _ { ret 5 }]) call=!E1101@6"]);
    expect(main("x(int):const match n\n\t_ -> 1")).toEqual(["decl x(int):const (match n [_ { expr 1 }])"]);
    expect(main("x += match n\n\t_ -> match m\n\t\t_ -> 1")).toEqual(["x += (match n [_ { expr (match m [_ { expr 1 }]) }])"]);
    expect(main("ret match (a b)\n\t_ -> 1")).toEqual(["ret (match (a b) [_ { expr 1 }])"]);
    for (const src of ["x match n", "x match n\n\t1\n\t\t5", "x match n\n\t1 -> pass", "x match n\n\t1 -> 5\n\ton_fail e\n\t\tpass"]) {
      expect([src, codes(`!script\n${src}`)]).toEqual([src, ["E1101"]]);
    }
  });

  test("temporary variables and conditions with a name", () => {
    expect(main("if a\n\t:t 5\n\t:u(int)<0..9>:clamp 5\n\t:v(list<int>)\n\t:w:words [a]")).toEqual([
      "if a { temp t 5; temp u(int)<0..9>:clamp 5; temp v(list<int>); temp w:words [a] }",
    ]);
    expect(main("if :a xs.0\n\tpass\nelif :b (f x)\n\tpass\nelse\n\tpass")).toEqual(["if :a xs.0 { pass } elif :b (f x) { pass } else { pass }"]);
    expect(main("while :a xs.pop\n\tpass")).toEqual(["while :a xs.pop { pass }"]);
    for (const src of ["if a\n\t:t = 5", "if a\n\t: t 5 6 =", "if a\n\t:5", "if :a\n\tpass", "if :a = b\n\tpass", "for :a in b\n\tpass"]) {
      expect([src, codes(`!script\n${src}`)]).toEqual([src, ["E1101"]]);
    }
    expect(codes(":a 5")).toEqual(["E1101"]);
  });

  test("a test that makes its own values", () => {
    expect(items('test "a" hp(int)<0..9> name(str)\n\tpass')).toEqual(["test 'a' hp(int)<0..9> name(str) { pass }"]);
    for (const src of ['test "a" hp\n\tpass', 'test hp(int) "a"\n\tpass', 'test "a" (int)\n\tpass']) expect([src, codes(src)]).toEqual([src, ["E1101"]]);
  });

  test("a loop with a step", () => {
    expect(main("for i in 0..n step 10\n\tpass")).toEqual(["for i in (.. 0 n) step 10 { pass }"]);
    expect(main("for i in 0..step step step - 1\n\tpass")).toEqual(["for i in (.. 0 step) step (- step 1) { pass }"]);
    expect(main("for i in (0..9).reverse step 2\n\tpass")).toEqual(["for i in (.. 0 9).reverse step 2 { pass }"]);
    expect(main("for x in xs step 2\n\tpass")).toEqual(["for x in (xs step 2) { pass }"]);
    for (const src of ["for i in 0..9 step\n\tpass", "for i in (0..9 step 2)\n\tpass"]) {
      expect([src, codes(`!script\n${src}`)]).toEqual([src, ["E1101"]]);
    }
  });

  test("`undo` with a block; without a block it is an ordinary name", () => {
    expect(main("undo hero, shop.stock\n\tpass")).toEqual(["undo hero, shop.stock { pass }"]);
    expect(main("undo 5")[0]).toStartWith("line undo init=5");
    expect(main("undo(Hero)\n\tname 5")[0]).toStartWith("decl undo(Hero)");
    for (const src of ["undo a b\n\tpass", "undo a,\n\tpass"]) expect([src, codes(`!script\n${src}`)]).toEqual([src, ["E1101"]]);
  });

  test("match: errors", () => {
    for (const arm of ["1, -> pass", "1 | 2 -> pass", "1 or 2 -> pass", "-> pass", "a ->", "a if -> pass", "a", "if a -> pass"]) {
      expect([arm, codes(`!script\nmatch x\n\t${arm}`)]).toEqual([arm, ["E1101"]]);
    }
    expect(codes("!script\nmatch x")).toEqual(["E1101"]);
  });

  test("`frame` and `fixed_step` with a block; without a block they are ordinary names", () => {
    expect(main("frame dt\n\tpass")).toEqual(["frame dt { pass }"]);
    expect(main("fixed_step 60 dt\n\tpass")).toEqual(["fixed_step 60 dt { pass }"]);
    expect(main("fixed_step (hz * 2) dt\n\tpass")).toEqual(["fixed_step (* hz 2) dt { pass }"]);
    expect(main("frame dt")[0]).toStartWith("line frame");
    expect(main("frame words\n\ta b")[0]).toStartWith("line frame");
    expect(main("frame Rect\n\tx 1")[0]).toStartWith("line frame");
    expect(codes("!script\nfixed_step 60\n\tpass")).toEqual(["E1101"]);
  });

  test("`every` and `fs.watch` with a block; without a block they are ordinary names", () => {
    expect(main("every 10\n\tpass")).toEqual(["every 10 { pass }"]);
    expect(main("fs.watch (dir + 1) event\n\tpass\n\ton_fail e\n\t\tpass")).toEqual([
      "watch fs (+ dir 1) as event { pass } on_fail e { pass }",
    ]);
    expect(main("every 10")[0]).toStartWith("line every");
    expect(main("fs.watch a b\n\ton_fail e\n\t\tpass")[0]).toStartWith("expr ");
    expect(codes("!script\nfs.watch a\n\tpass")).toEqual(["E1101"]);
  });

  test("`profile` with a name and a block; the word itself stays a name", () => {
    expect(main('profile "shadows"\n\tpass')).toEqual(['profile "shadows" { pass }']);
    expect(main('profile "shadows"')[0]).toStartWith("line profile");
    expect(main("profile World\n\tname 5")[0]).toStartWith("line profile");
    for (const bad of ['profile "{n}"\n\tpass', 'profile ""\n\tpass', 'profile "a" b\n\tpass']) {
      expect(codes(`!script\n${bad}`)).toEqual(["E1101"]);
    }
  });

  test("select", () => {
    const src = "select\n\ton ch.recv msg\n\t\tpass\n\ton done.recv\n\t\tbreak\n\ton timeout 5_s\n\t\tpass";
    expect(main(src)).toEqual(["select [ch.recv as msg { pass } | done.recv { break } | (timeout 5_s) { pass }]"]);
    for (const bad of ["select", "select 5\n\ton a.recv\n\t\tpass", "select\n\ta.recv\n\t\tpass", "select\n\ton a.recv"]) {
      expect([bad, codes(`!script\n${bad}`)]).toEqual([bad, ["E1101"]]);
    }
  });

  test("`on` without a channel in `select`", () => {
    expect(diagsOf("!script\nselect\n\ton\n\t\tpass")[0]?.message).toContain("channel");
  });

  test("defer, task, await, on", () => {
    expect(main('defer close f\ndefer\n\tpass\ntask:parallel\n\tpass\nawait job\n\ton_fail e\n\t\tpass')).toEqual([
      "defer { expr (close f) }",
      "defer { pass }",
      "task:parallel { pass }",
      "expr (await job) on_fail e { pass }",
    ]);
    expect(main('on key "Escape"\n\tquit')).toEqual(["on (key 'Escape') { line quit init=- call=quit }"]);
    expect(codes("!script\ntask f")).toEqual(["E1101"]);
  });

  test("form errors", () => {
    const bad = ["if", "while", "loop 1", "for", "for i", "for 1 in 0..2", "for i on 0..2", "for i in", "for i in ..2", "for a, b, c, d in x"];
    for (const line of bad) expect([line, codes(`!script\n${line}\n\tpass`)]).toEqual([line, ["E1101"]]);
    for (const line of ["break 1", "next 1", "pass 1", "fail", "recover", "assert"]) {
      expect([line, codes(`!script\n${line}`)]).toEqual([line, ["E1101"]]);
    }
    expect(places("!script\nif a\n\tpass\nelse b\n\tpass")).toEqual(["E1101 4:6"]);
  });

  test("a block without a body is E1101", () => {
    expect(places("!script\nif true\nprint 1")).toEqual(["E1101 2:1"]);
    for (const line of ["while a", "loop", "for i in 0..1", "defer", "unsafe"]) {
      expect([line, codes(`!script\n${line}`)]).toEqual([line, ["E1101"]]);
    }
    expect(codes("fn f")).toEqual(["E1101"]);
    expect(codes("main")).toEqual(["E1101"]);
    expect(places("!script\nif a\n\tpass\nelse")).toEqual(["E1101 4:1"]);
  });

  test("a bad header does not hide the errors of the body and does not break the chain", () => {
    expect(places("!script\nif\n\tbreak 1\nelif a\n\tpass\nelse\n\tnext 1")).toEqual([
      "E1101 2:1",
      "E1101 3:8",
      "E1101 7:7",
    ]);
  });
});

describe("the top level", () => {
  test("`main` and `!script`", () => {
    expect(parse("main\n\tpass")).toMatchObject({ file: "t.synd", isScript: false, items: [], main: [{ kind: "pass" }] });
    expect(parse("# x\n!script\npass")).toMatchObject({ isScript: true, main: [{ kind: "pass" }] });
    expect(parse("!script").main).toEqual([]);
    expect([...parse("!script\n!typed\n!unsafe\n!no_autoconst").directives]).toEqual([
      "script",
      "typed",
      "unsafe",
      "no_autoconst",
    ]);
  });

  test("module declarations go in consts; the checker decides about a missing `main`", () => {
    expect(parse("x 1\nn(int) 2\nmain\n\tpass").consts.map(stmt)).toEqual(["line x init=1 call=(x 1)", "decl n(int) 2"]);
    expect(codes("fn f\n\tpass")).toEqual([]);
    expect(codes("")).toEqual([]);
  });

  test("statements outside of `main` without `!script` are E1101", () => {
    expect(places("if a\n\tpass\nelse\n\tpass\nmain\n\tpass")).toEqual(["E1101 1:1"]);
    expect(places("x = 1")).toEqual(["E1101 1:1"]);
  });

  test("//? check reaches Program", () => {
    const { tokens, inspects } = lexFile("t.synd", "!script\n//? check gold");
    expect(parseProgram("t.synd", tokens, inspects).inspects.map((i) => i.name)).toEqual(["gold"]);
  });

  test("`main` in `!script`, a second `main`, extra text after `main` are E1101", () => {
    expect(places("!script\nmain\n\tpass")).toEqual(["E1101 2:1"]);
    expect(places("main\n\tpass\nmain\n\tpass")).toEqual(["E1101 3:1"]);
    expect(places("main x\n\tpass")).toEqual(["E1101 1:6"]);
  });

  test("extra text after `!script` is E1101, a block under it is E1001", () => {
    expect(places("!script x")).toEqual(["E1101 1:9"]);
    expect(places("!script\n\tpass")).toEqual(["E1001 2:2"]);
  });

  test("indentation in the first line is E1001", () => {
    expect(codes("\tpass\nmain\n\tpass")).toEqual(["E1001"]);
  });
});

describe("parseBlock and parseEntries", () => {
  const children = (src: string): Line[] => buildLines(lex("t.synd", src))[0]?.children ?? [];
  const show = (e: Entry): string => {
    if (e.kind === "item") return `- ${expr(e.value)}`;
    if (e.kind === "pair") return `${expr(e.key)} -> ${expr(e.value)}`;
    return `${e.name.name} = ${expr(e.value)}`;
  };
  const entries = (body: string): string[] => parseEntries(children(`x\n${body}`)).map(show);

  test("a block as code", () => {
    expect(parseBlock("t.synd", children("x\n\ta = 1\n\tpass")).map(stmt)).toEqual(["a = 1", "pass"]);
    expect(diagsFrom(() => parseBlock("t.synd", children("x\n\tbreak 1"))).map((d) => d.code)).toEqual(["E1101"]);
  });

  test("a list, pairs, fields", () => {
    expect(entries('\t- 1\n\t- -2\n\t- add 1 2')).toEqual(["- 1", "- -2", "- (add 1 2)"]);
    expect(entries('\t"Ann" -> 95\n\t(a + 1) -> f b')).toEqual(["'Ann' -> 95", "(+ a 1) -> (f b)"]);
    expect(entries('\tname "Arthur"\n\tgold 10.5\n\tpos (1, 2)')).toEqual(["name = 'Arthur'", "gold = f10.5", "pos = (tuple 1 2)"]);
  });

  test("entry errors", () => {
    for (const bad of ["-> 1", "a ->", "5", "-5", "name", "name = 1", "name: 1"]) {
      expect([bad, diagsFrom(() => entries(`\t${bad}`)).map((d) => d.code)]).toEqual([bad, ["E1101"]]);
    }
    expect(diagsFrom(() => entries("\ta 1\n\t\tb 2")).map((d) => d.code)).toEqual(["E1001"]);
    expect(diagsFrom(() => entries("\t5\n\t6"))).toHaveLength(2);
  });
});

describe("diagnostics", () => {
  test("lines that cannot be parsed", () => {
    for (const line of ["5", "-a", "!a", "true", "and b", "in x", "| sum", "-> 1"]) {
      expect([line, codes(`!script\n${line}`)]).toEqual([line, ["E1101"]]);
    }
    for (const line of ["n(int) = 5", "a b = 1", "5 = a", "= 1", "a =", "x()", "x(5)", "x(int int)", 'print("x")']) {
      expect([line, codes(`!script\n${line}`)]).toEqual([line, ["E1101"]]);
    }
  });

  test("`=` in a declaration: the advice is without it", () => {
    expect(diagsOf("!script\nage 5 = 1")[0]?.message).toContain("a declaration has no `=`: `name value`");
  });

  test("the advice about `=` repeats the line", () => {
    const advice = (line: string) => /a declaration has no `=`: `(.*)`$/.exec(diagsOf(`!script\n${line}`)[0]?.message ?? "")?.[1];
    expect(["n(int) = 5", "let x = 5", "age int = 5", "int age = 5"].map(advice)).toEqual([
      "n(int) 5",
      "x 5",
      "age(int) 5",
      "age 5",
    ]);
  });
  test("empty parentheses", () => {
    for (const call of ["x", "x.y", "time.now"]) {
      expect(diagsOf(`!script\n${call}()`)[0]?.message).toEndWith(`without arguments is written \`${call}\``);
    }
  });
  test("one argument in parentheses", () => {
    expect(diagsOf('!script\nprint("x")')[0]?.message).toEndWith('without parentheses: `print "x"`');
  });

  test("a line with a call with parentheses and commas", () => {
    expect(diagsOf("!script\nadd(1, 2)")[0]?.message).toContain("add a b");
    expect(diagsOf('!script\nprint("a", 1)')[0]?.message).toContain("print a b");
  });

  test("`else if` is E1101 with `elif`, the chain does not break on it", () => {
    const src = "!script\nif a\n\tpass\nelse if b\n\tbreak 1\nelif c\n\tpass\nelse\n\tnext 1";
    expect(places(src)).toEqual(["E1101 4:1", "E1101 5:8", "E1101 9:7"]);
    expect(diagsOf(src)[0]?.message).toContain("elif");
    expect(places("!script\nif a\n\tpass\nelse if\n\tpass\nelse if b\n\tpass")).toEqual(["E1101 4:1", "E1101 6:1"]);
    expect(places("!script\nelse if b\n\tpass")).toEqual(["E1101 2:1"]);
  });

  test("`elif` and `else` without `if` are E1101", () => {
    expect(places("!script\nelif a\n\tpass")).toEqual(["E1101 2:1"]);
    expect(places("!script\nelse\n\tpass")).toEqual(["E1101 2:1"]);
    expect(places("!script\nif a\n\tpass\nelse\n\tpass\nelif b\n\tpass")).toEqual(["E1101 6:1"]);
  });

  test("several errors at once", () => {
    expect(places("!script\n5\ny 1\nz(5)")).toEqual(["E1101 2:1", "E1101 4:2"]);
  });
});

describe("the `cli` block", () => {
  test("the lines of the block, commands and tags", () => {
    const text = [
      'cli "t" version "1" about "x"',
      '\targ a(list<int>)<1..5> [1] "A"',
      '\tflag b(bool) "B" short "-b" aliases ["--bb"]',
      "\texclusive b c",
      '\tcommand "go" "Go"',
      "\t\trun",
      "\t\t\tpass",
      "\trun",
      "\t\tprint a",
    ];
    const block = "arg a(list<int>)<1..5> [1] 'A'; flag b(bool) 'B' -b --bb; exclusive b c; run { line print init=a call=(print a) }";
    expect(main(text.join("\n"))).toEqual([`cli 't' '1' about='x' { ${block}; command 'go' 'Go' { run { pass } } }`]);
  });

  test("outside of a `cli` block, run, arg, flag and command are names", () => {
    expect(main('cli "t"\nrun x\nflag 5\ncli "t" version "1"\ncli Conf\n\trun 1').some((text) => text.startsWith("cli \'"))).toBe(false);
  });
});
