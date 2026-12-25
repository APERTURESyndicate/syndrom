import { join, parse } from "node:path";
import { isPackageName } from "./packages/spec.ts";
import { ownVersion, parseRange } from "./packages/version.ts";
import { closestName } from "./sema/closest-name.ts";
import { findSystem, type System } from "./system.ts";

export const usage = `usage:
  synd build [file] [--release] [--out <file>] [--target windows-x64|linux-x64|macos-arm64|wasm|wasm-plugin]
                                                build the program (out/<name>.exe by default)
  synd build --emit ir [file]                   print the LLVM IR
  synd run [file] [--release] [-- arguments]    build and run
  synd run --hot [file]                         and replace :hot functions on the fly, after every edit
  synd build --hot | --plugin [file]            the same in parts: a program that waits for replacements, and the replacement itself
  synd check [file]                             only check
  synd check --var <name> [file]                what is known about a variable before the program runs
  synd check --watch [file]                     check after every change
  synd test [file] [--filter <part of a name>] [--seed <number>] [--release]
  synd profile [--json <file>] [file] [program arguments]
                                                build, run and show where the time went
  synd fmt [--check] [files and folders]        bring the code to one style
  synd lint [files and folders]                 find suspicious places
  synd doc [--out <folder>]                     the documentation of the project as one page (out/doc by default)
  synd doc <std | std/fs | list | file>         show the documentation of the library, a module or a type right here
  synd lock                                     record which packages the project is built from
  synd add <@scope/name[@version]> [--as <name>]
                                                add a package of the registry to deps and download it
  synd remove <name>                            take a package out of deps
  synd install                                  download the packages of the project and write down their versions
  synd publish [--dry-run]                      send the project to the registry as a package
  synd login                                    keep a token of the registry on this computer
  synd logout                                   forget it
  synd lsp                                      a server for editors: errors, hints and navigation (LSP over stdin and stdout)
without a file, the project is used: the nearest folder with project.synx
for all commands: --deny-warnings, --diagnostic-format text|json`;

export const version = `synd ${ownVersion}`;

// The lines about one command; nothing when there is no such command.
function usageOf(command: string): string {
  const lines = usage.split("\n");
  const isOwn = (line: string | undefined): boolean => line?.startsWith(`  synd ${command} `) ?? false;
  const own = lines.filter((line, at) => isOwn(line) || (line.startsWith("      ") && isOwn(lines[at - 1])));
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
    | { kind: "check"; file?: string; name?: string; isWatch: boolean }
    | { kind: "ir"; file?: string; system?: System }
    | { kind: "build"; file?: string; release: boolean; out?: string; system?: System; hot?: "program" | "module" }
    | { kind: "run"; file?: string; release: boolean; isHot: boolean; args: string[] }
    | { kind: "test"; file?: string; release: boolean; filter?: string; seed?: number }
    | { kind: "profile"; file?: string; json?: string; args: string[] }
    | { kind: "fmt"; paths: string[]; isCheck: boolean }
    | { kind: "lint"; paths: string[] }
    | { kind: "doc"; subject?: string; out?: string }
    | { kind: "lock" }
    | { kind: "add"; name: string; range?: string; alias?: string }
    | { kind: "remove"; name: string }
    | { kind: "install" }
    | { kind: "publish"; isDryRun: boolean }
    | { kind: "login" }
    | { kind: "logout" }
    | { kind: "lsp" }
  );

const planned = ["update"];

// What follows them belongs to the program.
const runners = ["run", "profile"];

// A planned command that is not here yet must not look like a mistake of the user.
export function isPlanned(name: string | undefined): name is string {
  return name !== undefined && planned.includes(name);
}

// The usage is shown after it; without a message that is all there is to say.
export class UsageError extends Error {}

function refuse(why: string): never {
  throw new UsageError(why);
}

type Options = { flags: Set<string>; values: Map<string, string>; files: string[]; rest: string[] };

