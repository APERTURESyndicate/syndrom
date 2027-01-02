import type { Adt, Def, FieldDef, Variant } from "./defs.ts";
import { simplestOf } from "./tried.ts";
import { hasPart, isAdt, isExact, isFx, showBorder, showLimit, showType, type Border, type Limit, type Type } from "./types.ts";

// The code of `:json` and `:synx`, what `print` shows of a type without a `Display`, and how a test makes values of a type: text of Syndrom, which goes the usual way from there on. The names
// `_It0` (the type), `_T0_1_2` (the type of a field) and `_D0_1_2` (its default) are put into the scope of the text.
export type Derived = { text: string; scope: Map<string, Def> };

export const quote = (text: string): string =>
  `"${text.replace(/[\\"]/g, "\\$&").replace(/[{}]/g, "$&$&").replace(/\n/g, "\\n")}"`;

type Asked = {
  hasZero: (field: FieldDef) => boolean;
  hasDisplay: (adt: Adt) => boolean;
  isRow: (adt: Adt) => boolean;
  // Whether some test of the program makes its own values.
  isTried: boolean;
  // Whether the program has a function of this name for the type itself.
  hasOwn: (adt: Adt, name: string) => boolean;
  // How a value inside of another one is shown: a function has nothing to show.
  wayOf: (type: Type) => "_show" | "fmt" | undefined;
};

export function derive(adts: Adt[], { hasZero, hasDisplay, isRow, isTried, hasOwn, wayOf }: Asked): Derived {
  const scope = new Map<string, Def>();
  const parts = adts.map((adt, at) => {
    const own = enumFns.filter((name) => hasOwn(adt, name));
    return new Writer(adt, String(at), scope, hasZero, wayOf).write(hasDisplay(adt), isRow(adt), isTried, own);
  });
  for (const [at, adt] of adts.entries()) scope.set(`_It${at}`, { kind: "adt", adt, span: adt.span, isPub: false });
  return { text: parts.join("\n"), scope };
}

// What an enumeration of plain names can do without a line of code.
const enumFns = ["values", "name", "from_str"];

class Writer {
  private readonly lines: string[] = [];
  private depth = 0;
  private readonly it: string;
  private readonly args: string;

  constructor(
    private readonly adt: Adt,
    private readonly key: string,
    private readonly scope: Map<string, Def>,
    private readonly hasZero: (field: FieldDef) => boolean,
    private readonly wayOf: Asked["wayOf"],
  ) {
    this.it = `_It${key}`;
    this.args = adt.params.length > 0 ? `<${adt.params.map((param) => param.name).join(", ")}>` : "";
  }

  write(hasDisplay: boolean, isRow: boolean, isTried: boolean, own: string[]): string {
    const { markers } = this.adt;
    if (isRow || markers.has("json") || markers.has("synx")) this.data();
    for (const [marker, trait] of [["json", "_Json"], ["synx", "_Synx"]] as const) {
      if (markers.has(marker)) this.impl(trait, () => this.line("pass"));
    }
    // Its own Display is what the author wants to see.
    this.show(hasDisplay);
    if (isTried) this.tried();
    this.names(own);
    return this.lines.join("\n");
  }

  private line(text: string): void {
    this.lines.push(text === "" ? "" : "\t".repeat(this.depth) + text);
  }

  private block(head: string, body: () => void): void {
    this.line(head);
    this.depth++;
    body();
    this.depth--;
  }

  private bounded(trait: string): string {
    const { params } = this.adt;
    const bound = trait === "Display" ? "_Show" : trait;
    // The `N` of `array<T, N>` is a number and not a type.
    return params.length > 0 ? `<${params.map(({ name, role }) => (role === "type" ? `${name}:${bound}` : name)).join(", ")}>` : "";
  }

  private impl(trait: string, body: () => void): void {
    this.block(`impl${this.bounded(trait)} ${trait} for ${this.it}${this.args}`, body);
    this.line("");
  }

