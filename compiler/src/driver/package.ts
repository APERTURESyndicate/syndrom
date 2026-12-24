import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { isAbsolute, join, posix, relative } from "node:path";
import { deflateRawSync } from "node:zlib";
import type { Host } from "../llvm/module.ts";
import type { Exported } from "../sir/export.ts";

// The package of a plugin: a zip archive with its code, the files that it has brought and a manifest that says what
// it is called, what it wants from the host and how its functions are called. std/plugin.synd reads it.

export type PluginInfo = { name: string; version: string; needs: string[]; root: string; files: string[] };

// Changes when a host of one version cannot run the plugins of another.
const hostApi = 1;
// The host takes no longer one: it stands before every line that the plugin prints.
const longestName = 200;

const digest = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

export async function writePackage(out: string, code: Uint8Array, host: Host, info: PluginInfo): Promise<void> {
  if (Buffer.byteLength(info.name) > longestName) throw new Error(`the plugin name is longer than ${longestName} bytes`);
  const files = info.files.flatMap((path) => collect(info.root, path));
  const twice = files.find((file, at) => files.findIndex((other) => other.path.toLowerCase() === file.path.toLowerCase()) !== at);
  if (twice) throw new Error(`plugin.files: ${twice.path} is listed twice`);
  const text = manifest(code, host, info, files);
  const parts = [
    { path: "manifest.synx", data: Buffer.from(text) },
    { path: "plugin.wasm", data: code },
    ...files.map(({ path, data }) => ({ path: `files/${path}`, data })),
  ];
  await writeFile(out, zip(parts));
}

// The limit of a number, so that the host refuses a wrong one before the plugin falls over it: `<0..100>`, `<1..>`.
// Beyond 2^53 the bound is not exact, and the plugin looks at it alone.
function rangeOf({ kind, min, max }: Exported["params"][number]): string {
  const side = (value: number | undefined): string => (value === undefined || (kind.startsWith("f") ? false : !Number.isSafeInteger(value)) ? "" : `${value}`);
  const [low, high] = [side(min), side(max)];
  return low || high ? `<${low}..${high}>` : "";
}

type Packed = { path: string; data: Uint8Array };

// A file, or everything in a folder. Links are refused: what they lead to may lie anywhere.
function collect(root: string, given: string): Packed[] {
  const path = posix.normalize(given.replaceAll("\\", "/")).replace(/\/$/, "");
  if (isAbsolute(given) || path === "." || path.split("/").includes("..")) {
    throw new Error(`plugin.files: ${given}, but a path inside the project is needed, from the folder of project.synx`);
  }
  const full = join(root, path);
  const found = lstatSync(full, { throwIfNoEntry: false });
  if (!found) throw new Error(`plugin.files: there is no ${relative(process.cwd(), full).replaceAll("\\", "/")}`);
  if (found.isSymbolicLink()) throw new Error(`plugin.files: ${path} is a link, so it will not get into the package`);
  if (!found.isDirectory()) return [{ path, data: readFileSync(full) }];
  return readdirSync(full).sort().flatMap((name) => collect(root, `${path}/${name}`));
}

function manifest(code: Uint8Array, { functions, hasMain }: Host, info: PluginInfo, files: Packed[]): string {
  const text = (value: string): string => JSON.stringify(value);
  const list = (name: string, lines: string[]): string[] => (lines.length > 0 ? [name, ...lines.map((line) => `  ${line}`)] : []);
  const exported = functions.map(({ name, params, ret, isSafe }) => {
    const taken = params.map((param) => `${param.name}:${param.kind}${rangeOf(param)}`);
    return `${name} ${text([...taken, "->", isSafe ? `safe:${ret}` : ret].join(" "))}`;
  });
  return [
    "# Written by synd build --target wasm-plugin.",
    `name ${text(info.name)}`,
    `version ${text(info.version)}`,
    `api ${hostApi}`,
    `has_main ${hasMain}`,
    `code ${text(digest(code))}`,
    ...list("needs", info.needs.map((one) => `- ${text(one)}`)),
    ...list("exports", exported),
    ...list("files", files.map(({ path, data }) => `- ${text(`${digest(data)} ${path}`)}`)),
    "",
  ].join("\n");
}

// The same bytes for the same contents: every file has the first moment that the format knows.
export function zip(parts: Packed[]): Buffer {
  const bodies: Buffer[] = [];
  const heads: Buffer[] = [];
  let at = 0;
  for (const { path, data } of parts) {
    const name = Buffer.from(path);
    const packed = deflateRawSync(data, { level: 9 });
    const isSmaller = packed.length < data.length;
    const body = isSmaller ? packed : Buffer.from(data);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x800, 2);
    common.writeUInt16LE(isSmaller ? 8 : 0, 4);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(Bun.hash.crc32(data), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    common.copy(head, 6);
    head.writeUInt32LE(at, 42);
    heads.push(head, name);
    bodies.push(Buffer.from("PK\x03\x04", "latin1"), common, name, body);
    at += 30 + name.length + body.length;
  }
  const size = heads.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...bodies, ...heads, end]);
}
