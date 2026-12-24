import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import { ExprParser } from "../parse/expr.ts";
import type { Line } from "../parse/lines.ts";
import { plannedRights, rights } from "../rights.ts";
import { closestName } from "../sema/closest-name.ts";
import type { Fn, Module } from "../sema/defs.ts";
import type { Hir } from "../sema/hir.ts";
import { isResult } from "../sema/solve.ts";
import { derefType, isAdt, unitType, type Type } from "../sema/types.ts";
import type { CallArg, CallSite } from "./calls.ts";
import { blockOf, readLocal } from "./cx.ts";
import { Logs } from "./logs.ts";

// Plugins: the block of rights and limits under `plugin.load`, and `mod.call:safe "name" 3 "text"`, whose arguments
// may be of any types. The work itself is done by std/plugin.synd, in the functions whose names start with `_plugin_`.

const isStd = (module: Module): boolean => module.path === "std/plugin";
const limits: Record<string, { hook: string; what: string }> = {
  limit_mem: { hook: "memory", what: "the amount of memory: limit_mem 64_mb" },
  limit_steps: { hook: "steps", what: "the number of steps: limit_steps 10000000" },
  limit_time: { hook: "time", what: "the time of one call: limit_time 2000_ms" },
  digest: { hook: "digest", what: 'a string from `plugin.digest`: digest "sha256:…"' },
};
const words = ["allow", "deny", ...Object.keys(limits)];

export abstract class Plugins extends Logs {
  abstract unwrapPass(result: Hir, span: Span): Hir;

  override callMethod(site: CallSite & { receiver: { hir: Hir; mark?: string } }, nameSpan: Span): Hir {
    const { type } = this.strip(site.receiver.hir);
    const isCall = site.name === "call" && type.kind === "adt" && isStd(type.def.module) && type.def.name === "Plugin";
    return isCall && !this.module.isStd ? this.pluginCall(site, type.def.module) : super.callMethod(site, nameSpan);
  }

  // The function goes by its name, so the types of what it takes and gives are checked when it is called.
  private pluginCall(site: CallSite & { receiver: { hir: Hir; mark?: string } }, module: Module): Hir {
    const { args, explicit, want, span } = site;
    const [name, ...rest] = args;
    if (!name) fail("E2101", span, '`call` needs the name of a plugin function: mod.call:safe "area" 3 4');
    const tagged = args.find((arg) => arg.tag);
    if (tagged?.tag) fail("E1101", tagged.tag.span, "the arguments of a plugin function go in order, without names");
    if (explicit && explicit.length !== 1) fail("E2101", span, "`call` has one type parameter, the type of the answer: mod.call<int>:safe …");
    const made = this.hook(module, "values", [], span);
    const values = this.hidden("values", made.type, span);
    const body: Hir[] = [{ kind: "let", local: values, init: made, type: unitType, span }];
    for (const arg of rest) {
      const hir = arg.hir ?? this.expr(arg.value);
      const isBytes = isAdt(derefType(this.strip(hir).type), "buf");
      body.push(this.hook(module, isBytes ? "add_bytes" : "add", [marked(readLocal(values, span)), given(hir)], arg.value.span));
    }
    const wanted = want && derefType(want);
    const inner = wanted && isResult(wanted) ? wanted.args[0] : wanted;
    const result: Type = explicit?.[0] ?? inner ?? unitType;
    const kind = result === unitType || result.kind === "unit" ? "_call_unit" : isAdt(result, "buf") ? "_call_bytes" : "_call_data";
    const { want: _, explicit: __, ...bare } = site;
    const call = super.callMethod(
      { ...bare, name: kind, ...(kind === "_call_data" && { explicit: [result] }), args: [name, given(this.take(readLocal(values, span)))] },
      span,
    );
    return blockOf(body, call, span);
  }

