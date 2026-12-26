import { describe, expect, test } from "bun:test";
import { DiagError, type Diag, type Span } from "../compiler/src/diag.ts";
import { lex } from "../compiler/src/lex/lexer.ts";
import type { Token } from "../compiler/src/lex/token.ts";
import type { Expr } from "../compiler/src/parse/ast.ts";
import { parseExpr } from "../compiler/src/parse/expr.ts";
import { expr } from "./tree.ts";

// The source goes on the second line: at the very start of a file `!a` is a directive.
const tokensOf = (src: string): Token[] =>
  lex("t.synd", `0\n${src}`).filter((t) => t.span.line === 2 && t.kind !== "nl" && t.kind !== "eof");
const parse = (src: string): Expr => parseExpr(tokensOf(src), { file: "t.synd", line: 2, col: 1, len: 0 });
const tree = (src: string): string => expr(parse(src));

function diag(src: string): Diag {
  try {
    parse(src);
  } catch (error) {
    if (!(error instanceof DiagError)) throw error;
    const [first, ...rest] = error.diags;
    if (first && rest.length === 0) return first;
    throw new Error(`${src}: ${error.diags.length} diagnostics`);
  }
  throw new Error(`${src}: no diagnostics, ${tree(src)}`);
}
const at = (src: string): string => {
  const d = diag(src);
  return `${d.code} ${d.span.col}`;
};
const where = (span: Span): [number, number] => [span.col, span.len];
const table = (rows: [string, string][]): void => {
  for (const [src, shape] of rows) expect([src, tree(src)]).toEqual([src, shape]);
};

