import { describe, expect, test } from "bun:test";
import { DiagError, renderDiag, type Diag } from "../compiler/src/diag.ts";
import { lex, lexFile } from "../compiler/src/lex/lexer.ts";
import type { Token } from "../compiler/src/lex/token.ts";

const tokens = (src: string): Token[] => lex("t.synd", src);
const kinds = (src: string): string => tokens(src).map((t) => t.kind).join(" ");
const words = (list: Token[]): string[] => list.map((t) => `${t.kind} ${t.text}`);

function diagsOf(src: string): Diag[] {
  try {
    lex("t.synd", src);
  } catch (error) {
    if (error instanceof DiagError) return error.diags;
    throw error;
  }
  return [];
}
const codes = (src: string): string[] => diagsOf(src).map((d) => d.code);
const places = (src: string): string[] => diagsOf(src).map((d) => `${d.code} ${d.span.line}:${d.span.col}`);

function parts(src: string) {
  const [first] = tokens(src);
  return first?.parts?.map((p) => (p.kind === "text" ? { kind: p.kind, text: p.text } : { kind: p.kind, tokens: words(p.tokens) }));
}

describe("lines and indentation", () => {
  test("Tab gives indent/dedent", () => {
    expect(kinds("if a\n\tb\nc")).toBe("kw id nl indent id nl dedent id nl eof");
  });

  test("dedent at the end of the file comes after nl and before eof", () => {
    expect(kinds("if a\n\tif b\n\t\tc\n")).toBe("kw id nl indent kw id nl indent id nl dedent dedent eof");
  });

  test("two Tabs at once are E1001", () => {
    expect(places("if a\n\t\tb")).toEqual(["E1001 2:1"]);
  });

  test("a leading space is E1001", () => {
    expect(places(" a")).toEqual(["E1001 1:1"]);
    expect(places("if a\n\t b")).toEqual(["E1001 2:2"]);
  });

  test("CRLF, BOM, no final \\n", () => {
    expect(words(tokens("\uFEFFa 1\r\nb 2"))).toEqual(words(tokens("a 1\nb 2\n")));
    expect(tokens("\uFEFFa")[0]?.span.col).toBe(1);
  });

  test("a lone \\r is E1001, in a comment too", () => {
    expect(codes("a\rb")).toEqual(["E1001"]);
    expect(codes("# x\ra 1")).toEqual(["E1001"]);
    expect(codes("a 1\r")).toEqual(["E1001"]);
    expect(codes('a "x\ry"')).toEqual(["E1001"]);
  });

  test("empty, Tab-trailing and comment-only lines do not change the level", () => {
    expect(kinds("if a\n\tb\n\t\t\n# x\n\tc")).toBe("kw id nl indent id nl id nl dedent eof");
    expect(kinds("a\n  // x\n\t\t\t# y\n")).toBe("id nl eof");
  });

  test("the places of indent, dedent, nl and eof", () => {
    const service = tokens("if a\n\tif b\n\t\tc # x\n\td")
      .filter((t) => ["indent", "dedent", "nl", "eof"].includes(t.kind))
      .map((t) => `${t.kind} ${t.span.line}:${t.span.col}+${t.span.len}`);
    expect(service).toEqual([
      "nl 1:5+0",
      "indent 2:1+1",
      "nl 2:6+0",
      "indent 3:1+2",
      "nl 3:4+0",
      "dedent 4:2+0",
      "nl 4:3+0",
      "dedent 4:3+0",
      "eof 4:3+0",
    ]);
  });

  test("a line with broken indentation does not change the level", () => {
    expect(places("if a\n\t\t\tb\n\t\t\tc")).toEqual(["E1001 2:1", "E1001 3:1"]);
    expect(places("if a\n\tb\n c\n\t\td")).toEqual(["E1001 3:1"]);
  });

  test("spaceBefore", () => {
    expect(tokens("port(int) 8080")[1]?.spaceBefore).toBe(false);
    expect(tokens("print (a)")[1]?.spaceBefore).toBe(true);
    const call = tokens("f -10");
    expect([call[1]?.text, call[1]?.spaceBefore, call[2]?.spaceBefore]).toEqual(["-", true, false]);
    expect(tokens("a\n\tb").filter((t) => t.kind === "id").map((t) => t.spaceBefore)).toEqual([true, true]);
  });
});

