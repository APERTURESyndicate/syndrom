import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Fixed } from "./spec.ts";

// The folder that all the projects of one person share: `~/.synd`.
export function homeFolder(): string {
  const own = process.env.SYND_HOME;
  return own ? resolve(own) : join(homedir(), ".synd");
}

export const packageFolder = ({ name, version }: Pick<Fixed, "name" | "version">): string => join(homeFolder(), "packages", ...name.split("/"), version);

// Stands in the folder of a package and holds the hash of the archive that it came from. It is written before the folder
// gets its name, so a folder without it was not made here.
export const markName = ".synd-integrity";

export function markOf(folder: string): string | undefined {
  // The folder comes first: another command may give the package its name right now, and the mark comes along with it.
  if (!existsSync(folder)) return undefined;
  const file = join(folder, markName);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}

export type Token = { text: string; registry: string };

const tokenFile = (): string => join(homeFolder(), "token");

// The second line is the registry that has given the token: another one must never see it.
export function readToken(): Token | undefined {
  if (!existsSync(tokenFile())) return undefined;
  const [text = "", registry = ""] = readFileSync(tokenFile(), "utf8").split("\n").map((line) => line.trim());
  return { text, registry };
}

export function writeToken({ text, registry }: Token): void {
  mkdirSync(homeFolder(), { recursive: true });
  const fresh = join(homeFolder(), `token.${process.pid}`);
  rmSync(fresh, { force: true });
  try {
    writeFileSync(fresh, "", { mode: 0o600, flag: "wx" });
    if (process.platform === "win32") keepForMe(fresh);
    writeFileSync(fresh, `${text}\n${registry}\n`);
    renameSync(fresh, tokenFile());
  } finally {
    rmSync(fresh, { force: true });
  }
}

export function dropToken(): boolean {
  if (!existsSync(tokenFile())) return false;
  rmSync(tokenFile());
  return true;
}

function keepForMe(file: string): void {
  const tool = (name: string, ...args: string[]): string => {
    const { status, stdout } = spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", name), args, { encoding: "utf8" });
    if (status !== 0) throw new Error(`cannot close ${file} to other people`);
    return stdout;
  };
  const [sid] = /S-1-[0-9-]+/.exec(tool("whoami.exe", "/user", "/fo", "csv", "/nh")) ?? [];
  tool("icacls.exe", file, "/inheritance:r", "/grant:r", `*${sid}:F`);
}
