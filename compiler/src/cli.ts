import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { complaint, defaultOut, helpFor, libraryOut, readArgs, UsageError, version, type Command, type Common } from "./args.ts";
import { completionScript } from "./completions.ts";
import { DiagError, diagToJson, distinct, renderDiag, type Diag } from "./diag.ts";
import { apart, applied, fixesOf, type Fix } from "./fix.ts";
import { Frames } from "./frame.ts";
import { bind, findHeader, moduleName } from "./driver/bind.ts";
import { buildExe, buildProfiled, buildQuick } from "./driver/build.ts";
import { awaited, passOn } from "./driver/child.ts";
import { buildHot, runHot } from "./driver/hot.ts";
import { checkProgram, compileGame, compileProgram, sourceFiles, type Checked, type Warn } from "./driver/compile.ts";
import { Coverage, coverageLines, lcovText } from "./driver/coverage.ts";
import { inspect, showAnswer } from "./driver/inspect.ts";
import type { Site } from "./driver/load.ts";
import { newProject } from "./driver/new.ts";
import { counterFile, readProfile, showProfile, toJson } from "./driver/profile.ts";
import { findProjectRoot, readProject, type Project } from "./driver/project.ts";
import { windowsResources } from "./driver/resources.ts";
import { docPage } from "./doc/html.ts";
import type { ModuleDoc } from "./doc/collect.ts";
import { documentFile, documentLibrary, documentProgram, documentStd } from "./doc/library.ts";
import { showDoc, showModules } from "./doc/text.ts";
import { listPath, runFmt } from "./fmt/command.ts";
import { lintPaths } from "./lint/command.ts";
import { runRepl } from "./driver/repl.ts";
import { runTests, type TestResult } from "./driver/test.ts";
import { add, allow, fetchLocked, install, lock, remove, showRightsOf, update } from "./packages/commands.ts";
import { login, logout, publish } from "./packages/publish.ts";
import { cleanPackages, listPackages, openPackages } from "./packages/shelf.ts";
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
    return { file: entry, root, packages: project.packages, guests: project.guests, system: project.system, project };
  }
  const source = statSync(file, { throwIfNoEntry: false });
  if (!source) throw new Refusal(`there is no file ${file}`);
  if (source.isDirectory()) throw new Refusal(`${file} is a folder, not a file`);
  const root = findProjectRoot(dirname(file));
  if (root === undefined) return { file };
  await fetchLocked(root);
  const project = readProject(root);
  return { file, root, packages: project.packages, guests: project.guests, system: project.system, project };
}

// One file has many paths: other letter case, `..`, a hard link.
function expectOtherFile(out: string, file: string): void {
  const [target, source] = [out, file].map((path) => statSync(path, { bigint: true, throwIfNoEntry: false }));
  if (!target || !source || target.dev !== source.dev || target.ino !== source.ino) return;
  throw new Refusal(`${out} is the source itself, and the program would overwrite it: give another file in --out`, 2);
}

function report(diags: Diag[], { isJson }: Common): void {
  const frames = new Frames();
  const fixes = isJson ? fixesOf(diags, textOnDisk) : [];
  diags.forEach((diag, at) => complain(isJson ? diagToJson(diag, fixes[at]) : renderDiag(diag) + frames.under(diag.span)));
}

function textOnDisk(file: string): string | undefined {
  return statSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, "utf8") : undefined;
}

// Where a path really leads, through every link; a path that leads nowhere stays as it is.
const realOf = (path: string): string => (existsSync(path) ? realpathSync.native(path) : resolve(path));

// `synd fix` changes the files of the project itself, not those of its packages or of the library. A file alone has
// only its folder. A link may lead out of either, so the real places are compared.
function isOwnFile(file: string, root: string | undefined, folder: string): boolean {
  const way = relative(realOf(root ?? folder), realOf(file));
  return !way.startsWith("..") && !isAbsolute(way) && findProjectRoot(dirname(resolve(file))) === (root && resolve(root));
}

