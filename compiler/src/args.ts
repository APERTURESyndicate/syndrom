import { basename, join, parse } from "node:path";
import type { LibraryName } from "./check/library.ts";
import { templates, type Template } from "./driver/new.ts";
import { packageRights, parseRights, type PackageRight } from "./packages/allow.ts";
import { isPackageName } from "./packages/spec.ts";
import { ownVersion, parseRange } from "./packages/version.ts";
import { closestName } from "./sema/closest-name.ts";
import { findSystem, type System } from "./system.ts";

export const usage = `usage:
  synd                                          in a console: try lines of code one by one
  synd new <name> [--template console|game|server|window|library]
                                                start a project in a new folder; \`.\` is this empty one
  synd build [file] [--release] [--out <file>] [--target windows-x64|linux-x64|macos-arm64|wasm|wasm-plugin|wasm-rules]
                                                build the program (out/<name>.exe by default)
  synd build --quick --target wasm|wasm-rules [file]
                                                at once and without LLVM: for tries and for tools that build by themselves
  synd build --lib [--python] [file] [--out <file>] [--target windows-x64|linux-x64|macos-arm64]
                                                a library of the functions :export for C, C++, C# and, with --python, Python
  synd build --debug [--test <name>] [file]     build it, or one test of it, for a debugger: with lines, variables and types;
                                                with --release, functions and lines for a profiler
  synd build --emit ir [file]                   print the LLVM IR
  synd build --emit rust [file] [--out <file>]  the Rust side of a game for what the file says under extern host
  synd bind <header.h> --lib <library> [--out <file>] [--include <dir>]... [--define <name[=value]>]...
      [--prefix <start of names>] [--target windows-x64|linux-x64|macos-arm64|wasm] [--force]
                                                a module of \`extern "c"\` for a C library by its header (src/<name>.synd)
  synd run [file] [--release] [-- arguments]    build and run
  synd run --hot [file]                         and replace :hot functions on the fly, after every edit
  synd build --hot | --plugin [file]            the same in parts: a program that waits for replacements, and the replacement itself
  synd check [file]                             only check
  synd check --var <name> [file]                what is known about a variable before the program runs
  synd check --watch [file]                     check after every change
  synd test [file] [--filter <part of a name>] [--seed <number>] [--release]
  synd test --output [file]                     show what the tests that pass have printed as well
  synd test --changed [file]                    only the tests that the edits since the last run reach
  synd test --coverage[=lcov] [file]            which lines the tests have run; lcov writes out/coverage.lcov
  synd bench [file] [--filter <part of a name>]  measure the time of the bench blocks, built as with --release
  synd profile [--json <file>] [file] [program arguments]
                                                build, run and show where the time went
  synd fix [--dry-run] [files and folders]      apply the edits that the errors name
  synd fmt [--check] [files and folders]        bring the code to one style
  synd lint [files and folders]                 find suspicious places
  synd doc [--out <folder>]                     the documentation of the project as one page (out/doc by default)
  synd doc <std | std/fs | list | file>         show the documentation of the library, a module or a type right here
  synd lock                                     record which packages the project is built from
  synd add <@scope/name[@version]> [--as <name>] [--allow files,net,programs,env,native]
                                                add a package of the registry to deps and download it; --allow says what it may do
  synd remove <name>                            take a package out of deps
  synd install                                  download the packages of the project and write down their versions
  synd update [name] [--dry-run]                take the newest versions that deps allows
  synd allow [name [files net programs env native | none]]
                                                what a package of the project may do; without rights it asks
  synd packages                                 show what the packages of the project do, and the packages on this computer
  synd packages open                            open the folder of the packages
  synd packages clean [--dry-run]               remove the versions that no project uses
  synd publish [--dry-run]                      send the project to the registry as a package
  synd login                                    keep a token of the registry on this computer
  synd logout                                   forget it
  synd lsp                                      a server for editors: errors, hints and navigation (LSP over stdin and stdout)
  synd completions <powershell|bash|zsh>        print a script that completes synd on Tab
                                                in the PowerShell profile: synd completions powershell | Out-String | Invoke-Expression; in .bashrc: eval "$(synd completions bash)"
without a file, the project is used: the nearest folder with project.synx
for all commands: --deny-warnings, --diagnostic-format text|json`;

export const version = `synd ${ownVersion}`;

// The lines about one command; nothing when there is no such command.
function usageOf(command: string): string {
  if (command === "") return "";
  const own: string[] = [];
  let isOwn = false;
  for (const line of usage.split("\n")) {
    // What is indented deeper goes on with the line above.
    if (!line.startsWith("      ")) isOwn = line.startsWith(`  synd ${command} `);
    if (isOwn) own.push(line);
  }
  return own.length > 0 ? ["usage:", ...own].join("\n") : "";
}

