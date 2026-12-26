import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isKnownLanguage, ownVersion } from "../compiler/src/packages/version.ts";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

const caseTimeoutMs = 60_000;
let dir = "";

function put(path: string, ...lines: string[]): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), `${lines.join("\n")}\n`);
}

type Run = { exit: number; stdout: string; stderr: string };

async function synd(cwd: string, ...args: string[]): Promise<Run> {
  const child = Bun.spawn([...command, ...args], { cwd: join(dir, cwd), env: process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exit, stdout, stderr };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-project-"));
  put("geo/project.synx", "project", '  name "geo"', '  entry "src/lib.synd"');
  put("geo/src/lib.synd", "use src/inner", "fn:pub area w(int) h(int) -> int", "\tret inner.times w h", 'test "area"', "\tassert (area 2 3) == 6");
  put("geo/src/inner.synd", "fn:pub times a(int) b(int) -> int", "\tret a * b");
  put("app/project.synx", "project", '  name "demo"', '  version "0.1.0"', '  language "1.0"', '  entry "src/main.synd"', "deps", '  geo "path:../geo"');
  put("app/src/main.synd", "use pkg/geo", "use src/tax", "main", "\tprint (geo.area 3 4)", "\tprint (tax.of 200 10)", "\tfor a in args", "\t\tprint a");
  put("app/src/tax.synd", "fn:pub of sum(int) rate(int) -> int", "\tret sum * rate / 100", 'test "tax"', "\tassert (of 200 10) == 20");
  put("app/tests/more.synd", "use src/tax", 'test "separate file"', "\tassert (tax.of 100 5) == 5");
  // Nothing uses the first of these files, and the second belongs to another project.
  put("app/src/alone/round.synd", "use src/tax", 'test "a file that nothing uses"', "\tassert (tax.of 10 10) == 1");
  put("app/other/project.synx", "project", '  name "other"', '  entry "main.synd"');
  put("app/other/main.synd", 'test "of another project"', "\tassert false");
});
afterAll(() => removeFolder(dir));