  // `Color.values`, `color.name` and `Color.from_str "Red"`.
  private names(own: string[]): void {
    const { adt, it } = this;
    const { variants } = adt;
    if (adt.kind !== "enum" || adt.params.length > 0 || variants.some(({ fields }) => fields.length > 0)) return;
    const [hasValues, hasName, hasFrom] = enumFns.map((name) => own.includes(name));
    if (hasValues && hasName && hasFrom) return;
    this.block(`impl ${it}`, () => {
      if (!hasValues) this.block(`fn:pub values -> list<${it}>`, () => this.line(`ret [${variants.map(({ name }) => `${it}.${name}`).join(", ")}]`));
      if (!hasName) this.block("fn:pub name self -> str", () => this.each((variant) => this.line(`ret ${quote(variant.name)}`)));
      if (hasFrom) return;
      this.block(`fn:pub:safe from_str text(str) -> ${it}`, () => {
        for (const { name } of variants) this.block(`if text == ${quote(name)} or text == ${quote(`${adt.name}.${name}`)}`, () => this.line(`ret ${it}.${name}`));
        this.line(`fail _wrong_name text ${quote(adt.name)} ${quote(variants.map(({ name }) => name).join(", "))}`);
      });
    });
    this.line("");
  }

  // Structures.

  private data(): void {
    const { adt, it, args } = this;
    const isEnum = adt.kind === "enum";
    adt.variants.forEach((variant, at) => {
      if (!isEnum || variant.fields.length > 0) this.maker(variant, at);
    });
    this.impl("_Data", () => {
      this.block(`fn:safe _from_data value(SynxValue):take -> ${it}${args}`, () => {
        if (isEnum) this.pickVariant();
        else this.line(`ret _make${this.key}_0${args}:pass value`);
      });
      this.line("");
      this.block("fn:safe _to_data self:ref -> SynxValue", () => this.toData());
      this.line("");
      this.block("fn:safe _to_json self:ref out(str):mut", () => this.toJson());
    });
  }

  private typeOf(variant: number, index: number): string {
    return `_T${this.key}_${variant}_${index}${this.args}`;
  }

  private nameType(field: FieldDef, at: number, index: number): void {
    this.scope.set(`_T${this.key}_${at}_${index}`, { kind: "alias", type: field.type, params: this.adt.params, span: field.span, isPub: false });
  }

  // Reads the fields of the structure or of one variant.
  private maker(variant: Variant, at: number): void {
    const { adt, it, args } = this;
    const title = adt.kind === "enum" ? `${adt.name}.${variant.name}` : adt.name;
    this.block(`fn:safe _make${this.key}_${at}${this.bounded("_Data")} value(SynxValue):take -> ${it}${args}`, () => {
      this.line("left _open_record:pass value");
      const values = variant.fields.map((field, index) => {
        this.nameType(field, at, index);
        this.line(`got${index}(option<${this.typeOf(at, index)}>) none`);
        return this.valueOf(field, at, index);
      });
      this.block("loop", () =>
        this.block("match left._raw_next", () => {
          this.line("none -> break");
          this.entry(() => this.sort(variant, at, title));
        }),
      );
      const make = adt.kind === "enum" ? `${it}${args}.${variant.name}` : `${it}${args}`;
      this.line(["ret", make, ...values].join(" "));
    });
    this.line("");
  }

  // One field of a record, taken apart: `key`, `part` (its value) and `place`.
  private entry(body: () => void): void {
    this.block("some one", () => this.block("match one:own", () => this.block("field key part place _", body)));
  }

  private sort(variant: Variant, at: number, title: string): void {
    const other = this.adt.markers.has("allow_extra") ? "pass" : `fail _wrong_key key place ${quote(title)}`;
    if (variant.fields.length === 0) return this.line(other);
    variant.fields.forEach((field, index) => {
      this.block(`${index === 0 ? "if" : "elif"} key == ${quote(field.name)}`, () => {
        const type = this.typeOf(at, index);
        this.line(`found(${type}) ${field.isSecret ? `_in_secret<${type}>:pass key place part ${quote(showType(field.type))}` : `_in_field<${type}>:pass key place part`}`);
        const test = field.limit && outside(field.limit, field.type);
        if (field.limit && test) {
          this.block(`if ${test}`, () => this.line(`fail ${field.limit?.isLength ? "_wrong_length" : "_wrong_limit"} key place ${quote(showLimit(field.limit as Limit))}`));
        }
        this.line(`got${index} = some found`);
      });
    });
    this.block("else", () => this.line(other));
  }

