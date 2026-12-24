import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import type { Family } from "../../../std/index.ts";
import type { Host, Output } from "../llvm/module.ts";
import type { ProfilePlace } from "../sema/collect.ts";
import { hostSystem, type System } from "../system.ts";
import { awaited } from "./child.ts";
import { compileProfiled, compileProgram, type Warn } from "./compile.ts";
import { sharedStub } from "./elf-stub.ts";
import { importLibrary } from "./import-lib.ts";
import { writeJs, writeTypes } from "./js-glue.ts";
import type { Site } from "./load.ts";
import { writePackage, type PluginInfo } from "./package.ts";
import { dylibStub } from "./tbd.ts";
import { findToolchain } from "./toolchain.ts";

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
  "__libc_start_main _exit write isatty fcntl open poll malloc realloc free sigaltstack sigaction signal kill raise fflush getauxval " +
  "__errno_location mmap munmap memcpy memmove memset memcmp bcmp strlen";

const macosRuntimeCalls =
  "_exit write isatty fcntl open poll malloc realloc free sigaltstack sigaction signal kill raise fflush getentropy dlopen dlsym strlen " +
  "__error _tlv_bootstrap clock_gettime_nsec_np pthread_create pthread_attr_init pthread_attr_setdetachstate pthread_attr_setstacksize " +
  "memcpy memmove memset memcmp bcmp bzero memset_pattern4 memset_pattern8 memset_pattern16";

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
    ],
    "ntdll.dll": ["memcpy", "memmove", "memset", "memcmp", "strlen", "wcslen"],
  },
  linux: {
    "libc.so.6": linuxRuntimeCalls.split(" "),
    "libpthread.so.0": ["pthread_create", "pthread_detach", "pthread_attr_init", "pthread_attr_setdetachstate"],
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
export type LinkOptions = { release: boolean; workDir?: string; system?: System; plugin?: PluginInfo; borrowed?: { from: string; names: string[] } };

export async function link(output: Output, outExe: string, options: LinkOptions): Promise<void> {
  const system = options.system ?? hostSystem;
  const { clang, linker } = findToolchain(system.family);
  const dir = options.workDir ?? (await mkdtemp(join(tmpdir(), "syndrom-")));

  const compile = async (): Promise<string> => {
    const [ll, obj] = [join(dir, "program.ll"), join(dir, "program.obj")];
    await writeFile(ll, output.ll);
    const level = options.release ? "-O2" : "-O0";
    // A program for Linux is loaded at an address that nobody can guess, and what it does not use is left out.
    const more = system.family === "linux" ? [output.hot?.role === "module" ? "-fPIC" : "-fPIE", "-ffunction-sections", "-fdata-sections"] : [];
    await runTool(clang, ["-c", "-Wno-override-module", `--target=${system.triple}`, level, ...more, ll, "-o", obj]);
    return obj;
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
    const inputs = [compile(), ...[...libraries].map(([library, names]) => writeImports(library, names))];
    // Every step has to finish even if one fails: a running clang would keep the folder from being removed.
    await Promise.allSettled(inputs);
    const files = await Promise.all(inputs);
    const isPlugin = system.name === "wasm-plugin";
    const linked = isPlugin ? join(dir, "plugin.wasm") : resolve(outExe);
    await runTool(linker, linkerArgs[system.family](linked, files, output));
    if (!output.host) return;
    if (!isPlugin) return await writeHost(outExe, output.host);
    const plain = { name: parse(outExe).name, version: "0.0.0", needs: [], root: ".", files: [] };
    await writePackage(outExe, await readFile(linked), output.host, options.plugin ?? plain);
  } finally {
    // Another process may hold a file here; a leftover folder must not replace the result of the build.
    if (options.workDir === undefined) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function writeHost(wasm: string, host: Host): Promise<void> {
  const base = wasm.replace(/\.wasm$/, "");
  await Promise.all([writeFile(`${base}.js`, writeJs(wasm, host)), writeFile(`${base}.d.ts`, writeTypes(host))]);
}

type LinkerArgs = (out: string, inputs: string[], output: Output) => string[];

// As much stack as Linux gives: what is not deep enough for one system is not for the other.
const windowsArgs: LinkerArgs = (out, inputs, output) => [
  ...(output.hot?.role === "module" ? ["/dll", "/noentry"] : ["/entry:syn_start", "/subsystem:console", "/stack:8388608"]),
  ...(output.hot ? ["/noimplib"] : []),
  "/nodefaultlib",
  "/opt:ref,icf",
  // The same source gives the same file: no time in its header.
  "/Brepro",
  ...(output.ll.includes("@_tls_used = ") ? ["/include:_tls_used"] : []),
  `/out:${out}`,
  ...inputs,
];

const linuxArgs: LinkerArgs = (out, inputs, { hot }) => [
  ...(hot?.role === "module" ? ["-shared"] : ["-pie", "--dynamic-linker=/lib64/ld-linux-x86-64.so.2", "--entry=syn_start"]),
  ...(hot?.role === "program" ? ["--export-dynamic"] : []),
  "--gc-sections",
  "--icf=all",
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
const macosArgs: LinkerArgs = (out, inputs) => [
  "-arch",
  "arm64",
  "-platform_version",
  "macos",
  "13.0",
  "13.0",
  "-dead_strip",
  "--icf=all",
  "-adhoc_codesign",
  "-o",
  out,
  ...inputs,
];

// The stack comes first in memory, so that its end is the end of memory and meets a trap there. The host puts the
// pointer back after an exception.
const wasmArgs: LinkerArgs = (out, inputs) => ["--no-entry", "--stack-first", "-zstack-size=1048576", "--export=__stack_pointer", "--gc-sections", "-o", out, ...inputs];

const linkerArgs: Record<Family, LinkerArgs> = { windows: windowsArgs, linux: linuxArgs, macos: macosArgs, wasm: wasmArgs };

// `onChecked` runs before any tool is started and may stop the build.
export type BuildOptions = Site & { release: boolean; warn?: Warn; onChecked?: () => void; plugin?: PluginInfo };

export async function buildExe(srcPath: string, outExe: string, options: BuildOptions): Promise<void> {
  await finish(compileProgram(srcPath, options.warn, options), outExe, options);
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