// The line after the errors of `check`, `run` and `build`, when some of them name their own cure.
function offerFix(diags: Diag[], file: string | undefined): void {
  const root = findProjectRoot(file === undefined ? process.cwd() : dirname(file));
  const folder = file === undefined ? process.cwd() : dirname(file);
  const count = fixesOf(diags, textOnDisk).filter((fixes, at) => fixes.length > 0 && isOwnFile(diags[at]?.span.file ?? "", root, folder)).length;
  const named = file === undefined ? "" : ` ${/\s/.test(file) ? `"${file}"` : file}`;
  if (count > 0) complain(`\`synd fix${named}\` will fix ${count} of them`);
}

// A check may show the next mistake only when the one before it is gone, but not forever.
const mostRounds = 20;

// The files that `synd fix` looks through; a module that an earlier one leads to is not checked again.
async function filesToFix(paths: string[]): Promise<string[]> {
  if (paths.length === 0) {
    const { file, root } = await findTarget(undefined);
    const rest = root === undefined ? [] : listPath(root, [".synd"]).filter((one) => findProjectRoot(dirname(one)) === resolve(root));
    return [file, ...rest.map((one) => relative(process.cwd(), one))];
  }
  return paths.flatMap((path) => {
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return [path];
    const manifest = existsSync(join(path, "project.synx")) ? join(path, readProject(path).entry) : join(path, "main.synd");
    const found = listPath(path, [".synd"]);
    const first = found.filter((one) => resolve(one) === resolve(manifest));
    return [...first, ...found.filter((one) => !first.includes(one))];
  });
}

// The messages about all the files, with the texts in `opened` in place of those on the disk, and which of the files
// that they name may be changed, each with what it belongs to.
async function checkAll(files: string[], opened: Map<string, string>): Promise<{ diags: Diag[]; own: Map<string, Home> }> {
  const seen = new Set<string>();
  const diags: Diag[] = [];
  const own = new Map<string, Home>();
  for (const file of files) {
    if (seen.has(resolve(file))) continue;
    const target = await findTarget(file);
    const asked = [target.file];
    try {
      diags.push(...checkProgram(target.file, { ...target, isTest: true, opened, onFile: (one) => asked.push(one) }).warnings);
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      diags.push(...error.diags);
    }
    for (const one of asked) {
      seen.add(resolve(one));
      const home = { root: target.root, folder: dirname(target.file) };
      if (isOwnFile(one, home.root, home.folder)) own.set(resolve(one), home);
    }
  }
  return { diags: distinct(diags), own };
}

// The project of a file, or without one the folder of the file that was checked.
type Home = { root: string | undefined; folder: string };

const shownPath = (file: string): string => relative(process.cwd(), file).replaceAll("\\", "/");

