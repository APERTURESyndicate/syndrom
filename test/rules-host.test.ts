// The crate `hosts/rust`, which runs rules in a game: `--emit rust` of both compilers gives the file that lies there, and
// the crate runs the modules of both. Cargo builds wasmtime, which takes minutes and a gigabyte, so that part waits for
// SYND_RUST=1, and it never downloads anything: without the crates on this computer it is skipped.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { removeFolder } from "./remove.ts";

const root = join(import.meta.dir, "..");
const crate = join(root, "hosts", "rust");
const small = join(crate, "tests", "small");
const rights = join(crate, "tests", "rights");
const towns = join(crate, "examples", "towns");
const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["compiler", ["bun", join(root, "compiler/src/cli.ts")]], ...(self ? [["self", [self]] as [string, string[]]] : [])];
const mods = ["winter", "plague", "mute", "lonely", "strange", "stranger"];
const modules = [...["rules", "other", "wants", "better", ...mods].map((name) => join(small, name)), ...["land", "panel", "cheat"].map((name) => join(rights, name))];

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-rules-host-"));
});
afterAll(() => removeFolder(dir));

function build(command: string[], file: string, flags: string[], out: string): Buffer {
  const run = Bun.spawnSync([...command, "build", file, ...flags, "--out", out], { cwd: small, stdin: "ignore", env: { ...process.env, SYND_HOME: join(dir, "home") } });
  expect(run.stderr.toString()).toBe("");
  return readFileSync(out);
}

// The newest toolchain that is installed: the one that stands first may be too old for wasmtime. `stable` does not say in
// its name how old it is.
function newestRust(): string | undefined {
  const listed = Bun.which("rustup") ? Bun.spawnSync(["rustup", "toolchain", "list"]).stdout.toString() : "";
  const names = [...listed.matchAll(/^(?:\d|stable)\S*/gm)].map(([name]) => name);
  const versions = names.map((name) => {
    const [, major, minor] = Bun.spawnSync(["rustc", `+${name}`, "--version"]).stdout.toString().match(/^rustc (\d+)\.(\d+)/) ?? [];
    return { name, rank: Number(major ?? 0) * 1000 + Number(minor ?? 0) };
  });
  return versions.sort((a, b) => b.rank - a.rank).find(({ rank }) => rank >= 1096)?.name;
}

// On a machine that was set up for this alone, a test that is left out would look like one that has passed.
function leaveOut(why: string): void {
  if (process.env.CI) throw new Error(why);
  console.log(why);
}

// The linker of Windows is found through the variables that its own script sets.
function cargoCommand(args: string[]): string[] {
  if (process.platform !== "win32") return ["cargo", ...args];
  const places = ["C:\\Program Files", "C:\\Program Files (x86)"].flatMap((programs) =>
    ["BuildTools", "Community", "Professional", "Enterprise"].map((edition) => `${programs}\\Microsoft Visual Studio\\2022\\${edition}\\VC\\Auxiliary\\Build\\vcvars64.bat`),
  );
  const script = places.find((place) => existsSync(place));
  const file = join(dir, "cargo.bat");
  writeFileSync(file, ["@echo off", ...(script ? [`call "${script}" >nul 2>nul`] : []), `cargo ${args.join(" ")}`, ""].join("\r\n"));
  return ["cmd", "/c", file];
}

test.each(["tests/small/game", "tests/rights/world", "tests/rights/screen", "examples/towns/game"])("the Rust side of an api is the file in the crate: %s", (name) => {
  const file = join(crate, name);
  const wanted = readFileSync(`${file}.rs`, "utf8").replaceAll("\r\n", "\n");
  for (const [own, command] of compilers) expect(build(command, `${file}.synd`, ["--emit", "rust"], join(dir, `${own}.rs`)).toString("utf8")).toBe(wanted);
}, 60_000);

// docs/rules.md shows the whole way with the files of the examples, and they are built and run below.
test("the examples of the document are those in the crate, and they work", () => {
  const read = (path: string): string => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
  const shown = [...read(join(root, "docs", "rules.md")).matchAll(/^```\w+ (\S+)\n([^]*?)^```$/gm)];
  expect(shown.map(([, name]) => name)).toEqual(["game.synd", "rules.synd", "main.rs", "winter.synd", "volunteers.synd", "levy.synd", "mods.rs"]);
  for (const [, name = "", text] of shown) expect(text).toBe(read(name === "mods.rs" ? join(crate, "examples", name) : join(towns, name)));
  const passed = { rules: 2, winter: 1, volunteers: 1, levy: 1 };
  for (const [, command] of compilers) {
    const env = { ...process.env, SYND_HOME: join(dir, "home") };
    for (const [file, count] of Object.entries(passed)) {
      const tried = Bun.spawnSync([...command, "test", `${file}.synd`], { cwd: towns, stdin: "ignore", env });
      expect(tried.stdout.toString()).toContain(`passed: ${count}, failed: 0`);
    }
  }
}, 120_000);

// With LLVM and without it.
const modes = ["--release", "--quick"];

test.each(modes)("the modules that the crate runs are the same from both compilers: %s", (mode) => {
  for (const file of modules) {
    const [first, ...others] = compilers.map(([name, command]) => {
      mkdirSync(join(dir, name + mode), { recursive: true });
      return build(command, `${file}.synd`, ["--target", "wasm-rules", mode], join(dir, name + mode, `${basename(file)}.wasm`));
    });
    for (const other of others) expect(other.equals(first as Buffer)).toBe(true);
  }
}, 120_000);

const target = (): string => process.env.CARGO_TARGET_DIR ?? join(dir, "target");

test.skipIf(process.env.SYND_RUST !== "1").each(modes)("the crate runs them: %s", (mode) => {
  const rust = newestRust();
  if (!rust) return leaveOut("no Rust 1.96 or newer: the crate is not tried");
  const env = { ...process.env, SYNDROM_RULES: join(dir, `compiler${mode}`), CARGO_TARGET_DIR: target() };
  const run = Bun.spawnSync(cargoCommand([`+${rust}`, "test", "--offline", "--locked"]), { cwd: crate, env, stdin: "ignore" });
  const said = `${run.stdout}${run.stderr}`;
  if (/--offline|offline mode/.test(said) && run.exitCode !== 0) return leaveOut("wasmtime is not on this computer: the crate is not tried");
  expect(run.exitCode, said).toBe(0);
  expect(said).toContain("test mods::one_mod_is_replaced ... ok");
  for (const file of ["rules", "winter", "volunteers", "levy"]) {
    build((compilers[0] as [string, string[]])[1], join(towns, `${file}.synd`), ["--target", "wasm-rules", mode], join(dir, `${file}.wasm`));
  }
  const text = readFileSync(join(root, "docs", "rules.md"), "utf8").replaceAll("\r\n", "\n");
  for (const [example, place] of [["towns", join(dir, "rules.wasm")], ["mods", dir]] as const) {
    const run = Bun.spawnSync(cargoCommand([`+${rust}`, "run", "--quiet", "--offline", "--locked", "--example", example, "--", place]), { cwd: crate, env, stdin: "ignore" });
    const printed = run.stdout.toString().replaceAll("\r\n", "\n");
    expect(printed, run.stderr.toString()).not.toBe("");
    expect(text).toContain(`It prints:\n\n\`\`\`\n${printed}\`\`\`\n`);
  }
}, 900_000);
