import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { SynxObject, SynxValue } from "@aperturesyndicate/synx-format";
import type { Guest } from "../check/needs.ts";
import { packageRights, parseRights, type PackageRight } from "../packages/allow.ts";
import { packageFolder } from "../packages/home.ts";
import { isIntegrity, isPackageName, parseNeed, showNeed, whyNoAlias, type Fixed, type Need } from "../packages/spec.ts";
import { isHere } from "../packages/store.ts";
import { isInRange, isKnownLanguage, ownVersion, parseVersion } from "../packages/version.ts";
import { rights } from "../rights.ts";
import { findSystem, type System } from "../system.ts";
import { clean, PlainError } from "../voice.ts";
import type { Package, Packages } from "./load.ts";
import { readStaticSynx } from "./synx.ts";

// What `deps` names: a folder on this computer or a package of the registry.
export type Dep = { alias: string; dir: string } | { alias: string; need: Need };

// What `project.synx` says, before anybody looks at the packages.
export type Manifest = {
  root: string;
  // How the messages call it.
  title: string;
  name: string;
  version: string;
  // Empty when the file does not say.
  language: string;
  entry: string;
  isRelease: boolean;
  // `synd run` replaces functions `:hot` while the program runs.
  isHot: boolean;
  system: System;
  deps: Dep[];
  // What the packages in `deps` may do, by their names there. One that is not here has never been asked about.
  allow: Map<string, PackageRight[]>;
  // What a program for Windows says about itself.
  stamp: Stamp;
  // Whether the program has a terminal of its own on Windows, when the file says so.
  console?: boolean;
  // What goes into the package of a plugin besides its code.
  plugin: { needs: string[]; files: string[] };
};

// A folder with a `project.synx`: what to build and which packages it uses.
export type Stamp = { icon?: string; title?: string; company?: string; copyright?: string };

export type Project = Omit<Manifest, "deps" | "allow"> & {
  packages: Packages;
  guests: Guest[];
  // Those of them that came from the registry, by name.
  fixed: Fixed[];
};

export const manifestName = "project.synx";
export const lockName = "synd.lock.synx";

export class ProjectError extends PlainError {}

