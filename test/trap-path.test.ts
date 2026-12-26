// What a build without --release says under a trap: which calls have led to it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostSystem } from "../compiler/src/system.ts";
import { runExe } from "./run-exe.ts";
import { buildExe, testFile } from "./synd.ts";

const root = join(import.meta.dir, "..");
const timeoutMs = 30_000;
let folder = "";
const previousCwd = process.cwd();

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "synd-path-"));
  process.chdir(folder);
});
afterAll(() => {
  process.chdir(root);
  rmSync(folder, { recursive: true, force: true });
  process.chdir(previousCwd);
});

async function saidBy(name: string, lines: string[], release = false): Promise<string[]> {
  writeFileSync(`${name}.synd`, `${lines.join("\n")}\n`);
  const exe = join(folder, `${name}${release ? "-release" : ""}${hostSystem.exe}`);
  await buildExe(`${name}.synd`, exe, { release });
  const run = await runExe(exe, { timeoutMs: 20_000 });
  expect(run.exit).toBe(101);
  return run.stderr.toString("utf8").replaceAll("\r\n", "\n").trimEnd().split("\n");
}

const share = ["fn share total(int) count(int) -> int", "\tret total / count", ""];

describe("the path to a trap", () => {
  const calls = [...share, "fn turn round(int) -> int", "\tret share 10 (round - 1)", "", "main", "\tprint (turn 1)"];

  test(
    "every call, the last one first",
    async () => {
      expect(await saidBy("calls", calls)).toEqual([
        "trap: division by zero at calls.synd:2:6",
        "  in share, called at calls.synd:5:6",
        "  in turn, called at calls.synd:8:9",
      ]);
    },
    timeoutMs,
  );

  test(
    "a build with --release says only the place",
    async () => {
      expect(await saidBy("calls", calls, true)).toEqual(["trap: division by zero at calls.synd:2:6"]);
    },
    timeoutMs,
  );

  test(
    "in main itself there is nothing to add",
    async () => {
      expect(await saidBy("plain", ["main", "\tcount args.len - 1", "\tprint (10 / count)", "", "fn args -> list<int>", "\tret [1]"])).toEqual(["trap: division by zero at plain.synd:3:9"]);
    },
    timeoutMs,
  );

  test(
    "a call that is over leaves the path, and so does one that ends early",
    async () => {
      const lines = [...share, "fn quick n(int) -> int", "\tif n > 0", "\t\tret n", "\tret 0", "", "fn turn -> int", "\ta quick 1", "\tb quick 0", "\tret share a b", "", "main", "\tprint turn"];
      expect(await saidBy("over", lines)).toEqual(["trap: division by zero at over.synd:2:6", "  in share, called at over.synd:12:6", "  in turn, called at over.synd:15:8"]);
    },
    timeoutMs,
  );

  test(
    "a function without a name is told by the one around it, and the library stands between them",
    async () => {
      const lines = [...share, "fn all xs(list<int>) -> list<int>", "\tret xs map (fn x(int) => share 6 x)", "", "main", "\tprint (all [1, 0])"];
      expect(await saidBy("nameless", lines)).toEqual([
        "trap: division by zero at nameless.synd:2:6",
        "  in share, called at nameless.synd:5:27",
        "  in a function in all, called at nameless.synd:5:6",
        "  in all, called at nameless.synd:8:9",
      ]);
    },
    timeoutMs,
  );

  test(
    "what falls while a value is released",
    async () => {
      const lines = [...share, "struct Pet", "\tage(int)", "", "impl Drop for Pet", "\tfn drop self:mut", "\t\tprint (share 1 self.age)", "", "main", "\tif true", "\t\t_pet Pet 0", "\tprint 1"];
      const said = await saidBy("released", lines);
      expect(said[0]).toBe("trap: division by zero at released.synd:2:6");
      expect(said[1]).toBe("  in share, called at released.synd:9:10");
      expect(said.slice(2)).toEqual(["  in Pet.drop, called at released.synd:12:5"]);
    },
    timeoutMs,
  );

  test(
    "the same call again and again is said once",
    async () => {
      const lines = ["fn down n(int) -> int", "\tif n == 0", "\t\tret 1 / n", "\tret (down (n - 1)) + 1", "", "main", "\tprint (down 1000)"];
      expect(await saidBy("down", lines)).toEqual([
        "trap: division by zero at down.synd:3:7",
        "  in down, called at down.synd:4:7",
        "  and 999 more calls like this",
        "  in down, called at down.synd:7:9",
      ]);
    },
    timeoutMs,
  );

  test(
    "of a long path the first 16 calls",
    async () => {
      const lines = ["fn even n(int) -> bool", "\tif n == 0", "\t\tret 1 / n == 1", "\tret odd (n - 1)", "", "fn odd n(int) -> bool", "\tret even (n - 1)", "", "main", "\tprint (even 100)"];
      const said = await saidBy("long", lines);
      expect(said).toHaveLength(18);
      expect(said.slice(0, 3)).toEqual(["trap: division by zero at long.synd:3:7", "  in even, called at long.synd:7:6", "  in odd, called at long.synd:4:6"]);
      expect(said[17]).toBe("  and 85 more calls");
    },
    timeoutMs,
  );

  test(
    "the end of the stack",
    async () => {
      const lines = ["fn deep n(int) -> int", "\tif n < 0", "\t\tret 0", "\tret (deep (n + 1)) + 1", "", "main", "\tprint (deep 0)"];
      const said = await saidBy("deep", lines);
      expect(said.slice(0, 2)).toEqual(["trap: stack overflow in deep at deep.synd:1:4", "  in deep, called at deep.synd:4:7"]);
      expect(said[2]).toMatch(/^ {2}and \d+ more calls like this$/);
      expect(said.slice(3)).toEqual(["  in deep, called at deep.synd:7:9"]);
    },
    timeoutMs,
  );

  test(
    "each task has a path of its own",
    async () => {
      const lines = [
        "fn work n(int) -> int",
        "\tsleep (5 * n)",
        '\tassert n != 2, "two"',
        "\tret n",
        "",
        "fn begin n(int) -> int",
        "\tret work n",
        "",
        "main",
        "\tjobs(list<task<int>>) []",
        "\tfor n in 1..3",
        "\t\tjobs add (task begin n)",
        "\tfor job in jobs:own",
        "\t\tprint (await job or 0)",
      ];
      expect(await saidBy("tasks", lines)).toEqual(["trap: assertion failed: two at tasks.synd:3:2", "  in work, called at tasks.synd:7:6", "  in begin, called at tasks.synd:12:18"]);
    },
    timeoutMs,
  );
});

test(
  "a test that fails shows the path too",
  async () => {
    writeFileSync("cases.synd", [...share, 'test "falls"', "\tassert (share 1 0) == 1", ""].join("\n"));
    const { failed } = await testFile("cases.synd", false);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain("trap: division by zero at cases.synd:2:6");
    expect(failed[0]).toContain("in share, called at cases.synd:5:10");
  },
  timeoutMs,
);
