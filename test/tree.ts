import { DiagError } from "../compiler/src/diag.ts";
import type {
  CliBlock,
  CliItem,
  Constraint,
  Expr,
  Item,
  Marker,
  MatchArm,
  OnFail,
  Param,
  Pattern,
  Reading,
  RetType,
  Stmt,
  TypeArg,
  TypeExpr,
} from "../compiler/src/parse/ast.ts";
import type { Line } from "../compiler/src/parse/lines.ts";

// The syntax tree as one line of text, so that a test states a whole shape at once.
const list = <T>(items: T[], show: (item: T) => string, join = " "): string => items.map(show).join(join);

export function type(t: TypeExpr): string {
  if (t.kind === "ref") return `${t.isMut ? "mut" : "ref"} ${type(t.to)}`;
  if (t.kind === "tuple") return `(${list(t.items, type, ", ")})`;
  return list(t.path, (p) => p.name, ".") + typeArgs(t.args);
}

function typeArgs(args: TypeArg[]): string {
  return args.length === 0 ? "" : `<${list(args, (a) => (a.kind === "type" ? type(a.type) : String(a.value)), ", ")}>`;
}

const markers = (all: Marker[]): string => list(all, (m) => `:${m.name}${typeArgs(m.args)}`, "");

function constraint(c: Constraint | undefined): string {
  if (!c) return "";
  if (c.kind === "enum") return `<enum ${list(c.values, (v) => v.name)}>`;
  return `<${c.min ? expr(c.min) : ""}..${c.max ? expr(c.max) : ""}>`;
}

export function expr(e: Expr): string {
  switch (e.kind) {
    case "int":
    case "bool":
      return String(e.value);
    case "float":
      return `f${e.value}`;
    case "measure":
      return `${e.value}_${e.unit}`;
    case "str": {
      const text = list(e.parts, (p) => ("expr" in p ? `{${expr(p.expr)}}` : p.text), "");
      return `${e.isRaw ? "r" : ""}'${text}'`;
    }
    case "none":
    case "unit":
      return e.kind;
    case "name":
      return e.name;
    case "field":
      return `${expr(e.base)}.${e.name.name}`;
    case "index":
      return `${expr(e.base)}.${e.at}`;
    case "at":
      return `(at ${expr(e.base)} ${expr(e.key)})`;
    case "slice":
      return `(slice ${expr(e.base)} ${expr(e.from)} ${expr(e.to)})`;
    case "generic":
      return `${expr(e.base)}${typeArgs(e.args)}`;
    case "marked":
      return `${expr(e.base)}${markers(e.markers)}`;
    case "seq":
      return `(${expr(e.head)} ${list(e.args, (a) => (a.tag ? `${a.tag.name}=` : "") + expr(a.value))})`;
    case "unary":
      return `(${e.op} ${expr(e.arg)})`;
    case "binary":
      return `(${e.op} ${expr(e.left)} ${expr(e.right)})`;
    case "range":
      return `(.. ${expr(e.from)} ${expr(e.to)})`;
    case "list":
      return `[${e.isPairs ? "-> " : ""}${list(e.items, expr)}]`;
    case "tuple":
      return `(tuple ${list(e.items, expr)})`;
    case "lambda": {
      const captures = e.captures.length === 0 ? "" : ` [${list(e.captures, (c) => c.name.name + markers([c.marker]))}]`;
      const params = e.params.map((p) => ` ${param(p)}`).join("");
      const body = Array.isArray(e.body) ? block(e.body) : expr(e.body);
      return `(fn${captures}${params}${ret(e.ret)} => ${body})`;
    }
    case "member":
      return `(fn ${expr(e.body)})`;
    case "shaped":
      return `${expr(e.value)}:${e.shape.text}`;
    case "angle":
      return `<${expr(e.body)}>`;
    case "pipe":
      return `(| ${expr(e.source)} ${list(e.stages, expr)})`;
    case "match":
      return `(${matchText(e)})`;
    case "leave":
      return `(${e.word}${e.value ? ` ${expr(e.value)}` : ""})`;
    case "choice":
      return `(${expr(e.then)} if ${expr(e.cond)} else ${expr(e.other)})`;
    case "await":
      return `(await ${expr(e.task)}${e.timeout ? ` timeout=${expr(e.timeout)}` : ""})`;
    case "task":
      return `(task${markers(e.markers)} ${expr(e.call)})`;
  }
}

function patternText(p: Pattern): string {
  if (p.kind === "either") return list(p.patterns, patternText, ", ");
  return p.kind === "wild" ? "_" : expr(p.expr);
}

