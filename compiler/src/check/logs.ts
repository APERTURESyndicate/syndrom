import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import type { Fn, Module } from "../sema/defs.ts";
import type { Hir } from "../sema/hir.ts";
import { isSecret } from "../sema/secret.ts";
import { boolType, derefType, intType, isAdt, isNumber, showType, unitType } from "../sema/types.ts";
import type { Span } from "../diag.ts";
import { Calls, type CallArg, type CallSite } from "./calls.ts";
import { blockOf, failQuietly, readLocal } from "./cx.ts";

const severities = ["debug", "info", "warn", "err"];
// What the log has in place of a value marked `:secret`.
const mask = "***";

// The calls `log.info "…" user name ms 12`. Pairs after the message are the fields of the record; the module that
// the call stands in goes with it.
export abstract class Logs extends Calls {
  private isMessage = false;

  abstract expectValue(hir: Hir, what: string): Hir;

  // Nothing for any other function, and for a call that `callFns` has to complain about.
  protected logCall(fns: Fn[], site: CallSite): Hir | undefined {
    const [first] = fns;
    if (first?.module.path !== "std/log" || this.module.isStd || site.isSafe) return undefined;
    const severity = severities.indexOf(first.name) + 1;
    const [message, ...rest] = site.args;
    if (severity === 0 || !message) return undefined;
    const { name, span } = site;
    if (site.explicit) fail("E1101", span, `\`${name}\` takes no types here: any value with Display will do`);
    const { module } = first;
    const text = this.logged(message, name);
    const isText = isAdt(derefType(text.hir.type), "str");
    const level: Hir = { kind: "int", value: BigInt(severity), type: intType, span };
    const fields = this.fieldsOf(module, level, rest, site);
    const args = [given(level), given(this.text(this.module.path, span)), text, given(fields)];
    return this.callFns([hook(module, isText ? "_log_text" : "_log_value")], { name, isSafe: false, args, span });
  }

  // For the parts `{…}` of a text: those of a message must not give a secret away, and any other is left as it is.
  protected secretsIn(): (hir: Hir) => Hir {
    const { isMessage } = this;
    this.isMessage = false;
    return (hir) => (isMessage && isSecret(hir) ? this.text(mask, hir.span) : hir);
  }

  private fieldsOf(module: Module, level: Hir, args: CallArg[], { name, span }: CallSite): Hir {
    const made = this.callFns([hook(module, "_log_fields")], { name, isSafe: false, args: [given(level)], span });
    if (args.length === 0) return made;
    const fields = this.hidden("fields", made.type, span);
    const body: Hir[] = [{ kind: "let", local: fields, init: made, type: unitType, span }];
    const known = new Set<string>();
    for (let at = 0; at < args.length; at++) {
      const key = args[at]?.tag ?? nameIn(args[at]?.value, name, span);
      const value = args[at]?.tag ? args[at] : args[++at];
      if (!value) fail("E1101", key.span, `the field \`${key.name}\` has no value: \`${name} "…" ${key.name} value\``);
      if (known.has(key.name)) fail("E2001", key.span, `the field \`${key.name}\` is already in this record`);
      known.add(key.name);
      const { tag: _, ...bare } = value;
      const shown = this.logged(bare, name);
      const type = derefType(shown.hir.type);
      const isText = !(isNumber(type) || type.kind === "bool" || isAdt(type, "atomic"));
      const to: CallArg = { ...given(readLocal(fields, span)), mark: { name: "mut", args: [], span } };
      const flag: Hir = { kind: "bool", value: isText, type: boolType, span };
      const call = { name, isSafe: false, args: [to, given(this.text(key.name, key.span)), given(flag), shown], span };
      body.push(this.callFns([hook(module, "_log_add")], call));
    }
    return blockOf(body, this.take(readLocal(fields, span)), span);
  }

  private logged(arg: CallArg, name: string): CallArg & { hir: Hir } {
    const { value } = arg;
    this.isMessage = value.kind === "str";
    let hir: Hir;
    try {
      hir = arg.hir ?? this.expr(value);
    } finally {
      this.isMessage = false;
    }
    const place = this.strip(hir);
    if (place.type.kind === "error") failQuietly();
    this.rejectWrapped(place, `\`${name}\` needs the value itself`);
    this.expectValue(place, `\`${name}\``);
    if (!this.solver.has(place.type, "display")) {
      fail("E2101", value.span, `\`${name}\`: type \`${showType(place.type)}\` does not implement the Display contract: mark it \`:debug\` or log its fields one by one`);
    }
    return { ...arg, hir: isSecret(hir) ? this.text(mask, value.span) : hir };
  }

  private text(text: string, span: Span): Hir {
    return { kind: "str", text, type: this.program.langType("str"), span };
  }
}

// An argument that is typed already.
const given = (hir: Hir): CallArg => ({ value: { kind: "unit", span: hir.span }, hir });

function hook(module: Module, name: string): Fn {
  const def = module.scope.get(name);
  const fn = def?.kind === "fn" ? def.fns[0] : undefined;
  if (!fn) throw new Error(`std/log has no ${name}`);
  return fn;
}

function nameIn(value: ast.Expr | undefined, call: string, span: Span): ast.Ident {
  if (value?.kind === "name") return value;
  fail("E1101", value?.span ?? span, `the message is followed by the fields of the record, a name and a value: \`${call} "…" user name\``);
}