// The project that a file or a folder belongs to: the nearest manifest on the way up.
export function findProjectRoot(from: string): string | undefined {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (existsSync(join(dir, manifestName))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

// It never goes to the network: what is not in the cache yet, `synd install` brings.
export function readProject(root: string, options: { ignoresLock?: boolean } = {}): Project {
  const lock = readLock(root);
  const project = linkProject(readManifest(root), lock);
  if (!options.ignoresLock) checkLock(project, lock);
  return project;
}

// `text` stands for a manifest that is not written yet.
export function readManifest(root: string, { text, title }: { text?: string; title?: string } = {}): Manifest {
  const file = join(root, manifestName);
  return new Reader(root, title ?? shown(file)).read(text ?? readFileSync(file, "utf8"));
}

const shown = (file: string): string => relative(process.cwd(), file).replaceAll("\\", "/") || file;

class Reader {
  constructor(
    private readonly root: string,
    private readonly title: string,
  ) {}

  private refuse(message: string): never {
    throw new ProjectError(`${this.title}: ${message}`);
  }

  read(text: string): Manifest {
    const data = this.parse(text);
    this.expectKeys(data, ["project", "deps", "allow", "build", "plugin"], "");
    const project = this.record(data.project, "project") ?? this.refuse("there is no `project` section");
    const known = ["name", "version", "language", "entry", "target", "hot_reload", "description", "license", "repository", "keywords"];
    this.expectKeys(project, known, "project.");
    const said = this.text(project.language, "project.language") ?? "";
    // `language 1.0` without quotes is the number 1 for SYNX.
    const language = said === "1" ? "1.0" : said;
    if (language !== "" && !isKnownLanguage(language)) this.refuse(`the project is written in Syndrom ${language}, but this compiler is ${ownVersion}`);
    const isHot = project.hot_reload ?? false;
    if (typeof isHot !== "boolean") this.refuse("project.hot_reload is true or false");
    // For the registry; here only their form is looked at.
    for (const key of ["description", "license", "repository"]) this.text(project[key], `project.${key}`);
    this.texts(project.keywords, "project.keywords");
    const build = this.record(data.build, "build") ?? {};
    if (build.features !== undefined) this.refuse("build.features: parts of packages cannot be turned on yet, remove this key");
    this.expectKeys(build, ["optimize", "icon", "title", "company", "copyright", "console"], "build.");
    const stamp: Stamp = {};
    for (const key of ["icon", "title", "company", "copyright"] as const) {
      const said = this.text(build[key], `build.${key}`);
      if (said !== undefined) stamp[key] = said;
    }
    const optimize = this.text(build.optimize, "build.optimize") ?? "debug";
    if (optimize !== "debug" && optimize !== "release") this.refuse(`build.optimize is debug or release, not ${optimize}`);
    const { console } = build;
    if (console !== undefined && typeof console !== "boolean") this.refuse("build.console is true or false");
    const system = this.system(this.text(project.target, "project.target") ?? "native");
    const deps = this.deps(this.record(data.deps, "deps") ?? {});
    return {
      root: this.root,
      title: this.title,
      name: this.text(project.name, "project.name") ?? this.refuse("there is no project.name"),
      version: this.version(this.text(project.version, "project.version") ?? "0.0.0"),
      language,
      entry: this.text(project.entry, "project.entry") ?? "src/main.synd",
      isRelease: optimize === "release",
      isHot,
      system,
      deps,
      allow: this.allow(this.record(data.allow, "allow") ?? {}, deps),
      stamp,
      ...(console !== undefined && { console }),
      plugin: this.plugin(this.record(data.plugin, "plugin") ?? {}),
    };
  }

  private plugin(data: SynxObject): Project["plugin"] {
    this.expectKeys(data, ["needs", "files"], "plugin.");
    const needs = this.texts(data.needs, "plugin.needs");
    const odd = needs.find((one) => !rights.includes(one));
    if (odd !== undefined) this.refuse(`plugin.needs: there is no permission ${odd}; there are: ${rights.join(", ")}`);
    return { needs, files: this.texts(data.files, "plugin.files") };
  }

  private version(text: string): string {
    if (/^\d+(\.\d+){0,2}([-+][\w.+-]+)?$/.test(text)) return text;
    this.refuse(`project.version is numbers separated by dots, such as "1.0.0", not \`${text}\``);
  }

  private system(target: string): System {
    try {
      return findSystem(target);
    } catch (error) {
      this.refuse(error instanceof Error ? error.message : String(error));
    }
  }

  private deps(data: SynxObject): Dep[] {
    return Object.entries(data).map(([alias, value]) => {
      const place = this.text(value, `deps.${alias}`) ?? "";
      if (place.startsWith("path:")) return { alias, dir: place.slice("path:".length).trim() };
      const need = parseNeed(place);
      if (!need) {
        this.refuse(`deps.${alias}: write "@scope/name ^1.0.0" for a package of the registry or "path:../${alias}" for a folder, not "${place}"`);
      }
      const why = whyNoAlias(alias);
      if (why !== undefined) this.refuse(`deps.${alias}: ${why}`);
      return { alias, need };
    });
  }

  private allow(data: SynxObject, deps: Dep[]): Manifest["allow"] {
    return new Map(Object.entries(data).map(([alias, value]) => {
      if (!deps.some((dep) => dep.alias === alias)) this.refuse(`allow.${alias}: there is no ${alias} in deps`);
      const read = parseRights(this.text(value, `allow.${alias}`) ?? "");
      if ("odd" in read) this.refuse(`allow.${alias}: ${read.odd === "" ? "write what it may do" : `there is no right ${read.odd}`}; there are: ${packageRights.join(", ")}, or none alone`);
      return [alias, read.rights];
    }));
  }

  private expectKeys(data: SynxObject, known: string[], prefix: string): void {
    for (const key of Object.keys(data)) {
      if (!known.includes(key)) this.refuse(`unknown key ${prefix}${key}; there are: ${known.join(", ")}`);
    }
  }

  private parse(text: string): SynxObject {
    const twice = repeatedKey(text);
    if (twice !== undefined) this.refuse(`key ${twice} is written twice`);
    try {
      return readStaticSynx(text, (message) => this.refuse(message));
    } catch (error) {
      if (error instanceof ProjectError) throw error;
      this.refuse(error instanceof Error ? error.message : String(error));
    }
  }

  private record(value: SynxValue | undefined, key: string): SynxObject | undefined {
    if (value === undefined) return undefined;
    if (value === null || typeof value !== "object" || Array.isArray(value)) this.refuse(`${key} is a section with keys inside`);
    return value;
  }

  private texts(value: SynxValue | undefined, key: string): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) this.refuse(`${key} is a list: every line starts with \`- \``);
    return value.map((one) => this.text(one, key) ?? "");
  }

  private text(value: SynxValue | undefined, key: string): string | undefined {
    if (value === undefined) return undefined;
    // `version 1.5` without quotes is a number for SYNX.
    if (typeof value === "number") return String(value);
    if (typeof value !== "string") this.refuse(`${key} is a string`);
    // Names, versions and paths end up in messages, in the lock and on the disk. Only a description may take several lines.
    if (clean(key + value) !== key + value && key !== "project.description") this.refuse(`${key}: the end of a line and other control characters cannot stand here`);
    return value;
  }
}