  // What the constructor gets for a field, also when the text has none.
  private valueOf(field: FieldDef, at: number, index: number): string {
    if (field.isRequired) return `(_got:pass got${index} ${quote(field.name)})`;
    if (field.default) {
      this.scope.set(`_D${this.key}_${at}_${index}`, { kind: "default", field, module: this.adt.module, span: field.span, isPub: false });
      return `(got${index} or _D${this.key}_${at}_${index})`;
    }
    if ((this.adt.kind === "enum" && !isAdt(field.type, "option")) || !this.hasZero(field)) return `(_got:pass got${index} ${quote(field.name)})`;
    this.line(`zero${index}(${this.typeOf(at, index)})`);
    return `(got${index} or zero${index})`;
  }

  // Enumerations: the name alone, or a record with one field, which is named after the variant.
  private pickVariant(): void {
    const { variants, name } = this.adt;
    const { it, args } = this;
    const title = quote(name);
    this.line("kind _kind_of value");
    this.block("match value:own", () => {
      this.block("SynxValue.Text name", () => {
        variants.forEach((variant) => {
          this.block(`if name == ${quote(variant.name)}`, () => {
            if (variant.fields.length === 0) return this.line(`ret ${it}${args}.${variant.name}`);
            this.line(`fail _needs_fields ${quote(variant.name)} ${quote(variant.fields.map((field) => field.name).join(", "))}`);
          });
        });
        this.line(`fail _wrong_variant name ${title}`);
      });
      this.block("SynxValue.Record all", () => {
        this.block("if all.len != 1", () => this.line(`fail _wrong "expected one ${name} variant, but there are {all.len} fields"`));
        this.line("left all:own _drain");
        this.block("match left._raw_next", () => {
          this.line(`none -> fail _wrong_variant "" ${title}`);
          this.entry(() => {
            variants.forEach((variant, at) => {
              this.block(`if key == ${quote(variant.name)}`, () => {
                if (variant.fields.length === 0) return this.line("fail _has_no_fields key");
                this.block(`match _make${this.key}_${at}${args}:safe part`, () => {
                  this.line("ok made -> ret made");
                  this.line("err wrong -> fail _under key place wrong");
                });
              });
            });
            this.line(`fail _wrong_variant key ${title}`);
          });
        });
      });
      this.line(`_ -> fail _wrong_kind "a ${name} variant" kind`);
    });
  }

  // `test "…" hero(Hero)`. The number zero is the variant that a tree can end with.
  private tried(): void {
    const { adt, it, args } = this;
    const first = simplestOf(adt);
    if (first === undefined) return;
    const order = [first, ...adt.variants.keys().filter((at) => at !== first)];
    const make = (at: number): void => {
      const variant = adt.variants[at] as Variant;
      const values = variant.fields.map((field, index) => {
        this.nameType(field, at, index);
        return this.triedField(field, this.typeOf(at, index));
      });
      const name = adt.kind === "enum" ? `${it}${args}.${variant.name}` : `${it}${args}`;
      this.line(["made", name, ...values].join(" "));
      this.line("_try_close");
      this.line("ret made");
    };
    this.impl("_Tried", () =>
      this.block(`fn _tried -> ${it}${args}`, () => {
        this.line("_try_open false");
        if (adt.kind === "struct") return make(0);
        this.line(`pick _try_pick ${order.length}`);
        order.forEach((at, place) => (place === order.length - 1 ? make(at) : this.block(`if pick == ${place}`, () => make(at))));
      }),
    );
  }

  private triedField({ type, limit }: FieldDef, name: string): string {
    if (!limit) return `(_try_one<${name}>)`;
    if (limit.values) return `(_try_word_of ${quote(limit.values.join(" "))})`;
    if (limit.isLength) return `(_try_in<${name}> ${limit.min ?? 0} ${limit.max ?? "(-1)"})`;
    if (isExact(type)) {
      const kind = isFx(type) ? "fx" : "decimal";
      const [low, high] = [limit.min, limit.max].map((end, at) => (end === undefined ? `_try_${kind}_${at === 0 ? "low" : "high"}` : numberIn(end, false)));
      return `(_try_within_${kind} ${low} ${high})`;
    }
    const isFloat = type.kind === "float";
    const ends = [limit.min, limit.max].map((end, at) => (end === undefined ? `(_try_${isFloat ? "real" : "int"}_${at === 0 ? "low" : "high"}<${name}>)` : numberIn(end, isFloat)));
    return `(${isFloat ? "_try_between" : "_try_within"}<${name}> ${ends.join(" ")})`;
  }

