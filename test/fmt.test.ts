import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiagError } from "../compiler/src/diag.ts";
import { formatSource } from "../compiler/src/fmt/format.ts";
import { parseSource, treeText } from "../compiler/src/fmt/tree-text.ts";
import { removeFolder } from "./remove.ts";
import { fragments, hasSpec, programs } from "./spec-examples.ts";
import { command } from "./synd.ts";

const caseTimeoutMs = 60_000;
const root = join(import.meta.dir, "..");
const fmt = (source: string): string => formatSource("t.synd", source);

function expectStable(source: string): void {
  const result = fmt(source);
  expect(fmt(result)).toBe(result);
  expect(treeText(parseSource("t.synd", result))).toBe(treeText(parseSource("t.synd", source)));
}

describe("rules", () => {
  test.each([
    ["spaces between atoms and operators", "main\n\tx   1  +   2\n", "main\n\tx 1 + 2\n"],
    ["inside parentheses and at a comma", "main\n\tx [ 1 ,2,  3 ]\n\tprint ( x.0 )\n", "main\n\tx [1, 2, 3]\n\tprint (x.0)\n"],
    ["around arrows", "fn f a(int)->int\n\tret a\nmain\n\tg (fn a(int)=>a)\n\tmatch x\n\t\t_  ->pass\n", "fn f a(int) -> int\n\tret a\n\nmain\n\tg (fn a(int) => a)\n\tmatch x\n\t\t_ -> pass\n"],
    ["meaningful spaces stay", "main\n\ta -10\n\tb a - 10\n\tprint (a)\n", "main\n\ta -10\n\tb a - 10\n\tprint (a)\n"],
    ["trailing spaces and the end of the file", "main  \n\tpass\t\n\n\n", "main\n\tpass\n"],
    ["several empty lines, at the start of a file and of a block", "\n\nmain\n\n\tx 1\n\n\n\n\ty 2\n", "main\n\tx 1\n\n\ty 2\n"],
    ["CRLF and BOM", "\uFEFFmain\r\n\tpass\r\n", "main\n\tpass\n"],
    ["an empty line between declarations with a body", "use std/io\nuse std/os\nfn a\n\tpass\nfn b\n\tpass\n", "use std/io\nuse std/os\n\nfn a\n\tpass\n\nfn b\n\tpass\n"],
    ["a directive is not spread apart", "!script\nfn a\n\tpass\nprint 1\n", "!script\nfn a\n\tpass\n\nprint 1\n"],
    ["`if` and `else` are not spread apart", "!script\nif true\n\tpass\nelse\n\tpass\n", "!script\nif true\n\tpass\nelse\n\tpass\n"],
    ["indentation inside parentheses", "main\n\tx [\n1,\n\t\t\t\t2\n\t\t\t]\n", "main\n\tx [\n\t\t1,\n\t\t2\n\t]\n"],
    ["parentheses opened on one line give one level", "main\n\tx ([\n1\n])\n", "main\n\tx ([\n\t\t1\n\t])\n"],
    ["an arrow of a branch goes away above a block", "main\n\tmatch x\n\t\t1, 2 -> // why\n\n\t\t\t# b\n\t\t\tpass\n\t\t_ -> pass\n", "main\n\tmatch x\n\t\t1, 2 // why\n\t\t\t# b\n\t\t\tpass\n\t\t_ -> pass\n"],
    ["a pipeline stays on its own lines", "main\n\tx items\n\t\t|   take 2\n", "main\n\tx items\n\t\t| take 2\n"],
  ])("%s", (_, source, expected) => {
    expect(fmt(source)).toBe(expected);
    expectStable(source);
  });

  test("literals do not change", () => {
    const source = 'main\n\ta 1_000_000\n\tb 0xFF_ff\n\tc raw   "a  \\n"\n\td "x  {a  +  1}  , )"\n\te """\n  ( a ,b )   \n\n\n# not a comment\n"""\n';
    expect(fmt(source)).toBe(source);
  });

  test("CRLF in a multi-line string is read the same way", () => {
    expectStable('main\r\n\ta """\r\nx\r\ny"""\r\n');
  });
});

describe("markers", () => {
  test.each([
    ["declarations", "main\n\tx:strict:var 1\n\ty(int)<0..9>:clamp:const 2\n", "main\n\tx:var:strict 1\n\ty(int)<0..9>:const:clamp 2\n"],
    ["temporary variables", "main\n\tif true\n\t\t:x:strict:var 1\n\t\t:y(int)<0..9>:clamp:const 2\n", "main\n\tif true\n\t\t:x:var:strict 1\n\t\t:y(int)<0..9>:const:clamp 2\n"],
    ["functions", "fn:safe:pub a\n\tpass\n", "fn:pub:safe a\n\tpass\n"],
    ["structs and fields", "struct:debug:pub S\n\thp(int):secret:private\n", "struct:pub:debug S\n\thp(int):private:secret\n"],
  ])("%s are sorted", (_, source, expected) => {
    expect(fmt(source)).toBe(expected);
    expectStable(source);
  });

  test("an unknown order is left alone", () => {
    const source = "main\n\tx:var:comptime 1\n\ty to_int:safe:from s\n";
    expect(fmt(source)).toBe(source);
  });
});