describe.concurrent("project", () => {
  test(
    "run: a package, the modules of a project, program arguments",
    async () => {
      expect(await synd("app", "run", "--", "one", "two words")).toEqual({ exit: 0, stdout: "12\n20\none\ntwo words\n", stderr: "" });
      // From a folder inside the project the paths still start at its root.
      expect((await synd("app/src", "run")).stdout).toBe("12\n20\n");
    },
    caseTimeoutMs,
  );

  test(
    "E2002: methods of a module that only another file brings in, told once for a file",
    async () => {
      put("lines/main.synd", "use words", "use std/text", "main", '\tprint (words.first "one two")', '\tprint ("ab" pad_left 4)');
      put("lines/words.synd", "fn:pub first s(str) -> int", "\tgap (s byte 0) or 0", "\tret (gap to_int) + s.graphemes.len");
      const { exit, stdout, stderr } = await synd("lines", "run", "main.synd");
      expect({ exit, stdout, errors: stderr.match(/\S+: error\[E\d+\]: `\w+` comes from the module \S+,/g) }).toEqual({
        exit: 1,
        stdout: "",
        errors: ["words.synd:2:9: error[E2002]: `byte` comes from the module std/text,"],
      });
    },
    caseTimeoutMs,
  );

  test(
    "a struct of a foreign module is taken apart by a pattern if its fields are public",
    async () => {
      put("shapes/geo.synd", "struct:pub Point", "\tx(int):pub", "\ty(str):pub", "struct:pub Key", "\tcode(int)", "fn:pub key -> Key", "\tret Key 7");
      put("shapes/open.synd", "use geo", "main", '\tpoint geo.Point 3 "down"', "\tmatch point:own", '\t\tgeo.Point 4 _ -> print "four"', '\t\tgeo.Point x y -> print "{x} {y}"');
      put("shapes/closed.synd", "use geo", "main", "\tmatch geo.key", "\t\tgeo.Key code -> print code");
      expect(await synd("shapes", "run", "open.synd")).toEqual({ exit: 0, stdout: "3 down\n", stderr: "" });
      expect((await synd("shapes", "check", "closed.synd")).stderr).toContain("`Key` cannot be taken apart with a pattern: field `code` is private to its module");
    },
    caseTimeoutMs,
  );

  test(
    "test: the tests of modules, packages, the tests folder and files that nothing uses, each once",
    async () => {
      const run = await synd("app", "test");
      expect(run.stdout.replace(/ \(\d+ ms\)/g, "")).toBe("ok   area\nok   tax\nok   separate file\nok   a file that nothing uses\n\npassed: 4, failed: 0\n");
      expect(run.exit).toBe(0);
      const one = await synd("app", "test", "--filter", "TAX");
      expect(one.stdout).toContain("passed: 1,");
    },
    caseTimeoutMs,
  );

  test(
    "the errors of a module are named once, even if two take it",
    async () => {
      put("twice/a.synd", "use b", "use c", "main", "\tpass");
      put("twice/b.synd", "use c");
      put("twice/c.synd", "fn f", "\tx 1 1 1 =");
      const run = await synd("twice", "check", "a.synd");
      expect(run.stderr.match(/^\S+?(?=:\d+:)/gm)).toEqual(["c.synd"]);
    },
    caseTimeoutMs,
  );

  test(
    "test: a failure is shown with the output and the place",
    async () => {
      put("bad/a.synd", 'test "sum"', '\tprint "before"', "\tassert 1 + 1 == 3", 'test:isolated "folder"', '\twrite_file:safe "x.txt" "1"', "\t\ton_fail e", "\t\t\tassert false", 'test "error"', '\tn int.parse:pass:safe "x"', "\tassert n == 1");
      const run = await synd("bad", "test", "a.synd");
      expect(run.exit).toBe(1);
      expect(run.stdout.replace(/ \(\d+ ms\)/g, "")).toBe(
        "FAIL sum\n     a.synd:1\n     before\n     trap: assertion failed: 2 == 3 at a.synd:3:2\n       3 | assert 1 + 1 == 3\n         | ^\nok   folder\nFAIL error\n     a.synd:8\n     trap: error: `x` is not int at a.synd:9:4\n       9 | n int.parse:pass:safe \"x\"\n         |   ^\n\npassed: 1, failed: 2\n",
      );
      expect(await Bun.file(join(dir, "bad/x.txt")).exists()).toBe(false);
    },
    caseTimeoutMs,
  );

  test(
    "test: values that a test makes itself",
    async () => {
      const lines = ['test "small" n(int)<1..9> isOn(bool)', "\tassert n in 1..9 and (isOn or !isOn)", 'test "sum" a(int)<0..100> b(int)<0..50>', '\tprint "{a} {b}"', "\tassert a + b < 150"];
      put("tries/a.synd", ...lines, 'test "text" of(str) kind(str)<enum: one, two>', "\tassert kind != of", "\tassert of != \"\\n\"");
      const shown = async (...more: string[]): Promise<string> => (await synd("tries", "test", "a.synd", ...more)).stdout.replace(/ \(\d+ ms\)/g, "");
      const wanted = [
        "ok   small",
        "FAIL sum\n     a.synd:3\n     with a: 100, b: 50\n     100 50\n     trap: assertion failed: 150 < 150 at a.synd:5:2\n       5 | assert a + b < 150\n         | ^",
        'FAIL text\n     a.synd:6\n     with of: "\\n", kind: "one"\n     trap: assertion failed: "\\n" != "\\n" at a.synd:8:2\n       8 | assert of != "\\n"\n         | ^',
        "\npassed: 1, failed: 2\n",
      ].join("\n");
      // The same values every time, whatever the build is.
      expect(await Promise.all([shown(), shown("--release")])).toEqual([wanted, wanted]);
    },
    caseTimeoutMs,
  );

  test(
    "lock: a build from other sources is rejected",
    async () => {
      put("locked/lib/project.synx", "project", '  name "lib"', '  entry "lib.synd"');
      put("locked/lib/lib.synd", "fn:pub one -> int", "\tret 1");
      put("locked/app/project.synx", "project", '  name "app"', '  entry "main.synd"', "deps", '  lib "path:../lib"');
      put("locked/app/main.synd", "use pkg/lib", "main", "\tprint (lib.one)");
      expect((await synd("locked/app", "lock")).exit).toBe(0);
      expect(readFileSync(join(dir, "locked/app/synd.lock.synx"), "utf8")).toContain('path "../lib"');
      expect((await synd("locked/app", "check")).exit).toBe(0);
      put("locked/lib/lib.synd", "fn:pub one -> int", "\tret 2");
      const run = await synd("locked/app", "check");
      expect(run.exit).toBe(1);
      expect(run.stderr).toContain("the packages have changed (lib)");
    },
    caseTimeoutMs,
  );

  test("a language is the oldest Syndrom that will do, and the version is said once", () => {
    const at = (path: string): string => readFileSync(join(import.meta.dir, "..", path), "utf8");
    expect(JSON.parse(at("package.json")).version).toBe(ownVersion);
    expect(at("self/packages/version.synd")).toContain(`OWN:const:pub "${ownVersion}"`);
    expect(at("self/project.synx")).toContain(`version "${ownVersion}"`);
    expect(["1", "1.0", "1.0.0", "1.0.1", "1.1", "3", "3.0", ownVersion].filter((one) => !isKnownLanguage(one))).toEqual([]);
    expect(["", "0.3", "2", "2.0", "3.999", "3.0.999", "4.0", "one", "1.0.0.0", "^1.0", " 1.0"].filter(isKnownLanguage)).toEqual([]);
  });

  test(
    "project.synx: the errors are named",
    async () => {
      const cases: [string[], string][] = [
        [["!active", "project", "  name:env USERNAME"], "markers such as `:env` do not work in it"],
        [["!active", "project", '  name "x"', "build", "  features [gpu]"], "build.features: parts of packages cannot be turned on yet"],
        [["project", '  nam "x"'], "unknown key project.nam"],
        [["project", '  name "x"', '  name "y"'], "key name is written twice"],
        [["project", '  name "x"', "build", "  optimize release", "project", '  entry "a.synd"'], "key project is written twice"],
        // A text and a comment have no keys, but the line below them has.
        [["project", "  description |", "    The one", "    The other", '  name "x"', "###", "name", "name", "###", "  nam 1"], "unknown key project.nam"],
        [["project", '  name "x"', "  description |+", "    name", "", "    name", '  name "y"'], "key name is written twice"],
        [["project", '  name "x"', '  version "three"'], "project.version is numbers separated by dots"],
        [["project", '  name "x"', '  version "1.0.0-"'], "project.version is numbers separated by dots"],
        [["project", '  name "x"', '  language "0.4"'], "written in Syndrom 0.4, but this compiler is"],
        [["project", '  name "x"', '  language "3.999"'], "written in Syndrom 3.999"],
        [["project", '  name "x"', '  language "2.0"'], "written in Syndrom 2.0"],
        [["project", '  name "x"', '  language "one"'], "written in Syndrom one"],
        [["project", '  name "x"', "deps", '  gpu "1.4.2"'], `deps.gpu: write "@scope/name ^1.0.0" for a package of the registry or "path:../gpu" for a folder, not "1.4.2"`],
        [["project", '  name "x"', "  hot_reload often"], "project.hot_reload is true or false"],
        [["project", '  name "x"', "plugin", "  needs", "    - camera"], "there is no permission camera"],
        [["project", '  name "x"', "plugin", "  files assets"], "plugin.files is a list"],
        [["project", '  name "x"'], "no"],
      ];
      for (const [at, [lines, message]] of cases.entries()) {
        put(`wrong-${at}/project.synx`, ...lines);
        const run = await synd(`wrong-${at}`, "check");
        expect(run.exit).toBe(1);
        expect(run.stderr).toContain(message);
      }
    },
    caseTimeoutMs,
  );
});

