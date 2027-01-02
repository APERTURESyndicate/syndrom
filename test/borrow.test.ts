import { describe, expect, test } from "bun:test";
import { checkSource, found, script } from "./check-source.ts";

const user = ["struct User", "\tname(str)", "\ttags(list<str>) []"];

describe("a reference holds the value until its last use", () => {
  test("a change while the reference is needed", () => {
    expect(script("xs [1, 2]", "view xs:ref", "xs add 3", "print view")).toEqual(["E3002:4"]);
    expect(script("xs [1, 2]", "view xs:ref", "print view", "xs add 3", "print xs")).toEqual([]);
  });

  test("a read while a mutable reference lives", () => {
    expect(script("xs [1, 2]", "edit xs:mut", "print xs", "edit add 3")).toEqual(["E3002:4"]);
    expect(script("xs [1, 2]", "edit xs:mut", "edit add 3", "print xs")).toEqual([]);
  });

  test("two mutable references", () => {
    expect(script("xs [1]", "a xs:mut", "b xs:mut", "a add 1", "b add 2")).toEqual(["E3002:4"]);
    expect(script("fn both a(list<int>):mut b(list<int>):mut", "\ta add 1", "\tb add 1", "xs [1]", "both xs:mut xs:mut")).toEqual([
      "E3002:6",
    ]);
  });

  test("moving and replacing a value under a reference", () => {
    expect(script("xs [1]", "view xs:ref", "ys xs", "print view", "print ys")).toEqual(["E3002:4"]);
    expect(script("xs [1]", "view xs:ref", "xs = [2]", "print view", "print xs")).toEqual(["E3002:4"]);
  });

  test("a reference out of an option", () => {
    const names = ['names ["a", "b"]', "first names get 0"];
    expect(script(...names, 'names add "c"', 'print (first or "-")')).toEqual(["E3002:4"]);
    expect(script(...names, 'print (first or "-")', 'names add "c"')).toEqual([]);
  });

  test("in the previous iteration of the loop", () => {
    const lines = ["xs [1]", "last xs:ref", "for i in 0..3", "\tprint last", "\txs add i"];
    expect(script(...lines)).toEqual(["E3002:6"]);
  });

  test("branches", () => {
    const lines = ["xs [1]", "view xs:ref", "if 1 > 2", "\txs add 1", "else", "\tprint view"];
    expect(script(...lines)).toEqual([]);
    expect(script(...lines, "print view")).toEqual(["E3002:5"]);
  });
});

describe("parts of a value", () => {
  test("different fields do not get in each other's way", () => {
    const lines = [...user, 'u User "Ann"', "tags u.tags:mut", "print (u.name)", 'tags add "x"'];
    expect(script(...lines)).toEqual([]);
    expect(script(...user, 'u User "Ann"', "tags u.tags:mut", "print (u.tags)", 'tags add "x"')).toEqual(["E3002:7"]);
  });

  test("a part under a reference does not let the whole be moved", () => {
    const lines = [...user, 'u User "Ann"', "name u.name:ref", "v u", "print name", "print (v.name)"];
    expect(script(...lines)).toEqual(["E3002:7"]);
  });
});

describe("loops and matching", () => {
  test("a list cannot be changed while a loop goes over it", () => {
    expect(script("xs [1, 2]", "for x in xs", "\txs add x")).toEqual(["E3002:4"]);
    expect(script("xs [1, 2]", "for i in 0..1", "\txs add i")).toEqual([]);
    expect(script("xs [1, 2]", "for x in xs:mut", "\tx += 1", "print xs")).toEqual([]);
  });

  test("a name from `match` looks at what was matched", () => {
    const lines = ["enum Shape", "\tNamed name(str)", "\tEmpty", 's Shape.Named "a"', "match s"];
    expect(script(...lines, "\tShape.Named name", "\t\ts = Shape.Empty", "\t\tprint name", "\tShape.Empty -> pass")).toEqual([
      "E3002:8",
    ]);
    expect(script(...lines, "\tShape.Named name", "\t\tprint name", "\t\ts = Shape.Empty", "\tShape.Empty -> pass")).toEqual([]);
  });
});

