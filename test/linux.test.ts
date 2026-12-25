import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DiagError, renderDiag } from "../compiler/src/diag.ts";
import { findToolchain } from "../compiler/src/driver/toolchain.ts";
import { systems } from "../compiler/src/system.ts";
import { parseExpect } from "./expect.ts";
import { buildExe, buildTests } from "./synd.ts";
import { hasLinux, isLinux, linuxPath, readLines as read, runScript } from "./wsl.ts";

// The same programs as in conformance.test.ts and std-modules.test.ts, built here for Linux and run in WSL.
const root = join(import.meta.dir, "..");
const system = systems["linux-x64"];
const [part = 0, parts = 1] = (process.env.SYNDROM_TEST_PART ?? "0/1").split("/").map(Number);
const only = process.env.SYNDROM_TEST_ONLY;
const out = join(root, "out", `linux-${part}`);
// Cases with this first line are about something that Linux does not have.
const skipLine = "// only windows";
// Modules that are only for Windows so far.
const absent = /^use std\/(audio|gpu)$/m;

type Case = { id: string; folder: string; index: string };
type Run = { exit: number; stdout: string; stderr: string };

function sources(folder: string): string[] {
  const names = readdirSync(join(root, folder)).filter((name) => name.endsWith(".synd")).sort();
  const mine = names.map((name) => name.slice(0, -".synd".length)).filter((name, at) => (only ? name === only : at % parts === part));
  return mine.filter((name) => {
    const text = read(join(root, folder, `${name}.synd`));
    return !text.startsWith(skipLine) && !absent.test(text);
  });
}

// All cases of one call: starting WSL for each of them would take longer than running them.
async function runAll(cases: Case[], preload = ""): Promise<Map<string, Run>> {
  if (cases.length === 0) return new Map();
  const home = linuxPath(out);
  const lines = cases.map(({ id, folder, index }) => `${id}|${folder}|${index}\n`);
  writeFileSync(join(out, "cases"), lines.join(""));
  const script = [
    "one() {",
    `  IFS='|' read -r id folder index <<< "$1"`,
    `  exe="$work/\${id%%@*}"`,
    `  if [ "$folder" = - ]; then folder="$work/dir-$id"; mkdir -p "$folder"; fi`,
    `  cd "$folder" || exit`,
    `  if [ -n "$index" ]; then export SYNDROM_TEST="$index"; fi`,
    `  timeout -k 2 30 env LD_PRELOAD="$preload" "$exe" > "$work/$id.out" 2> "$work/$id.err" < /dev/null`,
    `  echo $? > "$work/$id.code"`,
    "}",
    "export -f one",
    // Looking for a program in the folders of Windows, which WSL adds, takes seconds.
    `export PATH=$(tr ':' '\\n' <<< "$PATH" | grep -v '^/mnt/' | paste -sd:)`,
    "export work=$(mktemp -d)",
    `cp "${home}"/*.elf "$work" && chmod +x "$work"/*.elf`,
    `export preload=${preload === "" ? "" : `"$work/${preload}"`}`,
    `tr '\\n' '\\0' < "${home}/cases" | xargs -0 -P 8 -I '{}' bash -c 'one "$1"' _ '{}'`,
    `cp "$work"/*.out "$work"/*.err "$work"/*.code "${home}"`,
    'rm -rf "$work"',
    "",
  ].join("\n");
  writeFileSync(join(out, "run.sh"), script);
  await runScript(join(out, "run.sh"));
  return new Map(
    cases.map(({ id }) => [id, { exit: Number(read(join(out, `${id}.code`))), stdout: read(join(out, `${id}.out`)), stderr: read(join(out, `${id}.err`)) }]),
  );
}

// Not more at once than the memory of the computer takes.
async function eachOf<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: 4 }, worker));
}

const explain = (error: unknown): string => (error instanceof DiagError ? error.diags.map(renderDiag).join("\n") : String(error));

const previousCwd = process.cwd();
beforeAll(() => {
  process.chdir(root);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
});
afterAll(() => process.chdir(previousCwd));

// On Linux itself conformance.test.ts and std-modules.test.ts do this.
test.skipIf(!hasLinux || isLinux)(
  "the programs from conformance/run work on Linux",
  async () => {
    const wrong: string[] = [];
    const cases: Case[] = [];
    const builds = sources("conformance/run").flatMap((name) => {
      const isDebugOnly = read(join(root, "conformance/run", `${name}.synd`)).startsWith("// only debug");
      return (isDebugOnly ? [false] : [false, true]).map((release) => ({ name, release }));
    });
    await eachOf(builds, async ({ name, release }) => {
      const id = `${name}-${release ? "release" : "debug"}.elf`;
      try {
        await buildExe(`conformance/run/${name}.synd`, join(out, id), { release, system });
        cases.push({ id, folder: linuxPath(root), index: "" });
      } catch (error) {
        wrong.push(`${id}: ${explain(error)}`);
      }
    });
    for (const [id, run] of await runAll(cases)) {
      const wanted = parseExpect(read(join(root, "conformance/run", `${id.replace(/-(debug|release)\.elf$/, "")}.expect`)));
      const isSaid = wanted.stderr === undefined ? run.stderr === "" : run.stderr.startsWith(wanted.stderr);
      if (run.exit === wanted.exit && run.stdout === wanted.stdout && isSaid) continue;
      wrong.push(`${id}: exit ${run.exit}\n${run.stdout.slice(-1000)}\n${run.stderr.slice(0, 1000)}`);
    }
    expect(wrong).toEqual([]);
  },
  600_000,
);

