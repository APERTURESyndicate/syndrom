import type { Span } from "../diag.ts";
import { gameBefore, type Adt, type Def, type FieldDef, type Fn, type ParamDef, type Variant } from "./defs.ts";
import { outside, quote, type Derived } from "./derive.ts";
import { showLimit, showType, substitute, substOf, unitType, type Type } from "./types.ts";

// How a value becomes bytes: the code of `_Pack` for the types of a program, which std/core/_pack.synd has for its own, and
// what stands between the rules of a game and the game. docs/rules.md describes the layout.

// Written in front of everything that is kept or sent: _PACK_LAYOUT of std/core/_pack.synd.
export const layoutNumber = 1;

// The part of a type that no bytes can hold, or nothing.
export function unpackable(type: Type, isRules: boolean, seen = new Set<Type>()): Type | undefined {
  if (seen.has(type)) return undefined;
  seen.add(type);
  const among = (parts: Type[]): Type | undefined => {
    for (const part of parts) {
      const found = unpackable(part, isRules, seen);
      if (found) return found;
    }
    return undefined;
  };
  switch (type.kind) {
    case "int":
    case "bool":
    case "param":
    case "count":
    // Reported already.
    case "error":
      return undefined;
    case "float":
      return isRules ? type : undefined;
    case "array":
      return among([type.item]);
    case "adt": {
      const { def, args } = type;
      if (def.module.isStd) return packed.has(def.lang ?? "") ? among(args) : type;
      if (def.variants.length > mostVariants) return type;
      const subst = substOf(def.params, args);
      return among(def.variants.flatMap(({ fields }) => fields.map((field) => substitute(field.type, subst))));
    }
    default:
      return type;
  }
}

const canGo = "Numbers, bool, str, Fx, decimal, option, list, map, set, and structs and enums of them can";