// `synd help`, `synd run --help` and the like.
export function helpFor([first = "", second = ""]: string[]): string | undefined {
  const asks = (arg: string): boolean => arg === "--help" || arg === "-h";
  if (first === "help") return usageOf(second) || usage;
  if (asks(first)) return usage;
  return asks(second) ? usageOf(first) || usage : undefined;
}

// What is wrong with the arguments and how that command is written; `synd` alone shows everything.
export function complaint(why: string, [command = ""]: string[]): string {
  if (why === "") return usage;
  const own = usageOf(command);
  return `synd: ${why}\n${own && `\n${own}\n`}run synd help to see all commands`;
}

export type Common = { deniesWarnings: boolean; isJson: boolean };

export type Command = Common &
  (
    | { kind: "new"; name: string; template: Template }
    | { kind: "check"; file?: string; name?: string; isWatch: boolean }
    | { kind: "ir"; file?: string; system?: System }
    | { kind: "rust"; file?: string; out?: string }
    | { kind: "bind"; header: string; library: string; out?: string; system?: System; includes: string[]; defines: string[]; prefix: string; force: boolean }
    | { kind: "build"; file?: string; release: boolean; isDebug: boolean; isQuick: boolean; test?: string; out?: string; system?: System; hot?: "program" | "module"; isLib: boolean; isForPython: boolean }
    | { kind: "run"; file?: string; release: boolean; isHot: boolean; args: string[] }
    | { kind: "test"; file?: string; release: boolean; showsOutput: boolean; filter?: string; seed?: number; coverage?: "lines" | "lcov"; isChanged: boolean }
    | { kind: "bench"; file?: string; filter?: string }
    | { kind: "profile"; file?: string; json?: string; args: string[] }
    | { kind: "fix"; paths: string[]; isDryRun: boolean }
    | { kind: "fmt"; paths: string[]; isCheck: boolean }
    | { kind: "lint"; paths: string[] }
    | { kind: "doc"; subject?: string; out?: string }
    | { kind: "lock" }
    | { kind: "add"; name: string; range?: string; alias?: string; allow?: PackageRight[] }
    | { kind: "allow"; name?: string; rights?: PackageRight[] }
    | { kind: "remove"; name: string }
    | { kind: "install" }
    | { kind: "update"; name?: string; isDryRun: boolean }
    | { kind: "packages"; action: "list" | "open" | "clean"; isDryRun: boolean }
    | { kind: "publish"; isDryRun: boolean }
    | { kind: "login" }
    | { kind: "logout" }
    | { kind: "lsp" }
    | { kind: "completions"; shell: Shell }
  );

// What follows them belongs to the program.
const runners = ["run", "profile"];

// The usage is shown after it; without a message that is all there is to say.
export class UsageError extends Error {}

function refuse(why: string): never {
  throw new UsageError(why);
}

type Options = { flags: Set<string>; values: Map<string, string>; files: string[]; rest: string[] };

const allowed: Record<string, { flags: string[]; values: string[] }> = {
  new: { flags: [], values: ["--template"] },
  build: { flags: ["--release", "--debug", "--quick", "--hot", "--plugin", "--lib", "--python"], values: ["--out", "--emit", "--target", "--test"] },
  run: { flags: ["--release", "--hot"], values: [] },
  bind: { flags: ["--force"], values: ["--lib", "--out", "--include", "--define", "--prefix", "--target"] },
  check: { flags: ["--watch"], values: ["--var"] },
  test: { flags: ["--release", "--output", "--changed", "--coverage", "--coverage=lcov"], values: ["--filter", "--seed"] },
  bench: { flags: [], values: ["--filter"] },
  profile: { flags: [], values: ["--json"] },
  fix: { flags: ["--dry-run"], values: [] },
  fmt: { flags: ["--check"], values: [] },
  lint: { flags: [], values: [] },
  doc: { flags: [], values: ["--out"] },
  lock: { flags: [], values: [] },
  add: { flags: [], values: ["--as", "--allow"] },
  allow: { flags: [], values: [] },
  remove: { flags: [], values: [] },
  install: { flags: [], values: [] },
  update: { flags: ["--dry-run"], values: [] },
  packages: { flags: ["--dry-run"], values: [] },
  publish: { flags: ["--dry-run"], values: [] },
  login: { flags: [], values: [] },
  logout: { flags: [], values: [] },
  // Editors like to say which way they are going to speak; there is only one here.
  lsp: { flags: ["--stdio"], values: [] },
  completions: { flags: [], values: [] },
};

