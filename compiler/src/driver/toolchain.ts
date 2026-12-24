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

export function findToolchain(family: Family): Toolchain {
  const isWindows = process.platform === "win32";
  const folders = process.env.SYNDROM_LLVM ? [process.env.SYNDROM_LLVM] : (usualFolders[process.platform] ?? otherFolders);
  const tool = (name: string): string => {
    const paths = folders.map((folder) => join(folder, isWindows ? `${name}.exe` : name));
    const found = paths.find((path) => existsSync(path));
    if (!found) throw new Error(`${paths[0]} not found: LLVM is needed, the SYNDROM_LLVM variable names the folder with its programs`);
    return found;
  };
  return { clang: tool("clang"), linker: tool(linkers[family]) };
}
