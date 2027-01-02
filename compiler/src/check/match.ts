import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import { closestName, nearHint } from "../sema/closest-name.ts";
import { type Adt, adtBehind, seesInside } from "../sema/defs.ts";
import { boundIn, takesParts, type Arm, type Hir, type Local, type Pattern } from "../sema/hir.ts";
import {
  hasPart,
  isAdt,
  boolType,
  derefType,
  neverType,
  refOf,
  showType,
  substitute,
  substOf,
  unitType,
  type Limit,
  type Type,
} from "../sema/types.ts";
import { hideParts, isSecret } from "../sema/secret.ts";
import { isOption, isResult } from "../sema/solve.ts";
import { isFlexible } from "./calls.ts";
import { failQuietly, isPlace, readLocal } from "./cx.ts";
import { hasFloat } from "./expr.ts";
import { limitOf } from "./limits.ts";
import { pathOf } from "./paths.ts";
import { Shaders } from "./shaders.ts";

const wrappers: Record<string, { lang: string; variant: number }> = {
  some: { lang: "option", variant: 0 },
  none: { lang: "option", variant: 1 },
  ok: { lang: "result", variant: 0 },
  err: { lang: "result", variant: 1 },
};

// What `match` looks at: `whole` is what it works with, and the patterns name parts of `place`.
type Subject = { place: Hir; whole: Hir; isOwn: boolean; isMut: boolean };

// What a pattern covers, in the form the exhaustiveness check works with.
type Shape = { kind: "any" } | { kind: "variant"; variant: number; fields: Shape[] } | { kind: "value"; key: string };

// A number or `none` takes the type of the other values, so those come first.
function turns(values: (ast.Expr | undefined)[]): number[] {
  const rank = (value: ast.Expr | undefined): number => {
    if (!value || !isFlexible(value)) return 0;
    return hasFloat(value) ? 1 : 2;
  };
  return values.map((value, at) => ({ at, rank: rank(value) })).sort((a, b) => a.rank - b.rank || a.at - b.at).map(({ at }) => at);
}

export abstract class Matches extends Shaders {
  matchStmt(stmt: ast.StmtOf<"match">): Hir {
    const { arms, span } = stmt;
    const made = this.matchOf(stmt, arms.map((_, at) => at), (arm) => this.armBody(arm.body));
    if (made.kind !== "match") return made;
    const isEndless = made.arms.length > 0 && made.arms.every((arm) => arm.body.type.kind === "never");
    return { ...made, type: isEndless ? neverType : unitType, span };
  }

  // `word match n`: every branch gives a value of one type or leaves.
  matchValue(expr: ast.ExprOf<"match">, want: Type | undefined): Hir {
    const { arms, span } = expr;
    const order = turns(arms.map(({ body: [value] }) => (value?.kind === "expr" ? value.expr : undefined)));
    const what = "a branch of `match`";
    let type = want;
    const made = this.matchOf(expr, order, (arm) => {
      const [value] = arm.body;
      if (value?.kind !== "expr") return this.armBody(arm.body);
      if (type) return this.value(value.expr, type, what);
      const first = this.expectValue(this.settle(this.expr(value.expr)), what);
      if (isResult(first.type)) this.rejectWrapped(first, `${what} needs the value itself`);
      if (first.type.kind !== "never") type = first.type;
      return first;
    });
    if (made.kind !== "match") failQuietly();
    const isEndless = made.arms.every((arm) => arm.body.type.kind === "never");
    return { ...made, type: isEndless ? neverType : (type ?? neverType), span };
  }