describe("words, numbers, operators", () => {
  test("keywords and reserved words are kw, contextual ones are id", () => {
    expect(kinds("main unit struct on_fail raw some ok")).toBe("kw kw kw kw kw id id nl eof");
  });

  test("the longest operator", () => {
    expect(tokens(".. -> == != <= >= += -= *= /= - ! % ").filter((t) => t.kind === "op").map((t) => t.text)).toEqual(
      ["..", "->", "==", "!=", "<=", ">=", "+=", "-=", "*=", "/=", "-", "!", "%"],
    );
  });

  test("a range", () => {
    expect(words(tokens("0..10")).slice(0, 3)).toEqual(["int 0", "op ..", "int 10"]);
    expect(words(tokens("a..b")).slice(0, 3)).toEqual(["id a", "op ..", "id b"]);
  });

  test("floats", () => {
    expect(tokens("1.5 1_000.000_1").slice(0, 2).map((t) => [t.kind, t.float])).toEqual([
      ["float", 1.5],
      ["float", 1000.0001],
    ]);
    expect(words(tokens("x .5")).slice(1, 3)).toEqual(["op .", "int 5"]);
    expect(words(tokens("5.")).slice(0, 2)).toEqual(["int 5", "op ."]);
  });

  test("after the dot of a path a number is an index, and a reserved word is a name", () => {
    expect(words(tokens("t.0.1")).slice(0, 5)).toEqual(["id t", "op .", "int 0", "op .", "int 1"]);
    const names = tokens("x.next.raw.if").filter((t) => t.kind !== "op").slice(0, 4);
    expect(words(names)).toEqual(["id x", "id next", "id raw", "id if"]);
    const [part] = tokens('"{t.0.1 x.next}"')[0]?.parts ?? [];
    expect(part?.kind === "expr" && words(part.tokens)).toEqual(
      ["id t", "op .", "int 0", "op .", "int 1", "id x", "op .", "id next"],
    );
    // A dot with a space before the word is not a path.
    expect(tokens("x. next")[2]?.kind).toBe("kw");
  });

  test("bases and separators", () => {
    expect(tokens("0x1_F 0b1_01 1_000 007").slice(0, 4).map((t) => t.value)).toEqual([31n, 5n, 1000n, 7n]);
    for (const bad of ["1_", "1__0", "0x", "0b2", "0x_1", "12abc"]) expect([bad, codes(bad)]).toEqual([bad, ["E1001"]]);
  });

  test("units", () => {
    const measured = tokens("200_ms 64_mb 1_000_us 0x10_kb 5_s 1_ns 2_gb 5_min 24_h 7_d").slice(0, 10);
    expect(measured.map((t) => [t.kind, t.value, t.unit])).toEqual([
      ["int", 200n, "ms"],
      ["int", 64n, "mb"],
      ["int", 1000n, "us"],
      ["int", 16n, "kb"],
      ["int", 5n, "s"],
      ["int", 1n, "ns"],
      ["int", 2n, "gb"],
      ["int", 5n, "min"],
      ["int", 24n, "h"],
      ["int", 7n, "d"],
    ]);
    expect(measured[0]?.text).toBe("200_ms");
    for (const bad of ["5_mins", "10px", "1.5_ms", "5_MS"]) expect([bad, codes(bad)]).toEqual([bad, ["E1001"]]);
  });

  test("scientific notation", () => {
    const numbers: [string, number][] = [["1e5", 1e5], ["1E5", 1e5], ["1e-3", 0.001], ["1e+5", 1e5], ["1_000e1_0", 1e13], ["1.5e-3", 0.0015]];
    for (const [number, value] of numbers) {
      const [literal] = tokens(number);
      expect([number, literal?.kind, literal?.float, literal?.span.len]).toEqual([number, "float", value, number.length]);
    }
    expect(tokens("0x1e5")[0]?.value).toBe(0x1e5n);
    for (const bad of ["1e", "1e5x", "1_e5", "1e5_", "0b1e5"]) expect([bad, codes(bad)]).toEqual([bad, ["E1001"]]);
    expect(codes("1e999")).toEqual(["E2101"]);
  });

  test("the u64 boundary: the checker decides whether a number fits its type", () => {
    const [literal] = tokens("18446744073709551615");
    expect([literal?.kind, literal?.value]).toEqual(["int", 18446744073709551615n]);
    expect(tokens("0xFFFF_FFFF_FFFF_FFFF")[0]?.value).toBe(18446744073709551615n);
    expect(codes("18446744073709551616")).toEqual(["E2101"]);
    expect(codes("0x1_0000_0000_0000_0000")).toEqual(["E2101"]);
  });

  test("a lone _ is a name", () => {
    expect(kinds("_ _a")).toBe("id id nl eof");
  });

  test("the column is in scalar values, the name in NFC", () => {
    expect(tokens('"😀" x')[1]?.span).toEqual({ file: "t.synd", line: 1, col: 5, len: 1 });
    const [name] = tokens("e\u0301 1");
    expect([name?.text, name?.span.len]).toEqual(["\u00E9", 2]);
    expect(kinds("значение 1")).toBe("id int nl eof");
  });
});

