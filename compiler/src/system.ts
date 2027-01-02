import common from "../../runtime/common.ll" with { type: "text" };
import quit from "../../runtime/quit.ll" with { type: "text" };
import deep from "../../runtime/deep.ll" with { type: "text" };
import commonTasks from "../../runtime/tasks.ll" with { type: "text" };
import commonProfile from "../../runtime/profile.ll" with { type: "text" };
import windowsRuntime from "../../runtime/win64/rt.ll" with { type: "text" };
import windowsTasks from "../../runtime/win64/tasks.ll" with { type: "text" };
import windowsProfile from "../../runtime/win64/profile.ll" with { type: "text" };
import windowsGpu from "../../runtime/win64/gpu.ll" with { type: "text" };
import linuxRuntime from "../../runtime/linux/rt.ll" with { type: "text" };
import linuxTasks from "../../runtime/linux/tasks.ll" with { type: "text" };
import linuxProfile from "../../runtime/linux/profile.ll" with { type: "text" };
import macosRuntime from "../../runtime/macos/rt.ll" with { type: "text" };
import macosTasks from "../../runtime/macos/tasks.ll" with { type: "text" };
import macosProfile from "../../runtime/macos/profile.ll" with { type: "text" };
import wasmRuntime from "../../runtime/wasm/rt.ll" with { type: "text" };
import type { Abi } from "./llvm/abi.ts";
import type { Family, FileSet } from "../../std/index.ts";

export type SystemName = "windows-x64" | "linux-x64" | "macos-arm64" | "wasm" | "wasm-plugin" | "wasm-rules";

// What programs are built for.
export type System = {
  name: SystemName;
  // What messages call it, if that is not the name.
  title?: string;
  family: Family;
  // Which parts of the standard library it takes.
  files: FileSet;
  triple: string;
  // Of every function: the oldest processors that programs have to run on, and how a big frame meets the end of the stack.
  attributes: string;
  // How structures travel in calls of C.
  abi: Abi;
  // The bytes of an address in memory. The slot for one always takes 8.
  pointer: 4 | 8;
  // The end of the name of a program.
  exe: string;
  // What is missing does not work there yet; `windows` are those on the screen, `quit` is for `exit` without tasks.
  // `deep` is for functions that can use up the stack.
  runtime: { base: string; quit: string; tasks?: string; profile?: string; windows?: string; deep?: string };
  // Where these functions lie.
  deepSection?: string;
  // The same libraries have other names on other systems. `?` in front: the program starts without it too, and takes the
  // first of these that is there when it needs one.
  libraries: Record<string, string>;
};

const x64 = '"target-cpu"="x86-64-v2" "no-trapping-math"="true"';

// The first Mac without a processor of Intel. Debuggers and crash reports walk along the frames.
const appleSilicon = '"target-cpu"="apple-m1" "no-trapping-math"="true" "probe-stack"="inline-asm" "frame-pointer"="non-leaf"';

// The C library, the threads and the mathematics are one library here.
const libSystem = "/usr/lib/libSystem.B.dylib";
// Where Homebrew, those who build it by hand, and MacPorts put OpenSSL. Never the bare name: the system has a file of its
// own with a similar one and ends every program that opens it.
const dylibPlaces = ["/opt/homebrew/lib", "/opt/homebrew/opt/openssl@3/lib", "/usr/local/lib", "/opt/local/lib"];
const lateDylib = (name: string): string => `?${dylibPlaces.map((folder) => `${folder}/${name}`).join("|")}`;

const wasmAttributes = (...more: string[]): string =>
  `"target-cpu"="generic" "target-features"="${["+bulk-memory", "+bulk-memory-opt", "+sign-ext", "+mutable-globals", "+nontrapping-fptoint", ...more].join(",")}"`;

// A library is a module of imports here.
const wasmBase = {
  family: "wasm",
  triple: "wasm32-unknown-unknown",
  abi: "wasm",
  pointer: 4,
  runtime: { base: `${common}\n${wasmRuntime}`, quit },
  libraries: {},
} satisfies Partial<System>;

