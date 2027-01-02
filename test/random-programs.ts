import { Dice } from "./wasm-random.ts";

// Makes programs by chance: every one passes the checker, unless that finds out that a number never fits, and comes to an
// end. A case is a function of two numbers that returns a text about everything it has computed.
export type Case = { name: string; text: string };

const whole = { int: 64, i64: 64, i32: 32, i16: 16, i8: 8, u8: -8, u16: -16, u32: -32, u64: -64 } as const;
type Whole = keyof typeof whole;
const wholes = Object.keys(whole).filter((type) => type !== "i64") as Whole[];
const isWhole = (type: string): type is Whole => type in whole;
// Every number of the one is a number of the other, so there is nothing to ask.
const isInside = (from: string, to: Whole): boolean => {
  if (!isWhole(from)) return false;
  const [had, has] = [whole[from], whole[to]];
  return had > 0 ? has >= had : Math.abs(has) > -had || has === had;
};
const copied = new Set([...wholes, "float", "f32", "bool", "Spot", "Mood", "array<int, 4>"]);
const types = [...wholes, "int", "int", "float", "f32", "bool", "str", "str", "Spot", "Mood", "Shape", "Shape", "Bag", "list<int>", "list<int>", "list<str>", "list<Shape>", "option<int>", "option<str>", "array<int, 4>", "map<str, int>", "shared<int>"];

// `isFixed`: nothing may be assigned to it. `loops`: how many loops stood around its declaration.
type Var = { name: string; type: string; isFixed: boolean; depth: number; loops: number; isRef: boolean; limit?: string };
type Param = { name: string; type: string; isMut: boolean };
type Made = { name: string; params: Param[]; gives: string; isSafe: boolean };

export const shared = `struct:copy Spot
	x(int)
	y(i32)
	isOn(bool)

enum Mood
	Calm
	Loud
	Odd

enum Shape
	Dot
	Line size(int)
	Box w(i32) h(u8)
	Word text(str) spot(Spot)

struct Bag
	name(str)
	items(list<int>)
	spot(Spot)
	shape(Shape)

// What the checker has proved about a number has to hold: neither it nor the program looks again.
fn confirm value(int) low(int) high(int)
	assert value >= low and value <= high

// Texts stay short, however often a loop puts them together.
fn short text(str) -> str
	if text.len > 40
		ret (text slice 0 40) or ""
	ret text clone

fn show_spot it(Spot) -> str
	ret "({it.x} {it.y} {it.isOn})"

fn show_mood it(Mood) -> str
	match it
		Mood.Calm -> ret "calm"
		Mood.Loud -> ret "loud"
		Mood.Odd -> ret "odd"

fn show_shape it(Shape) -> str
	match it
		Shape.Dot -> ret "."
		Shape.Line size -> ret "-{size}"
		Shape.Box w h -> ret "[{w} {h}]"
		Shape.Word text spot -> ret "'{text}'{show_spot spot}"

fn show_shapes all(list<Shape>) -> str
	out ""
	for it:ref in all
		out add (show_shape it)
	ret out

fn show_ints all(list<int>) -> str
	out ""
	for it in all
		out add "{it},"
	ret out

fn show_bag it(Bag) -> str
	ret "{it.name}: {show_ints it.items} {show_spot it.spot} {show_shape it.shape}"

fn show_map it(map<str, int>) -> str
	out ""
	for key, value in it
		out add "{key}={value};"
	ret out
`;

const interesting = [0n, 1n, 2n, 3n, 7n, 10n, 100n, 127n, 128n, 255n, 256n, 32767n, 65535n, 65536n, 2147483647n, 4294967295n, 9223372036854775807n];

export function randomCase(name: string, seed: number): Case {
  return new Maker(name, new Dice(seed)).make();
}

class Maker {
  private readonly out: string[] = [];
  private readonly made: Made[] = [];
  private vars: Var[] = [];
  private readonly dead = new Set<Var>();
  private depth = 0;
  private loops = 0;
  private count = 0;
  private left = 0;
  private gives = "str";
  private isSafe = false;