describe("directives", () => {
  test("a directive after a comment", () => {
    expect(tokens("// expect E2001\n!script\na 1")[0]?.kind).toBe("directive");
    expect(codes("!foo")).toEqual(["E1101"]);
    expect(words(tokens("!typed\n!no_autoconst\n!unsafe")).filter((w) => w.startsWith("directive"))).toEqual([
      "directive !typed",
      "directive !no_autoconst",
      "directive !unsafe",
    ]);
  });

  test("a repeated one is E1101", () => {
    expect(places("!script\n!script")).toEqual(["E1101 2:1"]);
  });

  test("after code and with a space it is an operator", () => {
    expect(kinds("a\n!script")).toBe("id nl op id nl eof");
    expect(kinds("! script")).toBe("op id nl eof");
  });

  test("!has is one operator", () => {
    expect(words(tokens("a !has b"))[1]).toBe("op !has");
    expect(words(tokens("!has"))[0]).toBe("op !has");
    expect(words(tokens("a !hash")).slice(1, 3)).toEqual(["op !", "id hash"]);
    expect(words(tokens("a !in b"))[1]).toBe("op !in");
    expect(words(tokens("a !inner")).slice(1, 3)).toEqual(["op !", "id inner"]);
  });
});

describe("inspects", () => {
  const inspects = (src: string) => lexFile("t.synd", src).inspects.map((i) => [i.name, i.span.line, i.span.col, i.span.len]);

  test("//? check stands on its own line and gives no tokens", () => {
    expect(inspects("a 1\n//? check gold\nif a\n\t//? check a  \r\n\tpass")).toEqual([
      ["gold", 2, 1, 14],
      ["a", 4, 2, 11],
    ]);
    expect(kinds("//? check gold")).toBe("eof");
  });

  test("other comments are not a question to the inspector", () => {
    expect(inspects("// check a\n//? look a\n//? check\n//? check a b\na //? check a")).toEqual([]);
  });
});