  // Every variant with the way to its fields: names of the arm for an enumeration, fields of `self` for a structure.
  private each(body: (variant: Variant, at: number, places: string[]) => void): void {
    const { adt, it } = this;
    if (adt.kind === "struct") {
      const [variant] = adt.variants;
      if (variant) body(variant, 0, variant.fields.map((field) => `self.${field.name}`));
      return;
    }
    this.block("match self", () =>
      adt.variants.forEach((variant, at) => {
        const names = variant.fields.map((_, index) => `part${index}`);
        this.block([`${it}.${variant.name}`, ...names].join(" "), () => body(variant, at, names));
      }),
    );
  }

  private toData(): void {
    this.each((variant, _, places) => {
      const isEnum = this.adt.kind === "enum";
      if (isEnum && places.length === 0) return this.line(`ret SynxValue.Text ${quote(variant.name)}`);
      this.line(`all _fields_new<SynxValue> ${places.length} 0`);
      variant.fields.forEach((field, index) => {
        this.line(`all._push (field<SynxValue> ${quote(field.name)} (${places[index]}._to_data:pass) 0 ${field.isSecret})`);
      });
      if (!isEnum) return this.line("ret SynxValue.Record all");
      this.line("whole _fields_new<SynxValue> 1 0");
      this.line(`whole._push (field<SynxValue> ${quote(variant.name)} (SynxValue.Record all) 0 false)`);
      this.line("ret SynxValue.Record whole");
    });
  }

  private toJson(): void {
    this.each((variant, _, places) => {
      const isEnum = this.adt.kind === "enum";
      if (isEnum && places.length === 0) return this.line(`out add ${quote(JSON.stringify(variant.name))}`);
      const start = isEnum ? `{${JSON.stringify(variant.name)}:{` : "{";
      variant.fields.forEach((field, index) => {
        this.line(`out add ${quote(`${index === 0 ? start : ","}${JSON.stringify(field.name)}:`)}`);
        this.line(`${places[index]}._to_json:pass out:mut`);
      });
      this.line(`out add ${quote(`${places.length === 0 ? start : ""}${isEnum ? "}}" : "}"}`)}`);
    });
  }

  // `Settings(theme: "dark", size: 14, on_close: …)`; a secret has only its name.
  private show(hasDisplay: boolean): void {
    this.impl("_Show", () => this.block("fn _show self:ref out(str):mut", () => this.line("self.fmt out:mut")));
    if (hasDisplay) return;
    this.impl("Display", () =>
      this.block("fn fmt self:ref out(str):mut", () =>
        this.each((variant, _, places) => {
          const isEnum = this.adt.kind === "enum";
          const title = isEnum ? `${this.adt.name}.${variant.name}` : variant.name;
          if (isEnum && places.length === 0) return this.line(`out add ${quote(title)}`);
          variant.fields.forEach((field, index) => {
            const start = `${index === 0 ? `${title}(` : ", "}${field.name}: `;
            const way = field.isSecret ? undefined : this.wayOf(field.type);
            this.line(`out add ${quote(way ? start : `${start}${field.isSecret ? "***" : "…"}`)}`);
            if (way) this.line(`${places[index]}.${way} out:mut`);
          });
          this.line(`out add ${quote(places.length === 0 ? `${title}()` : ")")}`);
        }),
      ),
    );
  }
}

// The test for a value that the limit does not let in; `:clamp` and `:wrap` are left to the constructor. NaN is neither
// above nor below anything, so what is asked is whether the value lies inside.
export function outside(limit: Limit, type: Type, place = "found"): string | undefined {
  if (limit.values) return `!(${limit.values.map((value) => `${place} == ${quote(value)}`).join(" or ")})`;
  if (limit.mode !== "strict") return undefined;
  const found = !limit.isLength ? place : isAdt(type, "str") ? `(_str_count ${place})` : `(_list_count ${place})`;
  const isFloat = type.kind === "float";
  const tests = [
    ...(limit.min === undefined ? [] : [`!(${found} >= ${numberIn(limit.min, isFloat)})`]),
    ...(limit.max === undefined ? [] : [`!(${found} <= ${numberIn(limit.max, isFloat)})`]),
  ];
  return tests.length > 0 ? tests.join(" or ") : undefined;
}

function numberIn(value: Border, isFloat: boolean): string {
  const text = isFloat && Number.isInteger(Number(value)) ? Number(value).toFixed(1) : showBorder(value);
  return text.startsWith("-") ? `(${text})` : text;
}
