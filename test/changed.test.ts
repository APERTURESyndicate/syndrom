// `synd test --changed`: only the tests that an edit reaches. With SYND_SELF the compiler in `self/` has to choose the
// same ones.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calmNames } from "../compiler/src/driver/changed.ts";
import { compileTests } from "../compiler/src/driver/compile.ts";
import { reachTests } from "../compiler/src/llvm/reach.ts";
import { systems } from "../compiler/src/system.ts";
import { editOnce, randomFrom, readFiles, writeFiles, type Files } from "./random-edits.ts";
import { removeFolder } from "./remove.ts";

const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["typescript", [process.execPath, join(import.meta.dir, "..", "compiler", "src", "cli.ts")]]];
if (self) compilers.push(["syndrom", [self]]);

const timeoutMs = 240_000;
let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-changed-"));
});
afterAll(() => removeFolder(dir));

type Said = { exit: number | null; stdout: string; stderr: string };
// The names of the tests that have run, those that have failed, and how many were left out.
type Run = Said & { ok: string[]; failed: string[]; unchanged: number };

const start: Files = {
  "project.synx": 'project\n  name "app"\n  entry "main.synd"\n',
  "main.synd": `use parts
use std/fs

NOTE:const (embed_text "note.txt")
STEP:const 2

fn near a(int) -> int
	ret a + STEP

fn far a(int) -> int
	ret a * 3

fn nobody -> int
	ret 1

main
	print (near 1)

test "near"
	assert (near 1) == 3

test "far"
	assert (far 2) == 6

test "part"
	assert (parts.named "a") == "a!"

test "note"
	assert NOTE.len > 0

test "file"
	assert !(fs.exists:safe "nothing.txt" or true)

test "contract"
	one(dyn<parts.Loud>) (parts.Dog 2)
	assert (one say) == "woof woof"

test "values" a(int)<0..100>
	assert (far a) == a * 3
`,
  "parts.synd": `fn:pub named text(str) -> str
	ret "{text}!"

trait:pub Loud
	fn say self:ref -> str

struct:pub Dog
	times(int)

impl Loud for Dog
	fn say self:ref -> str
		ret (["woof"] repeat self.times) join " "

test "inside a part"
	assert (named "") == "!"
`,
  "note.txt": "hello\n",
  "tests/more.synd": `use parts

test "from the folder"
	assert (parts.named "b") == "b!"
`,
};

// The names of the functions of the system are in std/rights.synx, under `calm`.
test.each(["windows-x64", "linux-x64", "macos-arm64"] as const)("what a test takes from %s and ends the same way", (name) => {
  const calm = {
    "a number": "assert 1 + 1 == 2",
    "a map": 'all(map<str, int>)\n\tall set "a" 1\n\tprint "{all}"',
    floats: 'print "{math.sin 1.0} {1.5}"',
    "a sort": "all [3, 1, 2]\n\tall sort\n\tassert all == [1, 2, 3]",
    "a mistake": 'assert ("a" to_int).is_err',
  };
  const loud = {
    "a file": 'assert !(fs.exists:safe "x" or false)',
    text: 'assert (read_file:safe "x").is_err',
    environment: 'assert (env "NOPE").is_none',
    "the clock": "assert time.unix > 0",
    "a stopwatch": "watch time.start\n\tassert watch.elapsed_ms >= 0.0",
    "a pause": "sleep 1",
    chance: "assert (rand (1..3)) < 4",
    "a program": 'assert (proc.run:safe "nope" []).is_err',
  };
  const file = join(dir, "calm.synd");
  const blocks = Object.entries({ ...calm, ...loud }).map(([title, body]) => `test "${title}"\n\t${body}\n`);
  writeFileSync(file, `use std/fs\nuse std/math\nuse std/proc\nuse std/time\n\n${blocks.join("\n")}`);
  const system = systems[name];
  const { output, tests } = compileTests(file, { system, isTraced: true });
  const reached = reachTests(output.ll, tests, calmNames(system.family));
  expect(tests.filter((_, at) => reached[at]?.isCalm).map(({ title }) => title)).toEqual(Object.keys(calm));
});

