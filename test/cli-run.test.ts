import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInHiddenConsole } from "./hidden-console.ts";
import { isWindows } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

const caseTimeoutMs = 60_000;

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-run-"));
});
afterAll(() => removeFolder(dir));

// What is in a folder; nothing when it has just been removed.
function listed(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

// A folder to run in and an empty one for the temporary files, so that anything left behind is seen.
function freshRun(name: string, text: string): { cwd: string; temp: string; env: { TEMP: string; TMP: string } } {
  const cwd = mkdtempSync(join(dir, "run-"));
  const temp = mkdtempSync(join(dir, "temp-"));
  writeFileSync(join(cwd, name), text);
  return { cwd, temp, env: { TEMP: temp, TMP: temp } };
}

test(
  "run: programs with the same name do not interfere and leave nothing behind",
  async () => {
    const runs = await Promise.all(
      Array.from({ length: 8 }, async (_, at) => {
        const own = freshRun("same.synd", `main\n\tprint ${at}\n\tret ${at}\n`);
        const child = Bun.spawn([...command, "run", "same.synd"], {
          cwd: own.cwd,
          env: { ...process.env, ...own.env },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exit] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { exit, stdout, stderr, temp: readdirSync(own.temp), files: readdirSync(own.cwd) };
      }),
    );
    expect(runs).toEqual(
      runs.map((_, at) => ({ exit: at, stdout: `${at}\n`, stderr: "", temp: [], files: ["same.synd"] })),
    );
  },
  caseTimeoutMs,
);

test(
  "`exit` does not wait forever for a task that will not stop by itself",
  async () => {
    const own = freshRun("spin.synd", 'fn spin\n\tn 0\n\twhile n >= 0\n\t\tn = (n + 1) max 1\n\t\tif n > 1000\n\t\t\tn = 0\n\nmain\n\tdefer print "main"\n\ttask:parallel\n\t\tspin\n\texit 6\n');
    const child = Bun.spawn([...command, "run", "spin.synd"], { cwd: own.cwd, env: { ...process.env, ...own.env }, stdout: "pipe", stderr: "pipe" });
    const [stderr, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect({ stderr, exit }).toEqual({ stderr: "", exit: 6 });
  },
  caseTimeoutMs,
);

test(
  "a trap lets another thread finish what it is printing",
  async () => {
    const own = freshRun(
      "flood.synd",
      'fn flood text(str)\n\tprint text\n\n' +
        'main\n\ttext "0123456789abcde\\n" repeat 1000000\n\ttalker task:parallel flood text\n' +
        '\tcount(u8):input ""\n\t_small count + 255\n\tawait talker or unit\n',
    );
    const child = Bun.spawn([...command, "run", "flood.synd"], {
      cwd: own.cwd,
      env: { ...process.env, ...own.env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = child.stdout.getReader();
    let size = (await reader.read()).value?.length ?? 0;
    // The other thread is in the middle of its text, and nobody reads it while the program traps.
    child.stdin.write("1\n");
    child.stdin.end();
    await Bun.sleep(100);
    for (let next = await reader.read(); !next.done; next = await reader.read()) size += next.value.length;
    const [stderr, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect({ size, stderr, exit }).toEqual({ size: 16_000_001, stderr: "trap: integer overflow at flood.synd:8:9\n", exit: 101 });
  },
  caseTimeoutMs,
);

test.skipIf(!isWindows)(
  "run: Ctrl+C ends the program, the folder is removed, a second copy does not interfere",
  async () => {
    // Neither of the two ends before its Ctrl+C. Output that is no console leaves the program when it sleeps.
    const own = freshRun("twice.synd", 'main\n\tprint "ready"\n\tloop\n\t\tsleep 10\n');
    const job = { cmd: [...command, "run", "twice.synd"], cwd: own.cwd, env: own.env };
    const names: string[] = [];
    const watch = setInterval(() => {
      for (const folder of readdirSync(own.temp)) {
        if (folder.startsWith("syndrom-run-")) names.push(...listed(join(own.temp, folder)));
      }
    }, 5);
    const runs = await Promise.all([1, 2].map(() => runInHiddenConsole({ ...job, ctrlCAt: { text: "ready" } })));
    clearInterval(watch);
    expect(runs.map((run) => [run.stdout, run.stderr])).toEqual([
      ["ready\n", ""],
      ["ready\n", ""],
    ]);
    // The linker writes into a neighbour of the .exe first.
    expect(new Set(names.filter((name) => !name.includes(".tmp")))).toEqual(new Set(["twice.exe"]));
    expect(readdirSync(own.temp)).toEqual([]);
  },
  caseTimeoutMs,
);

test.skipIf(!isWindows)(
  "run: Ctrl+C during the build does not start the program and leaves no folders",
  async () => {
    const own = freshRun("early.synd", '!script\nprint "started"\n');
    const cmd = [...command, "run", "early.synd"];
    const run = await runInHiddenConsole({ cmd, cwd: own.cwd, env: own.env, ctrlCAt: { folder: own.temp } });
    expect(run).toMatchObject({ exit: 130, stdout: "", stderr: "" });
    expect(readdirSync(own.temp)).toEqual([]);
  },
  caseTimeoutMs,
);

test(
  "build: a secret from an included .synx does not get into the program, even when a record next to it is read at run time",
  async () => {
    const program = "use app.synx\n\nmain\n\tall map<str, int>:from app.prices\n\tprint all\n";
    const own = freshRun("shop.synd", program);
    writeFileSync(join(own.cwd, "app.synx"), 'token:secret "tajna-8841"\nprices\n  tea 3\n  milk 2\n');
    const build = Bun.spawnSync([...command, "build", "shop.synd", "--out", "shop.exe"], { cwd: own.cwd, env: { ...process.env, ...own.env } });
    expect(build.stderr.toString()).toBe("");
    const exe = join(own.cwd, "shop.exe");
    expect(Bun.spawnSync([exe]).stdout.toString()).toBe("{tea -> 3, milk -> 2}\n");
    const bytes = readFileSync(exe);
    expect([bytes.includes("milk"), bytes.includes("tajna-8841")]).toEqual([true, false]);
  },
  caseTimeoutMs,
);