describe("strings", () => {
  test("multi-line: line breaks and indentation are kept, CRLF is read as LF", () => {
    const src = 'x """\r\n  a\r\n\tb {n + 1}\r\n"""\r\ny 1';
    expect(tokens(src)[1]?.parts?.map((p) => (p.kind === "text" ? p.text : words(p.tokens)))).toEqual([
      "\n  a\n\tb ",
      ["id n", "op +", "int 1"],
      "\n",
    ]);
    // The lines inside open no blocks, and the lines after keep their numbers.
    expect(kinds(src)).toBe("id str nl id int nl eof");
    expect(tokens(src)[1]?.span).toMatchObject({ line: 1, col: 3, len: 3 });
    expect(tokens(src)[3]?.span).toMatchObject({ line: 5, col: 1 });
    expect(parts('""" "a" {{}} \\n"""')).toEqual([{ kind: "text", text: ' "a" {} \n' }]);
  });

  test("multi-line: errors", () => {
    expect(places('x """\nabc')).toEqual(["E1001 1:3"]);
    expect(places('"{f """a"""}"')).toEqual(["E1101 1:5"]);
    expect(places('x """\n{a\n}"""')).toEqual(["E1101 2:1"]);
  });

  test("raw: without escapes and interpolation", () => {
    expect(parts('raw "\\d{2}"')).toEqual([{ kind: "text", text: "\\d{2}" }]);
    expect(tokens('raw"a\\"')[0]).toMatchObject({ kind: "str", isRaw: true, text: 'raw"a\\"' });
    expect(parts('raw """\n{a}\n"""')).toEqual([{ kind: "text", text: "\n{a}\n" }]);
    expect(places('x raw "a')).toEqual(["E1001 1:7"]);
    expect(kinds("raw x")).toBe("kw id nl eof");
  });

  test("escapes and interpolation", () => {
    expect(parts('"a{x + 1}b{{c}}\\u{1F600}"')).toEqual([
      { kind: "text", text: "a" },
      { kind: "expr", tokens: ["id x", "op +", "int 1"] },
      { kind: "text", text: "b{c}😀" },
    ]);
    expect(parts('"\\\\ \\" \\n\\r\\t"')).toEqual([{ kind: "text", text: '\\ " \n\r\t' }]);
    expect(parts('""')).toEqual([]);
    expect(codes('"\\q"')).toEqual(["E1001"]);
    for (const bad of ['"\\u{}"', '"\\u{D800}"', '"\\u{110000}"', '"\\u41"']) expect(codes(bad)).toEqual(["E1001"]);
  });

  test("tokens inside {…} point into the source file", () => {
    const part = tokens('a\nprint "v={ x}"')[3]?.parts?.[1];
    expect(part?.kind === "expr" && part.tokens[0]).toMatchObject({ span: { line: 2, col: 12 }, spaceBefore: true });
  });

  test("the column after an astral character inside {…}", () => {
    const part = tokens('"{f "😀" x}"')[0]?.parts?.[0];
    expect(part?.kind === "expr" && part.tokens[2]?.span.col).toBe(9);
  });

  test("a nested string in an interpolation", () => {
    expect(parts('"{f "x}}"}"')).toEqual([{ kind: "expr", tokens: ["id f", 'str "x}}"'] }]);
    const [outer] = tokens('"{f "x}}"}"');
    const expr = outer?.parts?.[0];
    expect(expr?.kind === "expr" && expr.tokens[1]?.parts).toMatchObject([{ kind: "text", text: "x}" }]);
  });

  test("brace errors", () => {
    expect(places('"a}"')).toEqual(["E1001 1:3"]);
    expect(places('"a{}"')).toEqual(["E1101 1:3"]);
    expect(places('"a{x')).toEqual(["E1101 1:3"]);
    expect(places('"a{x"\nb')).toEqual(["E1101 1:3"]);
    expect(places('"{x # y}"')).toEqual(["E1001 1:5"]);
    expect(places('"{x // y}"')).toEqual(["E1001 1:5"]);
    expect(places('"{(x}"')).toEqual(["E1101 1:3"]);
    expect(places('"{{x}"')).toEqual(["E1001 1:5"]);
  });
});

