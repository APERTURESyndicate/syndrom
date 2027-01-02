// How long the second `synd check` of a big project takes: bun tools/check-speed.ts [synd] [--rounds N] [--doc]
// Everything is made in a folder that goes away at the end. `--doc` writes the table to docs/speed.md.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, version } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client, uriOf } from "./lsp-client.ts";

const args = process.argv.slice(2);
const at = args.indexOf("--rounds");
const rounds = at < 0 ? 5 : Number(args.splice(at, 2)[1]);
const isDoc = args.includes("--doc");
const root = join(import.meta.dir, "..");
const synd = resolve(args.find((one) => !one.startsWith("--")) ?? join(root, "self/out", process.platform === "win32" ? "synd.exe" : "synd"));
const dir = mkdtempSync(join(tmpdir(), "synd-speed-"));

// `edit` is a file, and in it the function that gets another body.
type Project = { name: string; folder: string; entry: string; lines: number; edit: { file: string; head: string }; hasTests: boolean };

// Modules that use each other, with structures, closures, maps and a test in each.
function generated(name: string, files: number, perFile: number): Project {
  const folder = join(dir, name);
  let lines = 0;
  const put = (file: string, text: string): void => {
    lines += text.split("\n").length - 1;
    mkdirSync(dirname(join(folder, file)), { recursive: true });
    writeFileSync(join(folder, file), text);
  };
  put("project.synx", 'project\n  name "large"\n  version "1.0.0"\n  language "1.0"\n  entry "src/main.synd"\n');
  for (let file = 0; file < files; file++) {
    const uses = [file - 1, file - 2, file - 7].filter((one) => one >= 0);
    let text = `${uses.map((one) => `use src/m${one}\n`).join("")}\nLIMIT:const ${100 + file}\n\n`;
    text += `enum:pub Move\n\tStep dx(int)\n\tWait\n\tSay text(str)\n\nstruct:pub Unit\n\tname(str)\n\thp(int)\n\n`;
    text += `impl Unit\n\tfn:pub hurt self:mut amount(int)\n\t\tself.hp = (self.hp - amount) max 0\n\n\tfn:pub label self:ref -> str\n\t\tret "{self.name}: {self.hp}"\n\n`;
    for (let id = 0; id < perFile; id++) {
      const other = uses[id % Math.max(uses.length, 1)];
      const call = other !== undefined && id > 0 ? `m${other}.f${id - 1} (n + 1)` : `n + ${id}`;
      const bodies = [
        `\ttotal 0\n\tfor i in 0..n\n\t\tif i % 3 == 0\n\t\t\ttotal += i * ${id + 1}\n\t\telif i > LIMIT\n\t\t\tbreak\n\t\telse\n\t\t\ttotal -= 1\n\tret total + (${call}) % 1000`,
        `\tunits(list<Unit>) []\n\tfor i in 1..n\n\t\tunits add (Unit "u{i}" (i * 10))\n\tfor one:mut in units\n\t\tone hurt ${id}\n\tsum 0\n\tfor one:ref in units\n\t\tsum += one.hp + one.label.len\n\tret sum + (${call}) % 7`,
        `\tmove Move.Step n\n\tif n > 10\n\t\tmove = Move.Say "far {n}"\n\tans match move\n\t\tMove.Step dx -> dx * 2\n\t\tMove.Wait -> 0\n\t\tMove.Say text -> text.len\n\tret ans + (${call}) % 11`,
        `\tnames(map<str, int>)\n\tfor i, word in ["a", "b", "c"]\n\t\tnames set (word clone) (n + i)\n\tlow (names get_clone "a") or 0\n\tpicked ([3, 1, 2] | filter <x > ${id % 3}> | map (fn x(int) => x * n))\n\tret low + picked.len + (${call}) % 13`,
      ];
      text += `// Number ${id}.\nfn:pub f${id} n(int) -> int\n${bodies[id % 4]}\n\n`;
    }
    put(`src/m${file}.synd`, `${text}test "module ${file}"\n\tassert (f0 2) != 1_000_000\n`);
  }
  put("src/main.synd", `use src/m${files - 1}\n\nmain\n\tprint (m${files - 1}.f1 3)\n`);
  return { name: `generated, ${files} files`, folder, entry: "src/main.synd", lines, edit: { file: `src/m${Math.floor(files / 2)}.synd`, head: "fn:pub f0 " }, hasTests: true };
}

function compiler(): Project {
  const folder = join(dir, "self");
  cpSync(join(root, "self"), folder, { recursive: true, filter: (path) => !/[\\/]out$/.test(path) });
  const sources = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".synd"));
  const lines = sources.reduce((sum, name) => sum + readFileSync(join(folder, name), "utf8").split("\n").length - 1, 0);
  return { name: "the compiler itself, `self/`", folder, entry: "main.synd", lines, edit: { file: "check/calls.synd", head: "fn no_method" }, hasTests: false };
}

