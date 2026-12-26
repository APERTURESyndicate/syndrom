// The icon and the version of a program for Windows: a `.res` file that the linker turns into the resources of the exe.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ProjectError, type Project } from "./project.ts";

const rtIcon = 3;
const rtGroupIcon = 14;
const rtVersion = 16;
// English of the United States, and Unicode for the strings.
const language = 0x0409;
const codePage = 0x04b0;
const pngStart = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const mostSide = 256;

type Image = { width: number; height: number; colors: number; planes: number; bits: number; data: Uint8Array };

const u16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value & 0xffff);
  return bytes;
};
const u32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value >>> 0);
  return bytes;
};
const wide = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");
const padded = (bytes: Buffer): Buffer => Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);

function resource(type: number, name: number, data: Buffer): Buffer {
  const id = (value: number): Buffer => Buffer.concat([u16(0xffff), u16(value)]);
  const header = Buffer.concat([u32(data.length), u32(32), id(type), id(name), u32(0), u16(0x1030), u16(language), u32(0), u32(0)]);
  return Buffer.concat([header, padded(data)]);
}

// The images of an `.ico` file; none when the file is broken.
function icoImages(file: Buffer): Image[] {
  if (file.length < 6 || file.readUInt16LE(0) !== 0 || file.readUInt16LE(2) !== 1) return [];
  const count = file.readUInt16LE(4);
  if (file.length < 6 + count * 16) return [];
  const images: Image[] = [];
  for (let at = 0; at < count; at++) {
    const entry = 6 + at * 16;
    const size = file.readUInt32LE(entry + 8);
    const from = file.readUInt32LE(entry + 12);
    if (from + size > file.length || size === 0) return [];
    images.push({ width: file.readUInt8(entry), height: file.readUInt8(entry + 1), colors: file.readUInt8(entry + 2), planes: file.readUInt16LE(entry + 4), bits: file.readUInt16LE(entry + 6), data: file.subarray(from, from + size) });
  }
  return images;
}

// An icon may hold a PNG as it is; the side 256 is written as 0.
function iconImages(path: string, shown: string, wrong: (message: string) => never): Image[] {
  if (!existsSync(path) || !statSync(path).isFile()) wrong(`there is no file ${shown}`);
  const file = readFileSync(path);
  if (pngStart.every((byte, at) => file[at] === byte) && file.length >= 33) {
    const width = file.readUInt32BE(16);
    const height = file.readUInt32BE(20);
    if (width < 1 || height < 1 || width > mostSide || height > mostSide) wrong(`a PNG of at most ${mostSide} by ${mostSide} pixels, this one is ${width} by ${height}`);
    return [{ width: width % mostSide, height: height % mostSide, colors: 0, planes: 1, bits: 32, data: file }];
  }
  const images = icoImages(file);
  if (images.length === 0) wrong(`${shown} is not a .ico or a .png file`);
  return images;
}

function block(key: string, value: Buffer, valueLength: number, isText: boolean, children: Buffer[]): Buffer {
  const head = Buffer.concat([u16(valueLength), u16(isText ? 1 : 0), wide(key)]);
  let body = Buffer.concat([padded(Buffer.concat([u16(0), head])), value]);
  for (const child of children) body = Buffer.concat([padded(body), child]);
  body.writeUInt16LE(body.length, 0);
  return body;
}

function versionInfo(numbers: number[], strings: [string, string][]): Buffer {
  const [major = 0, minor = 0, patch = 0, build = 0] = numbers;
  const high = u32(major * 0x10000 + minor);
  const low = u32(patch * 0x10000 + build);
  // Signature, structure version, file and product version, flags, system (NT), type (application).
  const fixed = Buffer.concat([u32(0xfeef04bd), u32(0x10000), high, low, high, low, u32(0x3f), u32(0), u32(0x40004), u32(1), u32(0), u32(0), u32(0)]);
  const table = block(
    "040904B0",
    Buffer.alloc(0),
    0,
    true,
    strings.map(([key, value]) => block(key, wide(value), value.length + 1, true, [])),
  );
  const translation = block("Translation", Buffer.concat([u16(language), u16(codePage)]), 4, false, []);
  return block("VS_VERSION_INFO", fixed, fixed.length, false, [block("StringFileInfo", Buffer.alloc(0), 0, true, [table]), block("VarFileInfo", Buffer.alloc(0), 0, true, [translation])]);
}

// `file` is the name of the program that is built.
export function windowsResources(project: Project, file: string): Buffer {
  const { icon, title, company, copyright } = project.stamp;
  const wrong = (key: string, message: string): never => {
    throw new ProjectError(`project.synx: ${key}: ${message}`);
  };
  const numbers = (project.version.split(/[-+]/)[0] ?? "").split(".").map(Number);
  if (numbers.slice(0, 4).some((number) => number > 0xffff)) wrong("project.version", `Windows holds numbers up to 65535 in a version, not \`${project.version}\``);

  const shown = title ?? project.name;
  const strings: [string, string][] = [
    ["FileDescription", shown],
    ["FileVersion", project.version],
    ["InternalName", project.name],
    ["OriginalFilename", file],
    ["ProductName", shown],
    ["ProductVersion", project.version],
  ];
  if (company !== undefined) strings.push(["CompanyName", company]);
  if (copyright !== undefined) strings.push(["LegalCopyright", copyright]);

  // A `.res` file begins with an empty resource.
  const parts: Buffer[] = [Buffer.concat([u32(0), u32(32), u16(0xffff), u16(0), u16(0xffff), u16(0), Buffer.alloc(16)])];
  if (icon !== undefined) {
    const images = iconImages(resolve(join(project.root, icon)), icon, (message) => wrong("build.icon", message));
    const entries = images.map((image, at) => {
      parts.push(resource(rtIcon, at + 1, Buffer.from(image.data)));
      return Buffer.concat([Buffer.from([image.width, image.height, image.colors, 0]), u16(image.planes), u16(image.bits), u32(image.data.length), u16(at + 1)]);
    });
    parts.push(resource(rtGroupIcon, 1, Buffer.concat([u16(0), u16(1), u16(images.length), ...entries])));
  }
  parts.push(resource(rtVersion, 1, versionInfo(numbers, strings)));
  return Buffer.concat(parts);
}