// Checks, puts in every edit that does not get in the way of another, and checks again while there is something to do.
async function fix({ paths, isDryRun }: Command & { kind: "fix" }): Promise<number> {
  const files = await filesToFix(paths);
  const opened = new Map<string, string>();
  const textOf = (file: string): string | undefined => opened.get(resolve(file)) ?? textOnDisk(file);
  // One line for all the places of a file where the same was done; lines are counted as they were before the command.
  const done = new Map<string, { file: string; line: number; note: string; count: number }>();
  const added = new Map<string, { line: number; count: number }[]>();
  let total = 0;
  let left: Diag[] = [];
  const homes = new Map<string, Home>();
  const foreign = new Set<string>();
  for (let round = 0; ; round++) {
    const { diags, own } = await checkAll(files, opened);
    left = diags;
    if (round === mostRounds) break;
    const wanted = new Map<string, { file: string; fixes: Fix[] }>();
    fixesOf(diags, textOf).forEach((fixes, at) => {
      const file = diags[at]?.span.file ?? "";
      if (fixes.length === 0) return;
      const home = own.get(resolve(file));
      if (!home) {
        foreign.add(shownPath(file));
        return;
      }
      homes.set(resolve(file), home);
      const one = wanted.get(resolve(file)) ?? { file, fixes: [] };
      one.fixes.push(...fixes);
      wanted.set(resolve(file), one);
    });
    if (wanted.size === 0) break;
    for (const [path, { file, fixes }] of wanted) {
      const unique = new Map(fixes.map((one) => [`${one.line} ${one.col} ${one.len} ${one.text}`, one]));
      const chosen = apart([...unique.values()]);
      const inserted = added.get(path) ?? [];
      for (const { line, note } of chosen) {
        const before = inserted.reduceRight((at, more) => (at >= more.line + more.count ? at - more.count : at), line);
        const key = `${path}\n${note}`;
        const same = done.get(key);
        if (same) same.count++;
        else done.set(key, { file, line: before, note, count: 1 });
      }
      for (const { line, text } of chosen) if (text.includes("\n")) inserted.push({ line, count: text.split("\n").length - 1 });
      added.set(path, inserted);
      total += chosen.length;
      opened.set(path, applied(textOf(file) ?? "", chosen));
    }
  }
  // A link may have been put in the way while the files were checked, so each is looked at again; one that leads to
  // nothing would make a new file wherever it points.
  let isRefused = false;
  if (!isDryRun) {
    for (const [path, text] of opened) {
      const home = homes.get(path);
      if (home && existsSync(path) && isOwnFile(path, home.root, home.folder)) writeFileSync(path, text);
      else {
        foreign.add(shownPath(path));
        isRefused = true;
      }
    }
  }
  const names = [...new Set([...done.values()].map((one) => one.file))];
  const sorted = [...done.values()].sort((a, b) => names.indexOf(a.file) - names.indexOf(b.file) || a.line - b.line);
  for (const { file, line, note, count } of sorted) say(`${shownPath(file)}:${line}: ${note}${count > 1 ? ` (${count} places)` : ""}`);
  for (const file of foreign) say(`${file}: left as it is: it is not a file of the project`);
  const errors = left.filter((diag) => !diag.code.startsWith("W")).length;
  say(isDryRun ? `to fix: ${total}, errors left after that: ${errors}; nothing is written` : `fixed: ${total}, errors left: ${errors}`);
  return errors > 0 || isRefused ? 1 : 0;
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
  if (system.files === "rules") throw new Refusal("rules are run by their game: `synd test` tries them here, and `synd build` makes the file for the game");
  throw new Refusal(`project.synx names the target ${system.name}, but this machine is ${hostSystem.name}: such a program can be built but not run`);
}

// Rules are tested on this machine, where other functions stand in for those of the game.
const inTests = (target: Target): Target => (target.system?.files === "rules" ? { ...target, system: hostSystem, isRules: true } : target);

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

// Files of the project itself with such blocks in them, wherever they lie. Only the word is looked for: a mistake in the
// rest of the line has to be told, not to leave the whole file out without a word.
const filesWith = (root: string, block: RegExp): string[] => filesOf(root, root).filter((file) => block.test(readFileSync(file, "utf8")));

// The files in a folder of a project, without those of a project inside of it.
function filesOf(root: string, folder: string): string[] {
  const own = listPath(folder, [".synd"]).filter((file) => findProjectRoot(dirname(file)) === resolve(root));
  return own.map((file) => relative(process.cwd(), file));
}

// The entry, and without a file in the command everything in the folder `tests` of the project.
function filesToRun(target: Target, command: { file?: string }): string[] {
  const files = [target.file];
  const folder = target.project && command.file === undefined ? join(target.project.root, "tests") : undefined;
  if (folder && existsSync(folder)) {
    const names = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".synd"));
    files.push(...names.sort().map((name) => relative(process.cwd(), join(folder, name))));
  }
  return files;
}

// Runs what `runTests` finds in those files, and then in the other files of the project that have such blocks.
async function runBlocks(target: Target, command: { file?: string }, block: RegExp, run: (file: string, onFile: (name: string) => void) => Promise<void>): Promise<void> {
  const read = new Set<string>();
  const one = (file: string): Promise<void> => run(file, (name) => void read.add(resolve(name)));
  for (const file of filesToRun(target, command)) await one(file);
  // Nothing uses these files, so the entry has not led to them.
  const others = target.project && command.file === undefined ? filesWith(target.project.root, block) : [];
  for (const file of others) if (!read.has(resolve(file))) await one(file);
}