// For `to_bytes` and `from_bytes`.
export function whyNoBytes(type: Type): string | undefined {
  const part = unpackable(type, false);
  return part && `\`${showType(type)}\` cannot become bytes${part === type ? "" : `: it has \`${showType(part)}\` in it`}. ${canGo}`;
}

// For what goes between rules and their game; `what` is a parameter or the result.
export function whyNotPassed(type: Type, what: string): string | undefined {
  const part = unpackable(type, true);
  return part && `${what} of type \`${showType(type)}\` cannot go between rules and a game${part === type ? "" : `: it has \`${showType(part)}\` in it`}. ${canGo}`;
}

const packed = new Set(["str", "fx", "decimal", "option", "list", "map", "set", "buf", "box"]);
// The number of a variant takes one byte.
const mostVariants = 256;

// Shapes: the same numbers come out of `_shape` in std/core/_pack.synd and of hosts/rust.
const word = (1n << 64n) - 1n;

export function nameShape(name: string): bigint {
  let made = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(name)) made = ((made ^ BigInt(byte)) * 0x100000001b3n) & word;
  return made;
}

export const withShape = (shape: bigint, part: bigint): bigint => (((((shape << 5n) | (shape >> 59n)) & word) ^ part) * 0x9e3779b97f4a7c15n) & word;

const hex = (value: bigint): string => `0x${value.toString(16).toUpperCase()}`;

// Whether a value of the type can have a value of `adt` in it. Such a field is known by the name of its type alone: there
// would be no end to it otherwise.
export function leadsTo(adt: Adt, type: Type, seen = new Set<Type>()): boolean {
  if (seen.has(type)) return false;
  seen.add(type);
  if (type.kind === "array") return leadsTo(adt, type.item, seen);
  if (type.kind !== "adt") return false;
  if (type.def === adt) return true;
  const subst = substOf(type.def.params, type.args);
  const inner = type.def.module.isStd ? [] : type.def.variants.flatMap(({ fields }) => fields.map((field) => substitute(field.type, subst)));
  return [...type.args, ...inner].some((part) => leadsTo(adt, part, seen));
}

const titleOf = (adt: Adt): string => `${adt.kind} ${adt.name}`;

export function shapeOf(type: Type): bigint {
  const outer = (name: string, ...parts: Type[]): bigint => parts.reduce((shape, part) => withShape(shape, shapeOf(part)), nameShape(name));
  if (type.kind === "array") return withShape(outer("array", type.item), type.size.kind === "count" ? type.size.value : 0n);
  if (type.kind !== "adt") return nameShape(showType(type));
  const { def, args } = type;
  const [first = unitType] = args;
  if (def.lang === "box") return shapeOf(first);
  if (def.lang === "buf") return outer("list", first);
  if (def.module.isStd) return outer(def.lang === "fx" ? "Fx" : (def.lang ?? def.name), ...args);
  const subst = substOf(def.params, args);
  let shape = nameShape(titleOf(def));
  for (const variant of def.variants) {
    if (def.kind === "enum") shape = withShape(shape, nameShape(variant.name));
    for (const field of variant.fields) {
      const own = leadsTo(def, field.type) ? nameShape(showType(field.type)) : shapeOf(substitute(field.type, subst));
      shape = withShape(withShape(shape, nameShape(field.name)), own);
    }
  }
  return shape;
}

// As a person writes it: `fn growth country(int) rate(Fx) -> Fx`. hosts/rust says it in the same words.
export function headOf({ name, params, ok, isSafe }: Fn): string {
  const shown = params.map((param) => ` ${param.name}(${showType(param.type)})${param.limit ? showLimit(param.limit) : ""}`);
  return `fn${isSafe ? ":safe" : ""} ${name}${shown.join("")}${ok.kind === "unit" ? "" : ` -> ${showType(ok)}`}`;
}

// Whether one function may take the place of the other. The names of parameters mean nothing to whoever calls.
export function isAlike(a: Fn, b: Fn): boolean {
  const shapes = ({ params, ok }: Fn): string => [...params.map(({ type }) => type), ok].map(shapeOf).join(" ");
  return a.isSafe === b.isSafe && shapes(a) === shapes(b);
}

// A value of these goes as it is; `size` is its bytes among others.
type Flat = { size: number; put: (to: string, value: string) => string; get: (from: string) => string };

const exact = (size: number, type: string): Flat => ({ size, put: (to, value) => `_packed<${type}> ${to} ${value}`, get: (from) => `_unpacked<${type}> ${from}` });

function flatOf(type: Type): Flat | undefined {
  if (type.kind === "int") return exact(type.bits / 8, showType(type));
  if (type.kind === "float") return exact(type.bits / 8, type.bits === 32 ? "f32" : "float");
  if (type.kind === "bool") return { size: 1, put: (to, value) => `_packed_bool ${to} ${value}`, get: (from) => `_unpacked_bool:pass ${from}` };
  if (type.kind !== "adt" || !type.def.module.isStd) return undefined;
  if (type.def.lang === "fx") return { size: 8, put: (to, value) => `_packed<int> ${to} ${value}.to_bits`, get: (from) => `Fx.from_bits (_unpacked<int> ${from})` };
  if (type.def.lang === "decimal") return { size: 9, put: (to, value) => `_packed_decimal ${to} ${value}`, get: (from) => `_unpacked_decimal:pass ${from}` };
  return undefined;
}

class Lines {
  private readonly lines: string[] = [];
  private depth = 0;

  add(text: string): void {
    this.lines.push("\t".repeat(this.depth) + text);
  }

  block(head: string, body: () => void): void {
    this.add(head);
    this.depth++;
    body();
    this.depth--;
  }

  get count(): number {
    return this.lines.length;
  }

  toString(): string {
    return this.lines.join("\n");
  }
}

// `impl _Pack` for the types of a module.
export function packTypes(adts: Adt[]): Derived {
  const scope = new Map<string, Def>();
  const out = new Lines();
  adts.forEach((adt, at) => {
    scope.set(`_It${at}`, { kind: "adt", adt, span: adt.span, isPub: false });
    new Packer(adt, at, scope, out).write();
  });
  return { text: `${out}\n`, scope };
}

// Fields that go one after another with a known size are looked at once: whether all of them are there.
type Run = { field: FieldDef; at: number; flat?: Flat }[];

function runsOf(fields: FieldDef[]): Run[] {
  const runs: Run[] = [];
  fields.forEach((field, at) => {
    const flat = flatOf(field.type);
    const last = runs.at(-1);
    if (flat && last?.[0]?.flat) last.push({ field, at, flat });
    else runs.push([{ field, at, ...(flat && { flat }) }]);
  });
  return runs;
}

const sizeOf = (run: Run): number => run.reduce((size, { flat }) => size + (flat?.size ?? 0), 0);
const placeOf = (name: string, at: number): string => (at === 0 ? name : `(_at ${name} ${at})`);

class Packer {
  private readonly it: string;

  constructor(
    private readonly adt: Adt,
    private readonly key: number,
    private readonly scope: Map<string, Def>,
    private readonly out: Lines,
  ) {
    const args = adt.params.length > 0 ? `<${adt.params.map((param) => param.name).join(", ")}>` : "";
    this.it = `_It${key}${args}`;
  }

  write(): void {
    const { adt, it, out } = this;
    const { params } = adt;
    const bounds = params.length > 0 ? `<${params.map(({ name, role }) => (role === "size" ? name : `${name}:_Pack`)).join(", ")}>` : "";
    out.block(`impl${bounds} _Pack for ${it}`, () => {
      out.block("fn _pack self:ref out(_Out):mut", () => this.pack());
      out.block(`fn:safe _unpack from(_Bytes):mut -> ${it}`, () => this.unpack());
      out.block("fn _shape -> u64", () => this.shape());
    });
  }

  private typeOf(variant: number, index: number, field: FieldDef): string {
    const { adt, key } = this;
    const name = `_T${key}_${variant}_${index}`;
    this.scope.set(name, { kind: "alias", type: field.type, params: adt.params, span: field.span, isPub: false });
    return `${name}${adt.params.length > 0 ? `<${adt.params.map((param) => param.name).join(", ")}>` : ""}`;
  }

  // `head`: the bytes before the fields, for the number of a variant.
  private pack(): void {
    const { adt, out } = this;
    if (adt.kind === "struct") {
      const [variant] = adt.variants;
      if (variant) this.packFields(variant, variant.fields.map((field) => `self.${field.name}`));
      return;
    }
    out.block("match self", () =>
      adt.variants.forEach((variant, at) => {
        const names = variant.fields.map((_, index) => `part${index}`);
        out.block([`_It${this.key}.${variant.name}`, ...names].join(" "), () => this.packFields(variant, names, at));
      }),
    );
  }

  private packFields({ fields }: Variant, places: string[], number?: number): void {
    const { out } = this;
    const runs = runsOf(fields);
    const isHeaded = number !== undefined;
    // The number of the variant goes together with the first numbers after it.
    if (isHeaded && !runs[0]?.[0]?.flat) runs.unshift([]);
    runs.forEach((run, index) => {
      const head = isHeaded && index === 0 ? 1 : 0;
      const [one] = run;
      if (one && !one.flat) return out.add(`${places[one.at]}._pack out:mut`);
      out.add(`to${index} _pack_room out:mut ${sizeOf(run) + head}`);
      if (head > 0) out.add(`_store to${index} (_cast<u8, int> ${number})`);
      let at = head;
      for (const { at: place, flat } of run) {
        if (flat) out.add(flat.put(placeOf(`to${index}`, at), places[place] ?? ""));
        at += flat?.size ?? 0;
      }
    });
  }

  private unpack(): void {
    const { adt, out, it } = this;
    if (adt.kind === "struct") {
      const [variant] = adt.variants;
      if (variant) this.unpackFields(variant, 0, it);
      return;
    }
    out.add("number _cast<int, u8> (_load (from._take:pass 1))");
    out.block("match number", () => {
      adt.variants.forEach((variant, at) => out.block(String(at), () => this.unpackFields(variant, at, `${it}.${variant.name}`)));
      out.add(`_ -> fail _pack_variant ${quote(adt.name)} number`);
    });
  }

  private unpackFields({ fields }: Variant, variant: number, make: string): void {
    const { out } = this;
    runsOf(fields).forEach((run, index) => {
      if (run[0]?.flat) out.add(`at${index} from._take:pass ${sizeOf(run)}`);
      let at = 0;
      for (const { field, at: place, flat } of run) {
        const type = this.typeOf(variant, place, field);
        out.add(`found${place}(${type}) ${flat ? flat.get(placeOf(`at${index}`, at)) : `_unpack_part<${type}>:pass from:mut`}`);
        at += flat?.size ?? 0;
        const { limit } = field;
        const test = limit && outside(limit, field.type, `found${place}`);
        if (limit && test) out.block(`if ${test}`, () => out.add(`fail _pack_limit ${quote(field.name)} ${quote(showLimit(limit))}`));
      }
    });
    out.add(["ret", make, ...fields.map((_, at) => `found${at}`)].join(" "));
  }

  private shape(): void {
    const { adt, out } = this;
    out.add(`made(u64) ${hex(nameShape(titleOf(adt)))}`);
    adt.variants.forEach((variant, number) => {
      if (adt.kind === "enum") out.add(`made = _shape_with made ${hex(nameShape(variant.name))}`);
      variant.fields.forEach((field, index) => {
        const own = leadsTo(adt, field.type) ? hex(nameShape(showType(field.type))) : `_shape_part<${this.typeOf(number, index, field)}>`;
        out.add(`made = _shape_with (_shape_with made ${hex(nameShape(field.name))}) ${own}`);
      });
    });
    out.add("ret made");
  }
}

// How a parameter or a result crosses the border: as a number of WebAssembly, or as an address and a count of bytes.
type Way = { raw: string; give: (value: string) => string; take: (value: string) => string };

function wayOf(type: Type): Way | undefined {
  if (type.kind === "int") {
    const own = showType(type);
    if (type.bits >= 32) return { raw: own, give: (value) => value, take: (value) => value };
    return { raw: "i32", give: (value) => `(_cast<i32, ${own}> ${value})`, take: (value) => `(_cast<${own}, i32> ${value})` };
  }
  if (type.kind === "bool") return { raw: "i32", give: (value) => `(_game_flag ${value})`, take: (value) => `(${value} != 0)` };
  if (type.kind === "adt" && type.def.lang === "fx") return { raw: "int", give: (value) => `${value}.to_bits`, take: (value) => `(Fx.from_bits ${value})` };
  return undefined;
}

export const isPlain = (type: Type): boolean => wayOf(type) !== undefined;

export type GameFn = { fn: Fn; game: string; id: number };

const given = (param: ParamDef, name: string): string => (param.isMarked ? `${name}:${param.passing}` : name);

// The bodies of the functions that a game gives, `_H0` and on, and of those that it calls, `_X0` and on. `isInside`: the
// module runs in the game; otherwise a test has put other functions in their places.
export function packCalls(taken: GameFn[], exported: Fn[], log: Fn | undefined, isInside: boolean): Derived & { places: Span[] } {
  const scope = new Map<string, Def>();
  const out = new Lines();
  const places: Span[] = [];
  // Of the lines that have been written since the last one that had a place.
  const placed = (span: Span): void => {
    while (places.length < out.count) places.push(span);
  };
  const alias = (name: string, type: Type, { span }: { span: Fn["span"] }): string => {
    scope.set(name, { kind: "alias", type, params: [], span, isPub: false });
    return name;
  };
  const safe = (fn: Fn): string => (fn.isSafe ? ":safe" : "");
  taken.forEach(({ fn, game, id }, at) => {
    const types = fn.params.map((param, index) => alias(`_P${at}_${index}`, param.type, param));
    const ret = alias(`_R${at}`, fn.ok, fn);
    const head = fn.params.map((param, index) => `${param.name}(${types[index]})${param.passing === "ref" ? ":ref" : ""}`);
    const isVoid = fn.ok.kind === "unit" && !fn.isSafe;
    const text = quote(game === gameBefore ? `${game}.${fn.name}` : fn.name);
    if (isInside) {
      const back = fn.isSafe ? undefined : wayOf(fn.ok);
      const raw = fn.params.map(({ type }, index) => {
        const way = wayOf(type);
        return way ? `p${index}(${way.raw})` : `p${index}(ptr<u8>) n${index}(u32)`;
      });
      out.block(`extern "c" ${quote(game)}`, () => out.add([`fn ${fn.name}`, ...raw, ...(isVoid ? [] : [`-> ${back?.raw ?? "u64"}`])].join(" ")));
      out.block([`fn${safe(fn)} _H${at}`, ...head, ...(fn.ok.kind === "unit" ? [] : [`-> ${ret}`])].join(" "), () => {
        const args = fn.params.map(({ name, type }, index) => {
          const way = wayOf(type);
          if (way) return way.give(name);
          out.add(`_b${index} _pack_whole<${types[index]}> ${name}`);
          return `_b${index}.items.data (_cast<u32, int> _b${index}.items.len)`;
        });
        const call = [fn.name, ...args].join(" ");
        if (isVoid) out.add(call);
        else if (fn.isSafe) out.add(`ret _game_in_safe<${ret}>:pass (${call}) ${text}`);
        else out.add(`ret ${back ? back.take(`(${call})`) : `_game_back<${ret}> (${call}) ${text}`}`);
      });
    } else {
      const stand = `func<${[...fn.params.map((param, index) => alias(`_Q${at}_${index}`, param.passed, param)), alias(`_S${at}`, fn.ret, fn)].join(", ")}>`;
      out.block([`fn${safe(fn)} _H${at}`, ...head, ...(fn.ok.kind === "unit" ? [] : [`-> ${ret}`])].join(" "), () => {
        out.add(`_standing _ref (_fake_of<${stand}> ${id} ${text})`);
        const call = `(${["_standing", ...fn.params.map(({ name }) => name)].join(" ")})`;
        out.add(fn.ok.kind === "unit" && !fn.isSafe ? call : `ret ${call}${fn.isSafe ? ":pass" : ""}`);
      });
    }
    placed(fn.span);
  });
  exported.forEach((fn, at) => {
    scope.set(`_F${at}`, { kind: "fn", fns: [fn], span: fn.span, isPub: false });
    const types = fn.params.map((param, index) => alias(`_A${at}_${index}`, param.type, param));
    const raw = fn.params.map(({ type }, index) => {
      const way = wayOf(type);
      return way ? `p${index}(${way.raw})` : `p${index}(ptr<u8>) n${index}(u32)`;
    });
    const isVoid = fn.ok.kind === "unit" && !fn.isSafe;
    const back = fn.isSafe ? undefined : wayOf(fn.ok);
    out.block([`fn _X${at}`, ...raw, ...(isVoid ? [] : [`-> ${back?.raw ?? "u64"}`])].join(" "), () => {
      const args = fn.params.map((param, index) => {
        const way = wayOf(param.type);
        const text = quote(`${fn.name}: a wrong \`${param.name}\``);
        out.add(`v${index} ${way ? way.take(`p${index}`) : `_game_in<${types[index]}> p${index} n${index} ${text}`}`);
        return given(param, `v${index}`);
      });
      const call = [`_F${at}${safe(fn)}`, ...args].join(" ");
      if (isVoid) out.add(call);
      else if (fn.isSafe) out.add(`ret _game_out_safe (${call})`);
      else out.add(`ret ${back ? back.give(`(${call})`) : `_game_out (${call})`}`);
    });
    placed(fn.span);
  });
  if (log && isInside) {
    const at = taken.findIndex(({ fn }) => fn === log);
    out.block("fn _log_out data(ptr<u8>) size(int)", () => out.add(`_H${at} (_game_line data size)`));
  }
  return { text: `${out}\n`, scope, places };
}
