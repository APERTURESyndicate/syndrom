// Import libraries in the short form of the COFF specification: a linker takes from them which name
// comes from which DLL. They are a few bytes per name, so a build does not need llvm-dlltool for them.

const machineX64 = 0x8664;
const codeByName = 1 << 2;
const memberHeaderSize = 60;

function shortImport(library: string, name: string): Buffer {
  const names = Buffer.from(`${name}\0${library}\0`, "latin1");
  const header = Buffer.alloc(20);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(0xffff, 2);
  header.writeUInt16LE(machineX64, 6);
  header.writeUInt32LE(names.length, 12);
  header.writeUInt16LE(codeByName, 18);
  return Buffer.concat([header, names]);
}

function member(name: string, body: Buffer): Buffer {
  const field = (text: string, width: number): string => text.padEnd(width);
  const header = `${field(name, 16)}${field("0", 12)}${field("0", 6)}${field("0", 6)}${field("0", 8)}${field(`${body.length}`, 10)}\`\n`;
  const padding = body.length % 2 === 1 ? "\n" : "";
  return Buffer.concat([Buffer.from(header, "latin1"), body, Buffer.from(padding, "latin1")]);
}

export function importLibrary(library: string, names: Iterable<string>): Buffer {
  const imports = [...names].sort().map((name) => ({ name, bytes: member(`${library.slice(0, 15)}/`, shortImport(library, name)) }));
  // The index in front lists for every symbol where its member starts. Both `f` and `__imp_f` lead to it.
  const symbols = imports.flatMap(({ name }) => [name, `__imp_${name}`]);
  const texts = Buffer.from(symbols.map((symbol) => `${symbol}\0`).join(""), "latin1");
  const indexSize = 4 + 4 * symbols.length + texts.length;
  const magic = Buffer.from("!<arch>\n", "latin1");
  let at = magic.length + memberHeaderSize + indexSize + (indexSize % 2);
  const index = Buffer.alloc(4 + 4 * symbols.length);
  index.writeUInt32BE(symbols.length, 0);
  imports.forEach(({ bytes }, position) => {
    index.writeUInt32BE(at, 4 + 8 * position);
    index.writeUInt32BE(at, 8 + 8 * position);
    at += bytes.length;
  });
  return Buffer.concat([magic, member("/", Buffer.concat([index, texts])), ...imports.map(({ bytes }) => bytes)]);
}