  // `cream if isOwned else dim`: only the chosen value is worked out.
  choice({ cond, then, other, span }: ast.ExprOf<"choice">, want: Type | undefined, isHint = false): Hir {
    const what = "a value of `if`";
    const test = this.program.attempt(() => this.condition(cond));
    const both = [then, other];
    const sides: Hir[] = [];
    // A type that is not known to the end yet, as in a call of a generic function, asks for nothing.
    let type = isHint || (want && hasPart(want, (part) => part.kind === "error")) ? undefined : want;
    for (const at of turns(both)) {
      const value = both[at];
      if (!value) continue;
      sides[at] = this.scoped(() => {
        const hir = type ? this.expr(value, type) : this.hinted(value, want);
        type ??= this.ownType(hir, what);
        return hir;
      });
    }
    const [yes, no] = sides;
    if (!test || !yes || !no) failQuietly();
    if (yes.type.kind === "never" && no.type.kind === "never") return { kind: "if", cond: test, then: yes, else: no, type: neverType, span };
    // `n if isWhole else 2.5` is a fractional number, whichever stands first.
    const wider = !want && type?.kind === "int" ? [yes, no].map((side) => derefType(side.type)).find(({ kind }) => kind === "float") : undefined;
    const whole = wider ?? type ?? neverType;
    const choose = (as: Type): Hir => ({ kind: "if", cond: test, then: this.fit(yes, as, what), else: this.fit(no, as, what), type: as, span });
    // Whoever only looks at the value gets a reference to the chosen one, and both stay where they are; see `take`.
    const isNamed = [yes, no].some((side) => side.type.kind === "ref" || (isPlace(side) && side.kind !== "temp"));
    if (!isNamed || whole.kind === "ref" || this.solver.isCopy(whole)) return choose(whole);
    return { kind: "deref", base: choose(refOf(whole, false)), type: whole, span };
  }

  // The type that the first of several values gives to the rest.
  private ownType(hir: Hir, what: string): Type | undefined {
    const place = this.strip(hir);
    const type = isAdt(place.type, "atomic") && isPlace(place) ? this.unbox(place).type : place.type;
    this.expectValue(hir, what);
    if (isResult(type)) this.rejectWrapped(hir, `${what} needs the value itself`);
    return type.kind === "never" ? undefined : type;
  }

  // `if :hero team.0` and `while :job jobs.pop`: `body` runs with the value under its name, `other` when there is none.
  protected namedMatch(name: ast.Ident, value: ast.Expr, word: "if" | "while", hasElse: boolean, body: () => Hir, other: () => Hir): Hir | undefined {
    const { span } = value;
    const subject = this.program.attempt(() => this.expectWrapped(name, this.subjectOf(value), word, hasElse, value));
    const then = this.scoped((): Arm | undefined => {
      if (!subject) {
        this.scopes.at(-1)?.set(name.name, "broken");
        body();
        return undefined;
      }
      const { type } = subject.place;
      const [inner = unitType] = type.kind === "adt" ? type.args : [];
      const field = this.binding(name, inner, subject, undefined, undefined, true);
      const pattern: Pattern = { kind: "variant", variant: 0, fields: [field], type, span: name.span };
      hideParts(pattern, isSecret(subject.place));
      return { pattern, body: body(), span };
    });
    const rest = other();
    if (!subject || !then) return undefined;
    const arms: Arm[] = [then, { pattern: { kind: "any", type: subject.place.type, span }, body: rest, span }];
    const isEndless = arms.every((arm) => arm.body.type.kind === "never");
    return { kind: "match", subject: subject.whole, isOwn: subject.isOwn, arms, type: isEndless ? neverType : unitType, span };
  }

  private expectWrapped(name: ast.Ident, subject: Subject, word: "if" | "while", hasElse: boolean, value: ast.Expr): Subject {
    const { span } = value;
    const { type } = subject.place;
    if (type.kind === "error") failQuietly();
    if (isResult(type) && word === "while") {
      fail("E2301", span, "the loop would end at an error without a word about it: take the value with `:pass` or `or`, or write `loop` with `match` inside");
    }
    if (isResult(type) && !hasElse) fail("E2301", span, "the error would be lost: add an `else` branch, or handle it with `on_fail`, `or` or `:pass`");
    if (!isResult(type) && !isOption(type)) {
      const advice = type === boolType ? `: a condition has no name, \`${word} …\`` : this.askAdvice(value);
      fail("E2101", span, `\`:${name.name}\` takes the value out of an \`option\` or a \`result\`, but this is \`${showType(type)}\`${advice}`);
    }
    return subject;
  }

