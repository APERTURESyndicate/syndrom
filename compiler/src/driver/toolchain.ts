import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Family } from "../../../std/index.ts";

export type Toolchain = { clang: string; linker: string };

const linkers: Record<Family, string> = { windows: "lld-link", linux: "ld.lld", macos: "ld64.lld", wasm: "wasm-ld" };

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

function findTool(name: string): string {
  const paths = pathsOf(name);
  const found = paths.find((path) => existsSync(path));
  if (!found) throw new Error(`${paths[0]} not found: LLVM is needed, the SYNDROM_LLVM variable names the folder with its programs`);
  return found;
}

export const findToolchain = (family: Family): Toolchain => ({ clang: findTool("clang"), linker: findTool(linkers[family]) });

// Gathers what a debugger wants to know about a macOS program from its objects. The tools of Apple have it too.
export function findGatherer(): string {
  const found = [...pathsOf("dsymutil"), "/usr/bin/dsymutil"].find((path) => existsSync(path));
  if (!found) throw new Error("there is no dsymutil here, and a debugger on macOS needs what it makes: build with --debug on a Mac");
  return found;
}