function matchText({ subject, arms }: { subject: Expr; arms: MatchArm[] }): string {
  const text = list(arms, (a) => `${patternText(a.pattern)}${a.guard ? ` if ${expr(a.guard)}` : ""} ${block(a.body)}`, " | ");
  return `match ${expr(subject)} [${text}]`;
}

export function param(p: Param): string {
  const value = p.default ? `=${expr(p.default)}` : "";
  return `${p.name.name}(${type(p.type)})${constraint(p.constraint)}${markers(p.markers)}${value}`;
}

export const ret = (r: RetType | undefined): string =>
  r ? ` -> ${type(r.type)}${constraint(r.constraint)}${markers(r.markers)}` : "";

// A reading that turned out to be impossible shows its code and column.
export function reading(r: Reading<Expr>): string {
  if ("ok" in r) return expr(r.ok);
  if (!(r.error instanceof DiagError)) throw r.error;
  return list(r.error.diags, (d) => `!${d.code}@${d.span.col}`);
}

const lines = (all: Line[]): string =>
  list(all, (l) => list(l.tokens, (t) => t.text) + (l.children.length > 0 ? ` { ${lines(l.children)} }` : ""), "; ");

const handler = (h: OnFail | undefined): string => (h ? ` on_fail ${h.error.name} ${block(h.body)}` : "");

const tail = (t: { block: Line[]; onFail?: OnFail }): string =>
  (t.block.length > 0 ? ` entries { ${lines(t.block)} }` : "") + handler(t.onFail);

export const block = (body: Stmt[]): string => `{ ${list(body, stmt, "; ")} }`;

function cliItem(one: CliItem): string {
  const names = [...(one.short ? [one.short] : []), ...one.aliases].map((name) => ` ${name.name}`).join("");
  const value = one.default ? ` ${expr(one.default)}` : "";
  return `${one.kind} ${one.name.name}(${type(one.type)})${constraint(one.constraint)}${value} ${expr(one.note)}${names}`;
}

function cliBlock({ items, exclusive, run }: CliBlock): string {
  const rivals = exclusive.map(({ names }) => `exclusive ${list(names, (name) => name.name)}`);
  return [...items.map(cliItem), ...rivals, ...(run ? [`run ${block(run.body)}`] : [])].join("; ");
}

