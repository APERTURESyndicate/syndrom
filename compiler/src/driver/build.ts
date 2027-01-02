import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import glue from "../../../runtime/clib/glue.py" with { type: "text" };
import type { Family } from "../../../std/index.ts";
import { checkProgram } from "../check/program.ts";
import type { Host, Output } from "../llvm/module.ts";
import { split } from "../llvm/split.ts";
import type { Console, ProfilePlace } from "../sema/collect.ts";
import { hostSystem, systems, type System } from "../system.ts";
import { makeFile, makeRules, type QuickFile } from "../wasm/file.ts";
import { writePython, type Library } from "./c-glue.ts";
import { awaited } from "./child.ts";
import { compileProfiled, compileProgram, compileTest, expectRules, expectStart, mediaOf, type Warn } from "./compile.ts";
import { sharedStub } from "./elf-stub.ts";
import { importLibrary } from "./import-lib.ts";
import { writeJs, writePage, writeTypes } from "./js-glue.ts";
import type { Site } from "./load.ts";
import { widenStack } from "./macho.ts";
import { writePackage, type PluginInfo } from "./package.ts";
import { dylibStub } from "./tbd.ts";
import { findGatherer, findToolchain } from "./toolchain.ts";

async function runTool(exe: string, args: string[]): Promise<void> {
  // lld-link adds the contents of LINK and _LINK_ to its command line; SDKROOT may lead clang to the headers of another
  // system, and it needs none here.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !["LINK", "_LINK_", "SDKROOT"].includes(name.toUpperCase())),
  );
  const child = awaited(Bun.spawn([exe, ...args], { env, stdout: "ignore", stderr: "pipe" }));
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`${basename(exe)} exited with code ${code}:\n${stderr.trimEnd().replaceAll("\r\n", "\n").replace(/^/gm, "  ")}`);
}

const linuxRuntimeCalls =
  "__libc_start_main _exit write isatty fcntl open poll malloc realloc free sigaltstack sigaction signal kill raise fflush getauxval getrlimit setrlimit access " +
  "__errno_location mmap munmap memcpy memmove memset memcmp bcmp strlen";

const macosRuntimeCalls =
  "_exit write isatty fcntl open poll malloc realloc free sigaltstack sigaction signal kill raise fflush getentropy access dlopen dlsym strlen " +
  "__error _tlv_bootstrap clock_gettime_nsec_np pthread_create pthread_attr_init pthread_attr_setdetachstate pthread_attr_setstacksize " +
  "os_unfair_lock_trylock os_unfair_lock_lock os_unfair_lock_unlock memcpy memmove memset memcmp bcmp bzero memset_pattern4 memset_pattern8 memset_pattern16";

// What the runtime itself and the code that LLVM makes call.
const runtimeImports: Record<Family, Record<string, string[]>> = {
  windows: {
    "kernel32.dll": [
      "GetStdHandle",
      "GetConsoleMode",
      "WriteFile",
      "ExitProcess",
      "SetConsoleOutputCP",
      "GetConsoleOutputCP",
      "AddVectoredExceptionHandler",
      "SetThreadStackGuarantee",
      "GetProcessHeap",
      "EncodePointer",
      "HeapAlloc",
      "HeapReAlloc",
      "HeapFree",
      "TryAcquireSRWLockExclusive",
      "AcquireSRWLockExclusive",
      "ReleaseSRWLockExclusive",
      "Sleep",
    ],
    "ntdll.dll": ["memcpy", "memmove", "memset", "memcmp", "strlen", "wcslen"],
  },
  linux: {
    "libc.so.6": linuxRuntimeCalls.split(" "),
    "libpthread.so.0": ["pthread_create", "pthread_detach", "pthread_attr_init", "pthread_attr_setdetachstate", "pthread_mutex_lock", "pthread_mutex_unlock"],
    "libdl.so.2": ["dlopen", "dlsym"],
  },
  macos: { "/usr/lib/libSystem.B.dylib": macosRuntimeCalls.split(" ") },
  // A module names its imports itself.
  wasm: {},
};
// What LLVM turns into calls: `%` of fractional numbers, and a joined multiplication and addition,
// for which the oldest processors that programs have to run on have no instruction.
const mathImports = ["fmod", "fmodf", "fma", "fmaf"];

