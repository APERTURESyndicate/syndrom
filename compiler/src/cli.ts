import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, relative, resolve } from "node:path";
import { complaint, defaultOut, helpFor, isPlanned, readArgs, UsageError, version, type Command, type Common } from "./args.ts";
import { DiagError, diagToJson, renderDiag, type Diag } from "./diag.ts";
import { buildExe, buildProfiled } from "./driver/build.ts";
import { awaited, passOn } from "./driver/child.ts";
import { buildHot, runHot } from "./driver/hot.ts";
import { checkProgram, compileProgram, sourceFiles, type Checked, type Warn } from "./driver/compile.ts";
import { inspect, showAnswer } from "./driver/inspect.ts";
import type { Site } from "./driver/load.ts";
import { counterFile, readProfile, showProfile, toJson } from "./driver/profile.ts";
import { findProjectRoot, readProject, type Project } from "./driver/project.ts";
import { docPage } from "./doc/html.ts";
import type { ModuleDoc } from "./doc/collect.ts";
import { documentFile, documentLibrary, documentProgram, documentStd } from "./doc/library.ts";
import { showDoc, showModules } from "./doc/text.ts";
import { listPath, runFmt } from "./fmt/command.ts";
import { lintPaths } from "./lint/command.ts";
import { runTests, type TestResult } from "./driver/test.ts";
import { add, fetchLocked, install, lock, remove } from "./packages/commands.ts";
import { login, logout, publish } from "./packages/publish.ts";
import { hostSystem } from "./system.ts";
import { cleanLines, complain, say } from "./voice.ts";

const interruptedCode = 130;

// What a command works on: a file, alone or in its project.
type Target = Site & { file: string; project?: Project };

class Refusal extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message);
  }
}

async function findTarget(file: string | undefined): Promise<Target> {
  if (file === undefined) {
    const root = findProjectRoot(process.cwd());
    if (root === undefined) throw new Refusal(`no file is given, and there is no project.synx above\n  run synd help to see all commands`, 2);
    await fetchLocked(root);
    const project = readProject(root);
    const entry = relative(process.cwd(), join(root, project.entry)) || project.entry;
    if (!existsSync(entry)) throw new Refusal(`project.synx names the entry ${project.entry}, but there is no such file`);
    return { file: entry, root, packages: project.packages, system: project.system, project };
  }
  const source = statSync(file, { throwIfNoEntry: false });
  if (!source) throw new Refusal(`there is no file ${file}`);
  if (source.isDirectory()) throw new Refusal(`${file} is a folder, not a file`);
  const root = findProjectRoot(dirname(file));
  if (root === undefined) return { file };
  await fetchLocked(root);
  const project = readProject(root);
  return { file, root, packages: project.packages, system: project.system, project };
}

// One file has many paths: other letter case, `..`, a hard link.
function expectOtherFile(out: string, file: string): void {
  const [target, source] = [out, file].map((path) => statSync(path, { bigint: true, throwIfNoEntry: false }));
  if (!target || !source || target.dev !== source.dev || target.ino !== source.ino) return;
  throw new Refusal(`${out} is the source itself, and the program would overwrite it: give another file in --out`, 2);
}

function report(diags: Diag[], { isJson }: Common): void {
  for (const diag of diags) complain(isJson ? diagToJson(diag) : renderDiag(diag));
}

// With --deny-warnings the first warning ends the build, but all of them are shown.
class Warnings {
  private count = 0;

  constructor(private readonly common: Common) {}

  readonly add: Warn = (warning) => {
    this.count++;
    report([warning], this.common);
  };

  expectNone(): void {
    if (this.common.deniesWarnings && this.count > 0) throw new Refusal(`--deny-warnings makes every warning an error, warnings found: ${this.count}`);
  }
}

function check(target: Target, warnings: Warnings): Checked {
  const checked = checkProgram(target.file, { ...target, isTest: true });
  checked.warnings.forEach(warnings.add);
  return checked;
}