async function run(folder: string, given: string[], mode = ""): Promise<{ ms: number; said: string }> {
  const from = performance.now();
  const child = Bun.spawn([synd, ...given], { cwd: folder, env: { ...process.env, SYND_HOME: join(dir, "home"), SYNDROM_AGAIN: mode }, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const ms = performance.now() - from;
  if (exit !== 0) throw new Error(`${given.join(" ")}: ${exit}\n${out}${err}`);
  return { ms, said: out + err };
}

const best = async (work: (round: number) => Promise<number>): Promise<number> => {
  let least = Infinity;
  for (let round = 1; round <= rounds; round++) least = Math.min(least, await work(round));
  return least;
};

async function measure(project: Project): Promise<string[]> {
  const { folder, entry, edit } = project;
  const file = join(folder, edit.file);
  const text = readFileSync(file, "utf8");
  const from = text.indexOf("\n", text.indexOf(edit.head)) + 1;
  // A variable that the next line reads, so that there is nothing to warn of.
  const edited = (round: number): string => `${text.slice(0, from)}\tedit_${round} ${round}\n\tprint edit_${round}\n${text.slice(from)}`;
  const full = await best(async () => (await run(folder, ["check", entry], "off")).ms);
  await run(folder, ["check", entry]);
  const same = await best(async () => (await run(folder, ["check", entry])).ms);
  const body = await best(async (round) => {
    writeFileSync(file, edited(round));
    const { ms, said } = await run(folder, ["check", entry], "show");
    if (!/without [1-9]/.test(said)) throw new Error(`nothing was left out: ${said}`);
    return ms;
  });
  writeFileSync(file, text);
  const client = new Client([synd, "lsp"], folder, { ...process.env, SYND_HOME: join(dir, "home") });
  await client.start();
  client.open(uriOf(file), text);
  await client.diagnostics(uriOf(file), 1);
  await Bun.sleep(3000);
  const editor = await best(async (round) => {
    const begin = performance.now();
    client.change(uriOf(file), edited(round), round + 1);
    await client.diagnostics(uriOf(file), round + 1);
    const ms = performance.now() - begin;
    await Bun.sleep(1000);
    return ms;
  });
  await client.stop();
  return [project.name, String(project.lines), ...[full, body, same, editor].map((ms) => ms.toFixed(0))];
}

async function measureTests(project: Project): Promise<string[]> {
  const file = join(project.folder, project.edit.file);
  const text = readFileSync(file, "utf8");
  await run(project.folder, ["test"]);
  const all = await best(async () => (await run(project.folder, ["test"])).ms);
  const same = await best(async () => (await run(project.folder, ["test", "--changed"])).ms);
  let ran = "";
  const edited = await best(async (round) => {
    writeFileSync(file, text.replace("total 0", `total ${round}`));
    const { ms, said } = await run(project.folder, ["test", "--changed"]);
    ran = /passed: (\d+)/.exec(said)?.[1] ?? "0";
    return ms;
  });
  writeFileSync(file, text);
  return [project.name, ...[all, edited, same].map((ms) => ms.toFixed(0)), ran];
}

const table = (heads: string[], rows: string[][]): string => [heads, heads.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");

try {
  const projects = [generated("middle", 60, 30), compiler(), generated("large", 400, 34)];
  const checks: string[][] = [];
  const tests: string[][] = [];
  for (const project of projects) {
    checks.push(await measure(project));
    console.log(checks.at(-1)!.join("  "));
    if (!project.hasTests) continue;
    tests.push(await measureTests(project));
    console.log(tests.at(-1)!.join("  "));
  }
  if (isDoc) {
    const page = join(root, "docs/speed.md");
    const had = readFileSync(page, "utf8");
    const mark = "\n## The second check of a project\n";
    const before = had.includes(mark) ? had.slice(0, had.indexOf(mark)) : had.trimEnd() + "\n";
    writeFileSync(
      page,
      `${before}${mark}
\`synd check\` remembers what it has found. When nothing has changed it gives the same answer at once, and after an edit inside
the body of a function it checks that body and not the others. An edit of anything that other functions can see (a parameter, a
field, a constant, a new function) is a check from the beginning. What is remembered lies in \`checks\` of \`~/.synd\` and goes
after a week. The answer is always that of a check from the beginning: \`test/self-again.test.ts\` compares the two after
hundreds of random edits.

The time is that of the whole process, ms, the best of ${rounds} runs. In the editor it is from the edit to the errors, with the
pause of 200 ms in which \`synd lsp\` waits for the next letter. This part is written by
\`bun tools/check-speed.ts --rounds ${rounds} --doc\`; do not edit it by hand.

${table(["project", "lines", "from the beginning", "one body edited", "nothing changed", "one body edited, in the editor"], checks)}

\`synd test\` runs all the tests, \`synd test --changed\` only those that the edit reaches:

${table(["project", "`synd test`", "`--changed`, one body edited", "`--changed`, nothing changed", "tests that the edit reaches"], tests)}

- ${cpus()[0]?.model.trim()}, ${cpus().length} threads; ${version()}. Measured on ${new Date().toISOString().slice(0, 10)}.
`,
    );
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