  constructor(
    private readonly name: string,
    private readonly dice: Dice,
  ) {}

  make(): Case {
    for (let left = 1 + this.dice.below(4); left > 0; left--) this.fn();
    this.main();
    return { name: this.name, text: this.out.join("\n") };
  }

  private fn(): void {
    const { dice } = this;
    const params: Param[] = Array.from({ length: 1 + dice.below(3) }, (_, at) => {
      const type = dice.of(types);
      return { name: `p${at}`, type, isMut: dice.is(25) };
    });
    const made: Made = { name: `${this.name}_f${this.made.length}`, params, gives: dice.of(types.filter((type) => !type.startsWith("map"))), isSafe: dice.is(20) };
    const shown = params.map(({ name, type, isMut }) => ` ${name}(${type})${isMut ? ":mut" : ""}`).join("");
    this.out.push(`fn${made.isSafe ? ":safe" : ""} ${made.name}${shown} -> ${made.gives}`);
    this.begin(made.gives, made.isSafe);
    for (const { name, type, isMut } of params) this.vars.push({ name, type, isFixed: !isMut, depth: 0, loops: 0, isRef: true });
    this.block(4 + dice.below(8));
    this.line(`ret ${this.value(made.gives, 3)}`);
    this.out.push("");
    this.made.push(made);
  }

  private main(): void {
    this.out.push(`fn ${this.name} a(int) b(int) -> str`);
    this.begin("str", false);
    for (const name of ["a", "b"]) this.vars.push({ name, type: "int", isFixed: true, depth: 0, loops: 0, isRef: true });
    this.block(6 + this.dice.below(10));
    const parts = this.live().map((one) => `{${this.show(one)}}`);
    this.line(`ret "${parts.join("|")}"`);
    this.out.push("");
  }

  private begin(gives: string, isSafe: boolean): void {
    this.vars = [];
    this.dead.clear();
    this.depth = 0;
    this.loops = 0;
    this.gives = gives;
    this.isSafe = isSafe;
    this.left = 30;
  }

  private show({ name, type }: Var): string {
    switch (type) {
      case "Spot":
      case "Mood":
      case "Shape":
      case "Bag":
        return `show_${type.toLowerCase()} ${name}`;
      case "list<Shape>":
        return `show_shapes ${name}`;
      case "map<str, int>":
        return `show_map ${name}`;
      case "list<int>":
        return `show_ints ${name}`;
      case "list<str>":
        return `${name} join ","`;
      case "array<int, 4>":
        return `show_ints ${name}.to_list`;
      case "option<int>":
        return `${name} or -1`;
      case "option<str>":
        return `(${name} clone) or "none"`;
      case "shared<int>":
        return `${name} + (${name} owners)`;
      default:
        return name;
    }
  }

  private line(text: string): void {
    this.out.push("\t".repeat(this.depth + 1) + text);
  }

  private fresh(): string {
    return `v${this.count++}`;
  }

  private live(type?: string): Var[] {
    return this.vars.filter((one) => !this.dead.has(one) && (type === undefined || one.type === type));
  }

  private known(type: string): Var | undefined {
    const all = this.live(type);
    return all.length === 0 ? undefined : this.dice.of(all);
  }

  private inner(run: () => void): void {
    const { length } = this.vars;
    this.depth++;
    run();
    this.depth--;
    this.vars.length = length;
  }

  private block(size: number): void {
    const { length } = this.out;
    for (let left = size; left > 0; left--) this.statement();
    if (this.out.length === length) this.line("pass");
  }

  private statement(): void {
    const { dice } = this;
    if (this.left-- < 0) return this.declare();
    const what = dice.below(100);
    if (what < 30) return this.declare();
    if (what < 48) return this.assign();
    if (what < 60) return this.change();
    if (what < 72) return this.branch();
    if (what < 80) return this.repeat();
    if (what < 86) return this.choose();
    if (what < 93) return this.call();
    if (what < 96 && this.depth > 0) return this.leave();
    if (what < 98) return this.walk();
    this.declare();
  }