const commonFlags: Record<string, "flag" | "value"> = { "--deny-warnings": "flag", "--diagnostic-format": "value" };

export const commandNames = Object.keys(allowed);

export const flagsOf = (command: string): string[] => [...(allowed[command]?.flags ?? []), ...(allowed[command]?.values ?? []), ...Object.keys(commonFlags)];

export const shells = ["powershell", "bash", "zsh"] as const;
export type Shell = (typeof shells)[number];

function failCommand(name: string): never {
  if (name === "") refuse("");
  if (name.endsWith(".synd")) refuse(`\`${name}\` is a file, but the command comes first: synd run ${name}`);
  const near = closestName(name.toLowerCase(), Object.keys(allowed));
  refuse(`there is no command \`${name}\`${near ? `; did you mean \`${near}\`?` : ""}`);
}

function readOptions(kind: string, args: string[]): Options {
  const known = Object.hasOwn(allowed, kind) ? allowed[kind] : undefined;
  if (!known) failCommand(kind);
  const options: Options = { flags: new Set(), values: new Map(), files: [], rest: [] };
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? "";
    if (arg === "--") {
      if (!runners.includes(kind)) refuse(`program arguments go after \`--\`, but \`synd ${kind}\` does not run the program`);
      options.rest = args.slice(at + 1);
      break;
    }
    const isKnown = known.flags.includes(arg) || known.values.includes(arg) || Object.hasOwn(commonFlags, arg);
    if (kind === "profile" && options.files.length > 0 && !isKnown) {
      options.rest = args.slice(at);
      break;
    }
    if (known.flags.includes(arg) || commonFlags[arg] === "flag") options.flags.add(arg);
    else if (known.values.includes(arg) || commonFlags[arg] === "value") {
      const value = args[++at];
      if (value === undefined || value.startsWith("--")) refuse(`a value is expected after \`${arg}\``);
      // These may be said again and again: the values stand line by line.
      const before = arg === "--include" || arg === "--define" ? options.values.get(arg) : undefined;
      options.values.set(arg, before === undefined ? value : `${before}\n${value}`);
    } else if (arg.startsWith("-")) {
      const all = [...known.flags, ...known.values, ...Object.keys(commonFlags)].join(", ");
      const advice = kind === "run" ? "; what the program itself needs goes after `--`" : "";
      refuse(`\`synd ${kind}\` has no flag \`${arg}\`; it has: ${all}${advice}`);
    } else options.files.push(arg);
  }
  return options;
}

