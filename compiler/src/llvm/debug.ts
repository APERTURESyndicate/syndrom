import { resolve } from "node:path";
import type { Span } from "../diag.ts";
import type { Adt } from "../sema/defs.ts";
import { partType, type Type, type TypeOf } from "../sema/types.ts";
import type { System } from "../system.ts";
import { hash64 } from "./hot.ts";
import type { Layouts } from "./layout.ts";
import { escapeText } from "./module.ts";
import { Views, type VariantView } from "./natvis.ts";

// So many numbers there are for the nodes; the first of them is `firstNode`, and all have ten digits.
const nodeNumbers = 1_000_000_000n;
const firstNode = 1_000_000_000n;

type Member = { name: string; type: string; size: number; offset: number };

// What a debugger wants to know about a program built with `--debug`: from which line an instruction comes, where the
// variables lie and what their types look like. LLVM makes a .pdb or DWARF of it. self/llvm/debug.synd writes the same.
export class DebugInfo {
  private readonly nodes: string[] = [];
  private readonly taken = new Set<bigint>();
  private readonly files = new Map<string, string>();
  private readonly types = new Map<Type, string>();
  private readonly views = new Views();
  // The enumerations that have a view already, by their names with the way in which they tell their variants.
  private readonly viewed = new Set<string>();
  private readonly entry: string;

  constructor(
    private readonly system: System,
    private readonly layouts: Layouts,
    entry: string,
    // With `--release`: functions and lines for a profiler, and no variables.
    private readonly isNamed: boolean,
  ) {
    this.entry = this.file(entry);
  }

  // The number of a node comes from its name and not from its turn: a function is written the same way whatever else is
  // in the program, see split.ts.
  private number(name: string): string {
    let number = hash64(name) % nodeNumbers;
    if (number < 0n) number += nodeNumbers;
    while (this.taken.has(number)) number = (number + 1n) % nodeNumbers;
    this.taken.add(number);
    return `!${firstNode + number}`;
  }

  // An editor looks for the file by its whole path.
  private file(path: string): string {
    const known = this.files.get(path);
    if (known) return known;
    // What the compiler has made itself stands in no file.
    if (path === "") return this.entry;
    const whole = resolve(path);
    const id = this.number(`file ${whole}`);
    this.nodes.push(`${id} = !DIFile(filename: "${escapeText(whole)}", directory: "")`);
    this.files.set(path, id);
    return id;
  }

  // A function of the program; those of the library have nothing, and a debugger steps over them. Its result is not
  // told: it does not come back by the rules of C, and a debugger would show something else.
  // Visual Studio's debugger stops where a function begins, before the parameters are in their places. In a function of
  // one line it would show nothing but that, so the beginning belongs to no line there.
  fn(symbol: string, title: string, { file, line }: Span, isShort: boolean): string {
    const head = isShort && this.system.family === "windows" ? 0 : line;
    const from = this.file(file);
    const id = this.number(`fn ${symbol}`);
    this.nodes.push(`${id} = distinct !DISubprogram(name: "${escapeText(title)}", scope: ${from}, file: ${from}, line: ${line}, type: !DISubroutineType(types: !{null}), scopeLine: ${head}, spFlags: DISPFlagDefinition, unit: !1)`);
    return id;
  }

  // What stands in the line of the function itself. A debugger has to tell it from the beginning, where the parameters are
  // not in their places yet, and between two places in one line it does so by the scope.
  body(fn: string, { file, line, col }: Span): string {
    return `!DILexicalBlock(scope: ${fn}, file: ${this.file(file)}, line: ${line}, column: ${col})`;
  }

  // Where a variable can be seen, inside a function or the scope of another variable.
  scope(symbol: string, local: number, outer: string, { file, line, col }: Span): string {
    const id = this.number(`scope ${local} ${symbol}`);
    this.nodes.push(`${id} = distinct !DILexicalBlock(scope: ${outer}, file: ${this.file(file)}, line: ${line}, column: ${col})`);
    return id;
  }

  // `at` holds the address of the variable instead of being its place when `isFar`. A parameter has its number, others 0.
  variable(name: string, type: Type, at: string, { file, line }: Span, scope: string, isFar: boolean, param = 0): string {
    const arg = param > 0 ? `, arg: ${param}` : "";
    const node = `!DILocalVariable(name: "${escapeText(name)}"${arg}, scope: ${scope}, file: ${this.file(file)}, line: ${line}, type: ${this.type(type)})`;
    return `#dbg_declare(ptr ${at}, ${node}, !DIExpression(${isFar ? "DW_OP_deref" : ""}), !DILocation(line: ${line}, scope: ${scope}))`;
  }

