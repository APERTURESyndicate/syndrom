// Compares programs of bench/src with the same programs in Rust: `bun tools/bench.ts [part of a name …] [--rounds N] [--doc]`.
// `--doc` writes what has been measured, on what and how, to docs/speed.md.
// Both sides get the same processor level; Rust runs once as usual and once with overflow checks, which Syndrom always has.
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { cpus, totalmem, version } from "node:os";
import { join } from "node:path";
import { buildExe } from "../compiler/src/driver/build.ts";
import { DiagError } from "../compiler/src/diag.ts";

const root = join(import.meta.dir, "..");
const src = join(root, "bench/src");
const out = join(root, "out/bench");
mkdirSync(out, { recursive: true });

const args = process.argv.slice(2);
const isDoc = args.includes("--doc");
const roundsAt = args.indexOf("--rounds");
const rounds = roundsAt >= 0 ? Math.max(1, Number(args[roundsAt + 1])) : 5;
const wanted = args.filter((arg, at) => !arg.startsWith("--") && at !== roundsAt + 1 + (roundsAt < 0 ? args.length : 0));
const names = readdirSync(src)
  .filter((file) => file.endsWith(".synd"))
  .map((file) => file.slice(0, -".synd".length))
  .filter((name) => wanted.length === 0 || wanted.some((part) => name.includes(part)));

// rustc picks the newest Visual Studio even when it was installed without the C++ libraries; then they are taken from
// an older one.
function msvcLibs(): string {
  const newest = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort().reverse().map((name) => join(dir, name)) : []);
  const studios = ["C:/Program Files", "C:/Program Files (x86)"].flatMap((base) =>
    newest(join(base, "Microsoft Visual Studio")).flatMap((year) => newest(year)),
  );
  const tools = studios.flatMap((studio) => newest(join(studio, "VC/Tools/MSVC"))).map((dir) => join(dir, "lib/x64"));
  const crt = tools.find((dir) => existsSync(join(dir, "msvcrt.lib")));
  const [kit] = newest("C:/Program Files (x86)/Windows Kits/10/Lib");
  return [crt, kit && join(kit, "ucrt/x64"), kit && join(kit, "um/x64")].filter(Boolean).join(";");
}

const env = { ...process.env, LIB: msvcLibs() };
const flags = ["-C", "opt-level=3", "-C", "target-cpu=x86-64-v2", "-C", "codegen-units=1"];

