// The files of a program inside of a page: `std/os/wasm_port.synd` asks for them by numbers. runtime/wasm/glue.js has the
// same for the pages of others.

type Kept = { bytes: Uint8Array; size: number };
type Open = { kept: Kept; at: number; isAdding: boolean };

export class Files {
  private readonly all = new Map<string, Kept>();
  private readonly open = new Map<number, Open>();
  private last = 0;
  // Why the last call has failed.
  why = "";

  constructor(files: Record<string, string>) {
    const encoder = new TextEncoder();
    for (const [name, text] of Object.entries(files)) {
      const bytes = encoder.encode(text);
      this.all.set(plainPath(name), { bytes, size: bytes.length });
    }
  }

  // How: 0 - to read, 1 - a new empty file, 2 - every write goes to the end.
  start(path: string, how: number): number {
    const name = plainPath(path);
    let kept = how === 1 ? undefined : this.all.get(name);
    if (!kept) {
      this.why = name === "" ? "this is a folder" : "there is no such file";
      if (how === 0 || name === "") return 0;
      kept = { bytes: new Uint8Array(), size: 0 };
      this.all.set(name, kept);
    }
    this.open.set(++this.last, { kept, at: 0, isAdding: how === 2 });
    return this.last;
  }

  read(file: number, size: number): Uint8Array {
    const one = this.of(file);
    const end = Math.min(one.at + size, one.kept.size);
    const part = one.kept.bytes.subarray(one.at, end);
    one.at = Math.max(one.at, end);
    return part;
  }

  write(file: number, from: Uint8Array): number {
    const { kept, isAdding, at } = this.of(file);
    const start = isAdding ? kept.size : at;
    const end = start + from.length;
    if (end > kept.bytes.length) {
      const wider = new Uint8Array(Math.max(end, kept.bytes.length * 2));
      wider.set(kept.bytes.subarray(0, kept.size));
      kept.bytes = wider;
    }
    kept.bytes.set(from, start);
    kept.size = Math.max(kept.size, end);
    this.of(file).at = end;
    return from.length;
  }

  // From: 0 - the beginning, 1 - the place now, 2 - the end.
  seek(file: number, distance: number, from: number): number {
    const one = this.of(file);
    const place = distance + (from === 0 ? 0 : from === 1 ? one.at : one.kept.size);
    this.why = "a place before the beginning of the file";
    if (place < 0) return -1;
    one.at = place;
    return place;
  }

  size(file: number): number {
    return this.of(file).kept.size;
  }

  close(file: number): number {
    this.open.delete(file);
    return 0;
  }

  private of(file: number): Open {
    const one = this.open.get(file);
    if (!one) throw new Error(`there is no open file ${file}`);
    return one;
  }
}

function plainPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split(/[\\/]/)) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return parts.join("/");
}
