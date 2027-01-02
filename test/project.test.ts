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
      put("shapes/geo.synd", "struct:pub Point", "\tx(int)", "\ty(str)", "struct:pub Key", "\tcode(int):private", "fn:pub key -> Key", "\tret Key 7");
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
    "test and bench: a mistake in the line of a block is told, even in a file that nothing uses",
    async () => {
      put("slips/project.synx", "project", '  name "slips"', '  entry "src/main.synd"');
      put("slips/src/main.synd", "main", "\tpass", 'test "good"', "\tassert true");
      put("slips/src/other.synd", 'test:safe "bad"', "\tassert false");
      const tests = await synd("slips", "test");
      expect(tests.stderr).toContain("src/other.synd:1:");
      expect(tests.stdout).not.toContain("passed:");
      expect(tests.exit).toBe(1);
      put("slips/src/other.synd", 'bench:safe "bad"', "\tpass");
      const benches = await synd("slips", "bench");
      expect(benches.stderr).toContain("src/other.synd:2:");
      expect(benches.exit).toBe(1);
      // Names that only begin with the word are not blocks.
      put("slips/src/other.synd", "fn tester", "\tx 1 1 1 =", "tested 1");
      expect((await synd("slips", "test")).stdout).toContain("passed: 1, failed: 0");
    },
    caseTimeoutMs,
  );

  test(
    "check: the files next to the entry that nothing uses are checked too",
    async () => {
      put("aside/project.synx", "project", '  name "aside"', '  entry "src/main.synd"');
      put("aside/src/main.synd", "use src/near", "main", "\tprint near.one");
      put("aside/src/near.synd", "fn:pub one -> int", "\tret 1");
      put("aside/src/deep/far.synd", "fn:pub two -> int", "\tret 2");
      // Neither is a part of the program: tests are for `synd test`, and a project inside has its own entry.
      put("aside/tests/later.synd", 'test "later"', "\tassert wrong");
      put("aside/src/inner/project.synx", "project", '  name "inner"', '  entry "main.synd"');
      put("aside/src/inner/main.synd", "main", "\tprint wrong");
      expect(await synd("aside", "check")).toEqual({ stdout: "", stderr: "", exit: 0 });
      put("aside/src/deep/far.synd", "use src/near", "fn:pub two -> int", '\tret near.one + "2"');
      const wrong = await synd("aside", "check");
      expect(wrong.stderr.match(/^\S+?(?=:\d+:)/gm)).toEqual(["src/deep/far.synd"]);
      expect(wrong.exit).toBe(1);
      // The entry may lie beside `project.synx` itself.
      put("aside/src/inner/main.synd", "main", "\tpass");
      put("aside/src/inner/idle.synd", "fn:pub idle -> int", "\tret wrong");
      expect((await synd("aside/src/inner", "check")).stderr).toStartWith("idle.synd:2:");
      // With a file in the command it is about that one.
      expect((await synd("aside", "check", "src/main.synd")).exit).toBe(0);
      put("aside/src/deep/far.synd", "fn:pub two -> int", "\tunread 5", "\tret 2");
      const warned = await synd("aside", "check", "--deny-warnings");
      expect(warned.stderr).toContain("src/deep/far.synd:2:");
      expect(warned.exit).toBe(1);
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
    "test --output: what the tests that pass have printed, the same way",
    async () => {
      const lines = ['test "loud"', '\tprint "one"', '\tprint "two"', "\tdbg (1 + 1)", 'test "silent"', "\tassert true", 'test "many" n(int)<7..8>', '\tprint "seven or eight"', "\tassert n > 6", 'test "many and silent" n(int)<1..9>', "\tassert n > 0"];
      put("loud/a.synd", ...lines);
      const shown = async (...more: string[]): Promise<string> => (await synd("loud", "test", "a.synd", ...more)).stdout.replace(/ \(\d+ ms\)/g, "");
      expect(await shown()).toBe("ok   loud\nok   silent\nok   many\nok   many and silent\n\npassed: 4, failed: 0\n");
      expect(await shown("--output")).toBe(
        "ok   loud\n     one\n     two\n     1 + 1 = 2 (a.synd:4)\nok   silent\nok   many\n     with n: 7\n     seven or eight\nok   many and silent\n\npassed: 4, failed: 0\n",
      );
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

  // The search for a smaller example has ten seconds, and beside twenty other builds a small machine gets nowhere in them.
  test.serial(
    "test: a smaller example of the same failure",
    async () => {
      const cases: [string, string, string][] = [
        // Two numbers out of order are enough, and the simplest two.
        ["sorting", "xs(list<int>)\n\tys xs clone\n\tif (ys get 0 or 0) > (ys.last or 0)\n\t\tassert ys == xs.sorted", "xs: [0, -1]"],
        // The values of the two lines do not mix: the line that failed first stays the one that fails.
        ["places", "a(int) b(int)\n\tassert a < 1000\n\tassert b < 77", "a: 1000, b: 0"],
        // Both texts have to change at once.
        ["twice", "words(list<str>)\n\tassert words.unique.len == words.len", 'words: ["", ""]'],
        ["letters", 'text(str)\n\tassert !(text has "<") and !(text has "&")', 'text: "<"'],
        ["part", "x(float)<0.0..1000.0>\n\tassert x < 17.5", "x: 18.0"],
        ["ends", "n(int)<5..90> m(int)<-90..-5>\n\tassert n < 30 or m > -31", "n: 30, m: -31"],
        ["inside", "all(map<str, option<Hero>>)\n\tfor _, one in all\n\t\tif :hero one\n\t\t\tassert hero.hp < 50 or hero.bag.len < 2", 'all: {"" -> Hero(hp: 50, bag: ["", ""], kind: Kind.Fast)}'],
        ["variant", "kinds(list<Kind>)\n\tassert kinds !has Kind.Odd", "kinds: [Kind.Odd]"],
        // Each process has a folder of its own, and the last one prints what is shown.
        ["kept", 'n(int)<0..100000>\n\tassert (read_file:safe "a.txt" or "none") == "none"\n\tif n > 777\n\t\tdrop (write_file:safe "a.txt" "x")\n\t\tprint "kept {n}"\n\t\tassert false', "n: 778"],
        ["left", "n(int)<0..100000>\n\tif n > 50\n\t\texit 7", "n: 51"],
        // The chance of the test itself repeats too.
        ["chance", "n(int)<0..10000>\n\tassert n + (rand (0..3)) < 5000", "n: 4998"],
      ];
      const types = "struct Hero\n\thp(int)<0..100>\n\tbag(list<str>)\n\tkind(Kind)\n\nenum Kind\n\tFast\n\tSlow\n\tOdd\n";
      put("smaller/a.synd", types, ...cases.map(([name, code]) => `test${name === "kept" ? ":isolated" : ""} "${name}" ${code}\n`));
      const shown = async (...more: string[]): Promise<string> => (await synd("smaller", "test", "a.synd", "--seed", "5", ...more)).stdout.replace(/ \(\d+ ms\)/g, "");
      const [first, second] = await Promise.all([shown(), shown("--release")]);
      expect([second, (await synd("smaller", "check", "a.synd")).stderr]).toEqual([first, ""]);
      expect([...first.matchAll(/^FAIL (.*)\n.*\n {5}with (.*)\n {5}the first that failed: .* \(try \d+, --seed 5\)$/gm)].map(([, name, values]) => `${name}: ${values}`)).toEqual(cases.map(([name, , values]) => `${name}: ${values}`));
      expect(first).toContain("     the first that failed: n: 100000 (try 2, --seed 5)\n     kept 778\n     trap: assertion failed at a.synd:");
      expect(first).toEndWith(`\npassed: 0, failed: ${cases.length}\n`);
    },
    caseTimeoutMs,
  );

  test(
    "test:instant: the order of the tasks goes by the seed",
    async () => {
      const code = [
        "use std/fs",
        "use std/net",
        "use std/proc",
        'test:instant "in turn"\n\tall chan<int> 10\n\tfor i in 1..3\n\t\ttask\n\t\t\tsleep 5_000\n\t\t\tdrop (all send i)\n\tseen(list<int>) []\n\tfor _ in 1..3\n\t\tseen add (all.recv or 0)\n\tprint "got {seen}"\n\tassert seen == [1, 2, 3]',
        'test:instant "with values" n(int)<2..20>\n\tleft:atomic n\n\tfor _ in 1..n\n\t\ttask:parallel\n\t\t\tsleep 1\n\t\t\tleft -= 1\n\tsleep 2\n\tassert left == 0\n\tassert n < 7',
        'test:instant "chance"\n\tassert (rand (1..1_000_000)) == 0',
        'test:instant "stuck"\n\tempty chan<int>\n\tdrop empty.recv',
        'test:instant "network"\n\tdrop (net.get:safe "http://127.0.0.1:1/")',
        'test:instant "port"\n\tdrop (net.listen:safe 0)',
        'test:instant "program"\n\tdrop (proc.run:safe "git" ["--version"])',
        'test:instant "folder"\n\tdrop (fs.watcher:safe ".")',
      ];
      put("instant/a.synd", code.join("\n\n"), "");
      const shown = async (...more: string[]): Promise<string> => (await synd("instant", "test", "a.synd", ...more)).stdout.replace(/ \(\d+ ms\)/g, "");
      const [first, again, other, second] = await Promise.all([shown("--seed", "5"), shown("--seed", "5", "--release"), shown("--seed", "6"), shown("--seed", "5")]);
      expect([again, second]).toEqual([first, first]);
      const inTurn = /^FAIL in turn\n {5}a\.synd:7\n {5}the tasks took turns in another order \(try \d+, --seed (\d)\)\n {5}got (\[[123], [123], [123]\])\n {5}trap: assertion failed: (\[.*?\]) == \[1, 2, 3\] at/m;
      for (const [text, seed] of [[first, "5"], [other, "6"]] as const) {
        const [, shownSeed, printed, compared] = inTurn.exec(text) ?? [];
        expect(shownSeed).toBe(seed);
        expect(printed).toBe(compared ?? "");
      }
      expect(first).toContain("     with n: 7\n     the first that failed: n: 20 (try 2, --seed 5)\n");
      expect(first).toContain("     trap: deadlock: every task is waiting at a.synd:");
      const whys = [...first.matchAll(/trap: a `test:instant` cannot (.*): that takes real time\. Make it an ordinary `test` at a\.synd:\d+:8$/gm)].map(([, why]) => why);
      expect(whys).toEqual(["use the network", "use the network", "start other programs", "watch a folder"]);
      expect(first).toEndWith("\npassed: 0, failed: 8\n");
    },
    caseTimeoutMs,
  );

  test.serial(
    "test: lists, structures and trees as values",
    async () => {
      put("kinds/bank.synd", "struct:pub Account", "\tsum(int):private", "", "struct:pub Coin", "\tworth(int)");
      const types = [
        "enum Kind\n\tFast\n\tSlow\n\tOdd",
        // The variant that a tree can end with stands last.
        "enum Tree\n\tNode left(box<Tree>) right(box<Tree>)\n\tLeaf worth(i8)<0..9>",
        'struct Hero\n\tname(str)\n\thp(int)<1..100> 100\n\tspeed(float)<0.5..2.5> 1.0\n\tlevel(u8)<min: 5> 7\n\tmode(str)<enum: one, two>\n\tkind(Kind)\n\tbag(map<str, list<int>>)\n\tfriend(option<box<Hero>>)',
        "struct Pair<A, B>\n\ta(A)\n\tb(B)",
        "fn size tree(Tree):ref -> int\n\tmatch tree\n\t\tTree.Node left right -> ret (size left) + (size right)\n\t\tTree.Leaf worth\n\t\t\tassert worth in 0..9\n\t\t\tret 1",
        "fn look hero(Hero):ref\n\tassert hero.hp in 1..100 and hero.speed in 0.5..2.5 and hero.level >= 5\n\tassert hero.mode == \"one\" or hero.mode == \"two\"\n\tif :friend hero.friend\n\t\tlook friend",
      ];
      const passing = [
        'test "hero" hero(Hero) others(list<Hero>)\n\tlook hero\n\tfor one:ref in others\n\t\tlook one',
        'test "tree" tree(Tree)\n\tassert (size tree) in 1..2000',
        'test "all" a(array<u8, 3>) b(tuple<int, bool>) c(shared<f32>) d(set<str>) e(Pair<Kind, Pair<u64, bank.Coin>>)\n\tassert a.len == 3 and (b.1 or !b.1) and c > -2e30 and d.len <= 20 and e.b.a >= 0',
      ];
      const failing = ['test "every variant" kind(Kind)\n\tassert kind.name != "Odd"', 'test "long" xs(list<u8>)\n\tassert xs.len < 20', 'test "filled" all(option<map<Kind, int>>)\n\tif :known all\n\t\tassert known.len < 3'];
      put("kinds/a.synd", "use bank\n", ...[...types, ...passing, ...failing].map((text) => `${text}\n`));
      const shown = async (...more: string[]): Promise<string> => (await synd("kinds", "test", "a.synd", ...more)).stdout.replace(/ \(\d+ ms\)/g, "");
      const [first, second] = await Promise.all([shown(), shown("--release")]);
      expect([second, (await synd("kinds", "check", "a.synd")).stderr]).toEqual([first, ""]);
      expect(first).toStartWith("ok   hero\nok   tree\nok   all\nFAIL every variant\n     a.synd:50\n     with kind: Kind.Odd\n     trap: ");
      expect(first).toContain(`FAIL long\n     a.synd:53\n     with xs: [${"0, ".repeat(19)}0]\n     the first that failed: xs: [`);
      expect(first).toMatch(/FAIL filled\n {5}a\.synd:56\n {5}with all: \{(Kind\.\w+ -> 0(, )?){3}\}\n/);
      expect(first).toEndWith("passed: 3, failed: 3\n");

      const all = "a test makes numbers, `bool`, `str`, lists, maps, sets, `option`, and structures and enumerations of them, but";
      const byHand = "make it in the test out of them";
      const wrong: [string, string][] = [
        ["func<int, int>", `this is \`func<int, int>\`: ${byHand}`],
        ["option<duration>", `this is \`duration\`: ${byHand}`],
        ["list<Shape>", `field \`onHit\` of \`Spark\` is \`func<int, int>\`: ${byHand}`],
        ["bank.Account", `field \`sum\` of \`Account\` is private to its module: ${byHand}`],
        ["Node", "a `Node` always has another one inside, without an end"],
        ["set<Plain>", "`Plain` cannot be in a `set`: it needs `impl Hash` and `impl Eq`"],
      ];
      const own = ["struct Spark\n\tonHit(func<int, int>)", "enum Shape\n\tDot at(Spark)\n\tLine len(int)", "struct Node\n\tother(box<Node>)", "struct Plain\n\tdo(func<int, int>)"];
      put("kinds/b.synd", "use bank\n", ...[...own, ...wrong.map(([type], at) => `test "${at}" a(${type})\n\tdrop a`)].map((text) => `${text}\n`));
      const { stderr } = await synd("kinds", "test", "b.synd");
      expect([...stderr.matchAll(/error\[E2101\]: (.*)/g)].map(([, text]) => text)).toEqual(wrong.map(([, text]) => `${all} ${text}`));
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
    expect(["1", "1.0", "1.0.0", "1.0.1", "1.1", "3", "3.0", "3.0.0", "3.1", "3.2", ownVersion].filter((one) => !isKnownLanguage(one))).toEqual([]);
    expect(["", "0.3", "2", "2.0", "3.999", "3.2.999", "4.0", "one", "1.0.0.0", "^1.0", " 1.0"].filter(isKnownLanguage)).toEqual([]);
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
