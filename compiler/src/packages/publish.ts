import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { lockName, manifestName, ProjectError, readManifest } from "../driver/project.ts";
import { complain, say } from "../voice.ts";
import { readAnswer } from "./asking.ts";
import { dropSection } from "./edit.ts";
import { dropToken, readToken, writeToken } from "./home.ts";
import { mostPacked, Registry, usualAddress } from "./registry.ts";
import { isPackageName } from "./spec.ts";
import { integrityOf, mostFiles, mostUnpacked } from "./store.ts";
import { packTar, type PackedFile } from "./tar.ts";
import { languageVersion, parseVersion } from "./version.ts";

const refuse = (message: string): never => {
  throw new ProjectError(message);
};

const megabytes = (size: number): string => `${size / 1024 / 1024} MB`;

// What nobody means to publish: what a build makes, what the system leaves, locks and keys. Everything that begins with
// a dot stays at home too: `.git`, `.env` and the like.
function isLeftOut(name: string, isFolder: boolean): boolean {
  const small = name.toLowerCase();
  if (small.startsWith(".")) return true;
  if (isFolder) return small === "out" || small === "node_modules";
  if ([lockName, "desktop.ini", "thumbs.db"].includes(small)) return true;
  return /\.(lock|env|pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/.test(small) || /^id_(rsa|dsa|ecdsa|ed25519)/.test(small);
}

export function collect(root: string): { files: PackedFile[]; leftOut: string[] } {
  const files: PackedFile[] = [];
  const leftOut: string[] = [];
  let size = 0;
  const visit = (dir: string): void => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = dir === "" ? entry.name : `${dir}/${entry.name}`;
      const isFolder = entry.isDirectory();
      if (isLeftOut(entry.name, isFolder)) leftOut.push(isFolder ? `${name}/` : name);
      else if (isFolder) visit(name);
      else if (!entry.isFile()) refuse(`${name} is a link, and a package holds only plain files`);
      else {
        const data = name === manifestName ? ownManifest(root) : readFileSync(join(root, name));
        size += data.length;
        files.push({ name, data });
        if (files.length > mostFiles) refuse(`the package has more than ${mostFiles} files`);
        if (size > mostUnpacked) refuse(`the package is larger than ${megabytes(mostUnpacked)}`);
      }
    }
  };
  visit("");
  return { files, leftOut };
}

// What the author allows the packages in `deps` is an answer for this project: whoever takes the package gives their own.
function ownManifest(root: string): Uint8Array {
  const data = readFileSync(join(root, manifestName));
  const { allow, title } = readManifest(root);
  if (allow.size === 0) return data;
  const text = dropSection(data.toString("utf8"), "allow");
  if (readManifest(root, { text }).allow.size > 0) refuse(`${title}: cannot leave out the section allow: write it as a heading with a line for every package`);
  return Buffer.from(text, "utf8");
}

// What the registry would refuse is told before anything is sent.
function expectReady(root: string): { name: string; version: string } {
  const { title, name, version, language, entry, deps } = readManifest(root);
  if (!isPackageName(name)) refuse(`${title}: project.name is "${name}", and the registry takes names like @scope/name`);
  if (!parseVersion(version)) refuse(`${title}: project.version is "${version}", and the registry takes versions like 1.0.0`);
  if (language === "") refuse(`${title}: say which Syndrom the package is for: language "${languageVersion}" in project`);
  const folder = deps.find((dep) => "dir" in dep);
  if (folder) refuse(`${title}: deps.${folder.alias} is a folder on this computer: publish it first and write "@scope/name ^1.0.0"`);
  if (!existsSync(join(root, entry))) refuse(`${title}: there is no ${entry}, and project.entry names it`);
  if (!existsSync(join(root, "README.md"))) refuse("there is no README.md: it is the page of the package in the registry");
  return { name, version };
}

// What `embed_…` takes from the package has to travel with it.
function expectTravels(root: string, embedded: string[], files: PackedFile[]): void {
  const names = new Set(files.map((file) => file.name));
  for (const path of embedded) {
    const name = relative(resolve(root), resolve(path)).replaceAll("\\", "/");
    if (name.startsWith("../") || !statSync(path, { throwIfNoEntry: false })?.isFile() || names.has(name)) continue;
    refuse(`${name} is built into the program with \`embed_…\`, but the package leaves it out: move or rename it`);
  }
}

// `check` compiles the package: one that does not build helps nobody. It answers with what \`embed_…\` has taken.
export async function publish(root: string, isDryRun: boolean, check: () => string[]): Promise<void> {
  const { name, version } = expectReady(root);
  const registry = new Registry();
  const token = isDryRun ? "" : tokenFor(registry);
  const embedded = check();
  const { files, leftOut } = collect(root);
  expectTravels(root, embedded, files);
  if (!files.some((file) => file.name === "README.md") || !files.some((file) => file.name === manifestName)) refuse(`README.md and ${manifestName} are written in small and capital letters just so`);
  const archive = gzipSync(packTar(files), { level: 9 });
  if (archive.length > mostPacked) refuse(`the archive has ${archive.length} bytes, and the registry takes up to ${megabytes(mostPacked)}`);
  say(`${name} ${version}`);
  for (const file of files) say(`${String(file.data.length).padStart(9)}  ${file.name}`);
  if (leftOut.length > 0) say(`left out: ${leftOut.join(", ")}`);
  say(`${files.length} ${files.length === 1 ? "file" : "files"}, ${files.reduce((sum, { data }) => sum + data.length, 0)} bytes, ${archive.length} packed`);
  if (isDryRun) {
    say("a dry run: nothing has been sent");
    return;
  }
  const integrity = integrityOf(archive);
  const counted = await registry.publish(token, archive);
  if (counted !== integrity) refuse(`the registry has got another archive: its hash there is ${counted}, and here ${integrity}`);
  say(`published ${name} ${version}`);
  say(integrity);
}

function tokenFor(registry: Registry): string {
  const token = readToken();
  if (!token) return refuse("sign in first: synd login");
  const own = token.registry || usualAddress;
  if (own !== registry.address) refuse(`the token is for ${own}: sign in to ${registry.address} with synd login`);
  return isToken(token.text) ? token.text : refuse("the file with the token is broken: sign in again with synd login");
}

const isToken = (text: string): boolean => /^[\x21-\x7e]{1,4096}$/.test(text);

export async function login(): Promise<void> {
  const registry = new Registry();
  complain(`open ${registry.tokenPage}, copy the token and paste it here:`);
  const token = (await readAnswer()).trim();
  if (!isToken(token)) refuse(token === "" ? "no token was given" : "this does not look like a token");
  const nickname = await registry.nameOf(token);
  writeToken({ text: token, registry: registry.address });
  say(`signed in as ${nickname}`);
}

export function logout(): void {
  say(dropToken() ? "signed out" : "nobody was signed in");
}
