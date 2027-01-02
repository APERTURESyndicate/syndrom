import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sortDiags } from "../compiler/src/diag.ts";
import { lexFile } from "../compiler/src/lex/lexer.ts";
import { lintFile } from "../compiler/src/lint/rules.ts";
import { parseProgram } from "../compiler/src/parse/parser.ts";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

const caseTimeoutMs = 60_000;

// `code:line` of everything that the rules say about the text.
function lint(...lines: string[]): string[] {
  const source = `${lines.join("\n")}\n`;
  const { tokens } = lexFile("t.synd", source);
  return sortDiags(lintFile({ source, tokens, ast: parseProgram("t.synd", tokens) })).map(({ code, span }) => `${code}:${span.line}`);
}

describe("lint rules", () => {
  test("W8001: what nobody names", () => {
    expect(lint("fn a", "\tpass", "fn b", "\tb", "main", "\ta")).toEqual(["W8001:3"]);
    expect(lint("fn:pub a", "\tpass", "fn _b", "\tpass", "fn:export c", "\tpass")).toEqual([]);
    expect(lint("struct P", "\tx(int)", "LIMIT:const 5", "main", "\tprint 1")).toEqual(["W8001:1", "W8001:3"]);
    expect(lint("fn a -> int", "\tret 1", "main", '\tprint "{a} pcs"')).toEqual([]);
    expect(lint("fn a -> int", "\tret 1", "main", "\txs(list<int>)", "\t\t- a", "\tprint xs")).toEqual([]);
  });

  test("W8002: upper and lower case letters", () => {
    expect(lint("struct:pub point", "\tX(int)", "fn:pub Sum A(int) -> int", "\tret A")).toEqual(["W8002:1", "W8002:2", "W8002:3", "W8002:3"]);
    expect(lint("enum:pub State", "\tidle", "\tBusy")).toEqual(["W8002:2"]);
  });

  test("W8003 and W8004: a needless comparison and identical sides", () => {
    expect(lint("fn:pub f a(bool) b(int)", "\tif a == true", "\t\tprint 1", "\tif a != false and b == b", "\t\tprint 2")).toEqual(["W8003:2", "W8003:4", "W8004:4"]);
    expect(lint("fn:pub f a(int):mut", "\ta = a", "\ta = a + 1", "\tprint (a - a)", "\tprint (a + a)")).toEqual(["W8004:2", "W8004:4"]);
  });

  test("W8005: an error disappears", () => {
    expect(lint("main", '\twrite_file:safe "a" "b"', "\t\ton_fail _", "\t\t\tpass", '\twrite_file:safe "a" "b"', "\t\ton_fail err", "\t\t\tprint err")).toEqual(["W8005:3"]);
  });

  test("W8006 and W8007: conditions, branches and lines that cannot be reached", () => {
    expect(lint("main", "\twhile true", "\t\tbreak", "\tx 1", "\tif x == 1", "\t\tprint 1", "\telif x == 1", "\t\tprint 2")).toEqual(["W8006:2", "W8006:7"]);
    expect(lint("fn:pub f a(bool)", "\tif a", "\t\tprint 1", "\telse", "\t\tprint 1")).toEqual(["W8006:2"]);
    expect(lint("fn:pub f -> int", "\tret 1", "\tprint 2")).toEqual(["W8007:3"]);
    expect(lint("fn:pub f a(bool) -> int", "\tif a", "\t\tret 1", "\tret 2")).toEqual([]);
  });

  test("W8008: dividing with //", () => {
    expect(lint("main", "\tx 7 // 2", "\tprint (x + 1) // 10")).toEqual(["W8008:2", "W8008:3"]);
    expect(lint("main", "\tx 7 // two", "\t// 7 // 2", '\tprint "{x} // 2"', "\ts \"\"\"", "\t\t7 // 2", '\t\t"""', "\tprint s // 2.")).toEqual(["W8008:8"]);
  });

  test("W8009: a task that the end of its function cuts off", () => {
    const feed = ["\ttask", "\t\tprint 1"];
    expect(lint("fn:pub f", ...feed)).toEqual(["W8009:2"]);
    expect(lint("fn:pub f", ...feed, "\tevery 5_s", "\t\tprint 2")).toEqual(["W8009:2", "W8009:4"]);
    expect(lint("fn:pub f out(chan<int>) -> Feed", ...feed, '\tret Feed (out clone) "x" 5')).toEqual(["W8009:2"]);
    expect(lint("main", "\tprint 0", ...feed)).toEqual(["W8009:3"]);
    expect(lint('test "a"', ...feed)).toEqual(["W8009:2"]);
    expect(lint("fn:pub f", "\tg fn", ...feed.map((line) => `\t${line}`), "\tsleep 5")).toEqual(["W8009:3"]);
    expect(lint("fn:pub f out(chan<int>) -> int", ...feed, "\tret out recv or 0")).toEqual([]);
    expect(lint("fn:pub f", ...feed, "\tsleep 5")).toEqual([]);
    expect(lint("fn:pub f -> task<int>", "\tjob task g 1", "\tret job:own")).toEqual([]);
  });

  test("lint: allow", () => {
    expect(lint("main", "\twhile true // lint: allow W8006", "\t\tbreak", "\t// lint: allow W8003, W8006", "\twhile true", "\t\tbreak", "\twhile true", "\t\tbreak")).toEqual(["W8006:7"]);
  });
});

