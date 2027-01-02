// The packages of this repository: makes their archives in out/packages/, as `synd publish` would send them, puts them
// into a registry on this computer and runs their tests the way a stranger would get them.
//   bun tools/packages.ts [names …]
// SYND names the compiler; without it the one in TypeScript works.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { readManifest } from "../compiler/src/driver/project.ts";
import { packageRights } from "../compiler/src/packages/allow.ts";
import { collect } from "../compiler/src/packages/publish.ts";
import { showNeed } from "../compiler/src/packages/spec.ts";
import { integrityOf } from "../compiler/src/packages/store.ts";
import { packTar } from "../compiler/src/packages/tar.ts";
import { FakeRegistry } from "../test/fake-registry.ts";

const root = join(import.meta.dir, "..");
const from = join(root, "packages");
const out = join(root, "out", "packages");
const usual = process.env.SYND ? [process.env.SYND] : [process.execPath, join(root, "compiler", "src", "cli.ts")];

export type Tested = { name: string; passed: number; output: string; isGood: boolean };

type Room = { path: string; synd: string[]; env: Record<string, string> };

async function run({ synd, env }: Room, cwd: string, ...args: string[]): Promise<{ code: number; text: string }> {
  const child = Bun.spawn([...synd, ...args], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, text: stdout + stderr };
}

// A program in a README has to print the text that follows it.
export function examplesOf(readme: string): { code: string; printed: string }[] {
  return [...readme.matchAll(/```synd\n([\s\S]*?)```\s*```text\n([\s\S]*?)```/g)].map(([, code = "", printed = ""]) => ({ code, printed }));
}

export async function testPackages(wanted: string[] = [], synd = usual): Promise<Tested[]> {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const registry = new FakeRegistry();
  const path = mkdtempSync(join(tmpdir(), "synd-packages-"));
  const room: Room = { path, synd, env: { SYND_HOME: join(path, "home"), SYND_REGISTRY: registry.address } };
  try {
    const names = readdirSync(from).filter((name) => existsSync(join(from, name, "project.synx")));
    for (const folder of names) {
      const { name, version, language, deps } = readManifest(join(from, folder));
      const archive = gzipSync(packTar(collect(join(from, folder)).files), { level: 9 });
      writeFileSync(join(out, `${folder}-${version}.tar.gz`), archive);
      const needs = deps.flatMap((dep) => ("need" in dep ? [showNeed(dep.need).split(" ")] : []));
      registry.put(name, { version, language, deps: Object.fromEntries(needs) }, archive);
      if (registry.packages.get(name)?.[0]?.integrity !== integrityOf(archive)) throw new Error(`${name}: the registry has another archive`);
    }
    const queue = names.filter((name) => wanted.length === 0 || wanted.includes(name));
    const tested: Tested[] = [];
    const worker = async (): Promise<void> => {
      for (let folder = queue.shift(); folder; folder = queue.shift()) tested.push(await testOne(folder, room));
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return tested.sort((a, b) => (a.name < b.name ? -1 : 1));
  } finally {
    await registry.stop();
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function testOne(folder: string, room: Room): Promise<Tested> {
  const place = join(room.path, folder);
  cpSync(join(from, folder), place, { recursive: true, filter: (path) => !/[\\/]out$|synd\.lock\.synx$/.test(path) });
  const { name } = readManifest(place);
  const said: string[] = [];
  let isGood = true;
  let passed = 0;
  const step = async (cwd: string, ...args: string[]): Promise<string> => {
    const { code, text } = await run(room, cwd, ...args);
    if (code !== 0) isGood = false;
    said.push(`synd ${args.join(" ")}: exit ${code}\n${text}`);
    return text.replaceAll("\r\n", "\n");
  };
  const mustPass = (what: string, isRight: boolean): void => {
    if (isRight) return;
    isGood = false;
    said.push(what);
  };
  await step(place, "install");
  await step(place, "fmt", "--check", "src");
  await step(place, "check", "--deny-warnings");
  const text = await step(place, "test");
  passed = [...text.matchAll(/^ok /gm)].length;
  mustPass("the package has no tests", passed > 0);
  await step(place, "publish", "--dry-run");

  // Somebody else's project, with the examples of the README.
  const other = join(room.path, `${folder}-user`);
  mkdirSync(other);
  writeFileSync(join(other, "project.synx"), 'project\n  name "user"\n  entry "main.synd"\n');
  writeFileSync(join(other, "main.synd"), "main\n\tprint 1\n");
  await step(other, "add", name, "--allow", packageRights.join(","));
  const examples = examplesOf(await Bun.file(join(place, "README.md")).text());
  mustPass("README.md has no example with its output", examples.length > 0);
  for (const { code, printed } of examples) {
    writeFileSync(join(other, "main.synd"), code);
    const { code: exit, text: given } = await run({ ...room, env: { ...room.env, NO_COLOR: "", FORCE_COLOR: "1" } }, other, "run");
    mustPass(`an example of README.md: exit ${exit}\n${given}\nand README.md says\n${printed}`, exit === 0 && given.replaceAll("\r\n", "\n") === printed);
  }
  return { name, passed, output: said.join("\n"), isGood };
}

if (import.meta.main) {
  const tested = await testPackages(process.argv.slice(2));
  for (const { name, passed, output, isGood } of tested) {
    console.log(`${isGood ? "ok  " : "FAIL"} ${name} ${passed}`);
    if (!isGood) console.log(output);
  }
  console.log(`${tested.length} packages, archives in ${out}`);
  process.exit(tested.every(({ isGood }) => isGood) ? 0 : 1);
}