  private declare(): void {
    const { dice } = this;
    const type = dice.of(types);
    const name = this.fresh();
    if (type === "map<str, int>") {
      this.line(`${name}(${type})`);
    } else if (type === "int" && dice.is(30)) {
      const isNear = dice.is(60);
      const size = isNear ? 2 + dice.below(12) : 10 + dice.below(300);
      const low = isNear ? dice.of([0, 1, 2, -size]) : dice.below(20) - 10;
      const value = isNear ? `(${this.bounded()} ${dice.of(["%", "%", "/", "-", "+", "*"])} ${this.bounded()})` : this.value(type, 2);
      this.line(`${name}(int)<${low}..${size}>${dice.of(["", ":clamp", ":clamp", ":wrap", ":wrap"])} ${value}`);
      const limit = `${low} ${size}`;
      this.line(`confirm ${name} ${limit}`);
      this.vars.push({ name, type, isFixed: false, depth: this.depth, loops: this.loops, isRef: false, limit });
      return;
    } else {
      this.line(`${name}(${type}) ${this.taken(type) ?? this.value(type, 3)}`);
    }
    this.vars.push({ name, type, isFixed: false, depth: this.depth, loops: this.loops, isRef: false });
  }

  // A number about which the checker knows more than its type.
  private bounded(): string {
    const { dice } = this;
    const all = this.live("int").filter((one) => one.limit);
    if (all.length > 0 && dice.is(75)) return dice.of(all).name;
    return dice.is(50) ? `(${this.value("int", 0)} % ${2 + dice.below(12)})` : String(1 + dice.below(12));
  }

  // A variable that gives its value away: nothing reads it after that.
  private taken(type: string): string | undefined {
    if (copied.has(type) || !this.dice.is(35)) return undefined;
    const all = this.live(type).filter((one) => !one.isRef && one.loops === this.loops);
    if (all.length === 0) return undefined;
    const one = this.dice.of(all);
    this.dead.add(one);
    return one.name;
  }

  private assign(): void {
    const all = this.vars.filter((one) => !one.isFixed && (!this.dead.has(one) || (one.depth === this.depth && one.loops === this.loops)));
    if (all.length === 0) return this.declare();
    const one = this.dice.of(all);
    this.assignTo(one);
    if (one.limit) this.line(`confirm ${one.name} ${one.limit}`);
  }

  private assignTo(one: Var): void {
    const { dice } = this;
    const { name, type } = one;
    if (this.dead.has(one)) {
      this.line(`${name} = ${this.value(type, 2)}`);
      this.dead.delete(one);
      return;
    }
    if (isWhole(type) && dice.is(50)) return this.line(`${name} ${dice.of(["+=", "-=", "*="])} ${this.value(type, 2)}`);
    if ((type === "float" || type === "f32") && dice.is(50)) return this.line(`${name} ${dice.of(["+=", "-=", "*=", "/="])} ${this.value(type, 2)}`);
    if (type === "str" && dice.is(50)) return this.line(`${name} add (short ${this.value("str", 2)})`);
    if (type === "Spot" && dice.is(60)) {
      const [field, inside] = dice.of([["x", "int"], ["y", "i32"], ["isOn", "bool"]] as const);
      return this.line(`${name}.${field} = ${this.value(inside, 2)}`);
    }
    if (type === "Bag" && dice.is(70)) {
      const [field, inside] = dice.of([["name", "str"], ["items", "list<int>"], ["spot", "Spot"], ["shape", "Shape"], ["spot.x", "int"]] as const);
      return this.line(`${name}.${field} = ${this.value(inside, 2)}`);
    }
    if (type === "map<str, int>") return this.line(`${name} set ${this.value("str", 1)} ${this.value("int", 2)}`);
    this.line(`${name} = ${this.value(type, 3)}`);
  }

