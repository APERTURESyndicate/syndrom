import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Fixed } from "./spec.ts";

// What `synd` keeps for one person: the token, the list of projects and, outside of Windows, the packages: `~/.synd`.
export function homeFolder(): string {
  const own = process.env.SYND_HOME;
  return own ? resolve(own) : join(process.env.USERPROFILE || process.env.HOME || homedir(), ".synd");
}

// On Windows the packages lie where a person finds them, unless `SYND_HOME` names a folder for everything.
function localData(): string | undefined {
  return process.platform === "win32" && !process.env.SYND_HOME ? process.env.LOCALAPPDATA || undefined : undefined;
}

// The packages that all the projects share.
export function packagesFolder(): string {
  const local = localData();
  if (local === undefined) return join(homeFolder(), "packages");
  const folder = resolve(local, "APERTURESyndicate", "Syndrom Packages");
  moveOld(folder);
  return folder;
}

// Where a package is unpacked before it gets its name: on the same disk, so that renaming takes no time.
export const roomsFolder = (): string => (localData() === undefined ? join(homeFolder(), "tmp") : join(packagesFolder(), ".tmp"));

export const packageFolder = ({ name, version }: Pick<Fixed, "name" | "version">): string => join(packagesFolder(), ...name.split("/"), version);

// Until 3.0 the packages lay in `~/.synd` on Windows too. They move in one step, so two commands cannot each take a part.
// When it does not work out, the new folder begins empty and the locks bring the packages again.
function moveOld(folder: string): void {
  for (let tries = 1; tries <= 5 && !existsSync(folder); tries++) {
    try {
      const old = join(homeFolder(), "packages");
      if (!statSync(old, { throwIfNoEntry: false })?.isDirectory()) return;
      mkdirSync(dirname(folder), { recursive: true });
      renameSync(old, folder);
      return;
    } catch {
      // An antivirus may hold a file for a moment.
      Bun.sleepSync(50);
    }
  }
}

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