  private subjectOf(expr: ast.Expr): Subject {
    const { span } = expr;
    const subject = expr.kind === "marked" ? expr.base : expr;
    const [mark, extra] = expr.kind === "marked" ? expr.markers : [];
    const isMarked = mark && !extra && ["own", "mut", "ref"].includes(mark.name);
    const hir = this.expr(isMarked ? subject : expr);
    // Like a field or a method, a pattern looks at what lies in a `box` or a `shared`; the library takes them apart itself.
    const seen = this.module.isStd ? this.strip(hir) : this.bare(hir);
    const isMut = isMarked === true && mark.name === "mut";
    const place = isMut ? this.placed(seen) : seen;
    const { type } = place;
    const isOwn = (isMarked && mark.name === "own") || !isPlace(place);
    if (type.kind === "error") return { place, whole: place, isOwn, isMut };
    if (type === unitType) fail("E2101", place.span, "`match` needs a value, but this is `unit`");
    if (isMut) this.expectMutable(place, span);
    // `xs get 0` is an option made on the way: what is written into it is lost.
    if (isMut && place.kind === "call" && place.fn.name === "get" && place.fn.module.isStd) {
      fail("E3002", span, "`get` gives an element for reading only; to change it, take it with `get_mut`: `match (xs get_mut 0)`");
    }
    return { place, whole: isOwn ? this.take(place) : place, isOwn, isMut };
  }

  // The branches in the order in which they are checked: it matters only where one gives the others their type.
  private matchOf(match: Pick<ast.StmtOf<"match">, "subject" | "arms" | "span">, order: number[], bodyOf: (arm: ast.MatchArm) => Hir): Hir {
    const { span } = match;
    const { place, whole, isOwn, isMut } = this.subjectOf(match.subject);
    const { type } = place;
    if (type.kind === "error") return { kind: "block", body: [], type, span };
    const advice = isOption(type) ? "" : this.askAdvice(match.subject);
    if (advice && match.arms.some(({ pattern }) => asksWhether(pattern))) {
      fail("E2101", match.subject.span, `\`some\` and \`none\` are for a value that may be absent, but this is \`${showType(type)}\`${advice}`);
    }
    const made: (Arm | undefined)[] = match.arms.map(() => undefined);
    for (const at of order) {
      const arm = match.arms[at];
      if (!arm) continue;
      this.program.attempt(() =>
        this.scoped(() => {
          const pattern = this.pattern(arm.pattern, type, { isOwn, isMut }, limitOf(place));
          hideParts(pattern, isSecret(place));
          const guard = arm.guard && this.guardOf(arm.guard, pattern);
          made[at] = { pattern, ...(guard && { guard }), body: bodyOf(arm), span: arm.span };
        }),
      );
    }
    const arms = made.filter((arm) => arm !== undefined);
    const rows: Shape[][] = [];
    for (const { pattern, guard } of arms) {
      for (const one of pattern.kind === "either" ? pattern.patterns : [pattern]) {
        const shape = shapeOf(one);
        if (rows.length > 0 && !this.isUseful(rows, [shape], [type])) {
          this.program.attempt(() => fail("E2401", one.span, "unreachable branch: everything here is already matched above"));
        }
        if (!guard) rows.push([shape]);
      }
    }
    if (arms.length === match.arms.length) {
      const missing = this.missing(rows, [type]);
      if (missing) fail("E2401", span, `\`match\` does not cover everything: there is no branch for \`${missing[0]}\``);
    }
    return { kind: "match", subject: whole, isOwn, arms, type: unitType, span };
  }

  // The value is not taken apart before the condition has said yes: until then its parts are only looked at.
  private guardOf(expr: ast.Expr, pattern: Pattern): Hir {
    const locals = boundIn(pattern);
    for (const local of locals) local.isLooked = true;
    try {
      return this.condition(expr, "a branch condition");
    } finally {
      for (const local of locals) local.isLooked = false;
    }
  }

  private pattern(pattern: ast.Pattern, type: Type, mode: { isOwn: boolean; isMut: boolean }, limit: Limit | undefined): Pattern {
    if (pattern.kind === "wild") return { kind: "any", type, span: pattern.span };
    if (pattern.kind === "either") {
      const patterns = pattern.patterns.map((one) => ({ ...this.pattern(one, type, mode, limit), span: one.span }));
      const [named] = patterns.flatMap(boundIn);
      if (named) fail("E1101", named.span, `a branch with several patterns gives no names: write \`_\` instead of \`${named.name}\`, or give this pattern its own branch`);
      return { kind: "either", patterns, type, span: pattern.span };
    }
    const { expr } = pattern;
    if (expr.kind === "name" && expr.name !== "none" && !wrappers[expr.name]) {
      const variant = type.kind === "adt" && type.def.kind === "enum" ? type.def.variants.find((one) => one.name === expr.name) : undefined;
      if (variant && type.kind === "adt") fail("E2001", expr.span, `a variant is written with the type name: \`${type.def.name}.${expr.name}\``);
      fail("E2001", expr.span, `\`${expr.name}\` instead of a pattern: the \`_\` branch catches everything else`);
    }
    return this.patternOf(expr, type, mode, limit);
  }