  // Lists, arrays and maps change in place.
  private change(): void {
    const { dice } = this;
    const all = this.live().filter(({ type, isFixed }) => !isFixed && /^(list|array|map|option)/.test(type));
    if (all.length === 0) return this.assign();
    const { name, type } = dice.of(all);
    const item = type.slice(type.indexOf("<") + 1, -1);
    if (type.startsWith("list")) {
      const texts = [`${name} add ${this.value(item, 2)}`, `${name} add ${this.value(item, 2)}`, `${name} reverse`, `drop (${name} pop)`, `${name} clear`];
      if (item !== "Shape") texts.push(`${name} sort`, `drop (${name} remove ${this.value(item, 1)})`);
      if (item === "int") texts.push(`drop (${name} set_at:safe ${this.small()} ${this.value("int", 2)})`, `${name} = ${name} filter (fn q(${item}) => ${this.about("q", item)})`);
      return this.line(dice.of(texts));
    }
    if (type.startsWith("array")) return this.line(dice.of([`drop (${name} set_at:safe ${this.small()} ${this.value("int", 2)})`, `${name} reverse`, `${name} sort`]));
    if (type.startsWith("map")) return this.line(dice.of([`drop (${name} del ${this.value("str", 1)})`, `${name} set ${this.value("str", 1)} ${this.value("int", 2)}`]));
    this.line(`${name} = none`);
  }

  private small(): string {
    return String(this.dice.below(6));
  }

  private branch(): void {
    this.line(`if ${this.value("bool", 2)}`);
    this.inner(() => this.block(1 + this.dice.below(3)));
    if (this.dice.is(25)) {
      this.line(`elif ${this.value("bool", 2)}`);
      this.inner(() => this.block(1 + this.dice.below(2)));
    }
    if (this.dice.is(50)) {
      this.line("else");
      this.inner(() => this.block(1 + this.dice.below(3)));
    }
  }

  private repeat(): void {
    const { dice } = this;
    if (this.loops >= 2) return this.assign();
    const name = this.fresh();
    const list = this.known("list<int>");
    const text = this.known("str");
    const guard = this.fresh();
    const what = dice.below(5);
    if (what === 0) this.line(`${guard} 0`);
    const heads = [`while ${guard} < ${2 + dice.below(5)}`, `for ${name} in ${this.small()}..${dice.below(8)}`, `for ${name} in 0..${dice.below(5)}`, list && `for ${name} in ${list.name} clone`, text && `for ${name} in ${text.name} clone`];
    const head = heads[what] ?? `for ${name} in 1..3`;
    this.line(head);
    this.loops++;
    this.inner(() => {
      if (what === 0) this.line(`${guard} += 1`);
      else this.vars.push({ name, type: head.startsWith("for") && what === 4 && text ? "str" : "int", isFixed: true, depth: this.depth, loops: this.loops, isRef: true });
      this.block(1 + dice.below(3));
      if (dice.is(30)) {
        this.line(`if ${this.value("bool", 1)}`);
        this.inner(() => this.line(dice.of(["break", "next"])));
        this.block(1);
      }
    });
    this.loops--;
  }