// SYNX keeps the last of two equal keys, so the first line of a manifest would be lost without a word.
function repeatedKey(text: string): string | undefined {
  const open: { indent: number; keys: Set<string> }[] = [];
  // The lines under `key |` are a text, and `###` stands on both sides of a comment.
  let textUnder: number | undefined;
  let isComment = false;
  for (const line of text.split("\n")) {
    const body = line.trim();
    if (body === "") continue;
    const indent = line.length - line.trimStart().length;
    if (textUnder !== undefined && indent > textUnder) continue;
    textUnder = undefined;
    if (body === "###") isComment = !isComment;
    if (isComment || body.startsWith("#") || body.startsWith("//") || body.startsWith("!")) continue;
    if (/^\S+\s+\|\+?$/.test(body)) textUnder = indent;
    while ((open.at(-1)?.indent ?? -1) > indent) open.pop();
    if (body.startsWith("-")) continue;
    if (open.at(-1)?.indent !== indent) open.push({ indent, keys: new Set() });
    const key = body.split(/[ \t:[]/)[0] ?? "";
    if (open.at(-1)?.keys.has(key)) return key;
    open.at(-1)?.keys.add(key);
  }
  return undefined;
}

// Finds the packages of a project: folders on the disk and what the cache has of the registry.
class Linker {
  private readonly made = new Map<string, Package>();
  readonly fixed = new Map<string, Fixed>();

  constructor(private readonly lock: Lock) {}

  // `parents` are the packages on the way here: two that use each other would never end.
  link({ root, title, deps }: Manifest, parents: string[], isFixed = false): Packages {
    const refuse = (message: string): never => {
      throw new ProjectError(`${title}: ${message}`);
    };
    const packages: Packages = new Map();
    for (const dep of deps) {
      const { alias } = dep;
      if ("need" in dep) {
        const { need } = dep;
        const known = this.lock.fixed.get(need.name);
        if (!known) return refuse(`deps.${alias}: ${need.name} is not in ${lockName}: run synd install`);
        const version = parseVersion(known.version);
        if (!version || !isInRange(version, need.range)) return refuse(`deps.${alias} asks for ${showNeed(need)}, and ${lockName} has ${known.version}: run synd install`);
        packages.set(alias, this.linkFixed(known, [...parents, title]));
        continue;
      }
      const { dir } = dep;
      if (isFixed) refuse(`deps.${alias}: a package of the registry cannot use a folder on the disk`);
      const inner = folderOf(root, dir);
      if (!existsSync(join(inner, manifestName))) refuse(`deps.${alias}: there is no ${manifestName} in the folder ${dir}`);
      const own = shown(join(inner, manifestName));
      if ([...parents, title].includes(own)) throw new ProjectError(`${own}: packages use each other in a cycle`);
      const manifest = readManifest(inner);
      packages.set(alias, { root: inner, entry: manifest.entry, packages: this.link(manifest, [...parents, title]), name: "" });
    }
    return packages;
  }

  private linkFixed(one: Fixed, parents: string[]): Package {
    const title = `${one.name} ${one.version}`;
    const at = parents.indexOf(title);
    if (at >= 0) throw new ProjectError(`packages use each other in a circle: ${[...parents.slice(at), title].map((name) => name.split(" ")[0]).join(" -> ")}`);
    const made = this.made.get(one.name);
    if (made) return made;
    if (!isHere(one)) throw new ProjectError(`${title} is not downloaded: run synd install`);
    this.fixed.set(one.name, one);
    const root = packageFolder(one);
    const manifest = readManifest(root, { title });
    const found = { root, entry: manifest.entry, packages: this.link(manifest, parents, true), name: one.name };
    this.made.set(one.name, found);
    return found;
  }
}

export const folderOf = (root: string, dir: string): string => (isAbsolute(dir) ? resolve(dir) : resolve(root, dir));

export function linkProject(manifest: Manifest, lock: Lock): Project {
  const linker = new Linker(lock);
  const packages = linker.link(manifest, []);
  const { deps: _, allow, ...rest } = manifest;
  return { ...rest, packages, guests: guestsOf(packages, allow), fixed: [...linker.fixed.values()].sort((a, b) => (a.name < b.name ? -1 : 1)) };
}

function guestsOf(packages: Packages, allow: Manifest["allow"]): Guest[] {
  const foldersOfAll = (one: Package, folders: Set<string>): Set<string> => {
    if (folders.has(one.root)) return folders;
    folders.add(one.root);
    for (const inner of one.packages.values()) foldersOfAll(inner, folders);
    return folders;
  };
  return [...packages].map(([alias, one]): Guest => {
    const allowed = allow.get(alias);
    return { alias, folders: [...foldersOfAll(one, new Set())], ...(allowed && { allowed }) };
  });
}

export type Folder = { path: string; digest: string };

// Every package on the disk with a digest of its sources, the packages of packages included.
export function foldersOf(project: Project): Map<string, Folder> {
  const all = new Map<string, Folder>();
  const visit = (packages: Packages, prefix: string): void => {
    for (const [alias, { root, packages: inner, name }] of packages) {
      if (name !== "") continue;
      const key = `${prefix}${alias}`;
      const path = relative(project.root, root).replaceAll("\\", "/");
      all.set(key, { path, digest: digestOf(root) });
      visit(inner, `${key}/`);
    }
  };
  visit(project.packages, "");
  return all;
}

// The files of a package that a program can be built from, by their ways from its folder.
export function sourcesOf(root: string): string[] {
  const all: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && entry.name !== "out") visit(path);
      } else if (/\.(synd|synx)$/.test(entry.name) && entry.name !== lockName) {
        all.push(path);
      }
    }
  };
  visit("");
  return all;
}

