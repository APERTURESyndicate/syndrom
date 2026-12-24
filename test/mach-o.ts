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
  isSigned: boolean;
  sections: string[];
};

const magic64 = 0xfeedfacf;
const commands = { symbols: 0x2, loadLibrary: 0xc, loader: 0xe, segment: 0x19, signature: 0x1d, main: 0x80000028, buildVersion: 0x32 };
// A name that is not defined here.
const isOutside = (type: number): boolean => (type & 0xe) === 0 && (type & 1) === 1;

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
        break;
      case commands.buildVersion:
        made.leastSystem = word(2) === 1 ? `${word(3) >>> 16}.${(word(3) >>> 8) & 255}` : "";
        break;
      case commands.signature:
        // The big-endian number that a signature begins with.
        made.isSigned = data.readUInt32BE(word(2)) === 0xfade0cc0;
        break;
    }
    at += word(1);
  }
  made.startsAtMain = names.some(({ name, value }) => name === "_main" && value === base + entry);
  made.imports = names.filter(({ type }) => isOutside(type)).map(({ name, library }) => ({ name, library: made.libraries[library - 1] ?? "" }));
  return made;
}
