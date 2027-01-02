// `save "best.synx" best` and `Best:load "best.synx"`: the end of the name says the format. When it stands in the
// program, the format and what the type lacks for it are checked while the program is built.
import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import type { Fn } from "../sema/defs.ts";
import type { Hir } from "../sema/hir.ts";
import { derefType, isAdt, showType, type Type } from "../sema/types.ts";
import { boundAdvice, splitMark, unmarked, type CallArg } from "./calls.ts";
import { failQuietly } from "./cx.ts";
import type { Exprs } from "./expr.ts";

type Format = "synx" | "json";
type Marks = { isSafe: boolean; isPass: boolean };

const formats: readonly Format[] = ["synx", "json"];
const traits = { synx: "Synx", json: "Json" };
// What other files are written and read with.
const others = {
  save: { ".synxb": "`save_synxb` writes those", ".synxl": "`append_synxl` writes those", text: "`write_file` writes plain text" },
  load: { ".synxb": "`load_synxb` reads those", ".synxl": "`load_synxl` reads those", text: "`read_file` reads plain text" },
};
const textEnds = new Set([".txt", ".md", ".log", ".csv"]);
// Their type comes from where they stand, and there is none here.
const typeless = new Set<ast.Expr["kind"]>(["none", "lambda", "angle", "member", "leave"]);

// From the last dot in the name of the file; `undefined` when only the running program knows it.
function endOf(path: Hir, expr: ast.Expr): string | undefined {
  const parts = path.kind === "str" ? [{ text: path.text }] : expr.kind === "str" ? expr.parts : [];
  const last = parts.at(-1);
  if (!last || !("text" in last)) return undefined;
  const name = last.text.slice(Math.max(last.text.lastIndexOf("/"), last.text.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  if (dot >= 0) return name.slice(dot).toLowerCase();
  return parts.length === 1 || name.length < last.text.length ? "" : undefined;
}

// A text or a list is no document of SYNX: there everything has a name.
const isNameless = (type: Type): boolean => (type.kind === "adt" ? ["str", "list", "set", "grid"].some((name) => isAdt(type, name)) : type.kind !== "param");

class FileUse {
  constructor(
    private readonly checker: Exprs,
    private readonly word: "save" | "load",
    private readonly name: string,
    private readonly span: Span,
  ) {}

  private fits(type: Type, format: Format): boolean {
    const { solver } = this.checker;
    return solver.has(type, `_${format}`) && solver.has(type, "_data");
  }

  private formatOf(end: string, span: Span): Format {
    const known = formats.find((format) => end === `.${format}`);
    if (known) return known;
    const does = this.word === "save" ? "writes" : "reads";
    if (end === "") fail("E2101", span, `\`${this.name}\` ${does} \`.synx\` and \`.json\` files, and this name ends with neither`);
    const ways = others[this.word];
    const other = end === ".synxb" || end === ".synxl" ? ways[end] : textEnds.has(end) ? ways.text : undefined;
    fail("E2101", span, `\`${this.name}\` ${does} \`.synx\` and \`.json\` files, not \`${end}\`${other ? `: ${other}` : ""}`);
  }

  private failFormat(type: Type, format: Format | undefined): never {
    const shown = showType(type);
    const deed = this.word === "save" ? "written to" : "read from";
    const what = `\`${this.name}\`: type \`${shown}\` cannot be ${deed} a ${format ? `\`.${format}\` ` : ""}file`;
    if (type.kind === "param") fail("E2101", this.span, `${what}${boundAdvice(type, format ? traits[format] : "Synx+Json")}`);
    const own = unmarked(type, format ?? "synx");
    if (!own) fail("E2101", this.span, what);
    const marks = formats.filter((one) => one === format || own.markers.has(one) || !format);
    fail("E2101", this.span, `${what}: mark the type as \`${own.kind}${marks.map((mark) => `:${mark}`).join("")} ${own.name}\``);
  }

  // The format of the file, when it is known while the program is built.
  format(type: Type, path: Hir, expr: ast.Expr): Format | undefined {
    const end = endOf(path, expr);
    if (end === undefined) {
      if (!formats.some((format) => this.fits(type, format))) this.failFormat(type, undefined);
      return undefined;
    }
    const format = this.formatOf(end, expr.span);
    if (format === "synx" && isNameless(type)) {
      fail("E2101", this.span, `a \`.synx\` file holds fields with names, and this is \`${showType(type)}\`: take a \`.json\` file, or a struct with such a field`);
    }
    if (!this.fits(type, format)) this.failFormat(type, format);
    return format;
  }
}

// `save path value`; `save picture path` is the method of that name.
export function saved(checker: Exprs, fns: Fn[], args: ast.Arg[], marks: Marks, want: Type | undefined, span: Span): Hir {
  const [path, value, extra] = args.map((arg): CallArg => (typeless.has(arg.value.kind) ? splitMark(arg) : checker.typed(arg)));
  const site = { name: "save", isSafe: marks.isSafe, ...(want && { want }), span };
  const first = path?.hir && derefType(path.hir.type);
  if (path?.hir && first && !isAdt(first, "str") && !path.tag && checker.methodsNamed(first, "save")) {
    const { hir, mark } = path;
    return checker.callMethod({ ...site, receiver: { hir, ...(mark && { mark: mark.name }) }, args: args.slice(1).map(splitMark) }, span);
  }
  if (!path || !value || extra || path.tag || value.tag) fail("E2101", span, '`save` takes the name of a file and a value: `save "best.synx" best`');
  let chosen = fns;
  if (path.hir && value.hir && first && isAdt(first, "str")) {
    const type = derefType(value.hir.type);
    if (type.kind === "error") failQuietly();
    const format = new FileUse(checker, "save", "save", span).format(type, checker.strip(path.hir), path.value);
    if (format) chosen = [checker.program.langFn(`_save_${format}`)];
  }
  return checker.callFns(chosen, { ...site, args: [path, value] });
}

// `Best:load path`; `name` is how the call is written.
export function loaded(checker: Exprs, type: Type, name: string, args: ast.Arg[], isSafe: boolean, span: Span): Hir {
  const [arg, extra] = args;
  if (!arg || extra || arg.tag) fail("E2101", span, `\`${name}\` takes the name of a file: \`${name} "best.synx"\``);
  const path = checker.typed(arg);
  const format = path.hir && new FileUse(checker, "load", name, span).format(type, checker.strip(path.hir), path.value);
  const fns = format ? [checker.program.langFn(`_load_${format}`)] : checker.program.langFns("_load_file");
  return checker.callFns(fns, { name, explicit: [type], isSafe, args: [path], span });
}
