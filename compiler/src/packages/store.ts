import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { complain } from "../voice.ts";
import { markName, markOf, packageFolder, roomsFolder } from "./home.ts";
import { RegistryError, type Registry } from "./registry.ts";
import type { Fixed } from "./spec.ts";
import { readTar, type PackedFile } from "./tar.ts";

export const mostFiles = 4096;
export const mostUnpacked = 64 * 1024 * 1024;
const dayMs = 86_400_000;

type Wanted = Pick<Fixed, "name" | "version" | "integrity">;

export const integrityOf = (archive: Uint8Array): string => `sha256-${createHash("sha256").update(archive).digest("hex")}`;

// `checkUnpacked` looks at the folder before it gets its place, where every build would take it for a good one.
export async function download(registry: Registry, wanted: Wanted, checkUnpacked: (folder: string) => void): Promise<void> {
  const { name, version, integrity } = wanted;
  const title = `${name} ${version}`;
  const place = packageFolder(wanted);
  if (isHere(wanted)) return;
  complain(`downloading ${title}`);
  const archive = await registry.archive(name, version);
  const found = integrityOf(archive);
  if (found !== integrity) {
    throw new RegistryError(`${title}: the archive is not the one that was promised and has not been unpacked: its hash is ${found}, and it has to be ${integrity}`);
  }
  const files = unpack(title, archive);
  const rooms = roomsFolder();
  mkdirSync(rooms, { recursive: true });
  sweep(rooms);
  const room = join(rooms, randomBytes(8).toString("hex"));
  mkdirSync(room);
  try {
    for (const file of files) {
      mkdirSync(dirname(join(room, file.name)), { recursive: true });
      writeFileSync(join(room, file.name), file.data, { flag: "wx" });
    }
    checkUnpacked(room);
    writeFileSync(join(room, markName), `${integrity}\n`, { flag: "wx" });
    await settle(room, wanted);
  } finally {
    rmSync(room, { recursive: true, force: true });
  }
}

// Whether the package is in the cache; one that came from another archive is an error.
export function isHere(wanted: Wanted): boolean {
  const place = packageFolder(wanted);
  const mark = markOf(place);
  if (mark === undefined || mark === wanted.integrity) return mark !== undefined;
  throw new RegistryError(`${wanted.name} ${wanted.version} in ${place.replaceAll("\\", "/")} is not the one that is asked for: remove that folder and run synd install`);
}

// A folder gets its name in one step, so nobody ever sees half of a package. When two commands bring the same one, the
// second finds it there. On Windows an antivirus may hold the new files for a moment.
async function settle(room: string, wanted: Wanted): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      // Every time anew: `synd packages clean` takes away a folder that has nothing left in it.
      mkdirSync(dirname(packageFolder(wanted)), { recursive: true });
      renameSync(room, packageFolder(wanted));
      return;
    } catch (error) {
      if (isHere(wanted)) return;
      if (tries === 20) throw error;
      await Bun.sleep(50);
    }
  }
}

// What commands that were killed have left behind.
function sweep(rooms: string): void {
  for (const name of readdirSync(rooms)) {
    const room = join(rooms, name);
    const madeMs = statSync(room, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    if (Date.now() - madeMs > dayMs) rmSync(room, { recursive: true, force: true });
  }
}

function unpack(title: string, archive: Buffer): PackedFile[] {
  const fail = (message: string): never => {
    throw new RegistryError(`${title}: ${message}`);
  };
  // The heads of the files come on top of what they hold.
  const most = mostUnpacked + (mostFiles + 2) * 1024;
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: most });
  } catch {
    return fail("the archive is not gzip, is broken or holds more than 64 MB");
  }
  let files: PackedFile[];
  try {
    files = readTar(tar, mostFiles);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  if (files.reduce((sum, { data }) => sum + data.length, 0) > mostUnpacked) fail("the archive is not gzip, is broken or holds more than 64 MB");
  if (files.some(({ name }) => name.toLowerCase().split("/")[0] === markName)) fail(`the archive has a file ${markName}, and that name is for synd itself`);
  if (!files.some(({ name }) => name === "project.synx")) fail("the archive has no project.synx");
  return files;
}