describe("new signs and recovery", () => {
  test("the signs of lists, paths and lambdas are ordinary operators", () => {
    expect(tokens("[ ] , . : | =>").filter((t) => t.kind === "op").map((t) => t.text)).toEqual(
      ["[", "]", ",", ".", ":", "|", "=>"],
    );
  });

  test("outside the language", () => {
    expect(codes("a 'x'")).toEqual(["E1001"]);
    expect(codes('a "x')).toEqual(["E1001"]);
    expect(codes("a { b")).toEqual(["E1001"]);
  });

  test("unpaired parentheses", () => {
    expect(places("x (1")).toEqual(["E1101 1:3"]);
    expect(places("x [1\ny")).toEqual(["E1101 1:3"]);
    expect(places("x (1]")).toEqual(["E1101 1:5"]);
    expect(places("x [1)")).toEqual(["E1101 1:5"]);
    expect(diagsOf("x (1]")[0]?.message).toContain("`)`");
  });

  test("`:` at the end of a block header is E1101 with advice to remove it", () => {
    const useless = (src: string) => diagsOf(src).map((d) => [d.code, d.span.col, d.message.includes("is not needed")]);
    for (const head of ["if x > 3", "elif x", "else", "while x", "for i in 0..3", "loop", "main", "fn f a(int) -> int"]) {
      const col = head.length + 1;
      expect([head, useless(`${head}:\n\tpass`)]).toEqual([head, [["E1101", col, true]]]);
      expect([head, useless(`${head}: # x`)]).toEqual([head, [["E1101", col, true]]]);
      expect([head, useless(`${head}: pass`)]).toEqual([head, [["E1101", col, true]]]);
    }
    expect(useless("if (a and\n\tb):")).toEqual([["E1101", 4, true]]);
    // Markers and tags, and lines that open no block.
    for (const src of ["for item:mut in items", "if (a: b)", 'if "{a: b}"', "x: 5", "x(int):"]) {
      expect([src, codes(src)]).toEqual([src, []]);
    }
  });

  test("a line break inside parentheses", () => {
    expect(words(tokens("x (1 +\n\t\t2)\ny")).map((w) => w.trim())).toEqual(
      ["id x", "op (", "int 1", "op +", "int 2", "op )", "nl", "id y", "nl", "eof"],
    );
    expect(places("x (1\ny 2")).toEqual(["E1101 1:3"]);
    expect(places("x (1 +\n 2)")).toEqual(["E1001 2:1"]);
    expect(kinds("x )")).toBe("id op nl eof");
    expect(kinds("x [\n\t1,\n]")).toBe("id op int op op nl eof");
  });

  test("skipping without a cascade", () => {
    expect(codes("x ' \"\"\"\n  a {\n\"\"\"\ny 1")).toEqual(["E1001"]);
    expect(places('x ; raw "a\\"\ny ;')).toEqual(["E1001 1:3", "E1001 2:3"]);
    expect(places('x ; """\n  a {\n"""\ny ;')).toEqual(["E1001 1:3", "E1001 4:3"]);
  });

  test("an error inside parentheses does not upset their count", () => {
    expect(codes("x (a ' b)\nif y\n\tz")).toEqual(["E1001"]);
    expect(codes('x ("{\'}" 1)\n\t\ty')).toEqual(["E1001", "E1001"]);
    expect(codes("x (' (\n\t\t1))\ny")).toEqual(["E1001"]);
  });

  test("an error inside {…} skips the whole outer line", () => {
    expect(places('print ("{; "a"}")\nif y\n\t\t\tz')).toEqual(["E1001 1:10", "E1001 3:1"]);
    expect(places('x "{; "a"}"""\ny ;\nz ;')).toEqual(["E1001 1:5", "E1001 2:3", "E1001 3:3"]);
    expect(places('print ("{; raw "a\\"}")\nif y\n\t\t\tz')).toEqual(["E1001 1:10", "E1001 3:1"]);
  });

  test("one error per line", () => {
    expect(places("a 'x' 'y'\nb ;")).toEqual(["E1001 1:3", "E1001 2:3"]);
    expect(places(" a ;")).toEqual(["E1001 1:1"]);
  });

  test("diagnostics are sorted by position and printed in the format of the compiler", () => {
    expect(places("x (\n;")).toEqual(["E1101 1:3", "E1001 2:1"]);
    const [diag] = diagsOf(";");
    expect(diag && renderDiag(diag)).toMatch(/^t\.synd:1:1: error\[E1001\]: [a-z]/);
  });
});
