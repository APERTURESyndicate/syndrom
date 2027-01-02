// `synd build --debug` and F5 in VS Code: what a debugger learns about a program from both compilers. Where LLDB is
// installed, it is asked as well; the extension has a stand-in for the editor.
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join } from "node:path";
import { compileProgram } from "../compiler/src/driver/compile.ts";
import { findSystem } from "../compiler/src/system.ts";
import { buildSelf, exe as self } from "../tools/self-check.ts";

const root = join(import.meta.dir, "..");
const dir = join(root, "out", "debugger");
const source = "test/self/debugger.synd";
const lines = readFileSync(join(root, source), "utf8").split("\n");
const lineOf = (text: string): number => lines.findIndex((line) => line.includes(text)) + 1;
const compilers: [string, string[]][] = [
  ["typescript", [process.execPath, "compiler/src/cli.ts"]],
  ["syndrom", [self]],
];
const ending = process.platform === "win32" ? ".exe" : "";
const caseTimeoutMs = 120_000;

beforeAll(() => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  buildSelf();
}, 200_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const textFor = (system: string, isDebug = true): string => compileProgram(source, undefined, { system: findSystem(system), isTraced: true, isDebug }).ll;

test("functions, lines, variables and types are told only when they are asked for", () => {
  const plain = textFor("linux-x64", false);
  for (const word of ["!dbg", "#dbg_declare", "DICompileUnit"]) expect(plain).not.toContain(word);
  const text = textFor("linux-x64");
  expect(text).toContain('!"Dwarf Version", i32 4');
  expect(textFor("windows-x64")).toContain('!"CodeView", i32 1');
  expect(text).toMatch(new RegExp(`!DISubprogram\\(name: "all_kinds", .*line: ${lineOf("fn all_kinds")},`));
  expect(text).toMatch(/!DILocalVariable\(name: "numbers", arg: 1, .*!DIExpression\(DW_OP_deref\)/);
  expect(text).toMatch(/!DILocalVariable\(name: "factor", arg: 2, .*!DIExpression\(\)/);
  // A closure has what it has captured, and only the part that it looks at.
  expect(text).toContain('!DILocalVariable(name: "hero.hp"');
  expect(text).toContain('name: "map<str, int>"');
  // A debugger steps over the library.
  const std = text.split("\ndefine ").filter((part) => part.includes(" at std/"));
  for (const part of std) expect(part).not.toContain("!dbg");
});

test("one stop in every line, and with the variables in their places", () => {
  // Visual Studio's debugger stops at the beginning of a function, where a closure of one line would show nothing.
  const line = lineOf("apply fn n(int)");
  for (const [system, head] of [["windows-x64", 0], ["linux-x64", line]] as const) {
    expect(textFor(system)).toMatch(new RegExp(`name: "a function in all_kinds", .*line: ${line}, .*scopeLine: ${head},`));
  }
  // The other way out of `maybe or 0` lies inside its line, not behind the rest of the function.
  const body = /^define [^\n]*@"?all_kinds[^.\n]*\([^]*?^  ret /m.exec(textFor("windows-x64"))?.[0] ?? "";
  const lines = [...body.matchAll(/, !dbg !DILocation\(line: (\d+)/g)].map(([, number]) => Number(number));
  const from = lineOf("print hero.name");
  expect(lines.slice(lines.indexOf(from)).filter((number, at, all) => number !== all[at - 1])).toEqual([from, from + 1]);
});

// ---- A real debugger ----

// LLDB on Windows takes Python 3.11 from the PATH, and does without scripts if it is not there.
function environment(): NodeJS.ProcessEnv {
  // The program gets no window of its own.
  const env: NodeJS.ProcessEnv = { ...process.env, LLDB_LAUNCH_INFERIORS_WITHOUT_CONSOLE: "true" };
  if (process.platform !== "win32" || !Bun.which("py")) return env;
  const python = Bun.spawnSync(["py", "-3.11", "-c", "import sys; print(sys.base_prefix)"]);
  if (python.exitCode !== 0) return env;
  // Windows may call it `Path`, and of two the first one counts.
  const others = Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "PATH"));
  return { ...others, PATH: `${python.stdout.toString().trim()}${delimiter}${process.env.PATH ?? ""}` };
}

// One that is installed without the Python that it was built with does not even start.
const lldb = [process.env.LLDB ?? "", Bun.which("lldb") ?? "", "C:/Program Files/LLVM/bin/lldb.exe"].find(
  (path) => path !== "" && existsSync(path) && Bun.spawnSync([path, "--version"], { env: environment(), stdin: "ignore" }).exitCode === 0,
);
if (!lldb) console.warn("LLDB is not here or does not start: the programs are not run under a debugger");

function ask(exe: string, commands: string[]): string {
  const child = Bun.spawnSync([lldb ?? "", "--no-lldbinit", "--batch", ...commands.flatMap((command) => ["-o", command]), exe], { cwd: root, env: environment(), stdin: "ignore", timeout: 60_000 });
  return `${child.stdout}${child.stderr}`.replaceAll("\r\n", "\n");
}

// What the debugger has answered to one command, by its number among the same ones.
const answer = (said: string, command: string, number = 0): string => said.split("\n(lldb) ").filter((part) => part.startsWith(`${command}\n`))[number] ?? "";
const stopAt = (text: string): string => `breakpoint set --file debugger.synd --line ${lineOf(text)}`;

function build([name, compiler]: [string, string[]], file = source, more: string[] = []): string {
  const exe = join(dir, `${name}${ending}`);
  const child = Bun.spawnSync([...compiler, "build", file, "--debug", ...more, "--out", exe], { cwd: root, env: { ...process.env, SYND_HOME: join(dir, "home") } });
  expect(child.stderr.toString()).toBe("");
  if (process.platform === "win32") expect(existsSync(join(dir, `${name}.pdb`))).toBe(true);
  return exe;
}

test.skipIf(!lldb)("a breakpoint, the chain of calls, variables and steps", () => {
  for (const compiler of compilers) {
    const inner = lineOf("text = \"{text} {more}\"");
    const said = ask(build(compiler), [stopAt('text = "{text} {more}"'), stopAt("print (all_kinds numbers 3)"), stopAt("sum += apply number"), "run", "bt", "frame variable", "next", "next", "continue", "step", "continue", "step", "bt", "frame variable"]);
    expect(answer(said, "run")).toContain(`debugger.synd:${inner}`);
    expect(answer(said, "bt")).toMatch(new RegExp(`label\\(number=3\\) at debugger.synd:${inner}\\n.*main at debugger.synd:${lineOf("labels add (label number)")}`));
    const seen = answer(said, "frame variable");
    expect(seen).toMatch(/number = 3/);
    expect(seen).toMatch(/text = .*"n3"/);
    expect(seen).toMatch(/more = .*"big"/);
    expect(seen).not.toContain("less");
    // Over what the library does, to the next line of the program.
    expect(answer(said, "next")).toContain(`debugger.synd:${lineOf("ret text")}`);
    expect(answer(said, "next", 1)).toContain(`debugger.synd:${lineOf("labels add (label number)")}`);
    expect(answer(said, "step")).toMatch(/all_kinds\(numbers=.*0x.*, factor=3\) at/);
    expect(answer(said, "step", 1)).toContain(`a function in all_kinds(n=2) at debugger.synd:${lineOf("apply fn n(int)")}`);
    expect(answer(said, "bt", 1)).toMatch(/a function in all_kinds.*\n.*all_kinds.*\n.*main at/);
    expect(answer(said, "frame variable", 1)).toMatch(/n = 2[^]*factor = [^]*3[^]*hero\.hp = [^]*5/);
  }
}, caseTimeoutMs);

const hasScripts = lldb !== undefined && Bun.spawnSync([lldb, "--no-lldbinit", "--batch", "-o", "script open(r'" + join(root, "out", "debugger-python") + "', 'w').close()"], { env: environment() }).exitCode === 0 && existsSync(join(root, "out", "debugger-python"));
rmSync(join(root, "out", "debugger-python"), { force: true });

test.skipIf(!hasScripts)("values are shown as the language writes them", () => {
  for (const compiler of compilers) {
    const said = ask(build(compiler), ["command script import editors/vscode/debugger/synd_lldb.py", stopAt("print hero.name"), "run", "frame variable"]);
    const seen = answer(said, "frame variable");
    for (const shown of [
      // The LLDB of Apple looks through a pointer.
      process.platform === "darwin" ? "numbers = len 3 {" : "numbers = 0x",
      "hp = 5",
      'pet = some "Rex"',
      "ages = len 2 {",
      '[1] = "Bob" -> 5',
      "maybe = some 5",
      "nothing = none",
      "color = Green",
      "words = len 1 {",
      '[0] = "one"',
      "boxed = 7",
      'common = "text"',
      "bytes = len 2 {",
      "good = ok 5",
      'bad = err "no"',
    ])
      expect(seen).toContain(shown);
  }
}, caseTimeoutMs);

test("with --release it is the code of the release, and a profiler finds its functions", () => {
  const plain = compileProgram(source, undefined, { system: findSystem("linux-x64") }).ll;
  const named = compileProgram(source, undefined, { system: findSystem("linux-x64"), isNamed: true }).ll;
  const bare = (ll: string): string => ll.replace(/,? !dbg (?:!\d+|!DILocation\([^\n]*\))/g, "").replace(/ uwtable/g, "").replace(/^define hidden /gm, "define internal ").replace(/^!.*\n/gm, "").trimEnd();
  expect(bare(named)).toBe(bare(plain));
  expect(named).not.toContain("#dbg_declare");
  // Those of the library have names here: the time may go there.
  for (const part of named.split("\ndefine ").filter((one) => one.startsWith("internal"))) expect(part.split("\n", 1)[0]).toContain("!dbg");
  for (const compiler of compilers) {
    const exe = build(compiler, source, ["--release"]);
    const said = Bun.spawnSync([exe]);
    expect(said.exitCode).toBe(0);
    if (!lldb) continue;
    const found = Bun.spawnSync([lldb, "--no-lldbinit", "--batch", "-o", "image lookup -n main", exe], { env: environment(), stdin: "ignore" }).stdout.toString();
    // The others have become a part of it.
    expect(found).toMatch(/main at debugger\.synd:\d+/);
  }
}, caseTimeoutMs);

test("one test of a file as a program", () => {
  const file = join(dir, "tests.synd");
  writeFileSync(file, 'test "first"\n\tprint "one"\n\ntest "second"\n\tprint "two"\n');
  for (const compiler of compilers) {
    const exe = build(compiler, file, ["--test", "second"]);
    const { stdout } = Bun.spawnSync([exe], { env: { ...process.env, SYNDROM_TEST: "0" } });
    expect(stdout.toString().trim()).toBe("two");
    const refused = Bun.spawnSync([...compiler[1], "build", file, "--debug", "--test", "third"], { cwd: root });
    expect([refused.exitCode, refused.stderr.toString().trim()]).toEqual([1, `synd: there is no test "third" in ${file}`]);
  }
}, caseTimeoutMs);

test("only `synd build --debug` leaves something for a debugger", () => {
  const folder = join(dir, "plain");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "small.synd");
  writeFileSync(file, 'main\n\tprint "ran"\n\ntest "holds"\n\tassert true\n');
  for (const [name, compiler] of compilers) {
    const env = { ...process.env, SYND_HOME: join(folder, `home-${name}`) };
    for (const args of [["run", file], ["test", file], ["build", file, "--out", join(folder, `${name}${ending}`)]]) {
      const child = Bun.spawnSync([...compiler, ...args], { cwd: root, env });
      expect([args[0], child.exitCode, child.stderr.toString()]).toEqual([args[0], 0, ""]);
    }
  }
  expect(readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => /\.(pdb|dSYM|natvis)$/.test(name))).toEqual([]);
}, caseTimeoutMs);