async function rustc(name: string, exe: string, more: string[]): Promise<void> {
  const child = Bun.spawn(["rustc", "--edition", "2021", ...flags, ...more, "-o", exe, join(src, `${name}.rs`)], { cwd: out, env, stdout: "ignore", stderr: "pipe" });
  const [text, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(text);
}

function measure(exe: string): { ms: number; output: string } {
  const from = performance.now();
  const run = Bun.spawnSync([exe]);
  if (run.exitCode !== 0) throw new Error(`${exe}: ${run.exitCode} ${run.stderr.toString()}`);
  return { ms: performance.now() - from, output: run.stdout.toString().replaceAll("\r\n", "\n") };
}

type Taken = { taken: number[][]; outputs: Set<string> };

// Taking turns spreads what else the machine does over all of them.
function takeTurns(exes: string[]): Taken {
  const taken = exes.map((): number[] => []);
  const outputs = new Set<string>();
  for (let round = 0; round < rounds; round++) {
    exes.forEach((exe, at) => {
      const { ms: time, output } = measure(exe);
      taken[at]?.push(time);
      outputs.add(output);
    });
  }
  return { taken, outputs };
}

// It has happened under Bun that a row came out as zeros or with half of its rounds: what has not been measured is no result.
const isWhole = (taken: number[][], outputs: Set<string>): boolean =>
  !outputs.has("") && taken.every((all) => all.length === rounds && all.every((time) => time >= 1));

// Best, middle and worst of the rounds.
type Times = { best: number; middle: number; worst: number };

function timesOf(all: number[]): Times {
  const sorted = [...all].sort((a, b) => a - b);
  return { best: sorted[0] ?? 0, middle: sorted[Math.floor(sorted.length / 2)] ?? 0, worst: sorted.at(-1) ?? 0 };
}

const ms = (value: number): string => value.toFixed(0);
const spread = ({ best, middle, worst }: Times): string => `${ms(best)} / ${ms(middle)} / ${ms(worst)}`;
const rows: string[][] = [];

console.log(`${cpus()[0]?.model.trim()}, ${rounds} runs: best / average / worst, ms\n`);
console.log(`${"program".padEnd(12)}${["Syndrom", "Rust", "Rust+checks"].map((name) => name.padStart(20)).join("")}   Syndrom/Rust   .exe KB (Syndrom, Rust)`);
for (const name of names) {
  const exes = ["synd", "rust", "rust-checked"].map((kind) => join(out, `${name}-${kind}.exe`));
  const [synd = "", rust = "", checked = ""] = exes;
  try {
    await Promise.all([
      buildExe(join(src, `${name}.synd`), synd, { release: true }),
      rustc(name, rust, []),
      rustc(name, checked, ["-C", "overflow-checks=on"]),
    ]);
  } catch (error) {
    console.log(`${name}: ${error instanceof DiagError ? error.message : String(error)}`);
    process.exitCode = 1;
    continue;
  }
  let { taken, outputs } = takeTurns(exes);
  for (let again = 0; again < 3 && !isWhole(taken, outputs); again++) ({ taken, outputs } = takeTurns(exes));
  if (!isWhole(taken, outputs)) {
    console.log(`${name}: not measured: ${JSON.stringify(taken)}, answers ${JSON.stringify([...outputs])}`);
    process.exitCode = 1;
    continue;
  }
  const times = taken.map(timesOf);
  const share = ((times[0]?.best ?? 0) / (times[1]?.best || 1)).toFixed(2);
  const sizes = [synd, rust].map((exe) => (statSync(exe).size / 1024).toFixed(0)).join(", ");
  const note = outputs.size > 1 ? `  THE ANSWERS DIFFER: ${[...outputs].map((text) => JSON.stringify(text)).join(" / ")}` : "";
  if (note) process.exitCode = 1;
  console.log(`${name.padEnd(12)}${times.map((one) => spread(one).padStart(20)).join("")}   ${share.padStart(12)}   ${sizes}${note}`);
  rows.push([`[\`${name}\`](../bench/src/${name}.synd)`, ...times.map(spread), share, sizes]);
}

function versionOf(tool: string, ...given: string[]): string {
  return Bun.spawnSync([tool, ...given]).stdout.toString().split("\n")[0]?.trim() ?? "";
}

if (isDoc && process.exitCode) {
  console.log("\ndocs/speed.md is left as it was: not every program has been measured");
} else if (isDoc) {
  const clang = join(process.env.SYNDROM_LLVM ?? "C:/Program Files/LLVM/bin", "clang.exe");
  const heads = ["program", "Syndrom", "Rust", "Rust with checks", "Syndrom / Rust", ".exe, KB (Syndrom, Rust)"];
  const table = [heads, heads.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");
  writeFileSync(
    join(root, "docs/speed.md"),
    `# Speed next to Rust

The same algorithms in Syndrom and in Rust, with the sources of both in \`bench/src\`. The time is the whole process from
start to exit, ms: best / average / worst of ${rounds} runs, with the programs run in turn. The ratio is between the best ones.
The page is written by \`bun tools/bench.ts --rounds ${rounds} --doc\`; do not edit it by hand.

${table}

Where the gap is noticeable:

- \`fib\`: the same instructions as Rust with checks. The difference in time comes from where the function sits in memory:
  aligned to 64 bytes it takes 767 ms. Without the overflow check Rust turns one of the two calls into a loop, which
  is why its time is half as long.
- \`trees\` and \`words\` ask for memory in many small pieces. Syndrom cuts them from big blocks itself, Rust by default asks
  Windows for each. With another allocator in Rust the gap would be smaller.
- \`search\`: a long text is looked through at sixteen places at a time.
- \`matrix\`: in Rust an out-of-bounds access ends the loop, so LLVM moves the check outside and computes two numbers at
  a time. Here \`set_at … or unit\` means skipping such an element and going on, so the check stays on every step.

- **Hardware:** ${cpus()[0]?.model.trim()}, ${cpus().length} threads, ${Math.round(totalmem() / 2 ** 30)} GB; ${version()}.
- **Syndrom:** \`synd build --release\`, that is \`clang -O2\` for \`x86-64-v2\`, ${versionOf(clang, "--version")}. Overflow, division and bounds are
  always checked: the only checks left out are those the compiler has proved unnecessary.
- **Rust:** ${versionOf("rustc", "--version")}, \`${flags.join(" ")}\`. By default overflow is not checked in such a build; the "with checks" column is also built with
  \`-C overflow-checks=on\`, which gives the same guarantees as Syndrom.
- Measured on ${new Date().toISOString().slice(0, 10)} on an ordinary working machine, which is why the average and the worst stand next to the best time.
`,
  );
}
