// The promise that what is published goes on building: takes every package of the registry, the newest version of each, and
// runs its own tests with this compiler. Goes before every release.
//   bun tools/published.ts [names …]
// SYND names the compiler; without it the one in TypeScript works.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageRights } from "../compiler/src/packages/allow.ts";

const root = join(import.meta.dir, "..");
const synd = process.env.SYND ? [process.env.SYND] : [process.execPath, join(root, "compiler", "src", "cli.ts")];
const registry = (process.env.SYND_REGISTRY || "https://syndrom.aperturesyndicate.com").replace(/\/+$/, "");
const pageSize = 50;
const atOnce = 3;

type Listed = { name: string; latestVersion: string };

async function listPublished(): Promise<Listed[]> {
  const all: Listed[] = [];
  for (;;) {
    const answer = await fetch(`${registry}/api/packages?limit=${pageSize}&offset=${all.length}`, { signal: AbortSignal.timeout(20_000) });
    if (!answer.ok) throw new Error(`the registry answered ${answer.status}`);
    const { total, packages } = (await answer.json()) as { total: number; packages: Listed[] };
    all.push(...packages);
    if (packages.length === 0 || all.length >= total) return all;
  }
}

async function run(cwd: string, home: string, ...args: string[]): Promise<{ code: number; text: string }> {
  const child = Bun.spawn([...synd, ...args], { cwd, env: { ...process.env, SYND_HOME: home, SYNDROM_ASK: "1" }, stdin: new Blob(["y\n"]), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, text: stdout + stderr };
}

const room = mkdtempSync(join(tmpdir(), "synd-published-"));
const wanted = process.argv.slice(2);
const queue = (await listPublished()).filter(({ name }) => wanted.length === 0 || wanted.includes(name));
const failed: string[] = [];

async function testOne({ name, latestVersion }: Listed): Promise<void> {
  const folder = name.replace("@", "").replace("/", "-");
  const [home, user, place] = [join(room, `${folder}-home`), join(room, `${folder}-user`), join(room, folder)];
  mkdirSync(user);
  writeFileSync(join(user, "project.synx"), 'project\n  name "user"\n  entry "main.synd"\n');
  writeFileSync(join(user, "main.synd"), "main\n\tprint 1\n");
  const steps = [await run(user, home, "add", name, "--allow", packageRights.join(","))];
  if (steps[0]?.code === 0) {
    cpSync(join(home, "packages", ...name.split("/"), latestVersion), place, { recursive: true });
    // A published package does not say what its own packages may do.
    steps.push(await run(place, home, "install"), await run(place, home, "allow"), await run(place, home, "test"));
  }
  const isGood = steps.length === 4 && steps.every(({ code }) => code === 0);
  console.log(`${isGood ? "ok  " : "FAIL"} ${name} ${latestVersion}`);
  if (isGood) return;
  failed.push(name);
  console.log(steps.map(({ code, text }) => `exit ${code}\n${text}`).join("\n"));
}

try {
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) await testOne(next);
  };
  await Promise.all(Array.from({ length: atOnce }, worker));
} finally {
  rmSync(room, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
if (failed.length > 0) {
  console.error(`do not build any more: ${failed.join(", ")}`);
  process.exit(1);
}