async function benchAll(given: Target, command: Command & { kind: "bench" }, warnings: Warnings): Promise<number> {
  const target = inTests(given);
  expectHost(target);
  const frames = new Frames();
  let width = 0;
  let count = 0;
  let failed = 0;
  const known = new Set<string>();
  const onResult = ({ title, file, line, isOk, output }: TestResult): void => {
    count++;
    if (isOk) return say(`${title}${" ".repeat(Math.max(0, width - [...title].length))}  ${output}`);
    failed++;
    console.log(`FAIL ${title}\n     ${file}:${line}\n${(output + frames.underTrap(output)).replace(/^/gm, "     ")}`);
  };
  await runBlocks(target, command, /^bench\b/m, async (file, onFile) => {
    // The names are lined up, so all of those of the file are needed before the first result.
    const onBenches = (titles: string[]): void => void (width = Math.max(width, ...titles.map((title) => [...title].length)));
    await runTests(file, { ...target, ...command, release: true, isBench: true, warn: warnings.add, onResult, onBenches, onFile }, known);
    warnings.expectNone();
  });
  if (count === 0) console.log(command.filter ? `there are no benches with \`${command.filter}\` in their name` : "there are no benches");
  return failed > 0 || (count === 0 && command.filter) ? 1 : 0;
}

async function testAll(given: Target, command: Command & { kind: "test" }, warnings: Warnings): Promise<number> {
  const target = inTests(given);
  expectHost(target);
  const frames = new Frames();
  const onResult = ({ title, file, line, isOk, ms, output }: TestResult): void => {
    console.log(`${isOk ? "ok  " : "FAIL"} ${title} (${ms.toFixed(0)} ms)`);
    if (isOk && (!command.showsOutput || output === "")) return;
    const said = (output + frames.underTrap(output)).replace(/^/gm, "     ");
    console.log(isOk ? said : `     ${file}:${line}\n${said}`);
  };
  const known = new Set<string>();
  const results: TestResult[] = [];
  let unchanged = 0;
  const onUnchanged = (count: number): void => void (unchanged += count);
  const coverage = command.coverage ? new Coverage() : undefined;
  await runBlocks(target, command, /^test\b/m, async (file, onFile) => {
    results.push(...(await runTests(file, { ...target, ...command, coverage, warn: warnings.add, onResult, onUnchanged, onFile }, known)));
    warnings.expectNone();
  });
  const failed = results.filter((result) => !result.isOk).length;
  const isEmpty = results.length + unchanged === 0;
  if (isEmpty) console.log(command.filter ? `there are no tests with \`${command.filter}\` in their name` : "there are no tests");
  else if (results.length > 0) console.log(`\npassed: ${results.length - failed}, failed: ${failed}`);
  if (unchanged > 0) console.log(unchanged === 1 ? "1 test has not changed" : `${unchanged} tests have not changed`);
  if (coverage) showCoverage(coverage, target, command.coverage === "lcov");
  return failed > 0 || (isEmpty && command.filter) ? 1 : 0;
}

// The files of the program itself: not those of the library and not those of packages.
function showCoverage(coverage: Coverage, target: Target, isLcov: boolean): void {
  const base = target.root ?? dirname(resolve(target.file));
  const files = coverage.report(resolve(base), (file) => isOwnFile(file, target.root, dirname(target.file)));
  console.log("");
  for (const line of coverageLines(files)) say(line);
  if (!isLcov) return;
  const out = join(base, "out", "coverage.lcov");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, lcovText(files));
  say(`written to ${relative(process.cwd(), resolve(out)).replaceAll("\\", "/")}`);
}