describe("comments", () => {
  test("spaces around the comment sign", () => {
    const source = "#one\n//two\n///three\n##four\n//!five\nmain    #six   \n\t//? check x\n\tx 1//seven\n";
    const expected = "# one\n// two\n///three\n##four\n//!five\nmain # six\n\t//? check x\n\tx 1 // seven\n";
    expect(fmt(source)).toBe(expected);
    expectStable(source);
  });

  test("stay in their places", () => {
    const source = "main\n\tx [ // a\n\t\t# b\n\t\t1\n\t] # c\n\t\t\t# d\n# e\n";
    expect(fmt(source)).toBe(source);
  });

  test("indentation with spaces is replaced by the indentation of the next line of code", () => {
    expect(fmt("main\n    # a\n\tpass\n")).toBe("main\n\t# a\n\tpass\n");
  });

  test("a comment above a declaration stays with it", () => {
    expect(fmt("fn a\n\tpass\n\t# tail of a\n# about b\nfn b\n\tpass\n")).toBe("fn a\n\tpass\n\t# tail of a\n\n# about b\nfn b\n\tpass\n");
  });
});

test("a parse error is not repaired", () => {
  expect(() => fmt("main\n    pass\n")).toThrow(DiagError);
});

describe("no example changes its tree", () => {
  const files = [...new Bun.Glob("{conformance,std}/**/*.synd").scanSync(root)];

  // Mistakes that are found while a file is read leave it without a tree: that is what some of `conformance/fail` are for.
  const isUnread = (file: string): boolean => {
    if (!/conformance[\\/]fail[\\/]/.test(file)) return false;
    try {
      parseSource(file, readFileSync(join(root, file), "utf8"));
      return false;
    } catch (error) {
      if (error instanceof DiagError) return true;
      throw error;
    }
  };

  test.each(files.filter((file) => !isUnread(file)))("%s", (file) => {
    expectStable(readFileSync(join(root, file), "utf8"));
  });

  test.skipIf(!hasSpec)("the examples of the specification", () => {
    let checked = 0;
    for (const { source } of [...programs(), ...fragments()]) {
      const whole = /^(main|!script)/m.test(source) ? source : `!script\n${source}`;
      try {
        parseSource("spec.synd", whole);
      } catch (error) {
        // Grammar, .synx and continuations of a block are not programs.
        if (error instanceof DiagError) continue;
        throw error;
      }
      expectStable(whole);
      checked++;
    }
    expect(checked).toBeGreaterThan(130);
  });
});

describe("synd fmt", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "synd-fmt-"));
  });
  afterAll(() => removeFolder(dir));

  const put = (name: string, text: string): void => writeFileSync(join(dir, name), text);
  const read = (name: string): string => readFileSync(join(dir, name), "utf8");
  const synd = (...args: string[]): { exit: number | null; stdout: string; stderr: string } => {
    const run = Bun.spawnSync([...command, "fmt", ...args], { cwd: dir });
    return { exit: run.exitCode, stdout: run.stdout.toString("utf8"), stderr: run.stderr.toString("utf8") };
  };

  test(
    "--check writes nothing, then fmt rewrites only what changed",
    () => {
      mkdirSync(join(dir, "out"));
      put("out/skip.synd", "main  \n\tpass\n");
      put("bad.synd", "main  \n\tpass\n");
      put("good.synd", "main\n\tpass\n");
      put("broken.synd", "main\n    pass\n");
      const checked = synd("--check");
      expect({ exit: checked.exit, stdout: checked.stdout }).toEqual({ exit: 1, stdout: "bad.synd\n" });
      expect(checked.stderr).toStartWith("broken.synd:2:1: error[E1001]");
      expect(read("bad.synd")).toBe("main  \n\tpass\n");
      const written = synd("bad.synd", "good.synd");
      expect(written).toEqual({ exit: 0, stdout: "bad.synd\n", stderr: "" });
      expect(read("bad.synd")).toBe("main\n\tpass\n");
      expect(read("out/skip.synd")).toBe("main  \n\tpass\n");
      expect(synd("--check", "bad.synd", "good.synd")).toEqual({ exit: 0, stdout: "", stderr: "" });
    },
    caseTimeoutMs,
  );

  test(
    "a branch with an arrow above its block runs the same before and after",
    () => {
      const branch = (arrow: string): string => `main\n\tmatch (some 4)\n\t\tsome x if x > 3${arrow}\n\t\t\ty x * 2\n\t\t\tprint y\n\t\tsome _${arrow}\n\t\t\tprint 1\n\t\tnone -> pass\n`;
      put("arrow.synd", branch(" ->"));
      const run = (): string => Bun.spawnSync([...command, "run", "arrow.synd"], { cwd: dir }).stdout.toString("utf8");
      expect(run()).toBe("8\n");
      expect(synd("arrow.synd").stdout).toBe("arrow.synd\n");
      expect(read("arrow.synd")).toBe(branch(""));
      expect(run()).toBe("8\n");
    },
    caseTimeoutMs,
  );

  test(
    ".synx is formatted, and with comments it is left as it is",
    () => {
      put("a.synx", "b 2\na 1\n");
      put("c.synx", "# why\nb 2\na 1\n");
      const run = synd("a.synx", "c.synx");
      expect({ exit: run.exit, stdout: run.stdout }).toEqual({ exit: 0, stdout: "a.synx\n" });
      expect(run.stderr).toContain("c.synx is left as it is");
      expect(read("a.synx")).toBe("a 1\nb 2\n");
      expect(read("c.synx")).toBe("# why\nb 2\na 1\n");
    },
    caseTimeoutMs,
  );
});