  // `plugin.load:safe path` with a block under it; nothing for any other call.
  protected pluginLoad(expr: ast.Expr | undefined, block: Line[]): Hir | undefined {
    if (expr?.kind !== "seq") return undefined;
    const { head, args, span } = expr;
    const target = head.kind === "marked" ? head.base : head;
    const def = this.pathDef(target);
    const [fn] = def?.kind === "fn" ? def.fns : [];
    if (!fn || fn.name !== "load" || !isStd(fn.module)) return undefined;
    const marks = new Set(head.kind === "marked" ? head.markers.map((marker) => marker.name) : []);
    if (!marks.has("safe") && !marks.has("pass")) fail("E2301", span, "a plugin may fail to load: write `plugin.load:safe` and `on_fail` below the permissions");
    const [path, more] = args;
    if (!path || more) fail("E2101", span, '`plugin.load` needs one path: plugin.load:safe "mods/better_ui.syndp"');
    const made = this.hook(fn.module, "rules", [], span);
    const rules = this.hidden("rules", made.type, span);
    const body: Hir[] = [{ kind: "let", local: rules, init: made, type: unitType, span }];
    const seen = new Map<string, Span>();
    for (const line of block) {
      this.program.attempt(() => {
        body.push(...this.ruleLine(line, seen).map(({ name, args }) => this.hook(fn.module, name, [marked(readLocal(rules, line.span)), ...args], line.span)));
      });
    }
    const call = this.hook(fn.module, "load", [{ value: path.value }, given(this.take(readLocal(rules, span)))], span);
    const loaded = blockOf(body, call, span);
    return marks.has("pass") ? this.unwrapPass(loaded, span) : loaded;
  }

  private ruleLine(line: Line, seen: Map<string, Span>): { name: string; args: CallArg[] }[] {
    const [child] = line.children;
    if (child) fail("E1101", child.span, "the permissions and limits of a plugin take one line each");
    const reader = new ExprParser(line.tokens, line.span);
    const { name: word, span } = reader.readIdent("permissions and limits go under `plugin.load`: allow, deny, limit_mem …");
    const limit = limits[word];
    if (limit) {
      const known = seen.get(word);
      if (known) fail("E2001", span, `${word} is already on line ${known.line}`);
      seen.set(word, span);
      if (reader.atEnd()) fail("E1101", span, `expected ${limit.what}`);
      const value = reader.readAtomSlot();
      reader.expectEnd();
      return [{ name: limit.hook, args: [{ value }] }];
    }
    if (word !== "allow" && word !== "deny") {
      const near = closestName(word, words);
      fail("E7001", span, `there is no \`${word}\` line under \`plugin.load\`${near ? `; did you mean \`${near}\`?` : `: there is ${words.join(", ")}`}`);
    }
    const right = reader.readIdent(`a permission is expected after \`${word}\`: ${rights.join(", ")}`);
    if (!rights.includes(right.name)) {
      const near = closestName(right.name, rights);
      fail("E7001", right.span, `there is no permission \`${right.name}\`${near ? `; did you mean \`${near}\`?` : `: there is ${rights.join(", ")}`}`);
    }
    const values: ast.Expr[] = [];
    while (!reader.atEnd()) values.push(reader.readAtomSlot());
    const [value] = values;
    const name: CallArg = { value: { kind: "str", parts: [{ text: right.name }], isRaw: false, span: right.span } };
    if (word === "deny") {
      if (value) fail("E7001", value.span, `\`deny\` forbids a whole permission: \`deny ${right.name}\``);
      return [{ name: "deny", args: [name] }];
    }
    if (plannedRights.includes(right.name)) fail("E6001", right.span, `the permission \`${right.name}\` cannot be given to plugins yet`);
    if (!value) fail("E7001", right.span, `the permission \`${right.name}\` needs a folder: \`allow ${right.name} "mods/better_ui/assets"\``);
    return values.map((folder) => ({ name: "folder", args: [name, { value: folder }] }));
  }

  private hook(module: Module, name: string, args: CallArg[], span: Span): Hir {
    const def = module.scope.get(`_plugin_${name}`);
    if (def?.kind !== "fn") throw new Error(`std/plugin has no _plugin_${name}`);
    const fns: Fn[] = def.fns;
    return this.callFns(fns, { name: name.startsWith("add") ? "call" : name, isSafe: false, args, span });
  }
}

// An argument that is typed already.
const given = (hir: Hir): CallArg => ({ value: { kind: "unit", span: hir.span }, hir });
const marked = (hir: Hir): CallArg => ({ ...given(hir), mark: { name: "mut", args: [], span: hir.span } });
