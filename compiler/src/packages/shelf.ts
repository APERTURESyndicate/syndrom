// What lies on this computer: `synd packages`, `open` and `clean`, and the list of the projects that use it.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { lockName, manifestName, readLock } from "../driver/project.ts";
import { hostSystem } from "../system.ts";
import { complain, PlainError, say } from "../voice.ts";
import { homeFolder, markName, packagesFolder, roomsFolder } from "./home.ts";
import { isPackageName } from "./spec.ts";
import { compareVersions, parseVersion } from "./version.ts";

// One path of a project on a line, next to the token.
const listFile = (): string => join(homeFolder(), "projects");

const listed = (): string[] => (existsSync(listFile()) ? readFileSync(listFile(), "utf8").split("\n").filter((line) => line !== "") : []);

// A line is added at the end and nothing is written anew, so commands that run together lose nothing of each other.
export function rememberProject(root: string): void {
  try {
    const path = realpathSync.native(root);
    if (listed().includes(path)) return;
    mkdirSync(homeFolder(), { recursive: true });
    appendFileSync(listFile(), `${path}\n`);
  } catch {
    // The list only serves `synd packages`: a build must not fail over it.
  }
}

// The projects that are still there. Those that are gone leave the list.
function knownProjects(): string[] {
  const all = listed();
  const there = [...new Set(all)].filter((path) => existsSync(join(path, manifestName)));
  if (there.length !== all.length) {
    const fresh = `${listFile()}.${randomBytes(8).toString("hex")}`;
    writeFileSync(fresh, there.map((path) => `${path}\n`).join(""));
    renameSync(fresh, listFile());
  }
  return there;
}

// How many projects use every version, and the locks that cannot be read.
function readUses(): { uses: Map<string, number>; unread: string[] } {
  const uses = new Map<string, number>();
  const unread: string[] = [];
  for (const root of knownProjects()) {
    try {
      for (const { name, version } of readLock(root).fixed.values()) uses.set(`${name} ${version}`, (uses.get(`${name} ${version}`) ?? 0) + 1);
    } catch {
      unread.push(`${join(root, lockName)} cannot be read, so it is not known what that project uses`);
    }
  }
  return { uses, unread };
}

// Links are not folders here, so nothing behind them is ever looked at.
function foldersIn(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function sizeOf(folder: string): number {
  let sum = 0;
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    const found = lstatSync(path);
    if (found.isDirectory()) sum += sizeOf(path);
    else if (found.isFile()) sum += found.size;
  }
  return sum;
}

type Shelved = { name: string; title: string; folder: string; bytes: number };

// Only what `synd` has put there counts: a folder of a version with its mark.
function shelved(): Shelved[] {
  const root = packagesFolder();
  return foldersIn(root).flatMap((scope) =>
    foldersIn(join(root, scope)).flatMap((short) => {
      const name = `${scope}/${short}`;
      if (!isPackageName(name)) return [];
      const versions = foldersIn(join(root, scope, short)).flatMap((text) => {
        const version = parseVersion(text);
        const folder = join(root, scope, short, text);
        return version && lstatSync(join(folder, markName), { throwIfNoEntry: false })?.isFile() ? [{ version, folder }] : [];
      });
      versions.sort((a, b) => compareVersions(a.version, b.version));
      return versions.map(({ version, folder }) => ({ name, title: `${name} ${version.text}`, folder, bytes: sizeOf(folder) }));
    }),
  );
}

export function showSize(bytes: number): string {
  if (bytes < 1024) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  const tenths = (unit: number): number => Math.floor((bytes * 10 + unit / 2) / unit);
  const [amount, unit] = tenths(1024) < 10240 ? [tenths(1024), "KB"] : [tenths(1024 * 1024), "MB"];
  return `${Math.floor(amount / 10)}.${amount % 10} ${unit}`;
}

const counted = (count: number, word: string): string => (count === 1 ? `1 ${word}` : `${count} ${word}s`);

const sumOf = (all: Shelved[]): number => all.reduce((sum, { bytes }) => sum + bytes, 0);

export function listPackages(): number {
  const all = shelved();
  const { uses, unread } = readUses();
  say(`${packagesFolder()}: ${counted(new Set(all.map(({ name }) => name)).size, "package")}, ${showSize(sumOf(all))}`);
  const titleWidth = Math.max(0, ...all.map(({ title }) => title.length));
  const sizeWidth = Math.max(0, ...all.map(({ bytes }) => showSize(bytes).length));
  for (const { title, bytes } of all) {
    const count = uses.get(title);
    const used = count === undefined ? "no project uses it" : `used by ${counted(count, "project")}`;
    say(`  ${title.padEnd(titleWidth)}  ${showSize(bytes).padStart(sizeWidth)}  ${used}`);
  }
  for (const line of unread) complain(`synd: ${line}`);
  if (all.length > 0) say("synd packages open shows the folder");
  if (all.some(({ title }) => !uses.has(title))) say("synd packages clean removes what no project uses");
  return 0;
}

// The folder leaves its place in one step, so no build finds half of a package there.
function takeAway(folder: string): boolean {
  const rooms = roomsFolder();
  mkdirSync(rooms, { recursive: true });
  const room = join(rooms, randomBytes(8).toString("hex"));
  try {
    renameSync(folder, room);
  } catch {
    return false;
  }
  try {
    rmSync(room, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // What is left there, a later download sweeps away.
  }
  for (const above of [dirname(folder), dirname(dirname(folder))]) {
    try {
      rmdirSync(above);
    } catch {
      break;
    }
  }
  return true;
}

export function cleanPackages(isDryRun: boolean): number {
  const all = shelved();
  const { uses, unread } = readUses();
  const [first] = unread;
  if (first !== undefined) throw new PlainError(`${first}: correct or remove the file; nothing has been removed`);
  const unused = all.filter(({ title }) => !uses.has(title));
  const gone: Shelved[] = [];
  for (const one of unused) {
    if (!isDryRun && !takeAway(one.folder)) {
      complain(`synd: cannot remove ${one.title}: something holds its folder`);
      continue;
    }
    gone.push(one);
    say(`${isDryRun ? "would remove" : "removed"} ${one.title}, ${showSize(one.bytes)}`);
  }
  if (unused.length === 0) say("nothing to remove");
  else if (isDryRun) say(`${counted(gone.length, "version")}, ${showSize(sumOf(gone))} would be freed; this was a dry run`);
  else say(`${counted(gone.length, "version")} removed, ${showSize(sumOf(gone))} freed`);
  return gone.length === unused.length ? 0 : 1;
}

// The program that shows a folder on this system.
export function openerOf(system: string, folder: string, windows: string): string[] {
  if (system.startsWith("windows")) return [`${windows}\\explorer.exe`, folder.replaceAll("/", "\\")];
  return [system.startsWith("macos") ? "open" : "xdg-open", folder];
}

export async function openPackages(): Promise<number> {
  const folder = packagesFolder();
  mkdirSync(folder, { recursive: true });
  say(folder);
  const command = openerOf(hostSystem.name, folder, process.env.SystemRoot || "C:\\Windows");
  let code: number;
  try {
    code = await Bun.spawn(command, { stdio: ["ignore", "ignore", "ignore"] }).exited;
  } catch {
    code = -1;
  }
  // Explorer ends with 1 when all is well.
  if (code === 0 || (code > 0 && hostSystem.family === "windows")) return 0;
  throw new PlainError(`cannot open the folder with ${command[0]}: open it yourself`);
}
