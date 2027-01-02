// Cuts the text of a large program into parts that are compiled side by side and linked together. Which function goes
// where is found out from names and sizes alone, never from the machine, so the same source gives the same parts; and a
// small change of the source changes only a few of them. self/llvm/split.synd does the same, byte by byte.

// About so much text goes into a part. A program that is not larger by a half stays whole.
export const partBytes = 1 << 20;
// So long a function may be to be copied into the parts that call it: LLVM can put it in the place of the call there.
const copiedLines = 250;
// So long a constant may be to be copied where it is needed.
const copiedBytes = 4096;

type Item = {
  // A node is what a debugger is told, see debug.ts.
  kind: "function" | "data" | "declaration" | "node";
  name: string;
  text: string;
  home: string;
  part: number;
  isCopied: boolean;
  // Whether another part uses it.
  isShared: boolean;
  // What it uses; found when somebody asks.
  uses?: Item[];
};

// What a part has besides its own functions: copies of small ones, data, and the names of what lies in other parts.
type Part = { own: Item[]; copies: Item[]; data: Item[]; foreign: Item[]; nodes: Item[] };

const linkage = /^(define |@(?:"[^"]*"|[\w.$]+) = )(internal |private |hidden |dllexport )?/;
// A text between quotes may have an `@` in it. The number of a node has ten digits.
const names = /@"[^"\n]*"|"[^"\n]*"|@[\w.$]+|!\d{10}/g;

// Only the function itself lies in a section and has something in front of it.
export const withoutPlace = (text: string): string => text.replace(/^(define .*?) section "[^"]*" prefix <[^>]*> <[^>]*>/, "$1");

const nameIn = (line: string): string => /@(?:"[^"]*"|[\w.$]+)/.exec(line)?.[0] ?? "";
// The linker gives the second kind an address, or none.
const isForeign = (line: string): boolean => /^ = (?:external|extern_weak) /.test(line.slice(nameIn(line).length));
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sortByName = (items: Item[]): Item[] => items.sort((a, b) => byName(a.name, b.name));

export type Piece = Pick<Item, "kind" | "name" | "text" | "home">;

// Everything that has a name goes to `onPiece`, every other line that LLVM reads to `onLine`.
export function readProgram(ll: string, onPiece: (piece: Piece) => void, onLine: (line: string) => void = () => {}): void {
  // The runtime has no home and comes first.
  let home = "";
  const add = (kind: Item["kind"], text: string, from = ""): void => onPiece({ kind, name: kind === "node" ? text.slice(0, text.indexOf(" ")) : nameIn(text), text, home: from });
  for (let from = 0; from < ll.length; ) {
    const isFn = ll.startsWith("define ", from);
    const end = ll.indexOf(isFn ? "\n}\n" : "\n", from) + (isFn ? 2 : 0);
    const text = ll.slice(from, end);
    from = end + 1;
    if (isFn) {
      add("function", text, home);
      home = "";
    } else if (text.startsWith(";home ")) home = text.slice(";home ".length);
    else if (text.startsWith("declare ")) add("declaration", text);
    else if (text.startsWith("@")) add(isForeign(text) ? "declaration" : "data", text);
    else if (/^!\d{10} /.test(text)) add("node", text);
    else if (text !== "" && !text.startsWith(";")) onLine(text);
  }
}

// The names that stand in a text, each once.
export const namesIn = (text: string): string[] => [...new Set(text.match(names))];

class Splitter {
  private readonly items = new Map<string, Item>();
  // Lines that every part has, and pieces of assembler, which the first one gets.
  private readonly common: string[] = [];
  private readonly assembler: string[] = [];

  constructor(
    ll: string,
    private readonly isRelease: boolean,
  ) {
    readProgram(
      ll,
      (piece) => this.add(piece),
      (line) => (line.startsWith("module asm ") ? this.assembler : this.common).push(line),
    );
  }

  private add({ kind, name, text, home }: Piece): void {
    this.items.set(name, { kind, name, text, home, part: 0, isCopied: this.isCopied(kind, name, text), isShared: false });
  }

  private isCopied(kind: Item["kind"], name: string, text: string): boolean {
    if (kind === "declaration") return false;
    if (kind === "node") return true;
    if (kind === "data") return text.length <= copiedBytes && text.startsWith(`${name} = private `) && text.includes(" constant ");
    const head = text.slice(0, text.indexOf("\n"));
    if (head.includes(" alwaysinline")) return true;
    // Those with the attributes #2 are cold and stay out of line.
    if (!this.isRelease || head.includes(" noinline") || head.includes(" #2 ") || name === "@syn_main") return false;
    let lines = 1;
    for (let at = text.indexOf("\n"); at >= 0 && lines <= copiedLines; at = text.indexOf("\n", at + 1)) lines++;
    return lines <= copiedLines;
  }

  // The functions of one module stay together, since they call each other most. Only a module that is too large for a part is
  // cut, where the name of a function says so, and not by the size alone: what is cut behind the place of a change is cut
  // there again.
  private share(size: number): Item[][] {
    const fns = [...this.items.values()].filter(({ kind }) => kind === "function");
    fns.sort((a, b) => byName(a.home, b.home) || byName(a.name, b.name));
    const sizes = new Map<string, number>();
    for (const { home, text } of fns) sizes.set(home, (sizes.get(home) ?? 0) + text.length);
    const isTooMuch = (much: number): boolean => much * 4 >= size * 5;
    const parts: Item[][] = [[]];
    let filled = 0;
    fns.forEach((fn, at) => {
      fn.part = parts.length - 1;
      parts.at(-1)?.push(fn);
      filled += fn.text.length;
      const next = fns[at + 1];
      if (!next) return;
      const all = sizes.get(next.home) ?? 0;
      const isEnough =
        next.home === fn.home
          ? isTooMuch(filled) && isTooMuch(all) && isCutAfter(fn.name)
          : filled * 4 >= size * 3 || (filled * 4 >= size && isTooMuch(filled + all) && !isTooMuch(all));
      if (!isEnough) return;
      parts.push([]);
      filled = 0;
    });
    return parts;
  }

  private find(text: string): Item[] {
    return namesIn(text).flatMap((name) => this.items.get(name) ?? []);
  }

  private usesOf(item: Item): Item[] {
    item.uses ??= this.find(item.text);
    return item.uses;
  }

  private gather(own: Item[], number: number): Part {
    // Variables and large constants are in the first part.
    const kept = number === 0 ? [...this.items.values()].filter(({ kind, isCopied }) => kind === "data" && !isCopied) : [];
    const nodes = this.common.flatMap((line) => (line.startsWith("!") ? this.find(line) : []));
    const part: Part = { own, copies: [], data: [...kept], foreign: [], nodes };
    // Everything with a body here; copies are added while it is gone through.
    const open = [...own, ...kept, ...nodes];
    const seen = new Set(open);
    for (const item of open) {
      for (const used of this.usesOf(item)) {
        if (seen.has(used)) continue;
        seen.add(used);
        if (used.isCopied) open.push(used);
        if (used.isCopied && used.kind !== "function") {
          (used.kind === "node" ? part.nodes : part.data).push(used);
          continue;
        }
        used.isShared = true;
        (used.isCopied ? part.copies : part.foreign).push(used);
      }
    }
    [part.copies, part.data, part.foreign, part.nodes].forEach(sortByName);
    return part;
  }

  // Without optimizations every name is open: a function does not change because somebody else begins to call it.
  private keep(item: Item): string {
    if (item.kind === "data" && item.isCopied) return item.text;
    const now = item.isShared || !this.isRelease ? "hidden " : "internal ";
    return item.text.replace(linkage, (_, start: string, was = "") => start + (was === "internal " || was === "private " ? now : was));
  }

  private declare(item: Item): string {
    if (item.kind === "declaration") return item.text;
    const line = item.kind === "function" ? withoutPlace(item.text.slice(0, item.text.indexOf(" {\n"))).replace(/ !dbg !\d+$/, "") : item.text;
    const [start = "", , was = ""] = linkage.exec(line) ?? [];
    const seen = was === "" || was === "dllexport " ? "" : "hidden ";
    const rest = line.slice(start.length);
    if (item.kind === "function") return `declare ${seen}${rest}`;
    // How long it is only its own part has to know.
    const kind = /^.*?(?:global|constant) /.exec(rest)?.[0] ?? "";
    return `${item.name} = external ${seen}${kind}[0 x i8]`;
  }

  split(size: number): string[] {
    const parts = this.share(size).map((own, number) => this.gather(own, number));
    return parts.map((part, number) => {
      const lines = [
        ...this.common,
        ...(number === 0 ? this.assembler : []),
        ...part.foreign.map((item) => this.declare(item)),
        ...part.data.map((item) => this.keep(item)),
        ...part.own.map((item) => this.keep(item)),
        ...part.copies.map((item) => withoutPlace(item.text).replace(linkage, "define available_externally hidden ")),
        ...part.nodes.map((item) => item.text),
      ];
      return `${lines.join("\n")}\n`;
    });
  }
}

function isCutAfter(name: string): boolean {
  let sum = 0;
  for (let at = 0; at < name.length; at++) sum += name.charCodeAt(at);
  return sum % 8 === 0;
}

// The parts of a program, or the program itself when it is small.
export function split(ll: string, isRelease: boolean, size = partBytes): string[] {
  return ll.length * 2 < size * 3 ? [ll] : new Splitter(ll, isRelease).split(size);
}