  // A loop that asks lists for items by their numbers, and not all of them are there: the compilers write it down twice.
  private walk(): void {
    const { dice } = this;
    if (this.loops >= 2) return this.assign();
    const lists = Array.from({ length: 1 + dice.below(2) }, () => {
      const name = this.fresh();
      this.line(`${name}(list<int>) [${Array.from({ length: dice.below(14) }, () => dice.below(20)).join(", ")}]`);
      this.vars.push({ name, type: "list<int>", isFixed: false, depth: this.depth, loops: this.loops, isRef: false });
      return name;
    });
    const [at, sum] = [this.fresh(), this.fresh()];
    this.line(`${sum}(int) ${dice.below(5)}`);
    this.vars.push({ name: sum, type: "int", isFixed: false, depth: this.depth, loops: this.loops, isRef: false });
    const place = (): string => dice.of([at, at, at, `(${at} + ${dice.below(4)})`, `(${at} - ${dice.below(4)})`, `(${sum} % 12)`]);
    const item = (): string => `(${dice.of(lists)} get ${place()} or ${dice.below(9)})`;
    this.line(dice.is(70) ? `for ${at} in ${dice.of([0, 0, 0, 2, -3])}..${dice.below(16)}` : `for ${at} in 0..(${dice.of(lists)}.len - 1)`);
    this.inner(() => {
      const step = (): string =>
        dice.of([
          () => `${sum} = (${sum} wrapping_mul 31) wrapping_add ${item()}`,
          () => `${sum} += ${item()}`,
          () => `${dice.of(lists)} set_at:safe ${place()} (${item()} + ${item()}) or unit`,
          () => `${dice.of(lists)} set_at:safe ${place()} (${sum} % 50) or unit`,
          () => `${dice.of(lists)} swap:safe ${place()} ${place()} or unit`,
          () => `drop (${dice.of(lists)} pop)`,
        ])();
      for (let left = 1 + dice.below(4); left > 0; left--) {
        const isPart = dice.is(25);
        if (isPart) this.line(`if ${item()} ${dice.of(["<", ">", "=="])} ${dice.below(12)}`);
        if (isPart) this.depth++;
        this.line(isPart && dice.is(30) ? dice.of(["next", "break"]) : step());
        if (isPart) this.depth--;
      }
    });
  }

  private choose(): void {
    const { dice } = this;
    const arm = (head: string, vars: [string, string][]): void => {
      this.line(head);
      this.inner(() => {
        for (const [name, type] of vars) this.vars.push({ name, type, isFixed: true, depth: this.depth, loops: this.loops, isRef: true });
        this.block(1 + dice.below(2));
      });
    };
    const shape = this.known("Shape");
    const option = this.known("option<int>");
    if (shape && dice.is(60)) {
      const [size, w, h, text, spot] = [this.fresh(), this.fresh(), this.fresh(), this.fresh(), this.fresh()];
      // The variable is looked at, so its own arms leave it alone.
      this.line(`match ${shape.name} clone`);
      this.depth++;
      arm(`Shape.Line ${size}`, [[size, "int"]]);
      if (dice.is(50)) arm(`Shape.Box ${w} ${h}`, [[w, "i32"], [h, "u8"]]);
      if (dice.is(50)) arm(`Shape.Word ${text} ${spot}`, [[text, "str"], [spot, "Spot"]]);
      arm("_", []);
      this.depth--;
      return;
    }
    if (option) {
      const name = this.fresh();
      this.line(`match ${option.name}`);
      this.depth++;
      arm(`some ${name}`, [[name, "int"]]);
      arm("none", []);
      this.depth--;
      return;
    }
    this.branch();
  }

  // A call for what it changes.
  private call(): void {
    const { dice } = this;
    if (this.made.length === 0) return this.assign();
    const one = dice.of(this.made);
    const call = this.callOf(one, 2);
    if (!call) return this.assign();
    this.line(`drop (${call})`);
  }

  private callOf({ name, params, isSafe }: Made, depth: number): string | undefined {
    const used = new Set<Var>();
    const args: string[] = [];
    for (const { type, isMut } of params) {
      if (!isMut) {
        // There is no way to write a map as a value.
        if (type.startsWith("map") && !this.known(type)) return undefined;
        args.push("");
        continue;
      }
      const all = this.live(type).filter((one) => !one.isFixed && !used.has(one));
      if (all.length === 0) return undefined;
      const one = this.dice.of(all);
      used.add(one);
      args.push(`${one.name}:mut`);
    }
    // What is changed by the call may not be read by its other arguments.
    for (const one of used) this.dead.add(one);
    params.forEach(({ type, isMut }, at) => {
      if (!isMut) args[at] = this.value(type, depth - 1);
    });
    for (const one of used) this.dead.delete(one);
    return `${name}${isSafe ? ":safe" : ""} ${args.join(" ")}`;
  }