export function stmt(s: Stmt): string {
  switch (s.kind) {
    case "decl": {
      const head = `${s.name.name}${s.type ? `(${type(s.type)})` : ""}${constraint(s.constraint)}${markers(s.markers)}`;
      return `${s.isTemp ? "temp" : "decl"} ${head}${s.init ? ` ${expr(s.init)}` : ""}${tail(s)}`;
    }
    case "line":
      return `line ${s.head.name} init=${s.init ? reading(s.init) : "-"} call=${reading(s.call)}${tail(s)}`;
    case "expr":
      return `expr ${expr(s.expr)}${tail(s)}`;
    case "assign":
      return `${expr(s.target)} ${s.op} ${expr(s.value)}${handler(s.onFail)}`;
    case "unpack":
      return `unpack ${list(s.names, (n) => n.name)} ${expr(s.value)}${handler(s.onFail)}`;
    case "if": {
      const arms = list(s.arms, (a) => `${a.name ? `:${a.name.name} ` : ""}${expr(a.cond)} ${block(a.body)}`, " elif ");
      return `if ${arms}${s.else ? ` else ${block(s.else)}` : ""}`;
    }
    case "while":
      return `while ${s.name ? `:${s.name.name} ` : ""}${expr(s.cond)} ${block(s.body)}`;
    case "loop":
    case "unsafe":
    case "defer":
      return `${s.kind} ${block(s.body)}`;
    case "for": {
      const bindings = list(s.bindings, (b) => b.name.name + markers(b.marker ? [b.marker] : []), ",");
      return `for ${bindings} in ${expr(s.iter)}${s.step ? ` step ${expr(s.step)}` : ""} ${block(s.body)}`;
    }
    case "match": {
      return matchText(s);
    }
    case "server": {
      const parts = list(s.parts, (p) => `${p.route ? `${p.route.method.name} ${expr(p.route.path)}` : "before"} ${p.name?.name ?? "-"} ${block(p.body)}`, " | ");
      return `server${markers(s.markers)} ${list(s.args, (a) => expr(a.value))} [${parts}]${handler(s.onFail)}`;
    }
    case "frame":
      return `frame ${s.name.name} ${block(s.body)}`;
    case "fixed_step":
      return `fixed_step ${expr(s.rate)} ${s.name.name} ${block(s.body)}`;
    case "undo":
      return `undo ${list(s.places, expr, ", ")} ${block(s.body)}`;
    case "every":
      return `every ${expr(s.time)} ${block(s.body)}`;
    case "cli": {
      const commands = s.commands.map((one) => `; command '${one.name.name}' ${expr(one.note)} { ${cliBlock(one)} }`).join("");
      return `cli '${s.name.name}' ${expr(s.version)}${s.about ? ` about=${expr(s.about)}` : ""} { ${cliBlock(s)}${commands} }`;
    }
    case "profile":
      return `profile "${s.name}" ${block(s.body)}`;
    case "watch":
      return `watch ${expr(s.module)} ${expr(s.path)} as ${s.event.name} ${block(s.body)}${handler(s.onFail)}`;
    case "element": {
      const events = list(s.events, (one) => ` ${one.event.name}${one.act ? `=${expr(one.act)}` : ` ${block(one.body ?? [])}`}`, "");
      const items = s.items ? ` ${list(s.items.bindings, (one) => one.name.name, ",")} in ${expr(s.items.iter)}` : "";
      const words = list(s.values, (value) => ` ${expr(value)}`, "") + list(s.tags, (tag) => ` ${tag.name.name}=${expr(tag.value)}`, "");
      return `<${s.name.name}${items}${words}${events}>${s.body.length > 0 ? ` ${block(s.body)}` : ""}${s.tip ? ` ${block(s.tip)}` : ""}`;
    }
    case "component":
      return `<${expr(s.call)}${s.key ? ` key=${expr(s.key)}` : ""}>`;
    case "draw_ui":
      return `draw_ui ${expr(s.call)}`;
    case "select": {
      const arms = list(s.arms, (a) => `${expr(a.event)}${a.name ? ` as ${a.name.name}` : ""} ${block(a.body)}`, " | ");
      return `select [${arms}]`;
    }
    case "yield":
      return `yield ${list(s.values, expr)}`;
    case "ret":
      return ["ret", ...s.values.map(expr)].join(" ");
    case "fail":
    case "recover":
    case "assert":
      return `${s.kind} ${expr(s.value)}`;
    case "task":
      return `task${markers(s.markers)} ${block(s.body)}`;
    case "on":
      return `on ${expr(s.event)}${s.name ? ` ${s.name.name}` : ""} ${block(s.body)}`;
    case "break":
    case "next":
    case "pass":
      return s.kind;
  }
}

export function item(i: Item): string {
  const generics = (all: { name: { name: string }; bounds: TypeExpr[] }[]): string =>
    all.length === 0
      ? ""
      : `<${list(all, (g) => g.name.name + (g.bounds.length > 0 ? `:${list(g.bounds, type, "+")}` : ""), ", ")}>`;
  const fn = (f: Extract<Item, { kind: "trait" }>["methods"][number]): string =>
    `fn${markers(f.markers)} ${f.name.name}${generics(f.generics)}${f.params.map((p) => ` ${param(p)}`).join("")}${ret(f.ret)}`;
  switch (i.kind) {
    case "fn":
      return `${fn(i)} ${block(i.body)}`;
    case "struct": {
      const fields = list(i.fields, (f) => param(f), "; ");
      return `struct${markers(i.markers)} ${i.name.name}${generics(i.generics)} { ${fields} }`;
    }
    case "alias":
      return `type${markers(i.markers)} ${i.name.name}${generics(i.generics)} ${type(i.type)}`;
    case "enum": {
      const variants = list(i.variants, (v) => [v.name.name, ...v.params.map(param)].join(" "), "; ");
      return `enum${markers(i.markers)} ${i.name.name}${generics(i.generics)} { ${variants} }`;
    }
    case "trait":
      return `trait${markers(i.markers)} ${i.name.name}${generics(i.generics)} { ${list(i.methods, (one) => (one.body ? `${fn(one)} ${block(one.body)}` : fn(one)), "; ")} }`;
    case "impl": {
      const trait = i.trait ? `${type(i.trait)} for ` : "";
      return `impl${generics(i.generics)} ${trait}${type(i.type)} { ${list(i.methods, item, "; ")} }`;
    }
    case "extern":
      return `extern ${i.abi}${i.library === undefined ? "" : ` ${i.library}`} { ${list(i.fns, fn, "; ")} }`;
    case "use":
      return `use ${i.path}${i.alias ? ` as ${i.alias.name}` : ""}`;
    case "test":
      return `test '${i.title}'${i.params.map((p) => ` ${param(p)}`).join("")} ${block(i.body)}`;
  }
}
