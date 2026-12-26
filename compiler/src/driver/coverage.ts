// What `synd test --coverage` has seen: the lines of the program that have a probe and whether they have run.
import { relative, resolve } from "node:path";

export type CoverPlace = { file: string; line: number };
export type FileCoverage = { file: string; lines: { line: number; isHit: boolean }[] };

const wordBytes = 8;

export class Coverage {
  private readonly files = new Map<string, Map<number, boolean>>();

  // The file that the tests mark, one word for every place.
  static marks(places: CoverPlace[]): Uint8Array {
    return new Uint8Array(places.length * wordBytes);
  }

  // Several programs may have the same file: a line has run when it has run in any of them.
  add(places: CoverPlace[], marks?: Uint8Array): void {
    places.forEach(({ file, line }, at) => {
      const path = resolve(file);
      const lines = this.files.get(path) ?? new Map<number, boolean>();
      this.files.set(path, lines);
      lines.set(line, (lines.get(line) ?? false) || marks?.[at * wordBytes] === 1);
    });
  }

  // The files that are `isOwn`, named from the folder `base`, in the order of those names.
  report(base: string, isOwn: (file: string) => boolean): FileCoverage[] {
    const found = [...this.files].filter(([path]) => isOwn(path));
    const named = found.map(([path, lines]) => ({
      file: relative(base, path).replaceAll("\\", "/"),
      lines: [...lines].sort(([a], [b]) => a - b).map(([line, isHit]) => ({ line, isHit })),
    }));
    return named.sort((a, b) => (a.file < b.file ? -1 : 1));
  }
}

// Lines that have not run, with no line that has between them, are written as one range.
function missedOf({ lines }: FileCoverage): string {
  const ranges: [number, number][] = [];
  let isOpen = false;
  for (const { line, isHit } of lines) {
    const last = ranges.at(-1);
    if (!isHit) {
      if (isOpen && last) last[1] = line;
      else ranges.push([line, line]);
    }
    isOpen = !isHit;
  }
  return ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(", ");
}

export function coverageLines(files: FileCoverage[]): string[] {
  if (files.length === 0) return ["coverage: there are no lines to count"];
  const width = Math.max(...files.map(({ file }) => [...file].length));
  const rows = files.map((one) => {
    const hit = one.lines.filter((line) => line.isHit).length;
    // Rounded down: `100.0%` means that every line has run.
    const permille = Math.floor((hit * 1000) / one.lines.length);
    const share = `${Math.floor(permille / 10)}.${permille % 10}%`.padStart(6);
    const missed = hit < one.lines.length ? `, not run: ${missedOf(one)}` : "";
    return `  ${one.file}${" ".repeat(width - [...one.file].length)}  ${share}  ${hit} of ${one.lines.length} lines${missed}`;
  });
  return ["coverage:", ...rows];
}

export function lcovText(files: FileCoverage[]): string {
  const records = files.map(({ file, lines }) => {
    const data = lines.map(({ line, isHit }) => `DA:${line},${isHit ? 1 : 0}\n`).join("");
    return `SF:${file}\n${data}LF:${lines.length}\nLH:${lines.filter((line) => line.isHit).length}\nend_of_record\n`;
  });
  return records.join("");
}