describe.concurrent("plugin", () => {
  test(
    "build: the files of the package are inside the project, there are no external functions",
    async () => {
      const project = (...lines: string[]): string[] => ["project", '  name "mod"', '  entry "main.synd"', "  target wasm-plugin", "plugin", "  files", ...lines];
      const cases: [string[], string[], string][] = [
        [project("    - ../secret"), ["fn:export one -> int", "\tret 1"], "a path inside the project is needed"],
        [project("    - nothing"), ["fn:export one -> int", "\tret 1"], "plugin.files: there is no nothing"],
        [project("    - main.synd", "    - ./main.synd"), ["fn:export one -> int", "\tret 1"], "is listed twice"],
        [project("    - main.synd"), ["!unsafe", 'extern "c" "env"', "\tfn beep n(int)", "fn:export one -> int", "\tunsafe", "\t\tbeep 1", "\tret 1"], "a plugin has no external functions"],
      ];
      for (const [at, [lines, source, message]] of cases.entries()) {
        put(`mod-${at}/project.synx`, ...lines);
        put(`mod-${at}/main.synd`, ...source);
        const run = await synd(`mod-${at}`, "build");
        expect(run.stderr).toContain(message);
        expect(run.exit).toBe(1);
      }
    },
    caseTimeoutMs,
  );
});

