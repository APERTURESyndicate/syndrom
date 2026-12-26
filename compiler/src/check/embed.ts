// `embed_text`, `embed_file` and `embed_dir`: a file of the project becomes a part of the program. It is read while the
// program is built, so its path is written in the program.
import { readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { compareUtf8, utf8Of } from "../bytes.ts";
import type { Span } from "../diag.ts";
import type { StaticData } from "../interp/static.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import { closestName } from "../sema/closest-name.ts";
import type { Hir } from "../sema/hir.ts";
import { intType, ptrOf, u8Type, type Type } from "../sema/types.ts";
import type { Exprs } from "./expr.ts";

export const embedWords = new Set(["embed_text", "embed_file", "embed_dir"]);

const MOST_FILE_MB = 64;
const MOST_FOLDER_MB = 256;
const MOST_FILES = 4096;
// The size of a `_embedded_file` of the library: a name, an address and a length.
const RECORD = 40;

// What the system leaves in folders. Together with what begins with a dot, it is no part of a folder.
const isJunk = (name: string): boolean => name.startsWith(".") || ["desktop.ini", "thumbs.db"].includes(name.toLowerCase());

const slashes = (path: string): string => path.replaceAll("\\", "/");

function isWithin(root: string, path: string): boolean {
  const way = relative(root, path);
  return !isAbsolute(way) && way.split(/[\\/]/)[0] !== "..";
}

// `at` says where the data lies for the machine that runs code while the program is built: nowhere.
const bytesData = (bytes: Uint8Array, align = 1): StaticData => ({ at: -1, bytes: bytes.length > 0 ? bytes : new Uint8Array(1), align, links: [] });

class Embedding {
  private readonly root: string;

  constructor(
    private readonly checker: Exprs,
    private readonly word: string,
    private readonly written: string,
    private readonly span: Span,
  ) {
    const home = checker.module.home;
    if (!home) fail("E4001", span, `\`${word}\` cannot be used here: there is no folder to start at`);
    this.root = resolve(home.root);
  }

  private note(file: string): void {
    const shown = slashes(file);
    (this.checker.module.embedded ??= new Set()).add(shown);
    this.checker.module.home?.onFile(shown);
  }

  private outside(): never {
    fail("E4001", this.span, `\`${this.written}\` lies outside the folder of the project: \`${this.word}\` takes only what is in it`);
  }

  // The path on the disk, with the letters checked: Windows would find `Logo.png` for `logo.png`, and Linux would not.
  find(): { file: string; stats: Stats } {
    const { written, span, word } = this;
    if (written.includes("\\")) fail("E4001", span, `a path is written with \`/\`: ${word} "${written.replaceAll("\\", "/")}"`);
    if (written === "" || written.startsWith("/") || /^[A-Za-z]:/.test(written)) {
      fail("E4001", span, `the path of \`${word}\` starts at the folder of this file, as in ${word} "${word === "embed_dir" ? "public" : "page.html"}"`);
    }
    const from = dirname(this.checker.module.file);
    if (!isWithin(this.root, resolve(from, written))) this.outside();
    const parts = written.split("/").filter((part) => part !== "" && part !== ".");
    let folder = from;
    for (const [at, part] of parts.entries()) {
      if (part !== "..") this.expectName(folder, part, parts, at);
      folder = slashes(join(folder, part));
    }
    const stats = statSync(folder, { throwIfNoEntry: false });
    if (!stats) this.missing(folder, "");
    this.expectInside(folder);
    this.note(folder);
    return { file: folder, stats };
  }

  private expectName(folder: string, part: string, parts: string[], at: number): void {
    const names = statSync(folder, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(folder) : [];
    if (names.includes(part)) return;
    const other = names.find((name) => name.toLowerCase() === part.toLowerCase());
    const near = other ?? closestName(part, names.sort(compareUtf8).filter((name) => !isJunk(name)));
    const fixed = near === undefined ? "" : [...parts.slice(0, at), near, ...parts.slice(at + 1)].join("/");
    if (other !== undefined) fail("E2001", this.span, `upper and lower case matter in a path: ${this.word} "${fixed}"`);
    this.missing(slashes(join(folder, part)), near === undefined ? "" : `; did you mean "${fixed}"?`);
  }

  // It is waited for by whoever watches the files.
  private missing(file: string, hint: string): never {
    this.note(file);
    fail("E2001", this.span, `there is no ${this.word === "embed_dir" ? "folder" : "file"} \`${this.written}\`${hint}`);
  }

  // A link may lead anywhere.
  private expectInside(file: string): void {
    if (!isWithin(realpathSync.native(this.root), realpathSync.native(file))) this.outside();
  }

  read(file: string, shown: string): Uint8Array {
    const size = statSync(file).size;
    if (size > MOST_FILE_MB * 1024 * 1024) fail("E4001", this.span, `\`${shown}\` is larger than ${MOST_FILE_MB} MB: read a file of this size while the program runs`);
    return readFileSync(file);
  }

  // Every file of the folder and of the folders in it, by the path inside it, in the order of the names.
  list(folder: string): { name: string; file: string }[] {
    const found: { name: string; file: string }[] = [];
    const visit = (dir: string, inside: string, above: Set<string>): void => {
      const real = realpathSync.native(dir);
      if (above.has(real)) return;
      this.note(dir);
      for (const entry of readdirSync(dir)) {
        if (isJunk(entry)) continue;
        const file = `${dir}/${entry}`;
        const name = `${inside}${entry}`;
        const stats = statSync(file, { throwIfNoEntry: false });
        if (!stats) fail("E4001", this.span, `\`${this.written}/${name}\` is a link that leads nowhere`);
        this.expectInside(file);
        if (stats.isDirectory()) visit(file, `${name}/`, new Set([...above, real]));
        else if (stats.isFile()) {
          this.note(file);
          found.push({ name, file });
        }
        if (found.length > MOST_FILES) fail("E4001", this.span, `\`${this.written}\` holds more than ${MOST_FILES} files`);
      }
    };
    visit(folder, "", new Set());
    return found.sort((a, b) => compareUtf8(a.name, b.name));
  }

  private pointer(data: StaticData): Hir {
    return { kind: "static", data, type: ptrOf(u8Type), span: this.span };
  }

  private number(value: number): Hir {
    return { kind: "int", value: BigInt(value), type: intType, span: this.span };
  }

  text(file: string, type: Type): Hir {
    const bytes = this.read(file, this.written);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      fail("E4001", this.span, `\`${this.written}\` is not UTF-8 text: \`embed_file\` takes any file`);
    }
    return { kind: "str", text, type, span: this.span };
  }

  file(file: string): Hir {
    const bytes = this.read(file, this.written);
    return this.checker.callHook("_embedded", [], [this.pointer(bytesData(bytes)), this.number(bytes.length)], this.span);
  }

  folder(folder: string): Hir {
    const files = this.list(folder);
    const table = bytesData(new Uint8Array(Math.max(files.length, 1) * RECORD), 8);
    const view = new DataView(table.bytes.buffer);
    let total = 0;
    files.forEach(({ name, file }, at) => {
      const bytes = this.read(file, `${this.written}/${name}`);
      total += bytes.length;
      if (total > MOST_FOLDER_MB * 1024 * 1024) fail("E4001", this.span, `\`${this.written}\` holds more than ${MOST_FOLDER_MB} MB`);
      const text = utf8Of(name);
      view.setBigInt64(at * RECORD + 8, BigInt(text.length), true);
      view.setBigInt64(at * RECORD + 32, BigInt(bytes.length), true);
      table.links.push({ at: at * RECORD, to: bytesData(text) }, { at: at * RECORD + 24, to: bytesData(bytes) });
    });
    return this.checker.callHook("_embedded_dir", [], [this.pointer(table), this.number(files.length)], this.span);
  }
}

export function embedded(checker: Exprs, word: string, args: ast.Arg[], span: Span): Hir {
  const [only] = args;
  const example = `${word} "${word === "embed_dir" ? "public" : "page.html"}"`;
  if (!only || args.length > 1 || only.tag) fail("E2101", span, `\`${word}\` takes one path: ${example}`);
  const path = checker.strip(checker.expr(only.value));
  if (path.kind !== "str") fail("E4001", only.value.span, `\`${word}\` reads the file while the program is built: write the path as a text, as in ${example}`);
  const embedding = new Embedding(checker, word, path.text, only.value.span);
  const { file, stats } = embedding.find();
  if (word === "embed_dir") {
    if (!stats.isDirectory()) fail("E4001", only.value.span, `\`${path.text}\` is a file, and \`embed_dir\` wants a folder`);
    return embedding.folder(file);
  }
  if (stats.isDirectory()) fail("E4001", only.value.span, `\`${path.text}\` is a folder: \`embed_dir\` puts a whole folder into the program`);
  return word === "embed_text" ? embedding.text(file, checker.program.langType("str")) : embedding.file(file);
}