// ---- The extension ----

type Config = { type: string; name: string; program: string; cwd: string; args: string[]; env?: string[]; environment?: object[]; initCommands?: string[]; noDebug?: boolean };
type Resolver = { resolveDebugConfiguration: (folder: object | undefined, config: object, token?: object) => Promise<Config | undefined>; ended: (session: object) => Promise<void> };

const usual = process.platform === "win32" ? "cppvsdbg" : "cppdbg";
const said: string[] = [];
const editor = {
  installed: new Set<string>(),
  asked: "auto",
  opened: [] as string[],
  active: undefined as object | undefined,
};
const never = { isCancellationRequested: false, onCancellationRequested: () => undefined };
mock.module("vscode", () => ({
  extensions: { getExtension: (name: string) => (editor.installed.has(name) ? {} : undefined) },
  workspace: { isTrusted: true, getConfiguration: () => ({ get: () => editor.asked }) },
  window: {
    get activeTextEditor() {
      return editor.active && { document: editor.active };
    },
    showErrorMessage: async (text: string, ...buttons: string[]) => {
      said.push(text);
      return buttons[0];
    },
    withProgress: (_: object, work: (progress: object, token: object) => unknown) => work({}, never),
  },
  commands: { executeCommand: async (...words: string[]) => void editor.opened.push(words.join(" ")) },
  ProgressLocation: { Notification: 15 },
}));