function importsOf(output: Output, { family, libraries }: System): Map<string, Set<string>> {
  const all = new Map<string, Set<string>>();
  if (family === "wasm") return all;
  const add = (library: string, names: Iterable<string>): void => {
    const key = family === "windows" ? library.toLowerCase() : library;
    const known = all.get(key) ?? new Set<string>();
    for (const name of names) known.add(name);
    all.set(key, known);
  };
  for (const [library, names] of Object.entries(runtimeImports[family])) add(library, names);
  // Not one regular expression: Bun 1.3.10 reads behind the end of a text that fills its last page of memory, and dies.
  if ([" = frem ", "@llvm.fma."].some((call) => output.ll.includes(call))) add(libraries.libm ?? "", mathImports);
  for (const [library, names] of output.imports) add(library, names);
  return all;
}

// What the linker reads in place of a library.
const stubs: Record<Family, { ending: string; make: (library: string, names: Set<string>) => Buffer | string }> = {
  windows: { ending: ".lib", make: importLibrary },
  linux: { ending: "", make: sharedStub },
  macos: { ending: ".tbd", make: dylibStub },
  wasm: { ending: "", make: () => "" },
};

// `borrowed`: what a module of functions `:hot` takes from the program that it is for, and the file name of that.
// `partBytes`: how much text goes into a part of the program that a clang of its own compiles.
export type LinkOptions = {
  release: boolean;
  workDir?: string;
  system?: System;
  plugin?: PluginInfo;
  borrowed?: { from: string; names: string[] };
  partBytes?: number;
  // The `.res` file with the icon and the version of a program for Windows.
  resources?: Buffer;
};

// Runs the work of all items, no more than one for each processor at a time.
async function sideBySide<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const left = [...items];
  const worker = async (): Promise<void> => {
    for (let item = left.shift(); item !== undefined; item = left.shift()) await work(item);
  };
  const ends = await Promise.allSettled(items.slice(0, availableParallelism()).map(worker));
  for (const end of ends) if (end.status === "rejected") throw end.reason;
}