const allowed: Record<string, { flags: string[]; values: string[] }> = {
  build: { flags: ["--release", "--hot", "--plugin"], values: ["--out", "--emit", "--target"] },
  run: { flags: ["--release", "--hot"], values: [] },
  check: { flags: ["--watch"], values: ["--var"] },
  test: { flags: ["--release"], values: ["--filter", "--seed"] },
  profile: { flags: [], values: ["--json"] },
  fmt: { flags: ["--check"], values: [] },
  lint: { flags: [], values: [] },
  doc: { flags: [], values: ["--out"] },
  lock: { flags: [], values: [] },
  add: { flags: [], values: ["--as"] },
  remove: { flags: [], values: [] },
  install: { flags: [], values: [] },
  publish: { flags: ["--dry-run"], values: [] },
  login: { flags: [], values: [] },
  logout: { flags: [], values: [] },
  // Editors like to say which way they are going to speak; there is only one here.
  lsp: { flags: ["--stdio"], values: [] },
};

const commonFlags: Record<string, "flag" | "value"> = { "--deny-warnings": "flag", "--diagnostic-format": "value" };

function failCommand(name: string): never {
  if (name === "") refuse("");
  if (name.endsWith(".synd")) refuse(`\`${name}\` is a file, but the command comes first: synd run ${name}`);
  const near = closestName(name.toLowerCase(), [...Object.keys(allowed), ...planned]);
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
      options.values.set(arg, value);
    } else if (arg.startsWith("-")) {
      const all = [...known.flags, ...known.values, ...Object.keys(commonFlags)].join(", ");
      const advice = kind === "run" ? "; what the program itself needs goes after `--`" : "";
      refuse(`\`synd ${kind}\` has no flag \`${arg}\`; it has: ${all}${advice}`);
    } else options.files.push(arg);
  }
  return options;
}

export function readArgs(args: string[]): Command {
  const [kind = "", ...tail] = args;
  const { flags, values, files, rest } = readOptions(kind, tail);
  const format = values.get("--diagnostic-format") ?? "text";
  if (format !== "text" && format !== "json") refuse(`--diagnostic-format is text or json, not ${format}`);
  const common: Common = { deniesWarnings: flags.has("--deny-warnings"), isJson: format === "json" };
  if (kind === "fmt") return { ...common, kind, paths: files, isCheck: flags.has("--check") };
  if (kind === "lint") return { ...common, kind, paths: files };
  // What stands after `login` may be the token itself, and it must not come back in a message.
  if (kind === "login" && files.length > 0) refuse("synd login takes nothing after it: the token is read from the input");
  if (kind === "add" && files.length !== 1) refuse("synd add takes one package: synd add @scope/name");
  if (kind === "remove" && files.length !== 1) refuse("synd remove takes one name from deps");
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
      return { ...base, kind, release, ...(filter !== undefined && { filter }), ...(seed !== undefined && { seed: Number(seed) }) };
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
      const alias = values.get("--as");
      return { ...common, kind, name, ...(range !== undefined && { range }), ...(alias !== undefined && { alias }) };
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
      const hot = isHot ? { hot: "program" as const } : isModule ? { hot: "module" as const } : {};
      const system = target === undefined ? {} : { system: findSystem(target) };
      if (emit !== undefined) {
        if (emit !== "ir") refuse(`--emit can only be ir, not ${emit}`);
        // The IR is the same in both modes and goes to stdout: the other flags would be silently ignored.
        if (release || isHot || isModule || out !== undefined) refuse("--emit ir prints the code and builds nothing: --release, --hot, --plugin and --out do not work with it");
        return { ...base, ...system, kind: "ir" };
      }
      return { ...base, ...system, kind: "build", release, ...hot, ...(out !== undefined && { out }) };
    }
  }
}

export function defaultOut(name: string, { exe }: System): string {
  return join("out", `${parse(name).name}${exe}`);
}