test.skipIf(!hasLinux || isLinux)(
  "the tests from conformance/std pass on Linux",
  async () => {
    const wrong: string[] = [];
    const cases: Case[] = [];
    const titles = new Map<string, string>();
    const builds = sources("conformance/std").flatMap((name) => [false, true].map((release) => ({ name, release })));
    await eachOf(builds, async ({ name, release }) => {
      const id = `${name}-${release ? "release" : "debug"}.elf`;
      try {
        const tests = await buildTests(`conformance/std/${name}.synd`, join(out, id), { release, system });
        tests.forEach((one, at) => {
          titles.set(`${id}@${at}`, one.title);
          cases.push({ id: `${id}@${at}`, folder: one.isIsolated ? "-" : linuxPath(root), index: `${at}` });
        });
      } catch (error) {
        wrong.push(`${id}: ${explain(error)}`);
      }
    });
    // Both builds of a file use the same ports, so they do not run at the same time.
    const isRelease = ({ id }: Case): boolean => id.includes("-release.elf");
    const runs = new Map([...(await runAll(cases.filter((one) => !isRelease(one)))), ...(await runAll(cases.filter(isRelease)))]);
    // Windows and WSL share the ports of the machine: what somebody else keeps busy is tried again a little later.
    for (let left = 5; left > 0; left--) {
      const busy = cases.filter(({ id }) => /port \d+ .*taken/.test(runs.get(id)?.stderr ?? ""));
      if (busy.length === 0) break;
      await Bun.sleep(3000);
      for (const one of [busy.filter((each) => !isRelease(each)), busy.filter(isRelease)]) {
        for (const [id, run] of await runAll(one)) runs.set(id, run);
      }
    }
    for (const [id, run] of runs) {
      if (run.exit !== 0) wrong.push(`${id} \`${titles.get(id)}\`: exit ${run.exit}\n${run.stdout.slice(-1000)}\n${run.stderr.slice(0, 1000)}`);
    }
    expect(wrong).toEqual([]);
  },
  600_000,
);

// What a signal cuts short is done again, and what has gone through in part is finished.
test.skipIf(!hasLinux || only !== undefined || part !== 0)(
  "the library bears signals in the middle of calls and transfer in parts",
  async () => {
    const { clang, linker } = findToolchain("linux");
    const preload = "interrupted.elf";
    const child = Bun.spawnSync([
      ...[clang, "--target=x86_64-unknown-linux-gnu", "-O1", "-shared", "-fPIC", "-nostdlib", "-fno-builtin", `-fuse-ld=${linker}`],
      ...[join(import.meta.dir, "interrupted.c"), "-o", join(out, preload)],
    ]);
    expect(child.stderr.toString()).toBe("");
    const cases: Case[] = [];
    await eachOf(["fs", "fs-tasks", "io", "zip", "log", "net", "proc", "proc-tasks", "https"], async (name) => {
      const id = `${name}-cut.elf`;
      const tests = await buildTests(`conformance/std/${name}.synd`, join(out, id), { release: true, system });
      tests.forEach((one, at) => cases.push({ id: `${id}@${at}`, folder: one.isIsolated ? "-" : linuxPath(root), index: `${at}` }));
    });
    const wrong = [...(await runAll(cases, preload))].filter(([, { exit }]) => exit !== 0);
    expect(wrong.map(([id, { exit, stderr }]) => `${id}: exit ${exit}\n${stderr.slice(0, 1000)}`)).toEqual([]);
  },
  600_000,
);

test.skipIf(!hasLinux || only !== undefined || part !== 0)("new threads wait until files are freed", async () => {
  await buildExe("test/few-files.synd", join(out, "few-files.elf"), { release: true, system });
  const script = `exe=$(mktemp) && cp "${linuxPath(out)}/few-files.elf" "$exe" && chmod +x "$exe" && (ulimit -n 40; "$exe"); code=$?; rm "$exe"; exit $code\n`;
  writeFileSync(join(out, "few-files.sh"), script);
  await runScript(join(out, "few-files.sh"));
}, 60_000);