  private leave(): void {
    if (this.isSafe && this.dice.is(50)) return this.line(`fail "there is no ${this.dice.below(100)}"`);
    this.line(`ret ${this.value(this.gives, 2)}`);
  }

  // A value of its own, in brackets when it is more than a name.
  private value(type: string, depth: number): string {
    const { dice } = this;
    const own = this.known(type);
    if (own && (type.startsWith("map") || dice.is(depth <= 0 ? 80 : 35))) return copied.has(type) ? own.name : `(${own.name} clone)`;
    if (depth > 0 && dice.is(15)) {
      const call = this.answer(type, depth);
      if (call) return call;
    }
    if (isWhole(type)) return this.number(type, depth);
    switch (type) {
      case "bool":
        return this.truth(depth);
      case "float":
      case "f32":
        return this.fraction(type, depth);
      case "str":
        return this.text(depth);
      case "Spot":
        return `(Spot ${this.value("int", depth - 1)} ${this.value("i32", depth - 1)} ${this.value("bool", depth - 1)})`;
      case "Mood":
        return `Mood.${dice.of(["Calm", "Loud", "Odd"])}`;
      case "Shape":
        return dice.of([
          () => "Shape.Dot",
          () => `(Shape.Line ${this.value("int", depth - 1)})`,
          () => `(Shape.Box ${this.value("i32", depth - 1)} ${this.value("u8", depth - 1)})`,
          () => `(Shape.Word ${this.value("str", depth - 1)} ${this.value("Spot", depth - 1)})`,
        ])();
      case "Bag":
        return `(Bag ${["str", "list<int>", "Spot", "Shape"].map((field) => this.value(field, depth - 1)).join(" ")})`;
      case "option<int>":
      case "option<str>":
        return dice.is(30) ? "none" : `(some ${this.value(type.slice(7, -1), depth - 1)})`;
      case "array<int, 4>":
        return `[${Array.from({ length: 4 }, () => this.value("int", depth - 1)).join(", ")}]`;
      case "shared<int>":
        return `(shared ((${this.value("int", depth - 1)}).to_int))`;
      default:
        return this.list(type.slice(5, -1), depth);
    }
  }

  // The answer of an earlier function.
  private answer(type: string, depth: number): string | undefined {
    const fitting = this.made.filter(({ gives, params }) => gives === type && params.every(({ isMut }) => !isMut));
    if (fitting.length === 0) return undefined;
    const one = this.dice.of(fitting);
    const call = this.callOf(one, depth);
    return call && (one.isSafe ? `((${call}) or ${this.value(type, 0)})` : `(${call})`);
  }

  private literal(type: Whole): string {
    const { dice } = this;
    const bits = whole[type];
    const [low, high] = bits < 0 ? [0n, (1n << BigInt(-bits)) - 1n] : [-(1n << BigInt(bits - 1)), (1n << BigInt(bits - 1)) - 1n];
    if (dice.is(75)) return String(bits < 0 ? dice.below(20) : dice.below(30) - 10);
    const picked = dice.is(20) && bits > 0 ? low : dice.of(interesting);
    const value = picked > high ? high : picked;
    // The smallest number of 64 bits cannot be written with a minus in front of a number that does not fit.
    return String(value === -(1n << 63n) ? value + 1n : value);
  }

