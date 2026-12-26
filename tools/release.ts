// Puts a compiler that needs nothing of this repository into out/release/: the compiler in TypeScript builds the one in
// Syndrom, that one builds itself, and the library, the documentation and the extension for VS Code go beside it.
//   bun run build [--llvm]
// With --llvm the programs of LLVM that it starts are copied too (about 180 MB); otherwise LLVM has to be installed.
import { cpSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { findToolchain } from "../compiler/src/driver/toolchain.ts";
import { hostSystem } from "../compiler/src/system.ts";

const root = join(import.meta.dir, "..");
const { version } = (await Bun.file(join(root, "package.json")).json()) as { version: string };
const suffix = process.platform === "win32" ? ".exe" : "";
const folder = join(root, "out", "release", `syndrom-${version}-${hostSystem.name}`);
const own = join(folder, `synd${suffix}`);

// Nothing comes from what an earlier build has kept, and nothing of this one stays.
const home = mkdtempSync(join(tmpdir(), "synd-home-"));

function run(what: string, command: string[], cwd = root): string {
  const child = Bun.spawnSync(command, { cwd, env: { ...process.env, SYND_HOME: home } });
  if (child.exitCode === 0) return child.stdout.toString();
  console.error(`${what}: exit ${child.exitCode}\n${child.stdout}${child.stderr}`);
  process.exit(1);
}

rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
// Under the same name: a program for Windows carries its own in its properties.
const firstFolder = join(root, "out", "release", "first");
const first = join(firstFolder, `synd${suffix}`);
mkdirSync(firstFolder, { recursive: true });
run("TypeScript builds Syndrom", [process.execPath, "compiler/src/cli.ts", "build", "self/main.synd", "--release", "--out", first]);
run("Syndrom builds itself", [first, "build", "self/main.synd", "--release", "--out", own]);
if (!readFileSync(first).equals(readFileSync(own))) {
  console.error("the compiler built by itself came out different");
  process.exit(1);
}
rmSync(firstFolder, { recursive: true, force: true });
for (const part of ["std", "runtime"]) cpSync(join(root, part), join(folder, "lib", part), { recursive: true, filter: (path) => !path.endsWith(".ts") });
// `synd new` gives it to every project, and looks for it beside the library.
cpSync(join(root, "docs", "ai-card.md"), join(folder, "lib", "docs", "ai-card.md"));
cpSync(join(root, "README.md"), join(folder, "README.md"));
// What the README sends to; the plans of the work are of no use there.
cpSync(join(root, "docs"), join(folder, "docs"), { recursive: true, filter: (path) => basename(path) !== "plans" });
cpSync(join(root, "editors"), join(folder, "editors"), { recursive: true });
if (process.argv.includes("--llvm")) {
  const beside = join(folder, "llvm");
  mkdirSync(beside);
  const tools = (["windows", "linux", "macos", "wasm"] as const).map(findToolchain);
  const [{ clang }] = tools as [(typeof tools)[number]];
  cpSync(clang, join(beside, basename(clang)), { dereference: true });
  // The linkers are one program that looks at its own name: one file on the disk under every name.
  const lld = join(beside, `lld${suffix}`);
  cpSync(join(dirname(clang), `lld${suffix}`), lld, { dereference: true });
  for (const { linker } of tools) linkSync(lld, join(beside, basename(linker)));
  cpSync(join(root, "tools", "llvm-license.txt"), join(beside, "LICENSE.TXT"));
}

// Away from the repository, where only what lies beside the compiler can help it.
const elsewhere = join(process.env.TEMP ?? "/tmp", `synd-release-${process.pid}`);
mkdirSync(elsewhere, { recursive: true });
await Bun.write(join(elsewhere, "hello.synd"), 'main\n\tprint "hello"\n');
const moved = join(elsewhere, "synd");
cpSync(folder, moved, { recursive: true });
const said = run("check", [join(moved, `synd${suffix}`), "run", "hello.synd"], elsewhere);
rmSync(elsewhere, { recursive: true, force: true });
rmSync(home, { recursive: true, force: true });
if (said.trim() !== "hello") {
  console.error(`check: ${said}`);
  process.exit(1);
}
console.log(`${folder}\n${(statSync(own).size / 1024 / 1024).toFixed(1)} MB and the library`);