function newCommand(common: Common, files: string[], said: string): Command {
  const [name, extra] = files;
  if (name === undefined || extra !== undefined) refuse("synd new takes one name: synd new hello");
  const template = templates.find((one) => one === said);
  if (!template) {
    const near = closestName(said.toLowerCase(), [...templates]);
    refuse(`there is no template \`${said}\`; there are: ${templates.join(", ")}${near ? `; did you mean \`${near}\`?` : ""}`);
  }
  return { ...common, kind: "new", name, template };
}

function bindCommand(common: Common, files: string[], values: Map<string, string>, force: boolean): Command {
  const [header, extra] = files;
  if (header === undefined || extra !== undefined) refuse("synd bind takes one header: synd bind sqlite3.h --lib sqlite3.dll");
  const library = values.get("--lib");
  if (library === undefined) refuse("synd bind needs the file of the library: --lib sqlite3.dll");
  const [out, target] = [values.get("--out"), values.get("--target")];
  const many = (name: string): string[] => values.get(name)?.split("\n") ?? [];
  return {
    ...common,
    kind: "bind",
    header,
    library,
    includes: many("--include"),
    defines: many("--define"),
    prefix: values.get("--prefix") ?? "",
    force,
    ...(out !== undefined && { out }),
    ...(target !== undefined && { system: findSystem(target) }),
  };
}

function rightsFrom(text: string): PackageRight[] {
  const read = parseRights(text);
  if ("rights" in read) return read.rights;
  const near = closestName(read.odd.toLowerCase(), [...packageRights, "none"]);
  refuse(`there is no right \`${read.odd}\`; there are: ${packageRights.join(", ")}, or none alone${near ? `; did you mean \`${near}\`?` : ""}`);
}

export function readArgs(args: string[]): Command {
  const [kind = "", ...tail] = args;
  const { flags, values, files, rest } = readOptions(kind, tail);
  const format = values.get("--diagnostic-format") ?? "text";
  if (format !== "text" && format !== "json") refuse(`--diagnostic-format is text or json, not ${format}`);
  const common: Common = { deniesWarnings: flags.has("--deny-warnings"), isJson: format === "json" };
  if (kind === "fix") return { ...common, kind, paths: files, isDryRun: flags.has("--dry-run") };
  if (kind === "fmt") return { ...common, kind, paths: files, isCheck: flags.has("--check") };
  if (kind === "lint") return { ...common, kind, paths: files };
  if (kind === "bind") return bindCommand(common, files, values, flags.has("--force"));
  if (kind === "new") return newCommand(common, files, values.get("--template") ?? "console");
  if (kind === "completions") {
    const shell = shells.find((one) => one === files[0]);
    if (!shell || files.length > 1) refuse("synd completions takes one shell: powershell, bash or zsh");
    return { ...common, kind, shell };
  }
  // What stands after `login` may be the token itself, and it must not come back in a message.
  if (kind === "login" && files.length > 0) refuse("synd login takes nothing after it: the token is read from the input");
  if (kind === "add" && files.length !== 1) refuse("synd add takes one package: synd add @scope/name");
  if (kind === "remove" && files.length !== 1) refuse("synd remove takes one name from deps");
  if (kind === "update") {
    if (files.length > 1) refuse("synd update takes one name from deps, or nothing");
    const [name] = files;
    return { ...common, kind, isDryRun: flags.has("--dry-run"), ...(name !== undefined && { name }) };
  }
  if (kind === "allow") {
    const [name, ...words] = files;
    return { ...common, kind, ...(name !== undefined && { name }), ...(words.length > 0 && { rights: rightsFrom(words.join(" ")) }) };
  }
  if (kind === "packages") {
    const [word = "list", ...more] = files;
    if (more.length > 0 || !(word === "open" || word === "clean" || files.length === 0)) refuse("synd packages takes open, clean or nothing after it");
    const action = word as "list" | "open" | "clean";
    if (flags.has("--dry-run") && action !== "clean") refuse("--dry-run goes with synd packages clean");
    return { ...common, kind, action, isDryRun: flags.has("--dry-run") };
  }
  // `synd check balance main.synd` is a short form of `--var`.
  const short = kind === "check" && files.length === 2 && !values.has("--var") ? files.shift() : undefined;
  const [file, extra] = files;
  if (extra !== undefined) {
    refuse(`unexpected \`${extra}\`: \`synd ${kind}\` works with one file${kind === "run" ? ", and program arguments go after `--`" : ""}`);
  }
  const release = flags.has("--release");
  const base = { ...common, ...(file !== undefined && { file }) };
  switch (kind) {
    case "check": {
      const name = values.get("--var") ?? short;
      const isWatch = flags.has("--watch");
      if (name !== undefined && isWatch) refuse("--watch checks the whole file and says nothing about a variable: use only one of them");
      return { ...base, kind, isWatch, ...(name !== undefined && { name }) };
    }
    case "run":
      return { ...base, kind, release, isHot: flags.has("--hot"), args: rest };
    case "test": {
      const seed = values.get("--seed");
      const filter = values.get("--filter");
      if (seed !== undefined && !/^\d{1,15}$/.test(seed)) refuse(`--seed is an integer of up to 15 digits, not ${seed}`);
      const coverage = flags.has("--coverage=lcov") ? "lcov" : flags.has("--coverage") ? "lines" : undefined;
      const isChanged = flags.has("--changed");
      if (isChanged && coverage !== undefined) refuse("--coverage counts the lines of all the tests: take --changed away");
      return { ...base, kind, release, showsOutput: flags.has("--output"), isChanged, ...(filter !== undefined && { filter }), ...(seed !== undefined && { seed: Number(seed) }), ...(coverage !== undefined && { coverage }) };
    }
    case "bench": {
      const filter = values.get("--filter");
      return { ...base, kind, ...(filter !== undefined && { filter }) };
    }
    case "profile": {
      const json = values.get("--json");
      return { ...base, kind, args: rest, ...(json !== undefined && { json }) };
    }
    case "doc": {
      const out = values.get("--out");
      return { ...common, kind, ...(file !== undefined && { subject: file }), ...(out !== undefined && { out }) };
    }
    case "lock":
      if (file !== undefined) refuse(`unexpected \`${file}\`: \`synd lock\` works with the whole project`);
      return { ...common, kind };
    case "add": {
      const [, name = "", range] = /^(@[^@]*)(?:@(.*))?$/.exec(file ?? "") ?? [];
      if (file?.startsWith("path:")) refuse(`a folder of your own is written in deps of project.synx: name "${file}"; synd add takes packages of the registry`);
      if (!isPackageName(name) || (range !== undefined && !parseRange(range))) {
        refuse(`"${file}" is not a package of the registry: write @scope/name or @scope/name@1.0.0`);
      }
      const [alias, rights] = [values.get("--as"), values.get("--allow")];
      return { ...common, kind, name, ...(range !== undefined && { range }), ...(alias !== undefined && { alias }), ...(rights !== undefined && { allow: rightsFrom(rights) }) };
    }
    case "remove":
      return { ...common, kind, name: file ?? "" };
    case "install":
    case "publish":
    case "login":
    case "logout":
      if (file !== undefined) refuse(`synd ${kind} takes nothing after it, and here is "${file}"`);
      return kind === "publish" ? { ...common, kind, isDryRun: flags.has("--dry-run") } : { ...common, kind };
    case "lsp":
      if (file !== undefined) refuse(`unexpected \`${file}\`: \`synd lsp\` gets its files from the editor`);
      return { ...common, kind };
    default: {
      const [emit, out, target] = ["--emit", "--out", "--target"].map((name) => values.get(name));
      const [isHot, isModule] = [flags.has("--hot"), flags.has("--plugin")];
      if (isHot && isModule) refuse("--hot builds the program and --plugin builds its replacement: use only one of them");
      const [isLib, isForPython] = [flags.has("--lib"), flags.has("--python")];
      if (isForPython && !isLib) refuse("--python writes a module beside a library: it goes with --lib");
      if (isLib && (isHot || isModule || emit !== undefined)) refuse("--lib builds a library for other languages: --hot, --plugin and --emit do not work with it");
      const hot = isHot ? { hot: "program" as const } : isModule ? { hot: "module" as const } : {};
      const system = target === undefined ? {} : { system: findSystem(target) };
      const isDebug = flags.has("--debug");
      if (isDebug && (isHot || isModule || isLib)) refuse("--debug is for a whole program, without --hot, --plugin and --lib");
      const isQuick = flags.has("--quick");
      if (isQuick && (release || isDebug || isHot || isModule || isLib || emit !== undefined)) refuse("--quick builds without LLVM, so nothing is optimized and there is nothing else to choose: of the other flags only --out and --target work with it");
      const test = values.get("--test");
      if (test !== undefined && !isDebug) refuse("--test builds one test for a debugger, together with --debug: to run tests, there is synd test --filter");
      if (emit !== undefined) {
        if (emit === "rust") {
          if (release || isDebug || isHot || isModule || target !== undefined) refuse("--emit rust writes the side of a game for its rules: only --out goes with it");
          return { ...base, kind: "rust", ...(out !== undefined && { out }) };
        }
        if (emit !== "ir") refuse(`--emit can only be ir or rust, not ${emit}`);
        // The IR is the same in both modes and goes to stdout: the other flags would be silently ignored.
        if (release || isDebug || isHot || isModule || out !== undefined) refuse("--emit ir prints the code and builds nothing: --release, --debug, --hot, --plugin and --out do not work with it");
        return { ...base, ...system, kind: "ir" };
      }
      return { ...base, ...system, kind: "build", release, isDebug, isQuick, ...(test !== undefined && { test }), isLib, isForPython, ...hot, ...(out !== undefined && { out }) };
    }
  }
}

export function defaultOut(name: string, { exe }: System): string {
  return join("out", `${parse(name).name}${exe}`);
}

const libraryEndings = { windows: ".dll", linux: ".so", macos: ".dylib" };

// Where a library goes and what it is called in C: `libshapes.so` is the library shapes, and a sign that C does not know
// in a name becomes `_`.
export function libraryOut(source: string, given: string | undefined, { family, name: system }: System, isForPython = false): { out: string; lib: LibraryName } {
  if (family === "wasm") throw new Error(`--lib works with windows-x64, linux-x64 and macos-arm64, not with ${system}`);
  const plain = (path: string): string => parse(path).name.replace(/\W/gu, "_");
  const start = family === "windows" ? "" : "lib";
  const out = given ?? join("out", `${start}${plain(source)}${libraryEndings[family]}`);
  const isUsual = given === undefined || plain(given) === plain(source);
  const name = isUsual ? plain(source) : plain(given).replace(family === "windows" ? /^$/ : /^lib(?=.)/, "");
  if (!/^[A-Za-z]/.test(name)) throw new Error(`the functions of the library would begin with \`${name}\`, and a name in C begins with a letter: give another file in --out`);
  return { out, lib: { name, file: basename(out), family, isForPython } };
}