  private number(type: Whole, depth: number): string {
    const { dice } = this;
    if (depth <= 0) return this.literal(type);
    const next = (): string => this.value(type, depth - 1);
    const own = this.known(type);
    const other = this.live().filter((one) => isWhole(one.type) && one.type !== type);
    const ways: (() => string)[] = [
      () => this.literal(type),
      () => `(${next()} ${dice.of(["+", "-", "*"])} ${next()})`,
      () => `(${next()} ${dice.of(["+", "-", "*"])} ${dice.below(9)})`,
      () => `(${next()} ${dice.of(["/", "%"])} ${dice.is(85) ? String(1 + dice.below(9)) : next()})`,
    ];
    if (own) {
      ways.push(
        () => `(${own.name}.abs)`,
        () => `(${own.name} ${dice.of(["min", "max", "wrapping_add", "wrapping_sub", "wrapping_mul", "saturating_add", "saturating_sub"])} ${next()})`,
        () => `((${own.name} ${dice.of(["checked_add", "checked_sub", "checked_mul", "checked_div", "checked_rem"])}:safe ${next()}) or ${this.literal(type)})`,
      );
    }
    if (other.length > 0) ways.push(() => this.converted(dice.of(other), type));
    if (type === "int") {
      const add = (kind: string, make: (name: string) => string): void => {
        const one = this.known(kind);
        if (one) ways.push(() => make(one.name));
      };
      add("list<int>", (name) => `${name}.len`);
      add("list<int>", (name) => this.element(name, next(), this.literal(type)));
      add("list<int>", (name) => `((${name} index_of ${next()}) or -1)`);
      add("list<int>", (name) => `(${name} fold<int> ${this.literal(type)} (fn w(int) q(int) => (w wrapping_mul 31) wrapping_add q))`);
      add("list<int>", (name) => `(${name} count ${next()})`);
      add("array<int, 4>", (name) => `${name}.${dice.below(4)}`);
      const index = this.known("int");
      if (index) add("array<int, 4>", (name) => this.element(name, index.name, this.literal(type)));
      add("array<int, 4>", (name) => `(${name} sum)`);
      add("str", (name) => `${name}.${dice.of(["len", "bytes"])}`);
      add("Spot", (name) => `${name}.x`);
      add("Bag", (name) => `${name}.spot.x`);
      add("Bag", (name) => `${name}.items.len`);
      add("option<int>", (name) => `(${name} or ${next()})`);
      add("map<str, int>", (name) => this.element(name, this.value("str", depth - 1), this.literal(type)));
      add("shared<int>", (name) => `(${name} owners)`);
      add("str", (name) => `((${name} to_int:safe) or ${this.literal(type)})`);
      add("float", (name) => `(${name}.to_int or ${this.literal(type)})`);
      // A narrower number fits by itself.
      add("i32", (name) => name);
      add("u8", (name) => name);
    }
    return dice.of(ways)();
  }

  private fraction(type: string, depth: number): string {
    const { dice } = this;
    const literal = (): string => dice.of(["0.0", "1.0", "0.5", "-2.25", "3.0", "1000000.0", "0.1", "-0.0", "1.5e-3"]);
    if (depth <= 0) return literal();
    const next = (): string => this.value(type, depth - 1);
    const own = this.known(type);
    const ways = [literal, () => `(${next()} ${dice.of(["+", "-", "*", "/"])} ${next()})`, () => `(${next()} ${dice.of(["+", "-", "*", "/"])} ${next()})`];
    if (own) ways.push(() => `(${own.name}.${dice.of(["abs", "floor", "ceil", "round"])})`, () => `(${own.name} ${dice.of(["min", "max"])} ${next()})`);
    const number = this.live().find((one) => isWhole(one.type));
    if (number && type === "float") ways.push(() => `(${number.name}.to_float)`);
    return dice.of(ways)();
  }