// Every run has a folder of its own: programs with the same file name must not replace each other,
// and Windows does not let go of the .exe while it is running.
async function inOwnFolder(target: Target, work: (exe: string, dir: string, isInterrupted: () => boolean) => Promise<number>): Promise<number> {
  expectHost(target);
  // Ctrl+C reaches the whole console. The tools and the program end by themselves, and `synd` stays to clean up.
  let isInterrupted = false;
  process.on("SIGINT", () => {
    isInterrupted = true;
  });
  // Others come to `synd` alone. Windows has none of them.
  for (const signal of hostSystem.family === "windows" ? [] : (["SIGTERM", "SIGHUP"] as const)) {
    process.on(signal, () => {
      isInterrupted = true;
      passOn(signal);
    });
  }
  const dir = await mkdtemp(join(tmpdir(), "syndrom-run-"));
  try {
    return await work(join(dir, `${parse(target.file).name}${hostSystem.exe}`), dir, () => isInterrupted);
  } catch (error) {
    if (isInterrupted) return interruptedCode;
    throw error;
  } finally {
    // Another process, an antivirus for one, may hold the file; that must not replace the result of the program.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

function expectHost({ system = hostSystem }: Target): void {
  if (system === hostSystem) return;
  throw new Refusal(`project.synx names the target ${system.name}, but this machine is ${hostSystem.name}: such a program can be built but not run`);
}

function runProgram(target: Target, command: Command & { kind: "run" }, warnings: Warnings): Promise<number> {
  return inOwnFolder(target, async (exe, _, isInterrupted) => {
    const release = command.release || (target.project?.isRelease ?? false);
    const options = { ...target, release, warn: warnings.add, onChecked: () => warnings.expectNone() };
    if (command.isHot || (target.project?.isHot && !release)) {
      const tell = (text: string): void => complain(`hot: ${text}`);
      return runHot(target.file, exe, command.args, { ...options, say: tell, onDiags: (diags) => report(diags, command) });
    }
    await buildExe(target.file, exe, options);
    return isInterrupted() ? interruptedCode : start(exe, command.args);
  });
}

function start(exe: string, args: string[], env = process.env): Promise<number> {
  return awaited(Bun.spawn([exe, ...args], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" })).exited;
}

// The exit code is that of the program; the report comes after everything it has printed.
function profileProgram(target: Target, command: Command & { kind: "profile" }, warnings: Warnings): Promise<number> {
  return inOwnFolder(target, async (exe, dir, isInterrupted) => {
    const places = await buildProfiled(target.file, exe, { ...target, warn: warnings.add, onChecked: () => warnings.expectNone() });
    if (isInterrupted()) return interruptedCode;
    const counters = join(dir, "profile.bin");
    writeFileSync(counters, counterFile(places));
    const exitCode = await start(exe, command.args, { ...process.env, SYNDROM_PROFILE: counters });
    const profile = readProfile(readFileSync(counters), places);
    if (!profile) throw new Refusal("the program ended before the profile began");
    console.error(`\n${showProfile(profile)}`);
    if (command.json !== undefined) writeFileSync(command.json, toJson(profile, { program: target.file, exitCode }));
    return exitCode;
  });
}

// Files of the project itself with tests in them, wherever they lie.
function filesWithTests(root: string): string[] {
  const own = listPath(root, [".synd"]).filter((file) => /^test(?::isolated)? "/m.test(readFileSync(file, "utf8")));
  return own.filter((file) => findProjectRoot(dirname(file)) === resolve(root)).map((file) => relative(process.cwd(), file));
}

async function testAll(target: Target, command: Command & { kind: "test" }, warnings: Warnings): Promise<number> {
  expectHost(target);
  const files = [target.file];
  const folder = target.project && command.file === undefined ? join(target.project.root, "tests") : undefined;
  if (folder && existsSync(folder)) {
    const names = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".synd"));
    files.push(...names.sort().map((name) => relative(process.cwd(), join(folder, name))));
  }
  const onResult = ({ title, file, line, isOk, ms, output }: TestResult): void => {
    console.log(`${isOk ? "ok  " : "FAIL"} ${title} (${ms.toFixed(0)} ms)`);
    if (!isOk) console.log(`     ${file}:${line}\n${output.replace(/^/gm, "     ")}`);
  };
  const known = new Set<string>();
  const results: TestResult[] = [];
  const read = new Set<string>();
  const run = async (file: string): Promise<void> => {
    const onFile = (name: string): void => void read.add(resolve(name));
    results.push(...(await runTests(file, { ...target, ...command, warn: warnings.add, onResult, onFile }, known)));
    warnings.expectNone();
  };
  for (const file of files) await run(file);
  // Nothing uses these files, so the entry has not led to them.
  const others = target.project && command.file === undefined ? filesWithTests(target.project.root) : [];
  for (const file of others) if (!read.has(resolve(file))) await run(file);
  const failed = results.filter((result) => !result.isOk).length;
  if (results.length === 0) console.log(command.filter ? `there are no tests with \`${command.filter}\` in their name` : "there are no tests");
  else console.log(`\npassed: ${results.length - failed}, failed: ${failed}`);
  return failed > 0 || (results.length === 0 && command.filter) ? 1 : 0;
}

function answer(target: Target, name: string): number {
  const checked = checkProgram(target.file, { ...target, isTest: true });
  const answers = inspect(checked, { name });
  if (answers.length === 0) throw new Refusal(`there is no variable \`${name}\` in ${target.file}`);
  for (const one of answers) say(showAnswer(one));
  return 0;
}

async function watch(target: Target, common: Common): Promise<number> {
  const timeOf = (file: string): number => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  let files = [target.file];
  for (;;) {
    const times = new Map(files.map((file) => [file, timeOf(file)]));
    const asked: string[] = [];
    // The time is from before the file is read: an edit that comes right after the answer counts too.
    const onFile = (file: string): void => {
      asked.push(file);
      if (!times.has(file)) times.set(file, timeOf(file));
    };
    try {
      // Some editors delete a file and write it again.
      if (!existsSync(target.file)) throw new Refusal(`there is no file ${target.file}`);
      const warnings = new Warnings(common);
      const { program } = check({ ...target, onFile }, warnings);
      files = sourceFiles(target.file, program);
      console.log(`${new Date().toLocaleTimeString()} no errors`);
    } catch (error) {
      if (error instanceof Refusal) complain(`synd: ${error.message}`);
      else if (error instanceof DiagError) report(error.diags, common);
      else throw error;
      // The check has not come to every file, so those of the last good one are watched too.
      files = [...new Set([...files, ...asked])];
    }
    const seen = files.map((file) => times.get(file) ?? timeOf(file));
    while (files.every((file, at) => timeOf(file) === seen[at])) await Bun.sleep(200);
  }
}

// The program is checked first: what is about to be said about it assumes that it is right.
async function lint(command: Command & { kind: "lint" }, warnings: Warnings): Promise<number> {
  const { paths } = command;
  const [only] = paths;
  const isFile = only !== undefined && paths.length === 1 && only.endsWith(".synd");
  const target = paths.length === 0 || isFile ? await findTarget(only) : undefined;
  const modules = target ? check(target, warnings).program.modules.filter((module) => !module.isStd) : [];
  const root = target?.project && relative(process.cwd(), target.project.root);
  const found = lintPaths(paths.length > 0 ? paths : [root || "."], modules);
  report(found, command);
  warnings.expectNone();
  return found.length > 0 ? 1 : 0;
}

function writePage(title: string, modules: ModuleDoc[], out = join("out", "doc")): number {
  mkdirSync(out, { recursive: true });
  const page = join(out, "index.html");
  writeFileSync(page, docPage(title, modules));
  console.log(page);
  return 0;
}

async function doc({ subject, out }: Command & { kind: "doc" }): Promise<number> {
  if (subject === "std") {
    const modules = documentStd(hostSystem);
    if (out !== undefined) return writePage("the Syndrom library", modules, out);
    process.stdout.write(showModules(modules));
    return 0;
  }
  if (subject !== undefined && out === undefined) {
    const found = existsSync(subject) && subject.endsWith(".synd") ? documentFile(subject) : documentLibrary(subject, hostSystem);
    if (!found) throw new Refusal(`there is no file, module or type \`${subject}\`: write \`std/fs\`, \`list\`, \`core\` or a path to a .synd file`);
    process.stdout.write(cleanLines(showDoc(found)));
    return 0;
  }
  const target = await findTarget(subject);
  const { program } = checkProgram(target.file, target);
  const title = target.project ? `${target.project.name} ${target.project.version}` : parse(target.file).name;
  return writePage(title, documentProgram(program.modules), out);
}

type PackageCommand = Command & { kind: "lock" | "add" | "remove" | "install" | "publish" };

async function changePackages(command: PackageCommand, warnings: Warnings): Promise<number> {
  const root = findProjectRoot(process.cwd());
  if (root === undefined) throw new Refusal("there is no project.synx here or above");
  if (command.kind === "lock") await lock(root);
  else if (command.kind === "add") await add(root, command);
  else if (command.kind === "remove") await remove(root, command.name);
  else if (command.kind === "install") await install(root);
  else {
    await fetchLocked(root);
    await publish(root, command.isDryRun, () => {
      const project = readProject(root);
      const file = relative(process.cwd(), join(root, project.entry)) || project.entry;
      check({ file, root, packages: project.packages, system: project.system, project }, warnings);
      warnings.expectNone();
    });
  }
  return 0;
}

async function execute(command: Command): Promise<number> {
  if (command.kind === "fmt") return runFmt({ ...command, onDiags: (diags) => report(diags, command) });
  if (command.kind === "lsp") throw new Refusal("the editor server is only in the built compiler: build it with `bun run build`");
  if (command.kind === "doc") return doc(command);
  const warnings = new Warnings(command);
  if (command.kind === "login" || command.kind === "logout") {
    await (command.kind === "login" ? login() : logout());
    return 0;
  }
  if (command.kind === "lock" || command.kind === "add" || command.kind === "remove" || command.kind === "install" || command.kind === "publish") return changePackages(command, warnings);
  if (command.kind === "lint") return lint(command, warnings);
  const target = await findTarget(command.file);
  switch (command.kind) {
    case "check": {
      if (command.name !== undefined) return answer(target, command.name);
      if (command.isWatch) return watch(target, command);
      const checked = check(target, warnings);
      for (const { name, span } of checked.entry.ast.inspects) {
        const answers = inspect(checked, { name, line: span.line });
        if (answers.length === 0) say(`${span.file}:${span.line}: there is no variable \`${name}\``);
        for (const one of answers) say(showAnswer(one));
      }
      warnings.expectNone();
      return 0;
    }
    case "ir": {
      const { ll } = compileProgram(target.file, warnings.add, { ...target, ...(command.system && { system: command.system }) });
      warnings.expectNone();
      process.stdout.write(ll);
      return 0;
    }
    case "run":
      return runProgram(target, command, warnings);
    case "profile":
      return profileProgram(target, command, warnings);
    case "test":
      return testAll(target, command, warnings);
    case "build": {
      const isProject = command.file === undefined && target.project !== undefined;
      const system = command.system ?? target.system ?? hostSystem;
      const usualOut = defaultOut(isProject ? (target.project?.name ?? "") : target.file, system);
      const ending = system.family === "windows" ? ".dll" : ".so";
      const out = command.out ?? (command.hot === "module" ? `${usualOut.slice(0, usualOut.length - system.exe.length)}${ending}` : usualOut);
      expectOtherFile(out, target.file);
      const release = command.release || (target.project?.isRelease ?? false);
      const { project } = target;
      if (command.hot) {
        const module = command.hot === "module" ? { program: basename(usualOut) } : {};
        await buildHot(target.file, out, { ...target, ...module, system, release, warn: warnings.add, onChecked: () => warnings.expectNone() });
        return 0;
      }
      const plugin = isProject && project ? { plugin: { ...project.plugin, name: project.name, version: project.version, root: project.root } } : {};
      await buildExe(target.file, out, { ...target, ...plugin, system, release, warn: warnings.add, onChecked: () => warnings.expectNone() });
      return 0;
    }
  }
}

async function main(args: string[]): Promise<number> {
  let command: Command | undefined;
  try {
    const answer = args[0] === "--version" ? version : helpFor(args);
    if (answer !== undefined) {
      console.log(answer);
      return 0;
    }
    if (isPlanned(args[0])) throw new Refusal(`the command ${args[0]} is planned but not implemented yet`);
    command = readArgs(args);
    return await execute(command);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(cleanLines(complaint(error.message, args)));
      return 2;
    }
    // A diagnostic is already a finished line; anything else is named by its message alone, without a stack.
    if (error instanceof DiagError) report(error.diags, command ?? { isJson: false, deniesWarnings: false });
    else complain(`synd: ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof Refusal ? error.code : 1;
  }
}

// `process.exit` could cut off output that is still on its way into a pipe.
process.exitCode = await main(process.argv.slice(2));
