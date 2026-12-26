import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  digestOf,
  expectSame,
  folderOf,
  foldersOf,
  linkProject,
  lockName,
  lockText,
  manifestName,
  ProjectError,
  readLock,
  readManifest,
  type Dep,
  type Folder,
  type Lock,
  type Manifest,
} from "../driver/project.ts";
import { say } from "../voice.ts";
import { dropDep, setDep } from "./edit.ts";
import { packageFolder } from "./home.ts";
import { Registry, type Release } from "./registry.ts";
import { Resolver, type Asked, type Choice, type Shelf } from "./resolve.ts";
import { rememberProject } from "./shelf.ts";
import { aliasOf, isPackageName, showNeed, whyNoAlias, type Fixed } from "./spec.ts";
import { download, isHere } from "./store.ts";
import { compareVersions, isInRange, isKnownLanguage, ownVersion, parseVersion } from "./version.ts";

const refuse = (message: string): never => {
  throw new ProjectError(message);
};

type Releases = Map<string, Release[]>;

// What the lock names and the cache does not have. Without the network when everything is there.
export async function fetchLocked(root: string): Promise<void> {
  const locked = [...readLock(root).fixed.values()];
  const missing = locked.filter((one) => !isHere(one));
  if (missing.length > 0) {
    const registry = new Registry();
    for (const one of missing) await bring(registry, one);
  }
  if (locked.length > 0) rememberProject(root);
}

// The manifest in the archive has the last word about a package, so it must say what the registry says.
function bring(registry: Registry, wanted: Pick<Fixed, "name" | "version" | "integrity">): Promise<void> {
  const title = `${wanted.name} ${wanted.version}`;
  return download(registry, wanted, (folder) => {
    const { name, version } = readManifest(folder, { title });
    // Not shown before they have the form of a name and a version: a stranger has written them.
    if (!isPackageName(name) || !parseVersion(version)) refuse(`${title}: project.synx in the archive has a name or a version that no package can have`);
    if (name !== wanted.name || version !== wanted.version) refuse(`${title}: project.synx in the archive says ${name} ${version}`);
  });
}

// What the project and the packages on the disk that it uses want from the registry.
function askedBy(manifest: Manifest, seen = new Set<string>()): Asked[] {
  if (seen.has(manifest.title)) return [];
  seen.add(manifest.title);
  return manifest.deps.flatMap((dep) => {
    if ("need" in dep) return [{ ...dep.need, by: manifest.title }];
    const inner = folderOf(manifest.root, dep.dir);
    // One that is not there is named when the packages are put together.
    return existsSync(join(inner, manifestName)) ? askedBy(readManifest(inner), seen) : [];
  });
}

// Whether the lock still suits everybody. It brings the packages on the way: only their manifests tell what they need.
async function followLock(asked: Asked[], { fixed }: Lock, registry: Registry): Promise<Map<string, Fixed> | undefined> {
  const used = new Map<string, Fixed>();
  const waiting = [...asked];
  for (let one = waiting.shift(); one; one = waiting.shift()) {
    const known = fixed.get(one.name);
    const version = known && parseVersion(known.version);
    if (!version || !isInRange(version, one.range)) return undefined;
    if (used.has(one.name)) continue;
    used.set(one.name, known);
    await bring(registry, known);
    expectSame(known);
    waiting.push(...needsOf(known));
  }
  return used;
}

function needsOf(one: Pick<Fixed, "name" | "version">): Asked[] {
  const title = `${one.name} ${one.version}`;
  const { deps } = readManifest(packageFolder(one), { title });
  return deps.flatMap((dep) => ("need" in dep ? [{ ...dep.need, by: title }] : []));
}

// What the registry has said is asked for once.
function shelfOf(registry: Registry, releases: Releases): Shelf {
  return async (name) => {
    const known = releases.get(name) ?? (await registry.releases(name));
    releases.set(name, known);
    return known;
  };
}

const versionsOf = ({ fixed }: Lock): Map<string, string> => new Map([...fixed].map(([name, { version }]) => [name, version]));

async function choose(asked: Asked[], lock: Lock, registry: Registry, releases: Releases): Promise<Map<string, Fixed>> {
  const choice = await new Resolver(shelfOf(registry, releases), versionsOf(lock)).choose(asked);
  return bringChosen(choice, lock, registry);
}