const documentOf = (file: string): object => ({ languageId: "syndrom", uri: { scheme: "file", fsPath: file }, getText: () => readFileSync(file, "utf8") });
const output = { appendLine: (line: string) => void said.push(line), show: () => undefined };

function newResolver(): Resolver {
  const { Debugging } = createRequire(import.meta.url)(join(root, "editors/vscode/debugging.js")) as { Debugging: new (output: object, compiler: () => string) => Resolver };
  return new Debugging(output, () => self);
}

test("F5: the file in front, its project or a test is built and goes to the debugger that is there", async () => {
  const resolver = newResolver();
  editor.installed = new Set(["ms-vscode.cpptools"]);
  const file = join(root, source);
  editor.active = documentOf(file);
  // Without launch.json the editor asks with an empty configuration.
  const plain = await resolver.resolveDebugConfiguration(undefined, {}, never);
  expect(plain).toMatchObject({ type: usual, request: "launch", name: "Debug debugger.synd", cwd: dirname(file), args: [], environment: [] });
  expect(existsSync(plain?.program ?? "")).toBe(true);
  await resolver.ended({ configuration: plain });
  expect(existsSync(dirname(plain?.program ?? ""))).toBe(false);

  // A file without `main` belongs to a program.
  const project = join(dir, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "project.synx"), 'project\n  name "project"\n  entry "src/main.synd"\n');
  writeFileSync(join(project, "src", "main.synd"), "use src/part\n\nmain\n\tprint (part.one)\n");
  writeFileSync(join(project, "src", "part.synd"), 'fn:pub one -> int\n\tret 1\n\ntest:isolated "one"\n\tassert (one) == 1\n');
  const part = join(project, "src", "part.synd");
  editor.active = documentOf(part);
  const whole = await resolver.resolveDebugConfiguration(undefined, { type: "synd", name: "Mine", args: ["a"], env: { A: "b" }, noDebug: true }, never);
  expect(whole).toMatchObject({ name: "Mine", cwd: project, args: ["a"], environment: [{ name: "A", value: "b" }], noDebug: true });
  expect(Bun.spawnSync([whole?.program ?? ""]).stdout.toString().trim()).toBe("1");
  const one = await resolver.resolveDebugConfiguration({ uri: { fsPath: project } }, { program: "${workspaceFolder}/src/part.synd", test: "one" }, never);
  expect(one).toMatchObject({ name: "Debug one", environment: [{ name: "SYNDROM_TEST", value: "0" }] });
  // An isolated test has a folder of its own.
  expect(basename(one?.cwd ?? "")).toStartWith("test-");
  for (const configuration of [whole, one]) await resolver.ended({ configuration });
}, caseTimeoutMs);

test("F5: what is wrong is said, and nothing is installed", async () => {
  const resolver = newResolver();
  said.length = 0;
  editor.installed.clear();
  editor.active = documentOf(join(root, source));
  expect(await resolver.resolveDebugConfiguration(undefined, {}, never)).toBeUndefined();
  expect(said.join("\n")).toContain("there is no debugger for native programs");
  expect(editor.opened).toEqual([`extension.open ${process.platform === "win32" ? "ms-vscode.cpptools" : "vadimcn.vscode-lldb"}`]);
  editor.installed.add("vadimcn.vscode-lldb");
  const wrong = join(dir, "wrong.synd");
  writeFileSync(wrong, "main\n\tprint nme\n");
  expect(await resolver.resolveDebugConfiguration(undefined, { program: wrong }, never)).toBeUndefined();
  expect(said.at(-1)).toMatch(/the program is not built\. .*unknown name `nme`/);
  editor.active = undefined;
  expect(await resolver.resolveDebugConfiguration(undefined, {}, never)).toBeUndefined();
  expect(said.at(-1)).toContain("open a .synd file");
}, caseTimeoutMs);
