// A shared library for the linker alone: which names it has and what it is called. The real one is found by the system
// when the program starts, so a program for Linux can be linked anywhere. The names have no versions: then the system
// takes the oldest one it has, which is what programs that have to run everywhere want.

const sectionSize = 64;
const symbolSize = 24;

type Section = { name: string; type: number; flags: number; address: number; body: Buffer; link?: number; info?: number; entry?: number };

// The names one after another, each with a zero at its end, and where each of them starts.
function textTable(names: string[]): { body: Buffer; at: (name: string) => number } {
  const places = new Map<string, number>();
  let size = 1;
  for (const name of new Set(names)) {
    places.set(name, size);
    size += Buffer.byteLength(name) + 1;
  }
  return { body: Buffer.from(`\0${[...places.keys()].map((name) => `${name}\0`).join("")}`), at: (name) => places.get(name) ?? 0 };
}

export function sharedStub(library: string, names: Iterable<string>): Buffer {
  const all = [...names].sort();
  const texts = textTable([library, ...all]);
  const symbols = Buffer.alloc(symbolSize * (all.length + 1));
  all.forEach((name, at) => {
    const from = symbolSize * (at + 1);
    symbols.writeUInt32LE(texts.at(name), from);
    // A function that others can see; it stands in the first section, at an address that is not zero.
    symbols.writeUInt8((1 << 4) | 2, from + 4);
    symbols.writeUInt16LE(1, from + 6);
    symbols.writeBigUInt64LE(16n, from + 8);
  });
  // DT_SONAME, DT_STRTAB and the end.
  const dynamic = Buffer.alloc(48);
  dynamic.writeBigUInt64LE(14n, 0);
  dynamic.writeBigUInt64LE(BigInt(texts.at(library)), 8);
  dynamic.writeBigUInt64LE(5n, 16);
  const sections: Section[] = [
    { name: ".text", type: 1, flags: 6, address: 0, body: Buffer.alloc(32) },
    { name: ".dynsym", type: 11, flags: 2, address: 0, body: symbols, link: 3, info: 1, entry: symbolSize },
    { name: ".dynstr", type: 3, flags: 2, address: 0, body: texts.body },
    { name: ".dynamic", type: 6, flags: 3, address: 0, body: dynamic, link: 3, entry: 16 },
  ];
  const titles = textTable([...sections.map((section) => section.name), ".shstrtab"]);
  sections.push({ name: ".shstrtab", type: 3, flags: 0, address: 0, body: titles.body });
  return elf(sections, titles.at);
}

function elf(sections: Section[], titleAt: (name: string) => number): Buffer {
  const header = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(header);
  header.writeUInt16LE(3, 16);
  header.writeUInt16LE(0x3e, 18);
  header.writeUInt32LE(1, 20);
  header.writeUInt16LE(64, 52);
  header.writeUInt16LE(sectionSize, 58);
  header.writeUInt16LE(sections.length + 1, 60);
  header.writeUInt16LE(sections.length, 62);
  const table = Buffer.alloc(sectionSize * (sections.length + 1));
  const bodies: Buffer[] = [];
  let at = header.length;
  sections.forEach((section, index) => {
    const padding = (16 - (at % 16)) % 16;
    bodies.push(Buffer.alloc(padding), section.body);
    at += padding;
    const from = sectionSize * (index + 1);
    table.writeUInt32LE(titleAt(section.name), from);
    table.writeUInt32LE(section.type, from + 4);
    table.writeBigUInt64LE(BigInt(section.flags), from + 8);
    table.writeBigUInt64LE(BigInt(section.address), from + 16);
    table.writeBigUInt64LE(BigInt(at), from + 24);
    table.writeBigUInt64LE(BigInt(section.body.length), from + 32);
    table.writeUInt32LE(section.link ?? 0, from + 40);
    table.writeUInt32LE(section.info ?? 0, from + 44);
    table.writeBigUInt64LE(16n, from + 48);
    table.writeBigUInt64LE(BigInt(section.entry ?? 0), from + 56);
    at += section.body.length;
  });
  const padding = (8 - (at % 8)) % 8;
  header.writeBigUInt64LE(BigInt(at + padding), 40);
  return Buffer.concat([header, ...bodies, Buffer.alloc(padding), table]);
}