async function bringChosen(choice: Choice, lock: Lock, registry: Registry): Promise<Map<string, Fixed>> {
  const fixed = new Map<string, Fixed>();
  for (const [name, { version, integrity, needs }] of [...choice].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const one = { name, version: version.text, integrity };
    const title = `${name} ${version.text}`;
    const known = lock.fixed.get(name);
    if (known?.version === one.version && known.integrity !== integrity) {
      refuse(`${title}: the registry has another archive now than the one in ${lockName}`);
    }
    await bring(registry, one);
    const said = needsOf(one).map(showNeed).sort().join(", ");
    const promised = needs.map(showNeed).sort().join(", ");
    if (said !== promised) refuse(`${title}: project.synx in the archive asks for ${said || "nothing"}, and the registry says ${promised || "nothing"}`);
    if (known?.version === one.version) expectSame(known);
    fixed.set(name, { ...one, digest: digestOf(packageFolder(one)) });
  }
  return fixed;
}

type Settled = { before: Lock; fixed: Fixed[]; folders: Map<string, Folder> };

// Finds versions for what the manifest asks and brings them. Nothing of the project is written yet.
async function settle(root: string, manifest: Manifest, releases: Releases = new Map()): Promise<Settled> {
  const before = readLock(root);
  const registry = new Registry();
  const asked = askedBy(manifest);
  const chosen = (await followLock(asked, before, registry)) ?? (await choose(asked, before, registry, releases));
  const project = linkProject(manifest, { ...before, fixed: chosen });
  return { before, fixed: project.fixed, folders: foldersOf(project) };
}

function writeLock(root: string, fixed: Fixed[], folders: Map<string, Folder>): string {
  const file = join(root, lockName);
  writeFileSync(file, lockText(fixed, folders));
  if (fixed.length > 0) rememberProject(root);
  return file;
}

function showChanges({ before, fixed }: { before: Lock; fixed: Pick<Fixed, "name" | "version">[] }): void {
  const now = new Map(fixed.map((one) => [one.name, one.version]));
  for (const name of [...new Set([...before.fixed.keys(), ...now.keys()])].sort()) {
    const [old, fresh] = [before.fixed.get(name)?.version, now.get(name)];
    if (old === fresh) continue;
    if (old === undefined) say(`+ ${name} ${fresh}`);
    else say(fresh === undefined ? `- ${name} ${old}` : `~ ${name} ${old} -> ${fresh}`);
  }
}

export async function lock(root: string): Promise<void> {
  const { fixed, folders } = await settle(root, readManifest(root));
  say(writeLock(root, fixed, folders));
}

// The packages on the disk stay in the lock as they were: only `synd lock` agrees to a change there.
export async function install(root: string): Promise<void> {
  const settled = await settle(root, readManifest(root));
  const { before, fixed } = settled;
  if (before.isThere || fixed.length > 0) writeLock(root, fixed, before.folders);
  showChanges(settled);
  const count = fixed.length === 1 ? "1 package is" : `${fixed.length} packages are`;
  say(fixed.length === 0 ? "the project uses no packages of the registry" : `${count} in place`);
}

// Takes the newest versions that `deps` allows, of everything or of one package.
export async function update(root: string, name: string | undefined, isDryRun: boolean): Promise<void> {
  const manifest = readManifest(root);
  const asked = askedBy(manifest);
  if (asked.length === 0) return say("the project uses no packages of the registry");
  const before = readLock(root);
  const direct = manifest.deps.flatMap((dep) => ("need" in dep ? [{ alias: dep.alias, ...dep.need }] : []));
  let only: string | undefined;
  if (name !== undefined) {
    only = direct.find((dep) => dep.alias === name || dep.name === name)?.name ?? (before.fixed.has(name) ? name : undefined);
    if (only === undefined) refuse(`the project uses no ${name} from the registry; it uses ${[...new Set([...asked.map((one) => one.name), ...before.fixed.keys()])].sort().join(", ")}`);
  }
  const held = versionsOf(before);
  const kept = new Map(only === undefined ? [] : [...held].filter(([other]) => other !== only));
  const registry = new Registry();
  const releases: Releases = new Map();
  const shelf = shelfOf(registry, releases);
  const choice = await new Resolver(shelf, kept, held).choose(asked);
  // Nothing is downloaded for a dry run: the registry says enough to choose.
  let fixed: Pick<Fixed, "name" | "version">[] = [...choice].map(([other, { version }]) => ({ name: other, version: version.text }));
  if (!isDryRun) {
    const linked = linkProject(manifest, { ...before, fixed: await bringChosen(choice, before, registry) }).fixed;
    writeLock(root, linked, before.folders);
    fixed = linked;
  }
  showChanges({ before, fixed });
  const isSame = fixed.length === before.fixed.size && fixed.every((one) => held.get(one.name) === one.version);
  if (isSame) say("nothing to update: deps allows no newer version");
  else if (isDryRun) say("a dry run: nothing has been changed");
  for (const dep of direct) {
    if (only !== undefined && dep.name !== only) continue;
    const newest = (await shelf(dep.name)).find(({ version, language, isYanked }) => version.tag.length === 0 && isKnownLanguage(language) && !isYanked);
    const now = parseVersion(fixed.find((one) => one.name === dep.name)?.version ?? "");
    if (newest && now && !isInRange(newest.version, dep.range) && compareVersions(newest.version, now) > 0) {
      say(`${dep.name} ${newest.version.text} is out, and deps allows ${dep.range.text}: synd add ${dep.name}`);
    }
  }
}

