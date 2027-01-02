import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Family } from "../../../std/index.ts";

// `flavor` goes before the other arguments of the linker.
export type Toolchain = { clang: string; linker: string; flavor: string[] };

const linkers: Record<Family, string> = { windows: "lld-link", linux: "ld.lld", macos: "ld64.lld", wasm: "wasm-ld" };
// The linkers of LLVM are one program that looks at its own name. Under the plain one it asks for the flavor, and so a
// release carries it once.
const flavors: Record<Family, string> = { windows: "link", linux: "gnu", macos: "darwin", wasm: "wasm" };

// Homebrew keeps the linker apart from the rest of LLVM.
const usualFolders: Partial<Record<NodeJS.Platform, string[]>> = {
  win32: ["C:\\Program Files\\LLVM\\bin"],
  darwin: ["/opt/homebrew/opt/llvm/bin", "/opt/homebrew/opt/lld/bin", "/opt/homebrew/bin"],
};
const otherFolders = ["/usr/lib/llvm-22/bin", "/usr/local/bin", "/usr/bin"];

function pathsOf(name: string): string[] {
  const folders = process.env.SYNDROM_LLVM ? [process.env.SYNDROM_LLVM] : (usualFolders[process.platform] ?? otherFolders);
  return folders.map((folder) => join(folder, process.platform === "win32" ? `${name}.exe` : name));
}

const look = (name: string): string | undefined => pathsOf(name).find((path) => existsSync(path));

function findTool(name: string, otherwise = ""): string {
  const found = look(name);
  if (!found) throw new Error(`${pathsOf(name)[0]} not found: LLVM is needed, the SYNDROM_LLVM variable names the folder with its programs${otherwise}`);
  return found;
}

export function findToolchain(family: Family): Toolchain {
  const clang = findTool("clang", family === "wasm" ? "; `synd build --quick --target wasm` does without it" : "");
  const common = look(linkers[family]) ? undefined : look("lld");
  if (common) return { clang, linker: common, flavor: ["-flavor", flavors[family]] };
  return { clang, linker: findTool(linkers[family]), flavor: [] };
}

// Gathers what a debugger wants to know about a macOS program from its objects. The tools of Apple have it too.
export function findGatherer(): string {
  const found = [...pathsOf("dsymutil"), "/usr/bin/dsymutil"].find((path) => existsSync(path));
  if (!found) throw new Error("there is no dsymutil here, and a debugger on macOS needs what it makes: build with --debug on a Mac");
  return found;
}