// The entry, and without a file in the command also the files next to it that nothing has led to. Those of the folder
// `tests` are for `synd test`.
function checkProject(target: Target, command: { file?: string }, warnings: Warnings): void {
  const read = new Set<string>();
  const one = (file: string): void => {
    const checked = check({ ...target, file, onFile: (name) => void read.add(resolve(name)) }, warnings);
    for (const { name, span } of checked.entry.ast.inspects) {
      const answers = inspect(checked, { name, line: span.line });
      if (answers.length === 0) say(`${span.file}:${span.line}: there is no variable \`${name}\``);
      for (const found of answers) say(showAnswer(found));
    }
  };
  one(target.file);
  if (!target.project || command.file !== undefined) return;
  const { root } = target.project;
  const tests = join(resolve(root), "tests") + sep;
  for (const file of filesOf(root, dirname(resolve(target.file)))) {
    const path = resolve(file);
    if (!read.has(path) && !path.startsWith(tests)) one(file);
  }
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

type PackageCommand = Command & { kind: "lock" | "add" | "allow" | "remove" | "install" | "update" | "publish" };

async function changePackages(command: PackageCommand, warnings: Warnings): Promise<number> {
  const root = findProjectRoot(process.cwd());
  if (root === undefined) throw new Refusal("there is no project.synx here or above");
  if (command.kind === "lock") await lock(root);
  else if (command.kind === "add") await add(root, command);
  else if (command.kind === "allow") await allow(root, command.name, command.rights);
  else if (command.kind === "remove") await remove(root, command.name);
  else if (command.kind === "install") await install(root);
  else if (command.kind === "update") await update(root, command.name, command.isDryRun);
  else {
    await fetchLocked(root);
    await publish(root, command.isDryRun, () => {
      const project = readProject(root);
      const file = relative(process.cwd(), join(root, project.entry)) || project.entry;
      const { program } = check({ file, root, packages: project.packages, guests: project.guests, system: project.system, project }, warnings);
      warnings.expectNone();
      return program.modules.flatMap((module) => [...(module.embedded ?? [])]);
    });
  }
  return 0;
}

// The module goes beside the sources of the project, and without one into the current folder.
async function bindHeader(command: Command & { kind: "bind" }): Promise<number> {
  const header = findHeader(command.header, command.includes);
  if (header === undefined) throw new Refusal(`there is no file ${command.header}`);
  const root = findProjectRoot(process.cwd());
  const system = command.system ?? (root === undefined ? undefined : readProject(root).system) ?? hostSystem;
  const file = `${moduleName(header)}.synd`;
  const out = command.out ?? (root === undefined ? file : relative(process.cwd(), join(root, "src", file)));
  expectOtherFile(out, header);
  for (const line of await bind({ ...command, header, out, system })) say(line);
  return 0;
}

async function execute(command: Command): Promise<number> {
  if (command.kind === "bind") return bindHeader(command);
  if (command.kind === "fix") return fix(command);
  if (command.kind === "fmt") return runFmt({ ...command, onDiags: (diags) => report(diags, command) });
  if (command.kind === "lsp") throw new Refusal("the editor server is only in the built compiler: build it with `bun run build`");
  if (command.kind === "doc") return doc(command);
  if (command.kind === "completions") {
    process.stdout.write(cleanLines(completionScript(command.shell)));
    return 0;
  }
  if (command.kind === "new") {
    newProject(command.name, command.template);
    return 0;
  }
  const warnings = new Warnings(command);
  if (command.kind === "login" || command.kind === "logout") {
    await (command.kind === "login" ? login() : logout());
    return 0;
  }
  if (command.kind === "packages") {
    if (command.action === "open") return openPackages();
    if (command.action === "clean") return cleanPackages(command.isDryRun);
    const root = findProjectRoot(process.cwd());
    if (root !== undefined) showRightsOf(root);
    return listPackages();
  }
  if (command.kind === "lock" || command.kind === "add" || command.kind === "allow" || command.kind === "remove" || command.kind === "install" || command.kind === "update" || command.kind === "publish") {
    return changePackages(command, warnings);
  }
  if (command.kind === "lint") return lint(command, warnings);
  const target = await findTarget(command.file);
  switch (command.kind) {
    case "check": {
      if (command.name !== undefined) return answer(target, command.name);
      if (command.isWatch) return watch(target, command);
      checkProject(target, command, warnings);
      warnings.expectNone();
      return 0;
    }
    case "ir": {
      const { ll } = compileProgram(target.file, warnings.add, { ...target, ...(command.system && { system: command.system }) });
      warnings.expectNone();
      process.stdout.write(ll);
      return 0;
    }
    case "rust": {
      const text = compileGame(target.file, warnings.add, target);
      warnings.expectNone();
      if (command.out === undefined) process.stdout.write(text);
      else writeFileSync(command.out, text);
      return 0;
    }
    case "run":
      return runProgram(target, command, warnings);
    case "profile":
      return profileProgram(target, command, warnings);
    case "test":
      return testAll(target, command, warnings);
    case "bench":
      return benchAll(target, command, warnings);
    case "build": {
      const isProject = command.file === undefined && target.project !== undefined;
      const system = command.system ?? target.system ?? hostSystem;
      const source = isProject ? (target.project?.name ?? "") : target.file;
      if (command.isLib) {
        const { out, lib } = libraryOut(source, command.out, system, command.isForPython);
        expectOtherFile(out, target.file);
        await buildExe(target.file, out, { ...target, system, lib, release: true, warn: warnings.add, onChecked: () => warnings.expectNone() });
        return 0;
      }
      const usualOut = defaultOut(source, system);
      const ending = system.family === "windows" ? ".dll" : ".so";
      const named = command.out ?? (command.hot === "module" ? `${usualOut.slice(0, usualOut.length - system.exe.length)}${ending}` : usualOut);
      // Whoever names the page means the page, and the module goes beside it.
      const out = system.name === "wasm" ? named.replace(/\.html$/, ".wasm") : named;
      expectOtherFile(out, target.file);
      const { isDebug, test } = command;
      if (isDebug && system.family === "wasm") throw new Refusal(`--debug does not work with the target ${system.name}: debuggers read programs for Windows, Linux and macOS`);
      if (command.isQuick) {
        if (!["wasm", "wasm-rules"].includes(system.name)) throw new Refusal(`--quick works with the targets wasm and wasm-rules, not with ${system.name}: add --target wasm`);
        await buildQuick(target.file, out, { ...target, system, warn: warnings.add, onChecked: () => warnings.expectNone() });
        return 0;
      }
      const release = command.release || (!isDebug && (target.project?.isRelease ?? false));
      // The code of the release, with names and lines for a profiler.
      const isNamed = isDebug && release;
      const { project } = target;
      if (command.hot) {
        const module = command.hot === "module" ? { program: basename(usualOut) } : {};
        await buildHot(target.file, out, { ...target, ...module, system, release, warn: warnings.add, onChecked: () => warnings.expectNone() });
        return 0;
      }
      const plugin = isProject && project ? { plugin: { ...project.plugin, name: project.name, version: project.version, root: project.root } } : {};
      // The icon and the version are those of the program of the project, not of another file in it.
      const isEntry = project !== undefined && realOf(target.file) === realOf(join(project.root, project.entry));
      const stamped = isEntry && system.family === "windows" ? { resources: windowsResources(project, basename(out)) } : {};
      // Under a debugger people read what the program prints.
      const terminal = project?.console ?? ((isDebug && !isNamed) || "auto");
      await buildExe(target.file, out, { ...target, ...plugin, ...stamped, system, release, isDebug: isDebug && !isNamed, isNamed, console: terminal, ...(test !== undefined && { test }), warn: warnings.add, onChecked: () => warnings.expectNone() });
      return 0;
    }
  }
}

// `synd` with nothing after it is a session in a console. The variable lets the tests type through a pipe.
const isSession = (args: string[]): boolean => args.length === 0 && (process.env.SYNDROM_REPL === "1" || (process.stdin.isTTY === true && process.stdout.isTTY === true));

async function session(): Promise<number> {
  const root = findProjectRoot(process.cwd());
  if (root === undefined) return runRepl({ root: process.cwd() });
  await fetchLocked(root);
  const { packages, guests, system } = readProject(root);
  return runRepl({ root, packages, guests, system });
}

async function main(args: string[]): Promise<number> {
  let command: Command | undefined;
  try {
    if (isSession(args)) return await session();
    const answer = args[0] === "--version" ? version : helpFor(args);
    if (answer !== undefined) {
      console.log(answer);
      return 0;
    }
    command = readArgs(args);
    return await execute(command);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(cleanLines(complaint(error.message, args)));
      return 2;
    }
    // A diagnostic is already a finished line; anything else is named by its message alone, without a stack.
    if (error instanceof DiagError) {
      report(error.diags, command ?? { isJson: false, deniesWarnings: false });
      if (command && !command.isJson && (command.kind === "check" || command.kind === "run" || command.kind === "build")) offerFix(error.diags, command.file);
    } else complain(`synd: ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof Refusal ? error.code : 1;
  }
}

// `process.exit` could cut off output that is still on its way into a pipe.
process.exitCode = await main(process.argv.slice(2));