export const systems: Record<SystemName, System> = {
  "windows-x64": {
    name: "windows-x64",
    family: "windows",
    files: "windows",
    triple: "x86_64-pc-windows-msvc",
    attributes: x64,
    abi: "win64",
    pointer: 8,
    exe: ".exe",
    runtime: {
      base: `${common}\n${windowsRuntime}`,
      quit,
      tasks: `${commonTasks}\n${windowsTasks}`,
      profile: `${commonProfile}\n${windowsProfile}`,
      windows: windowsGpu,
      deep,
    },
    deepSection: ".text$synr",
    libraries: { libc: "ucrtbase.dll", libm: "ucrtbase.dll", sqlite: "winsqlite3.dll" },
  },
  "linux-x64": {
    name: "linux-x64",
    family: "linux",
    files: "linux",
    triple: "x86_64-unknown-linux-gnu",
    attributes: `${x64} "probe-stack"="inline-asm"`,
    abi: "sysv",
    pointer: 8,
    exe: "",
    runtime: {
      base: `${common}\n${linuxRuntime}`,
      quit,
      tasks: `${commonTasks}\n${linuxTasks}`,
      profile: `${commonProfile}\n${linuxProfile}`,
      deep,
    },
    deepSection: "synr",
    libraries: {
      libc: "libc.so.6",
      libm: "libm.so.6",
      libpthread: "libpthread.so.0",
      libdl: "libdl.so.2",
      sqlite: "?libsqlite3.so.0|libsqlite3.so",
      libssl: "?libssl.so.3|libssl.so.1.1",
      libcrypto: "?libcrypto.so.3|libcrypto.so.1.1",
      libX11: "?libX11.so.6",
      libXrandr: "?libXrandr.so.2",
      libEGL: "?libEGL.so.1",
      libGL: "?libOpenGL.so.0|libGL.so.1",
      libasound: "?libasound.so.2",
      libfreetype: "?libfreetype.so.6",
      libfontconfig: "?libfontconfig.so.1",
      libdbus: "?libdbus-1.so.3",
    },
  },
  "macos-arm64": {
    name: "macos-arm64",
    family: "macos",
    files: "macos",
    triple: "arm64-apple-macosx13.0.0",
    attributes: appleSilicon,
    abi: "darwin",
    pointer: 8,
    exe: "",
    runtime: {
      base: `${common}\n${macosRuntime}`,
      quit,
      tasks: `${commonTasks}\n${macosTasks}`,
      profile: `${commonProfile}\n${macosProfile}`,
      deep,
    },
    deepSection: "__TEXT,__synr,regular,pure_instructions",
    libraries: {
      libc: libSystem,
      libm: libSystem,
      libpthread: libSystem,
      libdl: libSystem,
      sqlite: "/usr/lib/libsqlite3.dylib",
      libssl: lateDylib("libssl.3.dylib"),
      libcrypto: lateDylib("libcrypto.3.dylib"),
    },
  },
  // For browsers and for whatever else runs JavaScript.
  wasm: { ...wasmBase, name: "wasm", files: "wasm", attributes: wasmAttributes("+simd128"), exe: ".wasm" },
  // For the machine inside of a program that has std/plugin.
  "wasm-plugin": { ...wasmBase, name: "wasm-plugin", files: "plugin", attributes: wasmAttributes(), exe: ".syndp" },
  // The rules of a game, which the game itself runs: nothing comes from outside but the functions that it gives.
  "wasm-rules": { ...wasmBase, name: "wasm-rules", files: "rules", attributes: wasmAttributes(), exe: ".wasm" },
};

// Targets that are still to come.
export const plannedSystems: string[] = [];

function findHost(): System {
  if (process.platform === "linux" && process.arch === "x64") return systems["linux-x64"];
  if (process.platform === "darwin" && process.arch === "arm64") return systems["macos-arm64"];
  // Anywhere else programs are only built, not run.
  return systems["windows-x64"];
}

export const hostSystem: System = findHost();

// What `--target` takes.
export const targetNames: string[] = ["native", ...Object.keys(systems)];

// The system by the name in `--target` and in project.synx.
export function findSystem(name: string): System {
  if (name === "native") return hostSystem;
  const found = Object.values(systems).find((system) => system.name === name);
  if (found) return found;
  const all = ["native", ...Object.keys(systems)].join(", ");
  if (plannedSystems.includes(name)) throw new Error(`the target ${name} is planned but not implemented yet; there are: ${all}`);
  throw new Error(`unknown target ${name}; there are: ${all}`);
}