  private patternOf(expr: ast.Expr, outer: Type, whole: { isOwn: boolean; isMut: boolean }, limit?: Limit): Pattern {
    const { span } = expr;
    const type = derefType(outer);
    // Whoever holds a reference does not own what it looks at.
    const mode = outer.kind === "ref" ? { isOwn: false, isMut: outer.isMut && (whole.isOwn || whole.isMut) } : whole;
    const mismatch = (what: string): never => fail("E2101", span, `the pattern is ${what}, but the value is \`${showType(type)}\``);
    switch (expr.kind) {
      case "name":
        if (expr.name === "_") return { kind: "any", type, span };
        if (wrappers[expr.name]) return this.wrapped(expr.name, [], type, mode, span);
        return this.binding({ name: expr.name, span }, outer, whole, undefined, limit);
      case "marked": {
        const [mark, extra] = expr.markers;
        if (expr.base.kind !== "name" || !mark || extra) break;
        return this.binding({ name: expr.base.name, span: expr.base.span }, outer, whole, mark, limit);
      }
      case "none":
        return this.wrapped("none", [], type, mode, span);
      case "unit":
        if (type === unitType) return { kind: "any", type, span };
        return mismatch("unit");
      case "int": {
        if (type.kind !== "int" && type.kind !== "float") return mismatch("a number");
        if (type.kind === "float") fail("E2101", span, "a float cannot be matched against a pattern: use `if`");
        this.int(expr.value, type, span);
        return { kind: "value", value: expr.value, type, span };
      }
      case "bool":
        if (type !== boolType) return mismatch("bool");
        return { kind: "value", value: expr.value, type, span };
      case "str": {
        const [part, more] = expr.parts;
        if (more || (part && !("text" in part))) fail("E1101", span, "a string in a pattern has no `{…}`");
        if (type.kind !== "adt" || type.def.lang !== "str") return mismatch("str");
        return { kind: "value", value: part && "text" in part ? part.text : "", type, span };
      }
      case "range": {
        const { from, to } = expr;
        if (type.kind !== "int") return mismatch("an integer range");
        if (from.kind !== "int" || to.kind !== "int") fail("E1101", span, "the ends of a range in a pattern are numbers: 1..5");
        this.int(from.value, type, from.span);
        this.int(to.value, type, to.span);
        const max = expr.isOpen ? to.value - 1n : to.value;
        if (from.value > max) fail("E2401", span, "empty range: the lower end is greater than the upper one");
        return { kind: "range", min: from.value, max, type, span };
      }
      case "tuple": {
        if (type.kind !== "tuple") return mismatch("a tuple");
        if (type.items.length !== expr.items.length) {
          fail("E2101", span, `wrong number of elements in the pattern for \`${showType(type)}\`: expected ${type.items.length}, found ${expr.items.length}`);
        }
        const fields = expr.items.map((item, at) => this.patternOf(item, type.items[at] ?? unitType, mode));
        return { kind: "variant", variant: 0, fields, type, span };
      }
      case "field":
        return this.variantPattern(expr, [], type, mode, span);
      case "seq": {
        const { head } = expr;
        const args = expr.args.map((arg) => {
          if (arg.tag) fail("E1101", arg.tag.span, "the fields in a pattern go in order, without tags");
          return arg.value;
        });
        if (head.kind === "name" && wrappers[head.name]) return this.wrapped(head.name, args, type, mode, span);
        if (head.kind === "field" && this.typeOfPath(head)?.kind === "struct") return this.structPattern(head, args, type, mode, span);
        if (head.kind === "field") return this.variantPattern(head, args, type, mode, span);
        if (head.kind === "name") return this.structPattern(head, args, type, mode, span);
        if (head.kind === "marked") fail("E1101", head.span, "a marker goes after the name it changes: `ok value:mut`");
      }
    }
    fail("E1101", span, "a pattern is a variant, a value, a range, a tuple or `_`");
  }

