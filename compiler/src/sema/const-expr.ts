import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import type { Const, Module } from "./defs.ts";
import { intRange, showType, type Type } from "./types.ts";

// Computes a constant whose value is more than arithmetic; `undefined` when that is not possible yet.
type Compute = (value: Const) => bigint | number | undefined;

// The bounds of a limit are read before any type is checked, so they are worked out on the tree itself.
export function readConstExpr(expr: ast.Expr, type: Type, module: Module, compute: Compute): bigint | number {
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
      if (known === undefined) fail(def ? "E4001" : "E2001", span, `\`${expr.name}\` is not a constant known at build time`);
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