const readText = (root: string): string => readFileSync(join(root, manifestName), "utf8");

const valuesOf = ({ deps }: Manifest): Map<string, string> => new Map(deps.map((dep) => [dep.alias, "need" in dep ? showNeed(dep.need) : `path:${dep.dir}`]));

// The new text must say exactly what was wanted: SYNX has ways to write a file that the edit does not know.
function readEdited(root: string, text: string, wanted: Map<string, string>): Manifest {
  const lines = (values: Map<string, string>): string => [...values].map((one) => one.join(" ")).sort().join("\n");
  let manifest: Manifest | undefined;
  try {
    manifest = readManifest(root, { text });
  } catch {
    // Told below, together with the other way to go wrong.
  }
  if (!manifest || lines(valuesOf(manifest)) !== lines(wanted)) return refuse(`cannot change deps in ${manifestName}: edit the file by hand and run synd install`);
  return manifest;
}

export type Addition = { name: string; range?: string; alias?: string };

export async function add(root: string, { name, range, alias }: Addition): Promise<void> {
  const manifest = readManifest(root);
  const old = manifest.deps.find((dep) => "need" in dep && dep.need.name === name);
  if (old && alias !== undefined && alias !== old.alias) refuse(`${name} is in deps already, as ${old.alias}`);
  const own = alias ?? old?.alias ?? aliasOf(name);
  const why = whyNoAlias(own);
  if (why !== undefined) refuse(`${why}: choose another one with --as`);
  if (!old && manifest.deps.some((dep) => dep.alias === own)) refuse(`deps has another ${own} already: choose a name with --as`);
  const known = await new Registry().releases(name);
  const value = `${name} ${range ?? newestOf(name, known)}`;
  const text = setDep(readText(root), own, value);
  const settled = await settle(root, readEdited(root, text, valuesOf(manifest).set(own, value)), new Map([[name, known]]));
  writeFileSync(join(root, manifestName), text);
  writeLock(root, settled.fixed, settled.before.folders);
  showChanges(settled);
  say(`added ${value}: use pkg/${own}`);
}

// Unfinished versions are taken only when there is nothing else.
function newestOf(name: string, releases: Release[]): string {
  const good = releases.filter(({ language, isYanked }) => isKnownLanguage(language) && !isYanked);
  const newest = good.find(({ version }) => version.tag.length === 0) ?? good[0];
  return newest ? `^${newest.version.text}` : refuse(`${name} has no version that could be used: all of them are yanked or not for Syndrom ${ownVersion}`);
}

export async function remove(root: string, name: string): Promise<void> {
  const manifest = readManifest(root);
  const dep = manifest.deps.find((one) => one.alias === name || ("need" in one && one.need.name === name));
  if (!dep) return refuse(`deps has no ${name}; it has ${manifest.deps.map(({ alias }) => alias).join(", ") || "nothing"}`);
  const text = dropDep(readText(root), dep.alias);
  const wanted = valuesOf(manifest);
  wanted.delete(dep.alias);
  const settled = await settle(root, readEdited(root, text, wanted));
  const { before, fixed } = settled;
  writeFileSync(join(root, manifestName), text);
  const isGone = (key: string): boolean => key === dep.alias || key.startsWith(`${dep.alias}/`);
  if (before.isThere) writeLock(root, fixed, new Map([...before.folders].filter(([key]) => !isGone(key))));
  showChanges(settled);
  say(`removed ${dep.alias} from deps`);
}