  private binding(
    name: ast.Ident,
    outer: Type,
    mode: { isOwn: boolean; isMut: boolean },
    mark: ast.Marker | undefined,
    limit: Limit | undefined,
    isShadow = false,
  ): Pattern {
    const type = derefType(outer);
    if (mark && !["ref", "mut", "own"].includes(mark.name)) fail("E1101", mark.span, `patterns have no \`:${mark.name}\` marker`);
    if (mark?.name === "own" && !mode.isOwn) fail("E3001", name.span, "a field can only be taken out of `match value:own`");
    if (mark?.name === "mut" && !mode.isMut) fail("E3002", name.span, "a field can only be changed in `match value:mut`");
    if (mark?.name === "mut" && outer.kind === "ref" && !outer.isMut) fail("E3002", name.span, `\`${name.name}\` is read-only: changing it needs \`:mut\``);
    const { span } = name;
    if (name.name === "_") return { kind: "any", type, span };
    const isCopied = this.solver.isCopy(outer) && mark?.name !== "ref" && mark?.name !== "mut" && !(mode.isMut && outer.kind !== "ref");
    if (isCopied) return { kind: "bind", local: this.declare(name, outer, { isShadow }), mode: "copy", type, span };
    if (mode.isOwn && mark?.name !== "ref") return { kind: "bind", local: this.declare(name, outer, { isShadow }), mode: "own", type, span };
    // What is written through the name goes into the field, so the limit of the field is that of the name.
    const isMut = mode.isMut && mark?.name !== "ref";
    const local = this.declare(name, refOf(type, isMut), { ...(isMut && limit && { limit }), isShadow });
    return { kind: "bind", local, mode: "ref", type, span };
  }

  private wrapped(name: string, args: ast.Expr[], type: Type, mode: { isOwn: boolean; isMut: boolean }, span: Span): Pattern {
    const shape = wrappers[name];
    if (!shape || type.kind !== "adt" || type.def.lang !== shape.lang) {
      fail("E2101", span, `the pattern \`${name}\` matches \`${shape?.lang ?? "?"}\`, but the value is \`${showType(type)}\``);
    }
    return this.fieldPatterns(type.def, shape.variant, name, args, type, mode, span);
  }

  private variantPattern(
    path: ast.ExprOf<"field">,
    args: ast.Expr[],
    type: Type,
    mode: { isOwn: boolean; isMut: boolean },
    span: Span,
  ): Pattern {
    const def = path.base.kind === "name" || path.base.kind === "field" ? this.typeOfPath(path.base) : undefined;
    const { name } = path.name;
    if (!def) this.failPatternType(path.base);
    if (def.kind !== "enum") fail("E1101", span, "a pattern is a variant, a value, a range, a tuple or `_`");
    if (type.kind !== "adt" || type.def !== def) {
      fail("E2101", span, `the pattern is a variant of \`${def.name}\`, but the value is \`${showType(type)}\``);
    }
    const variant = def.variants.findIndex((one) => one.name === name);
    if (variant < 0) {
      const near = closestName(name, def.variants.map((one) => one.name));
      fail("E2001", path.name.span, `\`${def.name}\` has no \`${name}\`${near ? `; did you mean \`${near}\`?` : ""}`);
    }
    return this.fieldPatterns(def, variant, `${def.name}.${name}`, args, type, mode, span);
  }

  private typeOfPath(expr: ast.Expr): Adt | undefined {
    const { names } = this.program;
    if (expr.kind === "name") {
      return adtBehind(names.find(this.module, expr.name));
    }
    if (expr.kind !== "field" || expr.base.kind !== "name") return undefined;
    const outer = names.find(this.module, expr.base.name);
    return adtBehind(outer?.kind === "module" ? names.member(outer.module, expr.name, this.module) : undefined);
  }

  // `Exr.Num n`: the name before the dot is no type, though it was to be one.
  private failPatternType(path: ast.Expr): never {
    if (path.kind !== "name" || this.lookup(path.name)) fail("E1101", path.span, "a pattern is a variant, a value, a range, a tuple or `_`");
    const types = [...this.module.scope].flatMap(([name, def]) => (def.kind === "adt" || def.kind === "alias" ? [name] : []));
    fail("E2001", path.span, `unknown type \`${path.name}\`${nearHint(path.name, types)}`);
  }

