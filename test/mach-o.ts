import { createHash } from "node:crypto";

// What a program for a Mac says about itself: https://github.com/apple-oss-distributions/xnu, EXTERNAL_HEADERS/mach-o.
export type MachO = {
  cpu: number;
  kind: number;
  // `13.0` of LC_BUILD_VERSION, for the system number 1, which is macOS.
  leastSystem: string;
  loader: string;
  libraries: string[];
  // Every name from outside with its library.
  imports: { name: string; library: string }[];
  // Whether LC_MAIN leads to the function `main`.
  startsAtMain: boolean;
  // What the program asks for, zero for the usual 8 MB.
  stack: number;
  // Whether the hashes of the signature are those of the file.
  isSigned: boolean;
  sections: string[];
};

const magic64 = 0xfeedfacf;
const commands = { symbols: 0x2, loadLibrary: 0xc, loader: 0xe, segment: 0x19, signature: 0x1d, main: 0x80000028, buildVersion: 0x32 };
// A name that is not defined here.
const isOutside = (type: number): boolean => (type & 0xe) === 0 && (type & 1) === 1;

// The numbers of a signature begin with the highest byte; its first part is the list of hashes, one for every page.
function isSealed(data: Buffer, at: number): boolean {
  const list = at + data.readUInt32BE(at + 16);
  if (data.readUInt32BE(at) !== 0xfade0cc0 || data.readUInt32BE(list) !== 0xfade0c02) return false;
  const [first, count, end, size] = [list + data.readUInt32BE(list + 16), data.readUInt32BE(list + 28), data.readUInt32BE(list + 32), 2 ** data.readUInt8(list + 39)];
  const hashOf = (page: number): Buffer => createHash("sha256").update(data.subarray(page * size, Math.min((page + 1) * size, end))).digest();
  return end === at && count === Math.ceil(end / size) && Array.from({ length: count }, (_, page) => page).every((page) => hashOf(page).equals(data.subarray(first + page * 32, first + page * 32 + 32)));
}

export function readMachO(data: Buffer): MachO {
  if (data.readUInt32LE(0) !== magic64) throw new Error("not a 64-bit Mach-O");
  const textAt = (at: number): string => data.toString("utf8", at, data.indexOf(0, at));
  const made: MachO = {
    cpu: data.readUInt32LE(4),
    kind: data.readUInt32LE(12),
    leastSystem: "",
    loader: "",
    libraries: [],
    imports: [],
    startsAtMain: false,
    stack: 0,
    isSigned: false,
    sections: [],
  };
  let entry = -1n;
  let base = 0n;
  const names: { name: string; type: number; library: number; value: bigint }[] = [];
  let at = 32;
  for (let left = data.readUInt32LE(16); left > 0; left--) {
    const word = (index: number): number => data.readUInt32LE(at + index * 4);
    switch (word(0)) {
      case commands.segment:
        if (textAt(at + 8) === "__TEXT") base = data.readBigUInt64LE(at + 24);
        for (let one = 0; one < word(16); one++) made.sections.push(data.toString("latin1", at + 72 + one * 80, at + 88 + one * 80).replace(/\0.*$/, ""));
        break;
      case commands.symbols:
        for (let one = 0; one < word(3); one++) {
          const from = word(2) + one * 16;
          const name = textAt(word(4) + data.readUInt32LE(from));
          names.push({ name, type: data.readUInt8(from + 4), library: data.readUInt8(from + 7), value: data.readBigUInt64LE(from + 8) });
        }
        break;
      case commands.loadLibrary:
        made.libraries.push(textAt(at + word(2)));
        break;
      case commands.loader:
        made.loader = textAt(at + word(2));
        break;
      case commands.main:
        entry = data.readBigUInt64LE(at + 8);
        made.stack = Number(data.readBigUInt64LE(at + 16));
        break;
      case commands.buildVersion:
        made.leastSystem = word(2) === 1 ? `${word(3) >>> 16}.${(word(3) >>> 8) & 255}` : "";
        break;
      case commands.signature:
        made.isSigned = isSealed(data, word(2));
        break;
    }
    at += word(1);
  }
  made.startsAtMain = names.some(({ name, value }) => name === "_main" && value === base + entry);
  made.imports = names.filter(({ type }) => isOutside(type)).map(({ name, library }) => ({ name, library: made.libraries[library - 1] ?? "" }));
  return made;
}