  private type(type: Type): string {
    const known = this.types.get(type);
    if (known) return known;
    // A type may lead to itself, so it has its number before it is written.
    const id = this.number(`type ${nameOf(type, true)}`);
    this.types.set(type, id);
    this.nodes.push(`${id} = ${this.describe(type)}`);
    return id;
  }

  private describe(type: Type): string {
    const { size } = this.layouts.of(type);
    const name = nameOf(type, false);
    const plain = (encoding: string): string => `!DIBasicType(name: "${name}", size: ${size * 8}, encoding: ${encoding})`;
    switch (type.kind) {
      case "int":
        return plain(type.isSigned ? "DW_ATE_signed" : "DW_ATE_unsigned");
      case "float":
        return plain("DW_ATE_float");
      case "bool":
        return plain("DW_ATE_boolean");
      case "ref":
      case "ptr":
        return address(this.layouts.of(type.to).size > 0 ? this.type(type.to) : "null");
      case "array":
        return `!DICompositeType(tag: DW_TAG_array_type, baseType: ${this.type(type.item)}, size: ${size * 8}, elements: !{!DISubrange(count: ${type.size.kind === "count" ? type.size.value : 0})})`;
      case "tuple":
        return this.struct(type, this.membersOf(type, 0, type.items.map((_, at) => `_${at}`)));
      case "fn":
        return this.struct(type, ["code", "captured", "release"].map((part, at) => ({ name: part, type: address("null"), size: 8, offset: at * 8 })));
      case "dyn":
        return this.struct(type, ["value", "table"].map((part, at) => ({ name: part, type: address("null"), size: 8, offset: at * 8 })));
      case "adt":
        return type.def.kind === "enum" ? this.enumeration(type) : this.struct(type, this.membersOf(type, 0, fieldsOf(type.def, 0)));
      default:
        throw new Error(`debug: ${name} has no size`);
    }
  }

  private membersOf(type: Type, variant: number, names: string[]): Member[] {
    return names.flatMap((name, at) => {
      const part = partType(type, variant, at);
      const { size } = this.layouts.of(part);
      return size > 0 ? [{ name, type: this.type(part), size, offset: this.layouts.offsetOf(type, variant, at) }] : [];
    });
  }

  private struct(type: Type, members: Member[], part = ""): string {
    return composite("DW_TAG_structure_type", `${nameOf(type, false)}${part}`, `${nameOf(type, true)}${part}`, this.layouts.of(type).size, members);
  }

  // One that holds values is a union: of the mark that tells the variants, and of a structure for each variant.
  private enumeration(type: TypeOf<"adt">): string {
    const { def } = type;
    const { size, tag } = this.layouts.of(type);
    const names = def.variants.map((_, at) => variantName(def, at));
    const width = tag.kind === "number" ? Number(tag.ll.slice(1)) / 8 : 8;
    const marks = (part: string): string => {
      const items = names.map((name, at) => `!DIEnumerator(name: "${escapeText(name)}", value: ${at}, isUnsigned: true)`);
      const base = `!DIBasicType(name: "u${width * 8}", size: ${width * 8}, encoding: DW_ATE_unsigned)`;
      return `!DICompositeType(tag: DW_TAG_enumeration_type, name: "${escapeText(nameOf(type, false))}${part}", baseType: ${base}, size: ${width * 8}, elements: !{${items.join(", ")}}, identifier: "${escapeText(nameOf(type, true))}${part}")`;
    };
    if (def.variants.every(({ fields }) => fields.length === 0)) return marks("");
    const variants = names.map((name, at) => ({ name, members: this.membersOf(type, at, fieldsOf(def, at)) }));
    const parts = variants.flatMap(({ name, members }): Member[] => (members.length > 0 ? [{ name, type: this.struct(type, members, `.${name}`), size, offset: 0 }] : []));
    // The mark without room of its own is an address that is null in the empty variant, whose name it has here.
    const empty = tag.kind === "niche" ? (names[tag.empty] ?? "") : "";
    const mark = tag.kind === "niche" ? this.struct(type, [{ name: empty, type: address("null"), size: 8, offset: tag.offset }], ".tag") : marks(".tag");
    this.view(type, variants.map(({ name, members }, at) => ({ name, fields: members.map((one) => one.name), condition: tag.kind === "niche" ? `tag.${empty} ${name === empty ? "==" : "!="} 0` : `(int)tag == ${at}` })), tag.kind);
    return composite("DW_TAG_union_type", nameOf(type, false), nameOf(type, true), size, [{ name: "tag", type: mark, size: tag.kind === "niche" ? size : width, offset: 0 }, ...parts]);
  }

