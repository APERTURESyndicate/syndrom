import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";

// What `synd doc` tells about a module: everything `:pub`, each with the comment that stands right above it.
export type DocMember = { head: string; note: string };
export type DocItem = { name: string; kind: "fn" | "type" | "trait" | "const"; heads: DocMember[]; members: DocMember[]; does: string[] };
export type ModuleDoc = { path: string; about: string; items: DocItem[] };

// Markers that speak to the compiler and not to who calls.
const inner = /:(?:pub|track|inline|cold|cut|racy|packed)\b/g;

const isPub = (markers: ast.Marker[]): boolean => markers.some(({ name }) => name === "pub" || name === "export");
const isComment = (line: string | undefined): line is string => /^\s*\/\/(?!\?| lint:)/.test(line ?? "");

// A line that is laid out by hand, a table or code: it is shown as it is.
export const isLaidOut = (line: string): boolean => line.startsWith("    ");

// Lines of a comment go on as one text; an empty one and a list begin a new one, and so does a line with an indent.
function joined(lines: string[]): string {
  const parts = lines.map((line) => line.replace(/^\s*\/\/ ?/, "").trimEnd().replace(/^\t+/, (tabs) => "    ".repeat(tabs.length)));
  return parts.reduce((text, part, at) => {
    if (part === "") return `${text}\n\n`;
    if (text === "" || text.endsWith("\n")) return text + part;
    const isApart = /^\s*[-*•] /.test(part) || isLaidOut(part) || isLaidOut(parts[at - 1] ?? "");
    return `${text}${isApart ? "\n" : " "}${part}`;
  }, "");
}

class Reader {
  private readonly lines: string[];
  // The first comment of the file is about the module, unless a declaration follows it at once: then it is about that
  // one. In the library it always is about the module.
  private readonly aboutLines: number;

  constructor(source: string, items: ast.Item[], isLibrary: boolean) {
    this.lines = source.split(/\r?\n/);
    let to = 0;
    while (isComment(this.lines[to])) to++;
    const isOwned = !isLibrary && items.some((item) => item.kind !== "use" && item.span.line === to + 1);
    this.aboutLines = isOwned ? 0 : to;
  }

  get about(): string {
    return joined(this.lines.slice(0, this.aboutLines));
  }

  head({ line }: Span): string {
    const text = (this.lines[line - 1] ?? "").trim();
    // A comment at the end of the line is a note and not a part of the head.
    return text.replace(/\s+\/\/.*$/, "").replace(inner, "");
  }

  note({ line }: Span): string {
    const inline = /\s\/\/ (.*)$/.exec(this.lines[line - 1] ?? "")?.[1];
    let from = line - 1;
    while (from > this.aboutLines && isComment(this.lines[from - 1])) from--;
    const above = joined(this.lines.slice(from, line - 1));
    return [above, inline ?? ""].filter(Boolean).join("\n");
  }

  member(span: Span): DocMember {
    return { head: this.head(span), note: this.note(span) };
  }
}

const nameOf = (type: ast.TypeExpr): string => (type.kind === "name" ? (type.path.at(-1)?.name ?? "") : type.kind);

// Whose methods these are; `impl<T:_Int> T` is about everything that the bound lets in.
function ownerOf({ generics, type }: ast.ImplDecl): { name: string; isBound: boolean } {
  const name = nameOf(type);
  const bound = generics.find((one) => one.name.name === name)?.bounds[0];
  return bound ? { name: nameOf(bound), isBound: true } : { name, isBound: false };
}

export function documentModule(path: string, source: string, program: ast.Program, isLibrary = false): ModuleDoc {
  // Columns count from the first letter, not from the mark of the byte order.
  const reader = new Reader(source.replace(/^\uFEFF/, ""), program.items, isLibrary);
  const items = new Map<string, DocItem>();
  const add = (kind: DocItem["kind"], name: string, head: DocMember | undefined, members: DocMember[] = []): DocItem => {
    const key = `${kind === "fn" ? "fn" : "type"} ${name}`;
    const item = items.get(key) ?? { name, kind, heads: [], members: [], does: [] };
    if (head) item.heads.push(head);
    item.members.push(...members);
    items.set(key, item);
    return item;
  };
  for (const item of program.items) {
    if (item.kind === "fn" && isPub(item.markers)) add("fn", item.name.name, reader.member(item.name.span));
    if (item.kind === "struct" && isPub(item.markers)) {
      const open = item.fields.filter(({ markers }) => !markers.some(({ name }) => name === "private"));
      add("type", item.name.name, reader.member(item.name.span), open.map(({ name }) => reader.member(name.span)));
    }
    if (item.kind === "alias" && isPub(item.markers)) add("type", item.name.name, reader.member(item.name.span));
    if (item.kind === "enum" && isPub(item.markers)) {
      add("type", item.name.name, reader.member(item.name.span), item.variants.map(({ name }) => reader.member(name.span)));
    }
    if (item.kind === "trait" && isPub(item.markers)) {
      add("trait", item.name.name, reader.member(item.name.span), item.methods.map(({ name }) => reader.member(name.span)));
    }
  }
  for (const item of program.items) if (item.kind === "impl") addImpl(item, reader, items, add);
  for (const stmt of program.consts) {
    if (stmt.kind === "decl" && isPub(stmt.markers)) add("const", stmt.name.name, reader.member(stmt.name.span));
  }
  return { path, about: reader.about, items: [...items.values()] };
}

type Add = (kind: DocItem["kind"], name: string, head: DocMember | undefined, members?: DocMember[]) => DocItem;

// A type as it stands in the source: `Into<str>`.
function written(type: ast.TypeExpr): string {
  switch (type.kind) {
    case "name": {
      const args = type.args.map((arg) => (arg.kind === "type" ? written(arg.type) : String(arg.value)));
      return type.path.map(({ name }) => name).join(".") + (args.length === 0 ? "" : `<${args.join(", ")}>`);
    }
    case "ref":
      return `${type.isMut ? "mut" : "ref"} ${written(type.to)}`;
    case "tuple":
      return `tuple<${type.items.map(written).join(", ")}>`;
  }
}

function addImpl(item: ast.ImplDecl, reader: Reader, items: Map<string, DocItem>, add: Add): void {
  const { name, isBound } = ownerOf(item);
  if (item.trait) {
    const trait = nameOf(item.trait);
    if (!trait.startsWith("_")) items.get(`type ${name}`)?.does.push(written(item.trait));
    return;
  }
  const open = item.methods.filter(({ markers, name: method }) => isPub(markers) && !method.name.startsWith("_"));
  if (open.length > 0 && (isBound || !name.startsWith("_"))) add("type", name, undefined, open.map((method) => reader.member(method.name.span)));
}
