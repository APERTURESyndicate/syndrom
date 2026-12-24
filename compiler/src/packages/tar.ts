// The same as `std/tar`: the compiler in TypeScript cannot call it. The messages are the same too.
export type PackedFile = { name: string; data: Uint8Array };

const blockSize = 512;
const mostDepth = 64;

const fail = (message: string): never => {
  throw new Error(`tar: ${message}`);
};

function isDevice(part: string): boolean {
  const stem = (part.split(".")[0] ?? "").trim().toUpperCase();
  return ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "CLOCK$"].includes(stem) || /^(COM|LPT)[0-9¹²³]$/.test(stem);
}

function check(name: string): void {
  if (name === "") fail("an entry has no name");
  if (/[\0-\x1f\x7f-\x9f]/.test(name)) fail("control character in the name of an entry");
  if (name.startsWith("/")) fail(`"${name}" is an absolute path`);
  if (/[\\:"*<>?|]/.test(name)) fail(`"${name}" has a character that Windows does not allow in names`);
  const parts = name.split("/");
  if (parts.length > mostDepth) fail(`"${name}" lies deeper than ${mostDepth} folders`);
  for (const part of parts) {
    if (part === "..") fail(`"${name}" leads out of the folder`);
    if (part === "" || part === ".") fail(`"${name}" has an empty part`);
    if (/[. ]$/.test(part)) fail(`a part of "${name}" ends with a dot or a space`);
    if (isDevice(part)) fail(`"${name}" is the name of a device on Windows`);
  }
}

// Takes the path and the folders above it. In `seen` stands by the path without letter case how a folder is spelled,
// and nothing for a file.
function claim(seen: Map<string, string>, name: string, isFolder: boolean): void {
  const parts = name.split("/");
  parts.forEach((_, at) => {
    const path = parts.slice(0, at + 1).join("/");
    const spelled = at < parts.length - 1 || isFolder ? path : "";
    const key = path.normalize().toUpperCase();
    const before = seen.get(key);
    if (before !== undefined && (spelled === "" || before !== spelled)) fail(`two entries have the name "${name}"`);
    seen.set(key, spelled);
  });
}

// The name goes into two fields, 155 and 100 bytes, that meet at a `/`.
function splitName(name: Buffer): number | undefined {
  if (name.length <= 100) return 0;
  const at = name.lastIndexOf("/", Math.min(name.length - 2, 155));
  return at > 0 && name.length - at - 1 <= 100 ? at : undefined;
}

function sumOf(block: Buffer): number {
  return block.reduce((sum, byte, at) => (at < 148 || at > 155 ? sum + byte : sum), 256);
}

export function packTar(files: PackedFile[]): Buffer {
  const seen = new Map<string, string>();
  const blocks: Buffer[] = [];
  for (const { name, data } of files) {
    check(name);
    claim(seen, name, false);
    const bytes = Buffer.from(name);
    const cut = splitName(bytes) ?? fail(`the name "${name}" is too long`);
    const head = Buffer.alloc(blockSize);
    bytes.copy(head, 0, cut > 0 ? cut + 1 : 0);
    bytes.copy(head, 345, 0, cut);
    const fields: [number, string][] = [[100, "0000644"], [108, "0000000"], [116, "0000000"], [124, data.length.toString(8).padStart(11, "0")], [136, "0".repeat(11)], [156, "0"], [257, "ustar"], [263, "00"]];
    for (const [at, text] of fields) head.write(text, at, "latin1");
    head.write(`${sumOf(head).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
    blocks.push(head, Buffer.from(data), Buffer.alloc((blockSize - (data.length % blockSize)) % blockSize));
  }
  return Buffer.concat([...blocks, Buffer.alloc(blockSize * 2)]);
}

function numberIn(field: Buffer): number {
  const [, digits] = /^ *([0-7]+)[\0 ]*$/.exec(field.toString("latin1")) ?? [];
  return digits === undefined ? fail("a number in a header is broken") : Number.parseInt(digits, 8);
}

function textIn(field: Buffer): string {
  const end = field.indexOf(0);
  const bytes = end < 0 ? field : field.subarray(0, end);
  const text = bytes.toString("utf8");
  return Buffer.from(text).equals(bytes) ? text : fail("a name is not UTF-8");
}

// The files of an archive, folders left out. Whatever could write past the folder is refused.
export function readTar(archive: Buffer, most: number): PackedFile[] {
  const seen = new Map<string, string>();
  const files: PackedFile[] = [];
  let entries = 0;
  let at = 0;
  for (;;) {
    if (archive.length - at < blockSize) fail("the archive breaks off");
    const head = archive.subarray(at, at + blockSize);
    if (head.every((byte) => byte === 0)) break;
    if (numberIn(head.subarray(148, 156)) !== sumOf(head)) fail("the check sum of a header is wrong");
    if (textIn(head.subarray(257, 265)) !== "ustar" || textIn(head.subarray(263, 265)) !== "00") fail("only archives in the ustar form are read");
    const [short, folder] = [textIn(head.subarray(0, 100)), textIn(head.subarray(345, 500))];
    const whole = folder === "" ? short : `${folder}/${short}`;
    const kind = head[156];
    const isFolder = kind === 53;
    const name = isFolder && whole.endsWith("/") ? whole.slice(0, -1) : whole;
    check(name);
    if (kind === 49 || kind === 50) fail(`"${name}" is a link`);
    if (kind !== 0 && kind !== 48 && !isFolder) fail(`"${name}" is not a plain file`);
    claim(seen, name, isFolder);
    if (++entries > most) fail(`more than ${most} files`);
    const size = numberIn(head.subarray(124, 136));
    at += blockSize;
    if (size > archive.length - at || (isFolder && size > 0)) fail(`"${name}" breaks off`);
    if (!isFolder) files.push({ name, data: archive.subarray(at, at + size) });
    at += Math.ceil(size / blockSize) * blockSize;
  }
  const rest = archive.subarray(at);
  if (rest.length < blockSize * 2 || !rest.every((byte) => byte === 0)) fail("the end of the archive is broken");
  return files;
}