  private structPattern(
    head: ast.ExprOf<"name"> | ast.ExprOf<"field">,
    args: ast.Expr[],
    type: Type,
    mode: { isOwn: boolean; isMut: boolean },
    span: Span,
  ): Pattern {
    const def = this.typeOfPath(head);
    if (!def || def.kind !== "struct") {
      const name = head.kind === "name" ? head.name : head.name.name;
      const asked = derefType(type);
      const isVariant = !def && asked.kind === "adt" && asked.def.kind === "enum" && asked.def.variants.some((variant) => variant.name === name);
      if (isVariant) fail("E2001", head.span, `a variant is written with the type name: \`${asked.def.name}.${name}\``);
      fail("E2001", head.span, `\`${name}\` is neither a variant nor a struct`);
    }
    const closed = def.variants[0]?.fields.find((field) => !field.isPub);
    if (closed && !seesInside(this.module, def.module)) {
      fail("E2001", head.span, `\`${def.name}\` cannot be taken apart with a pattern: field \`${closed.name}\` is private to its module`);
    }
    if (type.kind !== "adt" || type.def !== def) fail("E2101", span, `the pattern is ${def.name}, but the value is \`${showType(type)}\``);
    return this.fieldPatterns(def, 0, def.name, args, type, mode, span);
  }

  private fieldPatterns(
    def: Adt,
    variant: number,
    name: string,
    args: ast.Expr[],
    type: Type,
    mode: { isOwn: boolean; isMut: boolean },
    span: Span,
  ): Pattern {
    const fields = def.variants[variant]?.fields ?? [];
    const subst = substOf(def.params, type.kind === "adt" ? type.args : []);
    if (args.length !== fields.length) {
      const shape = [name, ...fields.map((field) => field.name)].join(" ");
      const [first] = args;
      const isInner = first?.kind === "field" || (first?.kind === "name" && ["some", "ok", "err"].includes(first.name));
      const advice = isInner && args.length > fields.length ? `; a nested pattern goes in parentheses: \`${name} (${pathOf(first)} …)\`` : "";
      fail("E2101", span, `wrong number of fields in the pattern for \`${name}\`: expected ${fields.length}, found ${args.length}: ${shape}${advice}`);
    }
    const parts = args.map((arg, at) => this.patternOf(arg, substitute(fields[at]?.type ?? unitType, subst), mode, fields[at]?.limit));
    if (parts.some(takesParts) && this.solver.implsOf(this.solver.trait("drop"), type).length > 0) {
      fail("E3001", span, `\`${showType(type)}\` is freed by its own Drop, so no part of it can be taken: write \`match\` without \`:own\` and copy what you need with \`… clone\``);
    }
    return { kind: "variant", variant, fields: parts, type, span };
  }

  // The variants of a type with the types of their fields; nothing for an endless set such as int.
  private variantsOf(type: Type): { name: string; fields: Type[] }[] | undefined {
    const own = derefType(type);
    if (own.kind === "tuple") return [{ name: "", fields: own.items }];
    if (own.kind !== "adt" || own.def.lang === "str") return undefined;
    const subst = substOf(own.def.params, own.args);
    return own.def.variants.map((one) => {
      const isWrapper = own.def.lang === "option" || own.def.lang === "result";
      const name = isWrapper ? one.name.toLowerCase() : own.def.kind === "struct" ? one.name : `${own.def.name}.${one.name}`;
      return { name, fields: one.fields.map((field) => substitute(field.type, subst)) };
    });
  }

  // Whether some value fits `row` and none of `rows` (Maranget).
  private isUseful(rows: Shape[][], row: Shape[], types: Type[]): boolean {
    const [first, ...rest] = row;
    const [type, ...others] = types;
    if (!first || !type) return rows.length === 0;
    if (first.kind === "variant") {
      const fields = this.variantsOf(type)?.[first.variant]?.fields ?? [];
      return this.isUseful(specialize(rows, first.variant, fields.length), [...first.fields, ...rest], [...fields, ...others]);
    }
    if (first.kind === "value") return this.isUseful(withValue(rows, first.key), rest, others);
    const variants = this.variantsOf(type);
    const isWhole = variants && variants.every((_, at) => rows.some(([one]) => one?.kind === "variant" && one.variant === at));
    if (variants && isWhole) {
      return variants.some(({ fields }, at) => {
        const any = fields.map((): Shape => ({ kind: "any" }));
        return this.isUseful(specialize(rows, at, fields.length), [...any, ...rest], [...fields, ...others]);
      });
    }
    if (isBoolWhole(type, rows)) {
      return ["true", "false"].some((key) => this.isUseful(withValue(rows, key), rest, others));
    }
    return this.isUseful(defaults(rows), rest, others);
  }