  private truth(depth: number): string {
    const { dice } = this;
    if (depth <= 0) return dice.of(["true", "false"]);
    const next = (): string => this.value("bool", depth - 1);
    const compare = (): string => {
      const type = dice.of([...wholes, "int", "int", "float", "str"]);
      return `(${this.sided(type, depth - 1)} ${dice.of(["<", "<=", ">", ">=", "==", "!="])} ${this.value(type, depth - 1)})`;
    };
    const ways = [compare, compare, () => `(${next()} ${dice.of(["and", "or"])} ${next()})`, () => `!${next()}`];
    const equal = this.live().filter(({ type }) => !/^(map|shared|array|float|f32)/.test(type));
    if (equal.length > 0) {
      const one = dice.of(equal);
      ways.push(() => `(${one.name} ${dice.of(["==", "!="])} ${this.value(one.type, depth - 1)})`);
    }
    const list = this.known("list<int>");
    if (list) ways.push(() => `(${list.name} has ${this.value("int", depth - 1)})`, () => `${list.name}.is_empty`);
    const text = this.known("str");
    if (text) ways.push(() => `(${text.name} ${dice.of(["has", "starts", "ends"])} ${this.value("str", depth - 1)})`);
    return dice.of(ways)();
  }

  // The left side of a comparison tells the type of both, so it is no bare number of another one.
  private sided(type: string, depth: number): string {
    if (type === "int" || type === "float" || type === "str") return this.value(type, depth);
    const from = this.live().find((one) => isWhole(one.type));
    return this.known(type)?.name ?? (from ? this.converted(from, type as Whole) : `((${this.dice.below(100)}).to_${type} or 0)`);
  }

  private text(depth: number): string {
    const { dice } = this;
    const literal = (): string => dice.of(['""', '"a"', '"xyz"', '"Привет"', '"12"', '"-7"', '"😀 b"', '"a,b"']);
    if (depth <= 0) return literal();
    const own = this.known("str");
    const ways = [
      literal,
      () => {
        const all = this.live();
        const parts = Array.from({ length: 1 + dice.below(3) }, () => (all.length === 0 ? "?" : `{${this.show(dice.of(all))}}`));
        return `(short "${parts.join(dice.of(["", " ", "/"]))}")`;
      },
    ];
    if (own) {
      const { name } = own;
      ways.push(
        () => `(${name}.${dice.of(["upper", "lower", "trim"])})`,
        () => `((${name} slice ${this.small()} ${this.small()}) or ${literal()})`,
        () => `(short (${name} replace "a" ${literal()}))`,
        () => `(short (${name} repeat ${dice.below(4)}))`,
        () => this.element(name, this.small(), literal()),
      );
    }
    const list = this.known("list<str>");
    if (list) ways.push(() => `(short (${list.name} join ${literal()}))`);
    return dice.of(ways)();
  }

  // What may not be there is mostly asked for; the element itself stops the program when there is none.
  private converted(from: { name: string; type: string }, type: Whole): string {
    return isInside(from.type, type) ? `(${from.name}.to_${type})` : `(${from.name}.to_${type} or ${this.literal(type)})`;
  }

  private element(name: string, place: string, other: string): string {
    return this.dice.is(1) ? `${name}.(${place})` : `(${name} get ${place} or ${other})`;
  }

  private about(name: string, type: string): string {
    return type === "int" ? `${name} ${this.dice.of([">", "<", "!="])} ${this.literal("int")}` : `${name} != ${this.text(0)}`;
  }

  private list(item: string, depth: number): string {
    const { dice } = this;
    const own = this.known(`list<${item}>`);
    if (own && depth > 0) {
      if (dice.is(25)) return `((${own.name} slice ${this.small()} ${this.small()}) or [])`;
      if (item === "int" && dice.is(40)) return `(${own.name} map (fn q(int) => ${dice.of(["q wrapping_add 1", "q / 2", "0 - (q % 100)", "q"])}))`;
      if (item === "str" && dice.is(20)) return `(${own.name} unique)`;
    }
    const text = this.known("str");
    if (item === "str" && text && dice.is(25)) return `(${text.name} split ${dice.of(['","', '"a"', '" "'])})`;
    return `[${Array.from({ length: dice.below(4) }, () => this.value(item, depth - 1)).join(", ")}]`;
  }
}