  private view({ def, args }: TypeOf<"adt">, variants: VariantView[], by: string): void {
    const key = `${by} ${def.name}`;
    if (this.viewed.has(key)) return;
    this.viewed.add(key);
    this.views.add(def.name, args.length > 0, variants);
  }

  // For the linker of Windows; nothing for other systems.
  natvis(): string {
    return this.system.family === "windows" ? this.views.text() : "";
  }

  finish(): string {
    const isWindows = this.system.family === "windows";
    return [
      "!llvm.dbg.cu = !{!1}",
      "!llvm.module.flags = !{!2, !3}",
      // Debuggers read values and names by the rules of a language that they know.
      `!1 = distinct !DICompileUnit(language: DW_LANG_C_plus_plus_14, file: ${this.entry}, producer: "synd", isOptimized: ${this.isNamed}, runtimeVersion: 0, emissionKind: ${this.isNamed ? "LineTablesOnly" : "FullDebug"}, nameTableKind: None)`,
      isWindows ? '!2 = !{i32 2, !"CodeView", i32 1}' : '!2 = !{i32 7, !"Dwarf Version", i32 4}',
      '!3 = !{i32 2, !"Debug Info Version", i32 3}',
      ...this.nodes,
    ].join("\n");
  }
}

const address = (to: string): string => `!DIDerivedType(tag: DW_TAG_pointer_type, baseType: ${to}, size: 64)`;

function composite(tag: string, name: string, identifier: string, size: number, members: Member[]): string {
  const elements = members.map(({ name, type, size, offset }) => `!DIDerivedType(tag: DW_TAG_member, name: "${escapeText(name)}", baseType: ${type}, size: ${size * 8}, offset: ${offset * 8})`);
  return `!DICompositeType(tag: ${tag}, name: "${escapeText(name)}", size: ${size * 8}, elements: !{${elements.join(", ")}}, identifier: "${escapeText(identifier)}")`;
}

const fieldsOf = (def: Adt, variant: number): string[] => def.variants[variant]?.fields.map(({ name }) => name) ?? [];

// `some` and `ok`, as they are written in the language.
function variantName({ module, lang, variants }: Adt, at: number): string {
  const name = variants[at]?.name ?? "";
  return module.isStd && (lang === "option" || lang === "result") ? name.toLowerCase() : name;
}

// The name of a type by the rules of C++, or a debugger would not read it: `ref<int>` and a space between two `>`. With
// `isWhole` types of different modules have different names.
function nameOf(type: Type, isWhole: boolean): string {
  const list = (types: Type[]): string => types.map((one) => nameOf(one, isWhole)).join(", ");
  const withArgs = (name: string, args: string): string => (args === "" ? name : `${name}<${args}${args.endsWith(">") ? " " : ""}>`);
  switch (type.kind) {
    case "int":
      return type.key === "i64" ? "int" : type.key;
    case "float":
      return type.key === "f64" ? "float" : type.key;
    case "tuple":
      return withArgs("tuple", list(type.items));
    case "array":
      return `array<${list([type.item, type.size])}>`;
    case "count":
      return String(type.value);
    case "ref":
      return withArgs(type.isMut ? "mut" : "ref", list([type.to]));
    case "ptr":
      return withArgs("ptr", list([type.to]));
    case "adt":
      return withArgs(isWhole ? `${type.def.module.path}.${type.def.name}` : type.def.name, list(type.args));
    case "fn":
      return withArgs("func", list([...type.params, type.ret]));
    case "dyn":
      return withArgs("dyn", withArgs(isWhole ? `${type.trait.module.path}.${type.trait.name}` : type.trait.name, list(type.args)));
    default:
      return type.kind;
  }
}