  // An example of values that no row covers.
  private missing(rows: Shape[][], types: Type[]): string[] | undefined {
    const [type, ...others] = types;
    if (!type) return rows.length === 0 ? [] : undefined;
    const variants = this.variantsOf(type);
    if (variants) {
      const seen = new Set(rows.flatMap(([one]) => (one?.kind === "variant" ? [one.variant] : [])));
      if (seen.size === 0) {
        const rest = this.missing(defaults(rows), others);
        if (!rest) return undefined;
        if (derefType(type).kind === "tuple" || variants.length === 0) return ["_", ...rest];
        const names = variants.map(({ name, fields }) => [name, ...fields.map(() => "_")].join(" "));
        return [names.length > 4 ? `${names.slice(0, 4).join(", ")} and others` : names.join(", "), ...rest];
      }
      for (const [at, { name, fields }] of variants.entries()) {
        const found = this.missing(specialize(rows, at, fields.length), [...fields, ...others]);
        if (!found) continue;
        const inner = found.slice(0, fields.length);
        const text = derefType(type).kind === "tuple" ? `(${inner.join(", ")})` : [name, ...inner].join(" ");
        return [text, ...found.slice(fields.length)];
      }
      return undefined;
    }
    if (derefType(type) === boolType) {
      for (const key of ["true", "false"]) {
        const found = this.missing(withValue(rows, key), others);
        if (found) return [key, ...found];
      }
      return undefined;
    }
    const rest = this.missing(defaults(rows), others);
    return rest && ["_", ...rest];
  }

  // `for` and unpacking take the parts of a pair or a tuple out of a hidden variable.
  partOf(local: Local, at: number, type: Type, span: Span): Hir {
    return { kind: "field", base: this.strip(readLocal(local, span)), index: at, variant: 0, type, span };
  }
}

function shapeOf(pattern: Pattern): Shape {
  switch (pattern.kind) {
    case "any":
    case "bind":
      return { kind: "any" };
    case "value":
      return { kind: "value", key: typeof pattern.value === "string" ? JSON.stringify(pattern.value) : String(pattern.value) };
    case "range":
      if (pattern.min === pattern.max) return { kind: "value", key: String(pattern.min) };
      return { kind: "value", key: `${pattern.min}..${pattern.max}` };
    case "variant":
      return { kind: "variant", variant: pattern.variant, fields: pattern.fields.map(shapeOf) };
    case "either":
      throw new Error("shapeOf: several patterns have no one shape");
  }
}

function specialize(rows: Shape[][], variant: number, count: number): Shape[][] {
  return rows.flatMap(([first, ...rest]) => {
    if (first?.kind === "variant") return first.variant === variant ? [[...first.fields, ...rest]] : [];
    return first?.kind === "any" ? [[...Array.from({ length: count }, (): Shape => ({ kind: "any" })), ...rest]] : [];
  });
}

function withValue(rows: Shape[][], key: string): Shape[][] {
  return rows.flatMap(([first, ...rest]) => {
    if (first?.kind === "any") return [rest];
    return first?.kind === "value" && covers(first.key, key) ? [rest] : [];
  });
}

// Whether the value or the range `inner` lies within `outer`.
function covers(outer: string, inner: string): boolean {
  if (outer === inner) return true;
  const range = /^(-?\d+)\.\.(-?\d+)$/.exec(outer);
  const part = /^(-?\d+)(?:\.\.(-?\d+))?$/.exec(inner);
  if (!range?.[1] || !range[2] || !part?.[1]) return false;
  return BigInt(range[1]) <= BigInt(part[1]) && BigInt(part[2] ?? part[1]) <= BigInt(range[2]);
}

function defaults(rows: Shape[][]): Shape[][] {
  return rows.flatMap(([first, ...rest]) => (first?.kind === "any" ? [rest] : []));
}

function isBoolWhole(type: Type, rows: Shape[][]): boolean {
  if (derefType(type) !== boolType) return false;
  return ["true", "false"].every((key) => rows.some(([one]) => one?.kind === "value" && one.key === key));
}

// `some x` and `none`.
function asksWhether(pattern: ast.Pattern): boolean {
  if (pattern.kind === "either") return pattern.patterns.some(asksWhether);
  if (pattern.kind === "wild") return false;
  const head = pattern.expr.kind === "seq" ? pattern.expr.head : pattern.expr;
  return head.kind === "name" && (head.name === "some" || head.name === "none");
}
