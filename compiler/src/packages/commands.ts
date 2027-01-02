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
  type Project,
} from "../driver/project.ts";
import type { Guest } from "../check/needs.ts";
import { complain, PlainError, say } from "../voice.ts";
import { inOrderOfRights, showRights, type PackageRight } from "./allow.ts";
import { expectYes, lookInto, needLines, type Insight } from "./asking.ts";
import { dropKey, setKey, type Section } from "./edit.ts";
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

type Settled = { before: Lock; project: Project; fixed: Fixed[]; folders: Map<string, Folder> };

// Finds versions for what the manifest asks and brings them. Nothing of the project is written yet.
async function settle(root: string, manifest: Manifest, releases: Releases = new Map()): Promise<Settled> {
  const before = readLock(root);
  const registry = new Registry();
  const asked = askedBy(manifest);
  const chosen = (await followLock(asked, before, registry)) ?? (await choose(asked, before, registry, releases));
  const project = linkProject(manifest, { ...before, fixed: chosen });
  return { before, project, fixed: project.fixed, folders: foldersOf(project) };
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
    const project = linkProject(manifest, { ...before, fixed: await bringChosen(choice, before, registry) });
    const text = await askAgain(root, project, held);
    if (text !== undefined) writeManifest(root, text);
    writeLock(root, project.fixed, before.folders);
    fixed = project.fixed;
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

const writeManifest = (root: string, text: string): void => writeFileSync(join(root, manifestName), text);

const placeOf = (section: Section, alias: string): string => `${section}.${alias}`;

// What the sections that the commands change say.
const valuesOf = ({ deps, allow }: Manifest): Map<string, string> =>
  new Map([
    ...deps.map((dep): [string, string] => [placeOf("deps", dep.alias), "need" in dep ? showNeed(dep.need) : `path:${dep.dir}`]),
    ...[...allow].map(([alias, rights]): [string, string] => [placeOf("allow", alias), showRights(rights)]),
  ]);

// The new text must say exactly what was wanted: SYNX has ways to write a file that the edit does not know.
function readEdited(root: string, text: string, wanted: Map<string, string>): Manifest {
  const lines = (values: Map<string, string>): string => [...values].map((one) => one.join(" ")).sort().join("\n");
  let manifest: Manifest | undefined;
  try {
    manifest = readManifest(root, { text });
  } catch {
    // Told below, together with the other way to go wrong.
  }
  if (!manifest || lines(valuesOf(manifest)) !== lines(wanted)) return refuse(`cannot change ${manifestName}: edit the file by hand and run synd install`);
  return manifest;
}

// The manifest with the rights of these packages in it.
function withRights(root: string, text: string, rights: Map<string, PackageRight[]>): string {
  const wanted = valuesOf(readManifest(root, { text }));
  let edited = text;
  for (const [alias, some] of rights) {
    edited = setKey(edited, "allow", alias, showRights(some));
    wanted.set(placeOf("allow", alias), showRights(some));
  }
  readEdited(root, edited, wanted);
  return edited;
}

const rightsIn = (insight: Insight | undefined): PackageRight[] => insight?.needs.map(({ right }) => right) ?? [];

const lacks = (insight: Insight | undefined, allowed: PackageRight[] | undefined): boolean => rightsIn(insight).some((right) => !allowed?.includes(right));

const isHarmless = (insight: Insight | undefined): boolean => insight !== undefined && insight.mistake === undefined && insight.needs.length === 0;

// Every line of one message but the first is indented.
const further = (lines: string[], text: string): string => (lines.length > 0 ? `  ${text}` : text);

const sayMistake = (alias: string, mistake: string): string => `it is not clear what ${alias} does, its code has a mistake: ${mistake}`;

// Newer versions may do more than the project has agreed to. The answer goes into the manifest, which is given back.
async function askAgain(root: string, project: Project, held: Map<string, string>): Promise<string | undefined> {
  const { guests, fixed } = project;
  const changed = new Set(fixed.filter(({ name, version }) => held.get(name) !== version).map(packageFolder));
  const isNew = ({ folders }: Guest): boolean => folders.some((folder) => changed.has(folder));
  const seen = lookInto(project, guests.map(({ alias }) => alias));
  // Nobody knows what a new version with a mistake does, so it does not come in silence either.
  const unclear = guests.filter((guest) => isNew(guest) && seen.get(guest.alias)?.mistake !== undefined);
  return askFor(root, project, seen, unclear, "if they may, run this and then synd update:");
}

// Asks about every package that does more than is allowed, and about the `unclear` ones; nothing when there is none.
async function askFor(root: string, project: Project, seen: Map<string, Insight>, unclear: Guest[], advice: string): Promise<string | undefined> {
  const wanting = project.guests.filter(({ alias, allowed }) => lacks(seen.get(alias), allowed));
  if (wanting.length + unclear.length === 0) return undefined;
  const both = ({ alias, allowed }: Guest): [string, PackageRight[]] => [alias, inOrderOfRights([...(allowed ?? []), ...rightsIn(seen.get(alias))])];
  const rights = new Map(wanting.map(both));
  const lines: string[] = [];
  const otherwise: string[] = [];
  if (wanting.length > 0) {
    lines.push(`${manifestName} does not say that the packages may do this:`);
    for (const { alias } of wanting) lines.push(`  ${alias}:`, ...needLines(project, alias, seen.get(alias)?.needs ?? []).map((line) => `  ${line}`));
    otherwise.push(advice, ...[...rights].map(([alias, some]) => `  synd allow ${alias} ${showRights(some)}`));
  }
  if (unclear.length > 0) {
    for (const { alias } of unclear) lines.push(further(lines, sayMistake(alias, seen.get(alias)?.mistake ?? "")));
    otherwise.push("to take it all the same, run synd update in a terminal and answer y");
  }
  await expectYes(lines, otherwise);
  for (const guest of unclear) if (!guest.allowed) rights.set(...both(guest));
  return withRights(root, readText(root), rights);
}

// `synd allow geo files net` writes just that, and with `none` the package may do nothing. Without rights it asks.
export async function allow(root: string, name: string | undefined, rights: PackageRight[] | undefined): Promise<void> {
  await fetchLocked(root);
  const manifest = readManifest(root);
  const dep = manifest.deps.find((one) => one.alias === name || ("need" in one && one.need.name === name));
  if (name !== undefined && !dep) refuse(`deps has no ${name}; it has ${manifest.deps.map(({ alias }) => alias).join(", ") || "nothing"}`);
  if (dep && rights) {
    writeManifest(root, withRights(root, readText(root), new Map([[dep.alias, rights]])));
    return say(`${dep.alias} may now: ${showRights(rights)}`);
  }
  const project = linkProject(manifest, readLock(root));
  const aliases = project.guests.map(({ alias }) => alias).filter((alias) => !dep || alias === dep.alias);
  const seen = lookInto(project, aliases);
  const mistakes = [...seen].flatMap(([alias, { mistake }]) => (mistake === undefined ? [] : [sayMistake(alias, mistake)]));
  for (const mistake of mistakes) complain(`synd: ${mistake}`);
  const text = await askFor(root, project, seen, [], "if they may, run this:");
  // `none` for the rest: should one of them want something later, that will not pass in silence.
  const silent = project.guests.filter(({ alias, allowed }) => !allowed && isHarmless(seen.get(alias)));
  if (text === undefined && silent.length === 0 && mistakes.length > 0) throw new PlainError("nothing has been changed");
  if (text === undefined && silent.length === 0) return say("nothing to allow: no package does more than project.synx says");
  writeManifest(root, withRights(root, text ?? readText(root), new Map(silent.map(({ alias }) => [alias, []]))));
  say(`written down in ${manifestName}`);
}

// `synd packages` in a project: what each of its packages does and whether it may.
export function showRightsOf(root: string): void {
  try {
    const manifest = readManifest(root);
    if (manifest.deps.length === 0) return;
    const project = linkProject(manifest, readLock(root));
    const seen = lookInto(project, manifest.deps.map(({ alias }) => alias));
    const versions = new Map(project.fixed.map(({ name, version }) => [name, version]));
    const rows = manifest.deps.map((dep) => {
      const from = "need" in dep ? `${dep.need.name} ${versions.get(dep.need.name) ?? ""}` : `path:${dep.dir}`;
      return { alias: dep.alias, from, state: stateOf(dep.alias, seen.get(dep.alias), manifest.allow.get(dep.alias)) };
    });
    const [nameWidth, fromWidth] = [Math.max(...rows.map(({ alias }) => alias.length)), Math.max(...rows.map(({ from }) => from.length))];
    say("the packages of this project:");
    for (const { alias, from, state } of rows) say(`  ${alias.padEnd(nameWidth)}  ${from.padEnd(fromWidth)}  ${state}`);
  } catch (error) {
    if (!(error instanceof PlainError)) throw error;
    complain(`synd: ${error.message}`);
  }
}

function stateOf(alias: string, insight: Insight | undefined, allowed: PackageRight[] | undefined): string {
  const does = rightsIn(insight);
  if (insight?.mistake !== undefined) return `cannot be checked: its code has a mistake${does.length > 0 ? `, and the rest of it does ${showRights(does)}` : ""}`;
  if (lacks(insight, allowed)) return `does ${showRights(does)}, which is not allowed: synd allow ${alias} ${showRights(inOrderOfRights([...(allowed ?? []), ...does]))}`;
  if (!allowed || allowed.length === 0) return "does nothing that needs a right";
  return does.length === allowed.length ? `may ${showRights(allowed)}` : `may ${showRights(allowed)}, does ${does.length === 0 ? "nothing of it" : `only ${showRights(does)}`}`;
}

export type Addition = { name: string; range?: string; alias?: string; allow?: PackageRight[] };

export async function add(root: string, { name, range, alias, allow: given }: Addition): Promise<void> {
  const manifest = readManifest(root);
  const old = manifest.deps.find((dep) => "need" in dep && dep.need.name === name);
  if (old && alias !== undefined && alias !== old.alias) refuse(`${name} is in deps already, as ${old.alias}`);
  const own = alias ?? old?.alias ?? aliasOf(name);
  const why = whyNoAlias(own);
  if (why !== undefined) refuse(`${why}: choose another one with --as`);
  if (!old && manifest.deps.some((dep) => dep.alias === own)) refuse(`deps has another ${own} already: choose a name with --as`);
  const known = await new Registry().releases(name);
  const value = `${name} ${range ?? newestOf(name, known)}`;
  const text = setKey(readText(root), "deps", own, value);
  const settled = await settle(root, readEdited(root, text, valuesOf(manifest).set(placeOf("deps", own), value)), new Map([[name, known]]));
  const rights = await agree(settled.project, own, given);
  writeManifest(root, rights ? withRights(root, text, new Map([[own, rights]])) : text);
  writeLock(root, settled.fixed, settled.before.folders);
  showChanges(settled);
  say(`added ${value}: use pkg/${own}`);
}

// What to write down about a package that is being added; nothing when the manifest says enough already.
async function agree(project: Project, alias: string, given: PackageRight[] | undefined): Promise<PackageRight[] | undefined> {
  const insight = lookInto(project, [alias]).get(alias);
  const needs = insight?.needs ?? [];
  const rights = rightsIn(insight);
  const lines = needs.length > 0 ? [`${alias} wants to do this:`, ...needLines(project, alias, needs)] : [];
  if (insight?.mistake !== undefined) {
    const mistake = sayMistake(alias, insight.mistake);
    // Whoever has said what it may do has agreed to take it; the build will hold it to that.
    if (given && !lacks(insight, given)) complain(`synd: ${mistake}`);
    else await expectYes([...lines, further(lines, mistake)], [`to take it all the same, add --allow ${rights.join(",") || "none"}`]);
    return given && !lacks(insight, given) ? given : rights;
  }
  const said = project.guests.find((one) => one.alias === alias)?.allowed;
  // One that needs nothing gets `none`: a later version that wants more will not pass in silence.
  if (!lacks(insight, given ?? said)) return given || !said ? rights : undefined;
  await expectYes(lines, [`if it may, add --allow ${rights.join(",")}`]);
  return rights;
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
  const text = dropKey(dropKey(readText(root), "deps", dep.alias), "allow", dep.alias);
  const wanted = valuesOf(manifest);
  wanted.delete(placeOf("deps", dep.alias));
  wanted.delete(placeOf("allow", dep.alias));
  const settled = await settle(root, readEdited(root, text, wanted));
  const { before, fixed } = settled;
  writeManifest(root, text);
  const isGone = (key: string): boolean => key === dep.alias || key.startsWith(`${dep.alias}/`);
  if (before.isThere) writeLock(root, fixed, new Map([...before.folders].filter(([key]) => !isGone(key))));
  showChanges(settled);
  say(`removed ${dep.alias} from deps`);
}