export async function link(output: Output, outExe: string, options: LinkOptions): Promise<void> {
  const system = options.system ?? hostSystem;
  const { clang, linker, flavor } = findToolchain(system.family);
  const dir = options.workDir ?? (await mkdtemp(join(tmpdir(), "syndrom-")));

  const level = options.release ? "-O2" : "-O0";
  // A program for Linux is loaded at an address that nobody can guess.
  const place = system.family === "linux" ? [output.hot?.role === "module" || output.lib ? "-fPIC" : "-fPIE"] : [];
  // The linker leaves out what is not used, function by function.
  const sections = system.family === "linux" || (system.family === "windows" && options.release) ? ["-ffunction-sections", "-fdata-sections"] : [];

  const compile = async (): Promise<string[]> => {
    // Programs for WebAssembly are small.
    const parts = system.family === "wasm" ? [output.ll] : split(output.ll, options.release, options.partBytes);
    // The assembler reads the blobs from the folder of the build: their names alone stand in the text.
    await Promise.all([...output.blobs].map(([name, bytes]) => writeFile(join(dir, name), bytes)));
    const include = output.blobs.size > 0 ? ["-Xclang", "-I", "-Xclang", dir] : [];
    const jobs = parts.map((text, at) => ({ text, name: join(dir, parts.length === 1 ? "program" : `part${at}`) }));
    // The largest go first: nobody waits for the last one that way.
    await sideBySide(jobs.toSorted((a, b) => b.text.length - a.text.length), async ({ text, name }) => {
      await writeFile(`${name}.ll`, text);
      await runTool(clang, ["-c", "-Wno-override-module", `--target=${system.triple}`, level, ...place, ...sections, ...include, `${name}.ll`, "-o", `${name}.obj`]);
    });
    return jobs.map(({ name }) => `${name}.obj`);
  };

  const writeImports = async (library: string, names: Set<string>): Promise<string> => {
    const { ending, make } = stubs[system.family];
    const lib = join(dir, `${library.replace(/[^\w.]/g, "_")}${ending}`);
    await writeFile(lib, make(library, names));
    return lib;
  };

  try {
    const libraries = importsOf(output, system);
    if (options.borrowed && system.family === "windows") libraries.set(options.borrowed.from, new Set(options.borrowed.names));
    const inputs = [compile(), ...[...libraries].map(async ([library, names]) => [await writeImports(library, names)])];
    if (output.debug?.natvis) await writeFile(join(dir, natvisFile), output.debug.natvis);
    // Every step has to finish even if one fails: a running clang would keep the folder from being removed.
    await Promise.allSettled(inputs);
    const files = (await Promise.all(inputs)).flat();
    if (options.resources && system.family === "windows") {
      const res = join(dir, "program.res");
      await writeFile(res, options.resources);
      files.push(res);
    }
    const isPlugin = system.name === "wasm-plugin";
    const isRules = system.name === "wasm-rules";
    // The linker writes the name of its file into a module, and the same rules have to give the same file under any name.
    const linked = isPlugin ? join(dir, "plugin.wasm") : isRules ? join(dir, "rules.wasm") : resolve(outExe);
    await runTool(linker, [...flavor, ...linkerArgs[system.family](linked, files, output, dir)]);
    if (system.family === "macos" && !output.lib) await writeFile(linked, widenStack(await readFile(linked), stackSize));
    // The program only names the objects with its lines and variables, and they go away.
    if (output.debug && system.family === "macos") await runTool(findGatherer(), [linked]);
    if (isRules) return await copyFile(linked, resolve(outExe));
    if (output.lib) return await writeBeside(outExe, output.lib, system.family);
    const { host } = output;
    if (!host) return;
    if (!isPlugin) return await writeHost(outExe, { host, imports: output.imports });
    const plain = { name: parse(outExe).name, version: "0.0.0", needs: [], root: ".", files: [] };
    await writePackage(outExe, await readFile(linked), host, options.plugin ?? plain);
  } finally {
    // Another process may hold a file here; a leftover folder must not replace the result of the build.
    if (options.workDir === undefined) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function writeHost(wasm: string, { host, imports }: { host: Host; imports: Output["imports"] }): Promise<void> {
  const base = wasm.replace(/\.wasm$/, "");
  const asked = imports.get("syndrom_page");
  const js = writeJs(wasm, host, asked !== undefined);
  await Promise.all([writeFile(`${base}.js`, js), writeFile(`${base}.d.ts`, writeTypes(host, asked !== undefined))]);
  if (!asked?.has("page_open") || !host.hasMain) return;
  const files = new Map<string, Uint8Array>();
  for (const { name, path } of host.media ?? []) files.set(name, await readFile(path));
  await writeFile(`${base}.html`, writePage(basename(base), js, await readFile(wasm), files));
}

async function writeBeside(out: string, lib: Library, family: Family): Promise<void> {
  const base = join(dirname(out), lib.name);
  await Promise.all([writeFile(`${base}.h`, lib.header), ...(lib.isForPython ? [writeFile(`${base}.py`, writePython(glue, lib, family))] : [])]);
}

// How a debugger on Windows shows values: the linker puts the file into the .pdb.
const natvisFile = "syndrom.natvis";

type LinkerArgs = (out: string, inputs: string[], output: Output, dir: string) => string[];

// The same stack on every system, see widen_stack in runtime/linux/rt.ll. Only addresses are set aside for it.
const stackSize = 67108864;

const windowsArgs: LinkerArgs = (out, inputs, output, dir) => [
  ...(output.hot?.role === "module" || output.lib ? ["/dll", "/noentry"] : ["/entry:syn_start", `/subsystem:${output.isWindowed ? "windows" : "console"}`, `/stack:${stackSize}`]),
  ...(output.hot ? ["/noimplib"] : []),
  ...(output.lib ? [`/implib:${out.replace(/\.dll$/i, "")}.lib`] : []),
  "/nodefaultlib",
  // A debugger does not know which of two functions it is in when they are one and the same code.
  ...(output.debug ? ["/debug", "/pdbaltpath:%_PDB%", `/natvis:${join(dir, natvisFile)}`, "/opt:ref,noicf"] : ["/opt:ref,icf"]),
  // The same source gives the same file: no time in its header.
  "/Brepro",
  ...(output.ll.includes("\n@_tls_used = ") ? ["/include:_tls_used"] : []),
  `/out:${out}`,
  ...inputs,
];

const linuxArgs: LinkerArgs = (out, inputs, { hot, lib, debug }) => [
  ...(lib ? ["-shared", `-soname=${lib.file}`] : hot?.role === "module" ? ["-shared"] : ["-pie", "--dynamic-linker=/lib64/ld-linux-x86-64.so.2", "--entry=syn_start"]),
  ...(hot?.role === "program" ? ["--export-dynamic"] : []),
  "--gc-sections",
  ...(debug ? [] : ["--icf=all"]),
  "--as-needed",
  "--hash-style=gnu",
  "-znow",
  "-zrelro",
  "-znoexecstack",
  "-o",
  out,
  ...inputs,
];

// The system starts only what is signed; a signature without a name is enough for that.
const macosArgs: LinkerArgs = (out, inputs, { lib, debug }) => [
  ...(lib ? ["-dylib", "-install_name", `@rpath/${lib.file}`, ...lib.names.flatMap((name) => ["-exported_symbol", `_${name}`])] : []),
  "-arch",
  "arm64",
  "-platform_version",
  "macos",
  "13.0",
  "13.0",
  "-dead_strip",
  ...(debug ? [] : ["--icf=all"]),
  "-adhoc_codesign",
  "-o",
  // The signature names the program by what comes after the last `/`: with `\` it would name every folder of this computer.
  out.replaceAll("\\", "/"),
  ...inputs,
];

// The stack comes first in memory, so that its end is the end of memory and meets a trap there. The host puts the
// pointer back after an exception.
const wasmArgs: LinkerArgs = (out, inputs) => ["--no-entry", "--stack-first", "-zstack-size=1048576", "--export=__stack_pointer", "--gc-sections", "-o", out, ...inputs];

const linkerArgs: Record<Family, LinkerArgs> = { windows: windowsArgs, linux: linuxArgs, macos: macosArgs, wasm: wasmArgs };

// `onChecked` runs before any tool is started and may stop the build.
export type BuildOptions = Site & Pick<LinkOptions, "release" | "plugin" | "partBytes" | "resources"> & { isDebug?: boolean; isNamed?: boolean; console?: Console; test?: string; warn?: Warn; onChecked?: () => void };

// With `test` the program is that one test of the file.
export async function buildExe(srcPath: string, outExe: string, options: BuildOptions): Promise<void> {
  const target = { ...options, isTraced: !options.release };
  await finish(options.test === undefined ? compileProgram(srcPath, options.warn, target) : compileTest(srcPath, options.test, target), outExe, options);
}

// A program for a page, or the rules of a game, without LLVM: there at once, and slower than `--release`.
export async function buildQuick(srcPath: string, outExe: string, options: Omit<BuildOptions, "release">): Promise<void> {
  const checked = checkProgram(srcPath, options);
  if (options.warn) checked.warnings.forEach(options.warn);
  const isRules = options.system?.files === "rules";
  if (isRules) expectRules(checked.program);
  else expectStart(checked, systems.wasm);
  const made: QuickFile = isRules ? { bytes: makeRules(checked) } : makeFile(checked, checked.mainSir);
  options.onChecked?.();
  await mkdir(dirname(resolve(outExe)), { recursive: true });
  await writeFile(resolve(outExe), made.bytes);
  if (made.page) await writeHost(outExe, { ...made.page, host: { ...made.page.host, media: mediaOf(checked.program) } });
}

// The program for `synd profile`. It is optimized like a release: other numbers would say little.
export async function buildProfiled(srcPath: string, outExe: string, options: Omit<BuildOptions, "release">): Promise<ProfilePlace[]> {
  const { output, places } = compileProfiled(srcPath, options.warn, options);
  await finish(output, outExe, { ...options, release: true });
  return places;
}

async function finish(output: Output, outExe: string, options: BuildOptions): Promise<void> {
  options.onChecked?.();
  await mkdir(dirname(resolve(outExe)), { recursive: true });
  await link(output, outExe, options);
}