export function digestOf(root: string): string {
  const hash = createHash("sha256");
  for (const path of sourcesOf(root)) hash.update(`${path}\0`).update(readFileSync(join(root, path))).update("\0");
  return hash.digest("hex");
}

// What the project is built from. `folders` are packages on the disk: only `synd lock` fixes those.
export type Lock = { isThere: boolean; fixed: Map<string, Fixed>; folders: Map<string, Folder> };

export function readLock(root: string): Lock {
  const lock: Lock = { isThere: false, fixed: new Map(), folders: new Map() };
  const file = join(root, lockName);
  if (!existsSync(file)) return lock;
  const refuse = (message: string): never => {
    throw new ProjectError(`${lockName}: ${message}`);
  };
  const record = (value: SynxValue | undefined): SynxObject => (typeof value === "object" && value !== null && !Array.isArray(value) ? value : {});
  const text = (value: SynxValue | undefined): string => (typeof value === "string" ? value : "");
  for (const [key, value] of Object.entries(record(readStaticSynx(readFileSync(file, "utf8"), refuse).packages))) {
    const { path, name, version, integrity, sha256 } = record(value);
    if (integrity === undefined) lock.folders.set(key, { path: text(path), digest: text(sha256) });
    else {
      const one = { name: text(name), version: text(version), integrity: text(integrity), digest: text(sha256) };
      // The name and the version become a path on the disk.
      const isGood = one.name === key && isPackageName(one.name) && parseVersion(one.version) !== undefined && isIntegrity(one.integrity);
      if (!isGood) refuse(`the entry ${key} is broken: remove the file and run synd install`);
      lock.fixed.set(key, one);
    }
  }
  return { ...lock, isThere: true };
}

export function lockText(fixed: Fixed[], folders: Map<string, Folder>): string {
  const lines = ["# Written by synd lock; do not edit by hand.", "version 1"];
  if (folders.size + fixed.length > 0) lines.push("packages");
  for (const [name, { path, digest }] of folders) {
    lines.push(`  ${name}`, `    path ${JSON.stringify(path)}`, `    sha256 ${JSON.stringify(digest)}`);
  }
  for (const { name, version, integrity, digest } of fixed) {
    lines.push(`  ${name}`, `    name "${name}"`, `    version "${version}"`, `    integrity "${integrity}"`, `    sha256 "${digest}"`);
  }
  return `${lines.join("\n")}\n`;
}

// A build never changes the lock by itself: sources that are not the locked ones are an error.
function checkLock(project: Project, { fixed, folders }: Lock): void {
  const now = folders.size > 0 ? foldersOf(project) : new Map<string, Folder>();
  const changed = [...now].filter(([name, { digest }]) => folders.get(name)?.digest !== digest).map(([name]) => name);
  changed.push(...[...folders.keys()].filter((name) => !now.has(name)));
  if (changed.length > 0) {
    throw new ProjectError(`${lockName}: the packages have changed (${changed.join(", ")}); if that is intended, run \`synd lock\``);
  }
  const extra = [...fixed.keys()].filter((name) => !project.fixed.some((one) => one.name === name));
  if (extra.length > 0) throw new ProjectError(`${lockName}: nobody uses ${extra.join(", ")} any more: run synd install`);
  for (const one of project.fixed) expectSame(one);
}

// The cache is one for all projects, and a file that somebody has changed there would go into every one of them.
export function expectSame(one: Fixed): void {
  const folder = packageFolder(one);
  if (digestOf(folder) === one.digest) return;
  throw new ProjectError(`${one.name} ${one.version}: files in ${folder.replaceAll("\\", "/")} have been changed: remove that folder and run synd install`);
}