describe.concurrent("the lint and doc commands", () => {
  let dir = "";
  const put = (path: string, ...lines: string[]): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), `${lines.join("\n")}\n`);
  };
  const synd = async (...args: string[]): Promise<{ exit: number; stdout: string; stderr: string }> => {
    const child = Bun.spawn([...command, ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { exit, stdout, stderr };
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "synd-lint-"));
    put("project.synx", "project", '  name "geo"', '  version "1.2.0"', '  entry "src/main.synd"');
    put("src/main.synd", "use std/fs", "use src/shape", "", "main", "\tprint (shape.area 2 3)");
    put(
      "src/shape.synd",
      "// Shapes on a plane.",
      "",
      "// The area of a rectangle:",
      "// `w` by `h`.",
      "fn:pub area w(int) h(int) -> int",
      "\tret w * h",
      "",
      "struct:pub Box<T>",
      "\tw(int) // width",
      "\tinner(T):private",
      "",
      "impl<T> Default for Box<int>",
      "\tfn default -> Box<int>",
      "\t\tret Box 1 2",
      "",
      "fn hidden",
      "\tpass",
    );
  });
  afterAll(() => removeFolder(dir));

  test(
    "lint of a project: a module that nothing is taken from, and code 1",
    async () => {
      const run = await synd("lint");
      expect(run.stderr.split("\n").filter((line) => !/^ +\d* \|/.test(line)).map((line) => line.replace(/^(\S+):\d+: .*\[(W\d+)\].*/, "$1 $2"))).toEqual(["src/main.synd:1 W8001", "src/shape.synd:16 W8001", ""]);
      expect(run.exit).toBe(1);
      expect(await synd("lint", "src/nothing.synd")).toMatchObject({ exit: 1, stderr: "synd: there is no file src/nothing.synd\n" });
    },
    caseTimeoutMs,
  );

  test(
    "doc of a file: only what is public, with comments",
    async () => {
      const run = await synd("doc", "src/shape.synd");
      expect(run.stdout.replaceAll("\r\n", "\n")).toBe(
        [
          "src/shape.synd",
          "Shapes on a plane.",
          "",
          "fn area w(int) h(int) -> int",
          "    The area of a rectangle: `w` by `h`.",
          "",
          "struct Box<T>",
          "    can: Default",
          "  w(int)",
          "      width",
          "",
        ].join("\n"),
      );
    },
    caseTimeoutMs,
  );

  test(
    "doc of a project and of the library",
    async () => {
      expect(await synd("doc")).toMatchObject({ exit: 0, stderr: "" });
      const page = await Bun.file(join(dir, "out/doc/index.html")).text();
      expect(page).toContain("<title>geo 1.2.0</title>");
      expect(page).toContain("<pre>fn area w(int) h(int) -&gt; int</pre><p>The area of a rectangle: <code>w</code> by <code>h</code>.</p>");
      expect(page).not.toContain("hidden");
      const [std, fs, list, nothing] = await Promise.all([synd("doc", "std"), synd("doc", "std/fs"), synd("doc", "list"), synd("doc", "nothing")]);
      expect(std.stdout).toMatch(/^std\/zip +ZIP archives and packed data$/m);
      expect(fs.stdout).toContain("\nfn:safe exists path(str):ref -> bool\n");
      expect(list.stdout).toContain("\n  fn pop self:mut -> option<T>\n");
      expect(nothing.exit).toBe(1);
    },
    caseTimeoutMs,
  );
});