describe.concurrent("the inspector", () => {
  const source = [
    "!script",
    "balance(int)<0..100> 40",
    "for i in 1..10",
    "\tbalance -= i / 5",
    "\t//? check i",
    "//? check balance",
    "n 0",
    "while n < 20",
    "\tn += 3",
    "//? check n",
    'name "Ann"',
    "words [name]",
    "print words",
    'print "{balance} {n}"',
  ];

  test(
    "questions in the code and --var",
    async () => {
      put("ask/a.synd", ...source);
      const run = await synd("ask", "check", "a.synd");
      expect(run.exit).toBe(0);
      const values = run.stdout.split("\n").filter((line) => /^\S|value|check/.test(line));
      expect(values).toEqual([
        "a.synd:5: i",
        "  value: 1..10",
        "  checks at run time: no",
        "a.synd:6: balance",
        "  value: 0..40",
        "  checks at run time: a bound (4) (lines in parentheses)",
        "a.synd:10: n",
        "  value: 20..22",
        "  checks at run time: no",
      ]);
      expect(run.stdout).toContain("  type: int<0..100>\n");
      expect((await synd("ask", "check", "--var", "name", "a.synd")).stdout).toContain("value: moved");
      expect((await synd("ask", "check", "balance", "a.synd")).stdout).toContain("value: 0..40");
      expect((await synd("ask", "check", "--var", "no", "a.synd")).exit).toBe(1);
    },
    caseTimeoutMs,
  );

  test(
    "of two variables with one name the question is about the nearer one",
    async () => {
      put("ask/two.synd", "fn f", "\tx 1", "\tprint x", "main", "\tx 2", "\t//? check x", "\tprint x", "\tf");
      const { stdout } = await synd("ask", "check", "two.synd");
      expect(stdout.split("\n").filter((line) => /^\S|value/.test(line))).toEqual(["two.synd:6: x", "  value: 2"]);
    },
    caseTimeoutMs,
  );

  test(
    "translations of a package: the program sets the languages, and without its own translations the package does",
    async () => {
      const items = (one: string, other: string): string[] => ["items", "  {n} plural", `  one "${one}"`, `  other "${other}"`];
      put("shop/project.synx", "project", '  name "shop"', '  entry "src/lib.synd"');
      put("shop/src/lib.synd", "use src/locales/en.synx as lang", "use std/i18n", "fn:pub items n(int) -> str", "\tret i18n.t lang.items n n", "fn:pub title -> str", "\tret i18n.t lang.title");
      put("shop/src/locales/en.synx", 'title "Shop"', ...items("{n} item", "{n} items"));
      put("shop/src/locales/de.synx", 'title "Laden"', ...items("{n} Artikel", "{n} Artikel"));
      const putApp = (name: string, ...lines: string[]): void => {
        put(`${name}/project.synx`, "project", `  name "${name}"`, '  entry "src/main.synd"', "deps", '  shop "path:../shop"');
        put(`${name}/src/main.synd`, "use pkg/shop", "use std/i18n", ...lines);
      };
      const setTo = (tag: string): string[] => [`\ti18n.set_locale:safe "${tag}"`, "\t\ton_fail err", "\t\t\tprint err"];
      putApp("own", "use src/locales/ru.synx as lang", "main", "\tprint i18n.locales", ...setTo("ru"), "\tprint (i18n.t lang.title)", '\tprint (i18n.get:safe "title" or "?")', "\tprint shop.title", "\tprint (shop.items 1234)");
      put("own/src/locales/ru.synx", 'title "Program"');
      putApp("bare", "main", "\tprint i18n.locales", ...setTo("de"), "\tprint shop.title", "\tprint (shop.items 1234)");
      const [own, bare] = await Promise.all([synd("own", "run"), synd("bare", "run")]);
      // The package does not speak Russian: its text comes from its main language together with the numbers of that one.
      expect(own).toEqual({ exit: 0, stdout: "[ru]\nProgram\nProgram\nShop\n1,234 items\n", stderr: "" });
      expect(bare).toEqual({ exit: 0, stdout: "[en, de]\nLaden\n1.234 Artikel\n", stderr: "" });
    },
    caseTimeoutMs,
  );

  test(
    "warnings: json and --deny-warnings",
    async () => {
      put("warn/a.synd", "!script", "x 1");
      const plain = await synd("warn", "check", "--diagnostic-format", "json", "a.synd");
      expect(plain.exit).toBe(0);
      expect(JSON.parse(plain.stderr)).toMatchObject({ severity: "warning", code: "W2001", file: "a.synd", line: 2, column: 1, length: 1 });
      const strict = await synd("warn", "run", "--deny-warnings", "a.synd");
      expect(strict.exit).toBe(1);
      expect(strict.stderr).toContain("warnings found: 1");
    },
    caseTimeoutMs,
  );
});