describe("expressions", () => {
  test("precedence", () => {
    table([
      ["a + b * c", "(+ a (* b c))"],
      ["!a and b or c", "(or (and (! a) b) c)"],
      ["a or b and c == d + e % f", "(or a (and b (== c (+ d (% e f)))))"],
      ["a - b - c / d / e", "(- (- a b) (/ (/ c d) e))"],
      ["(a + b) * c", "(* (+ a b) c)"],
      ["!!a", "(! (! a))"],
      ["-(a)", "(- a)"],
      ["a != b and c >= d", "(and (!= a b) (>= c d))"],
    ]);
  });

  test("values side by side are a seq, and the checker decides what it is", () => {
    table([
      ["calc 25 5", "(calc 25 5)"],
      ['calc "a" true', "(calc 'a' true)"],
      ["calc (a + b) 5", "(calc (+ a b) 5)"],
      ["calc calc 1 2", "(calc calc 1 2)"],
      ["a b", "(a b)"],
      ["(a b)", "(a b)"],
      ["opt + 1", "(+ opt 1)"],
      ["(calc 10 20) + 5", "(+ (calc 10 20) 5)"],
      ["calc (calc 1) 2", "(calc (calc 1) 2)"],
      ["items.add [1, 2]", "(items.add [1 2])"],
    ]);
  });

  test("a call in arithmetic without parentheses is E1101 with both readings", () => {
    expect(at("calc 10 20 + 5")).toBe("E1101 12");
    expect(diag("calc 10 20 + 5").message).toContain("(calc 10 20) + 5");
    expect(diag("calc 10 20 + 5").message).toContain("calc 10 (20 + 5)");
    expect(at("calc 1 == 2")).toBe("E1101 8");
    expect(diag("calc 1 == 2").message).toContain("(calc 1) == 2");
    expect(diag("calc 1 == 2").message).toContain("calc (1 == 2)");
  });

  test("a call as the right operand is E1101", () => {
    expect(at("a + calc 1")).toBe("E1101 5");
    expect(diag("a + calc 1").message).toContain("(calc 1)");
    expect(at("0..calc 1")).toBe("E1101 4");
  });

  test("a prefix in an argument; a minus standing apart is subtraction", () => {
    table([
      ["calc -n !b", "(calc (- n) (! b))"],
      ["calc -(a) !!b", "(calc (- a) (! (! b)))"],
      ["calc - n", "(- calc n)"],
      ["a -b", "(a (- b))"],
    ]);
  });

  test("a call beside `or`, `and` and `!`", () => {
    table([
      ["calc 1 or b", "(or (calc 1) b)"],
      ["calc 1 or b or c and d", "(or (or (calc 1) b) (and c d))"],
      ["(calc 1 or b)", "(or (calc 1) b)"],
      ["b or calc 1", "(or b (calc 1))"],
      ["calc 1 and b", "(and (calc 1) b)"],
      ["calc 1 or calc 2", "(or (calc 1) (calc 2))"],
      ["!calc 1", "(! (calc 1))"],
      ["a and !calc 1 2", "(and a (! (calc 1 2)))"],
    ]);
  });

  test("a parenthesis right against it", () => {
    expect(at("calc(1)")).toBe("E1101 5");
    expect(at("a + f(1)")).toBe("E1101 6");
    expect(diag("calc(1)").message).toContain("calc 1");
    expect(at("calc a(1)")).toBe("E1101 7");
    expect(at("calc (a)(b)")).toBe("E1101 9");
  });

  test("a comma in a call with parentheses: the advice is to write with spaces", () => {
    const found = diag("x (add(1, 2))");
    expect([found.code, found.span.col, found.span.len]).toEqual(["E1101", 7, 1]);
    expect(found.message).toContain("add a b");
    expect(at("add((1), (f 2), 3)")).toBe("E1101 4");
    expect(at('"{add(1, 2)}"')).toBe("E1101 6");
    expect(diag('(print("a", 1))').message).toContain("`print a b`");
  });

  test("a chain of comparisons is E1101", () => {
    expect(at("a < b < c")).toBe("E1101 7");
    expect(at("a == b != c")).toBe("E1101 8");
    expect(at("a has b has c")).toBe("E1101 9");
    expect(tree("(a < b) == c")).toBe("(== (< a b) c)");
  });

  test("word operators, and names when there are no values on both sides", () => {
    table([
      ['a has "k"', "(has a 'k')"],
      ['items !has "key"', "(!has items 'key')"],
      ['s starts "http"', "(starts s 'http')"],
      ['s ends ".synd"', "(ends s '.synd')"],
      ["s matches re", "(matches s re)"],
      ["a.has b", "(a.has b)"],
      ["has", "has"],
      ["x matches", "(x matches)"],
      ["x in xs", "(in x xs)"],
      ["x !in 1..n - 1", "(!in x (.. 1 (- n 1)))"],
      ["x in 1..5 and y in ys", "(and (in x (.. 1 5)) (in y ys))"],
      ["(!x) in xs", "(in (! x) xs)"],
    ]);
    expect(diag("!x in xs").message).toBe("`!` goes with the word: `x !in …`");
    expect(diag("!xs has x").message).toBe("`!` goes with the word: `xs !has …`");
  });

  test("a function of a field, a point and digits in a string", () => {
    table([
      ["xs map .hp", "(xs map (fn .hp))"],
      ["xs sort_by .hero.hp", "(xs sort_by (fn .hero.hp))"],
      ['"{x:.2}"', "'{x:.2}'"],
      ['"{(f x):.0}"', "'{(f x):.0}'"],
    ]);
    expect(at('"{x:.2f}"')).toBe("E1001 6");
    expect(at('"{x:.}"')).toBe("E1101 4");
  });

  test("a range", () => {
    table([
      ["0..10", "(.. 0 10)"],
      ["0..n - 1", "(.. 0 (- n 1))"],
      ["(calc 1)..3", "(.. (calc 1) 3)"],
      ["now..-1", "(.. now -1)"],
      ["rand (1..100)", "(rand (.. 1 100))"],
      ["0..a < b", "(< (.. 0 a) b)"],
    ]);
    expect(at("0..1..2")).toBe("E1101 5");
    expect(at("0..a-1")).toBe("E1101 5");
  });

  test("a call on the left of `..` goes in parentheses", () => {
    expect(diag("calc 1..3").message).toContain("(calc 1)..3");
    expect(diag("len items..5").message).toContain("(len items)..5");
  });

  test("a call after a minus goes in parentheses", () => {
    expect(diag("a + -calc 1 2").message).toContain("-(calc 1 2)");
  });

  test("literals", () => {
    table([
      ["1.5", "f1.5"],
      ["-2.5e1", "f-25"],
      ["500_ms", "500_ms"],
      ["64_mb", "64_mb"],
      ["-5_s", "(- 5_s)"],
      ["none", "none"],
      ["unit", "unit"],
      ['raw "\\d{2}"', "r'\\d{2}'"],
      ["[]", "[]"],
      ["[1, [2], a,]", "[1 [2] a]"],
      ["(1920, 1080)", "(tuple 1920 1080)"],
    ]);
  });

  test("a path: fields, numbers, keys, slices", () => {
    table([
      ["a.b.c", "a.b.c"],
      ["t.0.1", "t.0.1"],
      ["x.next", "x.next"],
      ['scores."Ann" or 0', "(or (at scores 'Ann') 0)"],
      ['scores."{name}"', "(at scores '{name}')"],
      ["a.(i)", "(at a i)"],
      ["a.(i + 1).name", "(at a (+ i 1)).name"],
      ["a.0..5", "(slice a 0 5)"],
      ["a.0..n", "(slice a 0 n)"],
      ["a.(x..y)", "(slice a x y)"],
    ]);
    expect(at("a.()")).toBe("E1101 3");
    expect(at("a.+")).toBe("E1101 3");
    expect(at("a[0]")).toBe("E1101 2");
    expect(diag("a[0]").message).toContain("a.0");
  });

  test("generics and markers", () => {
    table([
      ["first_or<int> pool 0", "(first_or<int> pool 0)"],
      ["a.b<str, list<int>>", "a.b<str, list<int>>"],
      ["heal hero:mut 25", "(heal hero:mut 25)"],
      ["items:ref unique", "(items:ref unique)"],
      ["split:pass 100", "(split:pass 100)"],
      ["x:align<8>", "x:align<8>"],
    ]);
    expect(at("a:mut:mut")).toBe("E1101 6");
  });

  test("tags `name: value`", () => {
    table([
      ['button "x" on_click: close', "(button 'x' on_click=close)"],
      ["f a: (b + 1) c: -2", "(f a=(+ b 1) c=-2)"],
    ]);
    expect(at("f a: b + 1")).toBe("E1101 8");
  });

  test("the filter `<…>`", () => {
    table([
      ["users filter <x.age >= 18>", "(users filter <(>= x.age 18)>)"],
      ["users find <age > 18>", "(users find <(> age 18)>)"],
      ["xs filter <(a > b)>", "(xs filter <(> a b)>)"],
      ["xs filter <a> or none", "(or (xs filter <a>) none)"],
    ]);
    expect(diag("xs filter <a").message).toContain("`<` is not closed");
  });

  test("the pipeline", () => {
    table([
      ["scores | sort_desc | take 3", "(| scores sort_desc (take 3))"],
      ["scores | filter <x >= 50>", "(| scores (filter <(>= x 50)>))"],
      ["xs | map fn v(int) => v * 2", "(| xs (map (fn v(int) => (* v 2))))"],
      ["(a | sum) + 1", "(+ (| a sum) 1)"],
    ]);
    expect(at("a | b + 1")).toBe("E1101 7");
    expect(at("a |")).toBe("E1101 3");
    expect(at("a | 1")).toBe("E1101 5");
  });

  test("lambda", () => {
    table([
      ["fn x(int) => x * 2", "(fn x(int) => (* x 2))"],
      ["fn => close_window", "(fn => close_window)"],
      ["fn a(int) b(int) -> int => a + b", "(fn a(int) b(int) -> int => (+ a b))"],
      ["fn capture [a:mut, b:own] => a.push b", "(fn [a:mut b:own] => (a.push b))"],
      ['button "Close" on_click (fn => close_window)', "(button 'Close' on_click (fn => close_window))"],
      ["fn x => 1", "(fn x(_) => 1)"],
    ]);
    expect(at("fn capture [a] => 1")).toBe("E1101 13");
    expect(at("fn x(int) x + 1")).toBe("E1101 13");
  });

  test("`await` and `task`", () => {
    table([
      ["await job", "(await job)"],
      ["await job timeout 5_s", "(await job timeout=5_s)"],
      ["await job or 0", "(or (await job) 0)"],
      ['task load "a.log"', "(task (load 'a.log'))"],
      ["task:parallel crunch data", "(task:parallel (crunch data))"],
    ]);
    expect(at("await job timeout")).toBe("E1101 11");
  });

  test("extra tokens and scraps", () => {
    expect(at("a +")).toBe("E1101 3");
    expect(at("* a")).toBe("E1101 1");
    expect(at("!")).toBe("E1101 1");
    expect(at("a )")).toBe("E1101 3");
    expect(at("()")).toBe("E1101 1");
    expect(at("a = b")).toBe("E1101 3");
    expect(at("a + if")).toBe("E1101 5");
    expect(at("a as b")).toBe("E1101 3");
  });

  test("an operator without spaces is E1101", () => {
    expect(at("a+b")).toBe("E1101 2");
    expect(at("a- b")).toBe("E1101 2");
    expect(at("a >b")).toBe("E1101 3");
    // A glued `<` starts a filter.
    expect(diag("a <b").message).toContain("`<` is not closed");
    expect(at("(a)and (b)")).toBe("E1101 4");
  });

  test("a unary sign right against it", () => {
    expect(at("- 5")).toBe("E1101 1");
    expect(diag("- 5").message).toContain("x -5");
    expect(at("! a")).toBe("E1101 1");
    expect(at("a + - b")).toBe("E1101 5");
  });

  test("interpolation", () => {
    table([
      ['"{calc 1 2}"', "'{(calc 1 2)}'"],
      ['"a{-n}b{x + 1}"', "'a{(- n)}b{(+ x 1)}'"],
    ]);
    expect(at('"{a b)}"')).toBe("E1101 6");
  });

  test("the span of an expression", () => {
    expect(where(parse("a + b").span)).toEqual([1, 5]);
    expect(where(parse("(a + b) * c").span)).toEqual([2, 10]);
    expect(where(parse("!ab").span)).toEqual([1, 3]);
    expect(where(parse("calc 1 23").span)).toEqual([1, 9]);
    expect(where(parse("(a)").span)).toEqual([2, 1]);
    expect(where(parse("a.b.0").span)).toEqual([1, 5]);
  });

  test("a negative literal", () => {
    expect(parse("calc -10")).toMatchObject({ args: [{ value: { kind: "int", value: -10n } }] });
    expect(parse("-9223372036854775808")).toMatchObject({ kind: "int", value: -9223372036854775808n });
    expect(where(parse("-10").span)).toEqual([1, 3]);
    table([
      ["--5", "(- -5)"],
      ["-(5)", "(- 5)"],
      ["a - -5", "(- a -5)"],
    ]);
  });
});
