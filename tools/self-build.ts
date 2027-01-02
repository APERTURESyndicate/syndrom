// The compiler in TypeScript builds the one in Syndrom, that one builds itself, and the result builds itself again.
// All three have to be the same file, byte by byte:  bun tools/self-build.ts [--debug]
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { exe } from "./self-check.ts";

const root = join(import.meta.dir, "..");
const folder = join(root, "out", "self");
const mode = process.argv.includes("--debug") ? [] : ["--release"];

function build(name: string, compiler: string[], out: string): string {
  const start = performance.now();
  // Every one is compiled from the beginning: nothing comes from what an earlier build has kept.
  const home = mkdtempSync(join(tmpdir(), "synd-home-"));
  const child = Bun.spawnSync([...compiler, "build", "main.synd", ...mode, "--out", out], { cwd: join(root, "self"), env: { ...process.env, SYND_HOME: home } });
  rmSync(home, { recursive: true, force: true });
  if (child.exitCode !== 0) {
    console.error(`${name}: exit ${child.exitCode}\n${child.stdout}${child.stderr}`);
    process.exit(1);
  }
  console.log(`${name}: ${((performance.now() - start) / 1000).toFixed(1)} s, ${statSync(out).size} bytes`);
  return out;
}

// A program for Windows says in its properties what its file is called, so all three have one name.
const placeOf = (generation: string): string => {
  mkdirSync(join(folder, generation), { recursive: true });
  return join(folder, generation, basename(exe));
};

const first = build("TypeScript builds Syndrom", [process.execPath, join(root, "compiler", "src", "cli.ts")], exe);
const second = build("Syndrom builds itself", [first], placeOf("second"));
const third = build("and once more", [second], placeOf("third"));
const [one, two, three] = [first, second, third].map((path) => readFileSync(path)) as [Buffer, Buffer, Buffer];
if (!one.equals(two) || !two.equals(three)) {
  console.error("the files differ");
  process.exit(1);
}
console.log("all three files are identical");