describe.each(compilers)("%s", (name, command) => {
  async function synd(folder: string, args: string[], home = "home", env: Record<string, string> = {}): Promise<Run> {
    const child = Bun.spawn([...command, ...args], { cwd: folder, env: { ...process.env, SYND_HOME: join(dir, name, home), ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const named = (word: string): string[] => [...stdout.matchAll(new RegExp(`^${word} +(.*) \\(\\d+ ms\\)$`, "gm"))].map(([, title = ""]) => title);
    return { exit, stdout, stderr, ok: named("ok"), failed: named("FAIL"), unchanged: Number(/^(\d+) tests? ha(?:s|ve) not changed$/m.exec(stdout)?.[1] ?? 0) };
  }

  const all = ["inside a part", "near", "far", "part", "note", "file", "contract", "values", "from the folder"];

  test(
    "an edit runs the tests that reach it",
    async () => {
      const folder = join(dir, name, "app");
      let files = start;
      writeFiles(folder, files);
      const edit = (file: string, from: string, to: string): void => {
        const text = files[file]!;
        if (!text.includes(from)) throw new Error(`there is no ${from} in ${file}`);
        const next = { ...files, [file]: text.replace(from, to) };
        writeFiles(folder, next, files);
        files = next;
      };
      const changed = async (...args: string[]): Promise<string[]> => {
        const run = await synd(folder, ["test", "--changed", ...args]);
        expect(run).toMatchObject({ exit: 0, stderr: "", failed: [] });
        if (args.length === 0) expect(run.ok.length + run.unchanged).toBe(all.length);
        return run.ok;
      };
      expect(await changed()).toEqual(all);
      // This one asks the disk, so nobody knows what it will be told.
      const again = await synd(folder, ["test", "--changed"]);
      expect(again.stdout.replace(/\d+ ms/, "1 ms")).toBe("ok   file (1 ms)\n\npassed: 1, failed: 0\n8 tests have not changed\n");
      edit("main.synd", "a * 3\n\nfn nobody", "3 * a\n\nfn nobody");
      expect(await changed()).toEqual(["far", "file", "values"]);
      edit("main.synd", "ret 1", "ret 2");
      expect(await changed()).toEqual(["file"]);
      edit("main.synd", "use parts", "// A line more moves all the others.\n\nuse parts");
      expect(await changed()).toEqual(["file"]);
      edit("main.synd", "STEP:const 2", "STEP:const 2 + 0");
      expect(await changed()).toEqual(["file"]);
      edit("main.synd", "a + STEP", "STEP + a");
      expect(await changed()).toEqual(["near", "file"]);
      edit("note.txt", "hello", "hello again");
      expect(await changed()).toEqual(["note", "file"]);
      edit("parts.synd", '"{text}!"', '"{text clone}!"');
      expect(await changed()).toEqual(["inside a part", "part", "file", "from the folder"]);
      // Only the contract leads from the test to this body.
      edit("parts.synd", '["woof"] repeat self.times', '["woof", "woof"] take self.times');
      expect(await changed()).toEqual(["file", "contract"]);
      edit("main.synd", "assert (near 1) == 3", "assert 3 == (near 1)");
      expect(await changed()).toEqual(["near", "file"]);
      expect(await changed("main.synd")).not.toContain("from the folder");
      expect(await changed("--filter", "far")).toEqual([]);
      // Another seed and another way to build are other questions.
      expect(await changed("--seed", "7")).toEqual(all);
      expect(await changed("--seed", "7")).toEqual(["file"]);
      // Without the word everything runs.
      expect((await synd(folder, ["test"])).ok).toEqual(all);
    },
    timeoutMs,
  );

  test(
    "a test that has failed runs until it passes",
    async () => {
      const folder = join(dir, name, "failed");
      const wrong = { ...start, "main.synd": start["main.synd"]!.replace("(near 1) == 3", "(near 1) == 4") };
      writeFiles(folder, wrong);
      for (const count of [0, 7]) expect(await synd(folder, ["test", "--changed"], "failed")).toMatchObject({ exit: 1, failed: ["near"], unchanged: count });
      // One that was all right before, too.
      writeFiles(folder, start, wrong);
      expect(await synd(folder, ["test", "--changed"], "failed")).toMatchObject({ exit: 0, ok: ["near", "file"], failed: [] });
      writeFiles(folder, wrong, start);
      expect(await synd(folder, ["test"], "failed")).toMatchObject({ exit: 1, failed: ["near"] });
      writeFiles(folder, start, wrong);
      expect(await synd(folder, ["test", "--changed"], "failed")).toMatchObject({ exit: 0, ok: ["near", "file"], failed: [] });
    },
    timeoutMs,
  );

  test(
    "the warnings are said again, and what is kept may be spoiled",
    async () => {
      const folder = join(dir, name, "warned");
      writeFiles(folder, { "main.synd": 'main\n\tprint 1\n\tspare 1\n\ntest "one"\n\tassert true\n' });
      const first = await synd(folder, ["test", "main.synd"], "warned");
      expect(first.stderr).toContain("main.synd:3:2: warning[W2001]");
      const second = await synd(folder, ["test", "--changed", "main.synd"], "warned");
      expect({ exit: second.exit, stdout: second.stdout, stderr: second.stderr }).toEqual({ exit: 0, stdout: "1 test has not changed\n", stderr: first.stderr });
      const pages = join(dir, name, "warned", "checks");
      const ways: ((bytes: Uint8Array) => Uint8Array)[] = [(bytes) => bytes.slice(0, bytes.length / 2), () => new Uint8Array(0), (bytes) => bytes.with(bytes.length - 12, 7), () => new Uint8Array(3000).fill(99)];
      for (const way of ways) {
        for (const page of readdirSync(pages)) writeFileSync(join(pages, page), way(readFileSync(join(pages, page))));
        expect(await synd(folder, ["test", "--changed", "main.synd"], "warned")).toMatchObject({ exit: 0, ok: ["one"], unchanged: 0, stderr: first.stderr });
        expect(await synd(folder, ["test", "--changed", "main.synd"], "warned")).toMatchObject({ exit: 0, ok: [], unchanged: 1 });
      }
    },
    timeoutMs,
  );

  test("not together with --coverage", async () => {
    expect(await synd(dir, ["test", "--changed", "--coverage"])).toMatchObject({ exit: 2, stdout: "", stderr: expect.stringContaining("--coverage counts the lines of all the tests: take --changed away") });
  });

  test(
    "random edits: what is left out would have passed",
    async () => {
      const folder = join(dir, name, "random");
      const random = randomFrom(Number(process.env.SYNDROM_SEED ?? 1));
      const edits = (name === "typescript" ? 15 : 60) * Number(process.env.SYNDROM_EDITS ?? 1);
      writeFiles(folder, start);
      let now = readFiles(folder);
      let good = now;
      let left = 0;
      for (let count = 0; count < edits; ) {
        const edit = editOnce(now, random);
        if (!edit) continue;
        count++;
        writeFiles(folder, edit.files, now);
        now = edit.files;
        const [want, got] = await Promise.all([synd(folder, ["test"], "random-all"), synd(folder, ["test", "--changed"], "random")]);
        const about = { count, edit: edit.what, files: now };
        // A mistake in the second program ends the run before anything is counted.
        const isCounted = want.stdout.includes("\npassed: ");
        const passed = ({ ok, unchanged }: Run): number => (isCounted ? ok.length + unchanged : 0);
        expect({ ...about, exit: got.exit, stderr: got.stderr, failed: got.failed, passed: passed(got) }).toEqual({ ...about, exit: want.exit, stderr: want.stderr, failed: want.failed, passed: passed(want) });
        left += got.unchanged;
        if (want.exit === 0) good = now;
        else if (random.below(3) > 0) {
          writeFiles(folder, good, now);
          now = good;
        }
      }
      console.log(`${name}: ${edits} edits, ${left} tests left out`);
      expect(left).toBeGreaterThan(edits);
    },
    timeoutMs * 2,
  );
});
