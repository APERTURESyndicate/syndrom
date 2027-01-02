// `synd fix` and the edits that messages carry. With SYND_SELF the compiler in `self/` has to say and write the same.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");
const self = process.env.SYND_SELF;
const caseTimeoutMs = 60_000;
const compilers: [string, string[]][] = [["TypeScript", ["bun", join(root, "compiler/src/cli.ts")]], ...(self ? [["self", [self]] as [string, string[]]] : [])];
let folder = "";
let count = 0;

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "synd-fix-"));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

type Said = { exit: number; out: string; err: string };

function run(command: string[], cwd: string, args: string[]): Said {
  const env = { ...process.env, SYND_HOME: join(folder, "home") };
  const child = Bun.spawnSync([...command, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const text = (bytes: Buffer): string => bytes.toString().replaceAll("\r\n", "\n");
  return { exit: child.exitCode ?? -1, out: text(child.stdout), err: text(child.stderr) };
}

// A link to a file needs a right that not every account of Windows has; a junction to a folder needs none.
function canLinkFiles(): boolean {
  const probe = mkdtempSync(join(tmpdir(), "synd-fix-link-"));
  try {
    writeFileSync(join(probe, "a"), "");
    symlinkSync(join(probe, "a"), join(probe, "b"), "file");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

type Work = (ask: (...args: string[]) => Said, read: (name: string) => string, home: string, askIn: (folder: string, ...args: string[]) => Said) => unknown;

// Each compiler gets the files afresh; what they say and leave behind has to be the same. A link is named with what it
// leads to.
function both(files: Record<string, string>, work: Work, links: [string, string, "junction" | "file"][] = []): void {
  const seen = compilers.map(([, command]) => {
    const home = join(folder, `case${++count}`);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(home, name)), { recursive: true });
      writeFileSync(join(home, name), text);
    }
    for (const [name, to, kind] of links) symlinkSync(join(home, to), join(home, name), kind);
    return work(
      (...args) => run(command, home, args),
      (name) => readFileSync(join(home, name), "utf8"),
      home,
      (inner, ...args) => run(command, join(home, inner), args),
    );
  });
  for (const other of seen.slice(1)) expect(other).toEqual(seen[0]);
}

const lines = (...all: string[]): string => `${all.join("\n")}\n`;

// The text before, what is printed, and the text after.
const kinds: [string, string, string[], string][] = [
  [
    "words of other languages",
    lines("fn one -> int", "\treturn 1", "", "main", "\tready True", "\tx(option<int>) None", "\tx = some 1", "\tfor i in 0..2", "\t\tif not ready && i > 0 || False", "\t\t\tcontinue", "\t\telif not (i > 1)", "\t\t\tprintln i (one)", "\t\telse if ready", "\t\t\tpass"),
    ["`return` -> `ret`", "`True` -> `true`", "`None` -> `none`", "`not` -> `!`", "`&&` -> `and`", "`||` -> `or`", "`False` -> `false`", "`continue` -> `next`", "`println` -> `print`", "`else if` -> `elif`"],
    lines("fn one -> int", "\tret 1", "", "main", "\tready true", "\tx(option<int>) none", "\tx = some 1", "\tfor i in 0..2", "\t\tif !ready and i > 0 or false", "\t\t\tnext", "\t\telif !(i > 1)", "\t\t\tprint i (one)", "\t\telif ready", "\t\t\tpass"),
  ],
  [
    "a colon at the end of a line",
    lines("fn f:", "\tpass", "", "main", "\tx 1", "\tif x > 0 : // why", "\t\tf", "\telse:", "\t\tf", "\twhile x > 9:", "\t\tpass", "\tfor i in 0..x:", "\t\tprint i"),
    ["removed `:`"],
    lines("fn f", "\tpass", "", "main", "\tx 1", "\tif x > 0 // why", "\t\tf", "\telse", "\t\tf", "\twhile x > 9", "\t\tpass", "\tfor i in 0..x", "\t\tprint i"),
  ],
  [
    "a name that was meant",
    lines("main", "\tcount [1]", "\tcount addd 2", "\tprint cuont.lenn"),
    ["`cuont` -> `count`", "`addd` -> `add`", "`lenn` -> `len`"],
    lines("main", "\tcount [1]", "\tcount add 2", "\tprint count.len"),
  ],
  [
    "a module of the library",
    lines("// Both are asked for.", "", "// The entry.", "main", '\ts "a"', "\tprint math.pi (s.byte 0 or 0)"),
    ["added `use std/math`", "added `use std/text`"],
    lines("// Both are asked for.", "", "use std/math", "use std/text", "", "// The entry.", "main", '\ts "a"', "\tprint math.pi (s.byte 0 or 0)"),
  ],
  [
    "an equals sign where a variable begins",
    lines("fn half n(int) -> int", "\tpart = n / 2", "\tret part", "", "main", '\tname = "Ann"', "\tage = 5", "\tif age > 3", "\t\tage = 7", "\tage = age + 1", "\tprint name age (half 8)"),
    ["removed `=` (3 places)"],
    lines("fn half n(int) -> int", "\tpart n / 2", "\tret part", "", "main", '\tname "Ann"', "\tage 5", "\tif age > 3", "\t\tage = 7", "\tage = age + 1", "\tprint name age (half 8)"),
  ],
  [
    "an equals sign in a program without `main`",
    lines("age = 5", "if age > 3", '\tprint "old"', "age = age + 1", "print age"),
    ["removed `=`"],
    lines("age 5", "if age > 3", '\tprint "old"', "age = age + 1", "print age"),
  ],
  [
    "a marker that the call lacks",
    lines("fn grow xs(list<int>):mut", "\txs add 1", "", "fn last xs(list<int>):own -> int", "\tret xs.len", "", "main", "\tys [1]", "\tgrow ys", "\tprint (last ys)"),
    ["added `:mut`"],
    lines("fn grow xs(list<int>):mut", "\txs add 1", "", "fn last xs(list<int>):own -> int", "\tret xs.len", "", "main", "\tys [1]", "\tgrow ys:mut", "\tprint (last ys)"),
  ],
  [
    "an element that is asked for as in older programs",
    lines("main", "\txs [5, 7]", "\tn 1", '\tages(map<str, int>) ["Ann" -> 4]', "\tprint xs.(n)! (xs.0 or 1) (xs.(n + 1) or 2)", '\tprint (ages."Bob" or 3)'),
    ["removed `!`", "`xs.0` -> `xs get 0`", "`xs.(n + 1)` -> `xs get (n + 1)`", '`ages."Bob"` -> `ages get "Bob"`'],
    lines("main", "\txs [5, 7]", "\tn 1", '\tages(map<str, int>) ["Ann" -> 4]', "\tprint xs.(n) (xs get 0 or 1) (xs get (n + 1) or 2)", '\tprint (ages get "Bob" or 3)'),
  ],
  [
    "an element behind parentheses and under them",
    lines("main", '\tline "a=1;b=2"', "\txs [5, 7, 9]", "\tn 1", "\tfield(Grid<int>) Grid 2 2 7", "\tseen [true]", "\tprint (seen.(n) or false)", '\tfrom ((line split ";").0 or "") split "="', "\tprint (from.(1) or \"\") (xs.((n + 1) % xs.len) or 0) (field.(n, (n + 1) % 2) or 0)", '\tprint ((line split ";").1 or "")'),
    ['`(line split ";").0` -> `(line split ";") get 0`', "`from.(1)` -> `from get 1`", "`xs.((n + 1) % xs.len)` -> `xs get ((n + 1) % xs.len)`", "`field.(n, (n + 1) % 2)` -> `field get n ((n + 1) % 2)`"],
    lines("main", '\tline "a=1;b=2"', "\txs [5, 7, 9]", "\tn 1", "\tfield(Grid<int>) Grid 2 2 7", "\tseen [true]", "\tprint (seen get n or false)", '\tfrom ((line split ";") get 0 or "") split "="', "\tprint (from get 1 or \"\") (xs get ((n + 1) % xs.len) or 0) (field get n ((n + 1) % 2) or 0)", '\tprint ((line split ";") get 1 or "")'),
  ],
  [
    "an element of what a method gives, and one for an option",
    lines("fn pick names(list<str>):ref at(int) -> option<ref str>:ref<names>", "\tret names.(at)", "", "main", '\tbody "a"', '\tprint (body.lines.0 or "")', "\tif :name pick [body] 0", "\t\tprint name"),
    ["`names.(at)` -> `names get at`", "`body.lines.0` -> `(body.lines) get 0`"],
    lines("fn pick names(list<str>):ref at(int) -> option<ref str>:ref<names>", "\tret names get at", "", "main", '\tbody "a"', '\tprint ((body.lines) get 0 or "")', "\tif :name pick [body] 0", "\t\tprint name"),
  ],
  [
    "a struct that is open with all of its fields",
    lines("struct:open Point", "\tx(int)", "\ty(int):private 0", "", "struct:pub Box", "\tside(int):pub", "", "main", "\tprint (Point 1) (Box 2)"),
    ["`:open` -> `:pub`", "removed `:pub`"],
    lines("struct:pub Point", "\tx(int)", "\ty(int):private 0", "", "struct:pub Box", "\tside(int)", "", "main", "\tprint (Point 1) (Box 2)"),
  ],
  [
    "a number that always fits",
    lines("main", "\tb(u8) 200", "\tn b.to_int or 0 // wide", "\tprint n (b.to_u32 or 1)"),
    ["removed `or` (2 places)"],
    lines("main", "\tb(u8) 200", "\tn b.to_int // wide", "\tprint n (b.to_u32)"),
  ],
];

describe("synd fix", () => {
  for (const [title, before, notes, after] of kinds)
    test(
      title,
      () => {
        both({ "main.synd": before }, (ask, read) => {
          const first = ask("fix", "main.synd");
          for (const note of notes) expect(first.out).toContain(`: ${note}`);
          expect(first.out).toEndWith(", errors left: 0\n");
          expect(first.exit).toBe(0);
          expect(read("main.synd")).toBe(after);
          const second = ask("fix", "main.synd");
          expect(second).toEqual({ exit: 0, out: "fixed: 0, errors left: 0\n", err: "" });
          expect(read("main.synd")).toBe(after);
          return first;
        });
      },
      caseTimeoutMs,
    );

  for (const step of [2, 4, 8])
    test(
      `${step} spaces become Tabs`,
      () => {
        const one = " ".repeat(step);
        both({ "main.synd": lines("main", `${one}x 1`, `${one}if x > 0`, `${one}${one}print x`, "  // at the edge", `${one}print x`) }, (ask, read) => {
          const said = ask("fix", "main.synd");
          expect(read("main.synd")).toStartWith("main\n\tx 1\n\tif x > 0\n\t\tprint x\n");
          expect(said.exit).toBe(0);
          return [said, read("main.synd")];
        });
      },
      caseTimeoutMs,
    );

  test(
    "Tabs and spaces mixed; texts in triple quotes and lines inside of brackets",
    () => {
      const before = lines("main", "    if true", '        note """', "    as it is", '  """', "        sum (1 +", "                  2", "        )", "\t    print note sum");
      const after = lines("main", "\tif true", '\t\tnote """', "    as it is", '  """', "\t\tsum (1 +", "\t\t\t2", "\t\t)", "\t\tprint note sum");
      both({ "main.synd": before }, (ask, read) => {
        const said = ask("fix", "main.synd");
        expect(read("main.synd")).toBe(after);
        expect(said.out).toContain("main.synd:3: 8 spaces -> 2 tabs (3 places)\n");
        expect(said.exit).toBe(0);
        return said;
      });
    },
    caseTimeoutMs,
  );

  test(
    "`--dry-run` says the same and writes nothing",
    () => {
      const before = lines("main", "\tx True", "\ty True", "\tprint x y wrong");
      both({ "main.synd": before }, (ask, read) => {
        const said = ask("fix", "--dry-run", "main.synd");
        expect(said).toEqual({ exit: 1, out: "main.synd:2: `True` -> `true` (2 places)\nto fix: 2, errors left after that: 1; nothing is written\n", err: "" });
        expect(read("main.synd")).toBe(before);
        return said;
      });
    },
    caseTimeoutMs,
  );

  test(
    "the BOM, the ends of lines of Windows and the last line stay",
    () => {
      const before = '\uFEFFmain\r\n    x True\r\n    print (math.sqrt 4.0) x';
      both({ "main.synd": before }, (ask, read) => {
        const said = ask("fix", "main.synd");
        expect(read("main.synd")).toBe('\uFEFFuse std/math\r\n\r\nmain\r\n\tx true\r\n\tprint (math.sqrt 4.0) x');
        // Lines are counted as they were before the command.
        expect(said.out).toContain("main.synd:2: `True` -> `true`\n");
        expect(said.exit).toBe(0);
        return said;
      });
    },
    caseTimeoutMs,
  );

  test(
    "where there may be more than one reading, nothing is changed",
    () => {
      const before = lines("fn take xs(list<int>):own", "\tpass", "", "main", "\tys [1]", "\tfor i in 0..2", "\t\ttake ys", "\tif not ys.len == 1", "\t\tpass");
      both({ "main.synd": before }, (ask, read) => {
        const said = ask("fix", "main.synd");
        expect(said.out).toStartWith("fixed: 0, errors left: ");
        expect(said.exit).toBe(1);
        expect(read("main.synd")).toBe(before);
        return said;
      });
    },
    caseTimeoutMs,
  );

  test(
    "without arguments the whole project, with a folder its files, never a package",
    () => {
      const files = {
        "app/project.synx": lines("project", '  name "app"', '  entry "main.synd"', "deps", '  kit "path:../kit"'),
        "app/main.synd": lines("use lib", "use pkg/kit", "", "main", "\tlib.one", "\tkit.two"),
        "app/lib.synd": lines("fn:pub one", "\tx True", "\tprint x"),
        "app/aside/other.synd": lines("main", "\ty True", "\tprint y"),
        "kit/project.synx": lines("project", '  name "kit"', '  entry "kit.synd"'),
        "kit/kit.synd": lines("fn:pub two", "\tz True", "\tprint z"),
      };
      both(files, (ask, read) => {
        const inside = ask("fix", "app");
        expect(inside.out).toContain("app/lib.synd:2: `True` -> `true`\n");
        expect(inside.out).toContain("app/aside/other.synd:2: `True` -> `true`\n");
        expect(inside.out).toEndWith("fixed: 2, errors left: 1\n");
        expect(read("kit/kit.synd")).toBe(files["kit/kit.synd"]);
        expect(read("app/lib.synd")).toContain("x true");
        return inside;
      });
    },
    caseTimeoutMs,
  );

  test(
    "`check`, `run` and `build` offer it after their errors, and JSON carries the edits",
    () => {
      both({ "main.synd": lines("main", "\tx True", "\tprint x wrong") }, (ask) => {
        const said = [ask("check", "main.synd"), ask("run", "main.synd"), ask("build", "main.synd")];
        for (const one of said) expect(one.err).toEndWith("`synd fix main.synd` will fix 1 of them\n");
        const json = ask("check", "main.synd", "--diagnostic-format", "json");
        expect(json.err).not.toContain("synd fix");
        const [first, second] = json.err.trim().split("\n").map((line) => JSON.parse(line) as { fixes?: unknown });
        expect(first?.fixes).toEqual([{ line: 2, column: 4, length: 4, text: "true" }]);
        expect(second?.fixes).toBeUndefined();
        return [said, json];
      });
    },
    caseTimeoutMs,
  );

  const wrong = lines("fn:pub one", "\tx True", "\tprint x");
  const manifest = lines("project", '  name "app"', '  entry "main.synd"');

  test(
    "a junction that leads out of the project is not written through",
    () => {
      const files = { "app/project.synx": manifest, "app/main.synd": lines("use linked/lib", "", "main", "\tlib.one"), "shared/lib.synd": wrong };
      both(
        files,
        (ask, read) => {
          const said = [ask("fix", "app/main.synd"), ask("fix", "app")];
          for (const one of said) expect(one.out).toContain("app/linked/lib.synd: left as it is: it is not a file of the project\nfixed: 0, errors left: 1\n");
          expect(read("shared/lib.synd")).toBe(wrong);
          return said;
        },
        [["app/linked", "shared", "junction"]],
      );
    },
    caseTimeoutMs,
  );

  test.skipIf(!canLinkFiles())(
    "a link to a file outside is not written through (skipped where the account may not link files)",
    () => {
      const files = { "app/project.synx": manifest, "app/main.synd": lines("use lib", "", "main", "\tlib.one"), "shared/lib.synd": wrong };
      both(
        files,
        (ask, read) => {
          const said = [ask("fix", "app/main.synd"), ask("fix", "app/lib.synd")];
          for (const one of said) expect(one.out).toContain("app/lib.synd: left as it is: it is not a file of the project\n");
          expect(read("shared/lib.synd")).toBe(wrong);
          return said;
        },
        [["app/lib.synd", "shared/lib.synd", "file"]],
      );
    },
    caseTimeoutMs,
  );

  test(
    "a project that is opened through a junction is fixed as any other",
    () => {
      const files = { "real/project.synx": manifest, "real/main.synd": lines("use lib", "", "main", "\tlib.one"), "real/lib.synd": wrong };
      both(
        files,
        (ask, read, _home, askIn) => {
          const inside = askIn("via", "fix", "--dry-run");
          expect(inside.out).toBe("lib.synd:2: `True` -> `true`\nto fix: 1, errors left after that: 0; nothing is written\n");
          const said = ask("fix", "via");
          expect(said).toEqual({ exit: 0, out: "via/lib.synd:2: `True` -> `true`\nfixed: 1, errors left: 0\n", err: "" });
          expect(read("real/lib.synd")).toContain("x true");
          return said;
        },
        [["via", "real", "junction"]],
      );
    },
    caseTimeoutMs,
  );
});
