import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import type { Const, Module } from "./defs.ts";
import { calculateExact, exactOf, greatest, negated, type Exact } from "./exact.ts";
import { intRange, isExact, isFx, showBorder, showType, type Border, type Type } from "./types.ts";

// Computes a constant whose value is more than arithmetic; `undefined` when that is not possible yet.
type Compute = (value: Const) => Border | undefined;

// The bounds of a limit are read before any type is checked, so they are worked out on the tree itself.
export function readConstExpr(expr: ast.Expr, type: Type, module: Module, compute: Compute): Border {
  if (isExact(type)) return new Exactly(type, module, compute).read(expr, new Set());
  const value = evaluate(expr, module, compute, new Set());
  const { span } = expr;
  if (type.kind === "float") {
    const float = Number(value);
    if (typeof value === "bigint" && BigInt(float) !== value) fail("E2101", span, `number \`${value}\` cannot be represented exactly in a float`);
    return float;
  }
  if (typeof value !== "bigint") fail("E2101", span, `the bound \`${value}\` is a float, but the type is \`${showType(type)}\``);
  if (type.kind === "int") {
    const { min, max } = intRange(type);
    if (value < min || value > max) fail("E2101", span, `number \`${value}\` does not fit in \`${showType(type)}\``);
  }
  return value;
}

function initOf(decl: ast.Stmt): ast.Expr | undefined {
  if (decl.kind === "decl") return decl.init;
  return decl.kind === "line" && decl.init && "ok" in decl.init ? decl.init.ok : undefined;
}

function isArithmetic(expr: ast.Expr): boolean {
  if (expr.kind === "unary") return expr.op === "-" && isArithmetic(expr.arg);
  if (expr.kind === "binary") return isArithmetic(expr.left) && isArithmetic(expr.right);
  return ["int", "float", "name"].includes(expr.kind);
}

function evaluate(expr: ast.Expr, module: Module, compute: Compute, busy: Set<string>): bigint | number {
  const { span } = expr;
  switch (expr.kind) {
    case "int":
    case "float":
      return expr.value;
    case "unary":
      if (expr.op === "-") return -evaluate(expr.arg, module, compute, busy);
      break;
    case "name": {
      const def = module.scope.get(expr.name);
      const value = def?.kind === "const" ? def.const : undefined;
      const init = value && initOf(value.decl);
      if (init && isArithmetic(init)) {
        if (busy.has(expr.name)) fail("E2001", span, `constant \`${expr.name}\` depends on itself`);
        return evaluate(init, module, compute, new Set([...busy, expr.name]));
      }
      const known = value && compute(value);
      if (known === undefined || typeof known === "object") fail(def ? "E4001" : "E2001", span, `\`${expr.name}\` is not a constant known at build time`);
      return known;
    }
    case "binary":
      return calculate(expr.op, evaluate(expr.left, module, compute, busy), evaluate(expr.right, module, compute, busy), span);
  }
  fail("E4001", span, "a bound is a number known at build time");
}

function calculate(op: ast.BinaryOp, left: bigint | number, right: bigint | number, span: Span): bigint | number {
  const isInts = typeof left === "bigint" && typeof right === "bigint";
  if (isInts && (op === "/" || op === "%") && right === 0n) fail("E2201", span, "division by zero");
  const [a, b] = isInts ? [left, right] : [Number(left), Number(right)];
  switch (op) {
    case "+":
      return (a as number) + (b as number);
    case "-":
      return (a as number) - (b as number);
    case "*":
      return (a as number) * (b as number);
    case "/":
      return (a as number) / (b as number);
    case "%":
      return (a as number) % (b as number);
    default:
      fail("E4001", span, `\`${op}\` is not used in a bound`);
  }
}

const fractions = new Set(["Fx", "decimal", "float", "f64", "f32"]);

// Whether a constant is a fraction although it may be written as `1 / 3`.
const isFraction = (decl: ast.Stmt): boolean => decl.kind === "decl" && decl.type?.kind === "name" && fractions.has(decl.type.path.at(-1)?.name ?? "");

// The bounds of an `Fx` and of a `decimal`. Every number in them is read as one of that type, from its digits, and counted
// as the type counts: `<0..0.1>` ends at 0.1 and not near it, and `1 / 3` is a third.
class Exactly {
  private readonly kind: Exact["kind"];

  constructor(
    private readonly type: Type,
    private readonly module: Module,
    private readonly compute: Compute,
  ) {
    this.kind = isFx(type) ? "fx" : "decimal";
  }

  read(expr: ast.Expr, busy: Set<string>): Exact {
    const { span } = expr;
    switch (expr.kind) {
      case "int":
        return this.number(String(expr.value), span);
      case "float":
        return this.number(expr.text, span);
      case "unary":
        if (expr.op === "-") return negated(this.read(expr.arg, busy));
        break;
      case "name":
        return this.named(expr.name, span, busy);
      case "binary":
        return this.calculate(expr.op, this.read(expr.left, busy), this.read(expr.right, busy), span);
    }
    fail("E4001", span, "a bound is a number known at build time");
  }

  private number(text: string, span: Span): Exact {
    return exactOf(this.kind, text) ?? fail("E2101", span, `number \`${text}\` does not fit in \`${showType(this.type)}\`: ${greatest[this.kind]}`);
  }

  private named(name: string, span: Span, busy: Set<string>): Exact {
    const { module, compute } = this;
    const def = module.scope.get(name);
    const value = def?.kind === "const" ? def.const : undefined;
    const init = value && initOf(value.decl);
    if (init && isArithmetic(init)) {
      if (busy.has(name)) fail("E2001", span, `constant \`${name}\` depends on itself`);
      // `7 / 2` of whole numbers is 3 wherever the constant stands.
      const whole = isFraction(value.decl) ? undefined : evaluate(init, module, compute, new Set([name]));
      return typeof whole === "bigint" ? this.number(String(whole), span) : this.read(init, new Set([...busy, name]));
    }
    const known = value && compute(value);
    if (known === undefined) fail(def ? "E4001" : "E2001", span, `\`${name}\` is not a constant known at build time`);
    if (typeof known === "bigint") return this.number(String(known), span);
    if (typeof known === "object" && known.kind === this.kind) return known;
    const own = typeof known === "number" ? "a `float`" : known.kind === "fx" ? "an `Fx`" : "a `decimal`";
    fail("E2101", span, `the bound \`${showBorder(known)}\` is ${own}, but the type is \`${showType(this.type)}\``);
  }

  private calculate(op: ast.BinaryOp, left: Exact, right: Exact, span: Span): Exact {
    if (op !== "+" && op !== "-" && op !== "*" && op !== "/" && op !== "%") fail("E4001", span, `\`${op}\` is not used in a bound`);
    if ((op === "/" || op === "%") && right.units === 0n) fail("E2201", span, "division by zero");
    return calculateExact(op, left, right) ?? fail("E2101", span, `the bound does not fit in \`${showType(this.type)}\`: ${greatest[this.kind]}`);
  }
}