describe("a reference does not outlive the value", () => {
  test("a value from an inner block", () => {
    const lines = ["outer [1]", "view outer:ref", "if 1 < 2", "\tinner [2]", "\tview = inner:ref", "print view"];
    expect(script(...lines)).toEqual(["E3002:6"]);
  });

  test("a temporary value", () => {
    // The value a new variable looks at is kept next to it; an older variable would outlive it.
    expect(script("fn make -> list<int>", "\tret [1]", "view (make):ref", "print view")).toEqual([]);
    expect(script("rows [[1], [2]]", "row rows get 5 or [0]", "print row")).toEqual([]);
    expect(script("fn make -> list<int>", "\tret [1]", "xs [2]", "view xs:ref", "view = (make):ref", "print view")).toEqual(["E3002:6"]);
  });

  test("the result looks at its own", () => {
    expect(found("fn f n(int):ref -> int:ref<n>", "\tx 5", "\tret x:ref", "main", "\tpass")).toEqual(["E3002:3"]);
  });

  test("the source of the result is declared", () => {
    const pick = (ret: string) => ["fn pick a(str):ref b(str):ref -> " + ret, "\tif (len a) > (len b)", "\t\tret a", "\tret b", "main", "\tpass"];
    expect(found(...pick("str:ref<a>"))).toEqual(["E3002:1"]);
    expect(found(...pick("str:ref<a, b>"))).toEqual([]);
  });

  test("a call holds the declared source and does not hold the other one", () => {
    const first = ["fn first a(str):ref b(str):ref -> str:ref<a>", "\tprint b", "\tret a", 'x "a"', 'y "b"', "r first x y"];
    expect(script(...first, 'y add "!"', "print r")).toEqual([]);
    expect(script(...first, 'x add "!"', "print r")).toEqual(["E3002:8"]);
  });

  test("a list of references holds what it looks at", () => {
    const lines = ['a "x"', "refs(list<ref str>) []", "refs add a:ref"];
    expect(script(...lines, 'a add "!"', "print (refs len)")).toEqual(["E3002:5"]);
    expect(script(...lines, "print (refs len)", 'a add "!"')).toEqual([]);
  });
});

describe("lambdas", () => {
  test("what is captured by reference is busy while the lambda is needed", () => {
    const lines = ["total 0", "grow fn capture [total:mut] x(int)", "\ttotal += x"];
    expect(script(...lines, "print total", "grow 1")).toEqual(["E3002:5"]);
    expect(script(...lines, "grow 1", "print total")).toEqual([]);
  });

  test("a lambda inside a call lets go of what it captured right away", () => {
    expect(script("base 2", "ys ([1, 2] map (fn x(int) => x * base))", "base += 1", "print ys")).toEqual([]);
  });
});

test("the message names both lines", () => {
  const { diags } = checkSource("!script\nxs [1, 2]\nview xs:ref\nxs add 3\nprint view\n");
  expect(diags[0]?.message).toBe("`xs` cannot be changed: a reference `view` from line 3 still looks at it and is needed on line 5");
});

describe("ownership through references in the library and in parameters", () => {
  test("a reference out of a map holds the map", () => {
    const lines = ["ages:map", '\t"Ann" -> "30"', 'anya ages get "Ann"'];
    expect(script(...lines, 'ages set "Max" "5"', 'print (anya or "-")')).toEqual(["E3002:5"]);
    expect(script(...lines, 'print (anya or "-")', 'ages set "Max" "5"')).toEqual([]);
  });

  test("a struct with a reference lives no longer than its source", () => {
    const view = ["struct View<T>", "\ttext(T)", 'name "Ann"', "v(View<ref str>) View name:ref"];
    expect(script(...view, 'name add "!"', "print (v.text)")).toEqual(["E3002:6"]);
    expect(script(...view, "print (v.text)", 'name add "!"')).toEqual([]);
  });

  test("a reference to your own does not leave through a parameter", () => {
    const fn = ["fn put xs(list<ref str>):mut", '\tlocal "x"', "\txs add local:ref", "main", "\tpass"];
    expect(found(...fn)).toEqual(["E3002:3"]);
  });

  test("the receiver of a method is busy until the call ends, but reading it in an argument is not", () => {
    expect(script("xs [1, 2]", "xs add (xs len)", "xs add (xs get 0 or 5)", "print xs")).toEqual([]);
  });

  test("swapping parts and taking a reference from a reference again", () => {
    const fn = ["fn grow xs(list<int>):mut", "\tinner xs:mut", "\tinner add 1", "\txs add 2", "xs [0]", "grow xs:mut", "print xs"];
    expect(script(...fn)).toEqual([]);
    const both = ["fn grow xs(list<int>):mut", "\tinner xs:mut", "\txs add 2", "\tinner add 1", "xs [0]", "grow xs:mut", "print xs"];
    expect(script(...both)).toEqual(["E3002:4"]);
  });
});
