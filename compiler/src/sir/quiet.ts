import type { Type } from "../sema/types.ts";
import { operandsIn, type Operand, type Place, type SirFn, type SirStmt } from "./sir.ts";

// `x.to_u8:safe or 0` throws the error away: it need not be made, with its text and all that. Such a function is written
// a second time for those who do not want to know what was wrong. There the error is empty, and once the function has been
// copied into the place of the call, nothing is left of it at all.

export type Quiet = {
  // Calls whose error nobody looks at.
  calls: Set<SirStmt>;
  // Calls that only make such an error.
  errors: Set<SirStmt>;
  // Variables with an error or with a result, none of which anybody looks at, by the statements that they get it from.
  sources: Map<number, SirStmt[]>;
};

const isLang = (type: Type, lang: string): boolean => type.kind === "adt" && type.def.lang === lang;
const isFailable = (type: Type): boolean => type.kind === "adt" && type.def.lang === "result" && type.args[1] !== undefined && isLang(type.args[1], "error");
// What takes nothing over may as well not be called.
const isLent = ({ type }: Operand): boolean => type.kind === "ref" || type.kind === "int" || type.kind === "float" || type.kind === "bool";

// `isQuiet`: nobody looks at the error that the function itself gives. Nothing when there are no such calls.
export function findQuiet(sir: SirFn, isQuiet: boolean): Quiet | undefined {
  const { locals, blocks } = sir;
  if (!isQuiet && !blocks.some(({ stmts }) => stmts.some((stmt) => stmt.kind === "call" && isFailable(stmt.dest.type)))) return undefined;
  // Variables with an error that somebody looks at, or may look at.
  const seen = new Set<number>(isQuiet ? [] : [0]);
  // Where the errors of the results go.
  const goes = new Map<number, number[]>();
  const look = ({ local, proj }: Place): void => {
    const [first] = proj;
    if (!first || first.kind !== "field" || first.variant !== 0 || !isFailable(locals[local]!.type)) seen.add(local);
  };
  const use = (arg: Operand): void => {
    if ("place" in arg) look(arg.place);
  };
  // The error of a result, or an error by itself.
  const isError = ({ local, proj }: Place): boolean => {
    const { type } = locals[local]!;
    const [first] = proj;
    return proj.length === 0 ? isLang(type, "error") : proj.length === 1 && first?.kind === "field" && first.variant === 1 && isFailable(type);
  };
  for (const { stmts } of blocks) {
    for (const stmt of stmts) {
      if ("dest" in stmt && stmt.dest.proj.length > 0) look(stmt.dest);
      if (stmt.kind === "call") stmt.args.forEach(use);
      else if (stmt.kind === "invoke") [stmt.callee, ...stmt.args].forEach(use);
      if (stmt.kind !== "assign") continue;
      const { dest, value } = stmt;
      const arg = value.kind === "use" ? value.arg : value.kind === "make" && value.variant === 1 && isFailable(dest.type) ? value.fields[0] : undefined;
      if (arg && "place" in arg && arg.kind !== "copy" && dest.proj.length === 0 && isError(arg.place)) {
        goes.set(arg.place.local, [...(goes.get(arg.place.local) ?? []), dest.local]);
      } else if (value.kind === "ref") look(value.place);
      else if (value.kind === "tag") {
        if (value.place.proj.length > 0) look(value.place);
      } else for (const one of operandsIn(value)) use(one);
    }
  }
  // Whoever hands an error on to where it is seen shows it as well.
  for (let isChanged = true; isChanged; ) {
    isChanged = false;
    for (const [from, to] of goes) {
      if (seen.has(from) || !to.some((one) => seen.has(one))) continue;
      seen.add(from);
      isChanged = true;
    }
  }
  const [calls, errors] = [new Set<SirStmt>(), new Set<SirStmt>()];
  const sources = new Map<number, SirStmt[]>();
  for (const { stmts } of blocks) {
    for (const stmt of stmts) {
      if (!("dest" in stmt) || stmt.dest.proj.length > 0 || seen.has(stmt.dest.local)) continue;
      if (!isFailable(stmt.dest.type) && !isLang(stmt.dest.type, "error")) continue;
      sources.set(stmt.dest.local, [...(sources.get(stmt.dest.local) ?? []), stmt]);
      if (stmt.kind !== "call") continue;
      if (isFailable(stmt.dest.type)) calls.add(stmt);
      else if (stmt.fn.module.isStd && stmt.fn.markers.has("cold") && stmt.args.every(isLent)) errors.add(stmt);
    }
  }
  return calls.size + errors.size > 0 ? { calls, errors, sources } : undefined;
}

// The variables that never hold a real error: only an empty one, which has nothing to release. `isHollow` tells that of
// what a call gives.
export function hollowOf({ errors, calls, sources }: Quiet, isHollow: (call: SirStmt & { kind: "call" }) => boolean): Set<number> {
  const hollow = new Set(sources.keys());
  const isEmpty = (stmt: SirStmt): boolean => {
    if (errors.has(stmt)) return true;
    if (stmt.kind === "call") return calls.has(stmt) && isHollow(stmt);
    if (stmt.kind !== "assign") return false;
    const { value } = stmt;
    if (value.kind === "make" && value.variant === 0 && isFailable(stmt.dest.type)) return true;
    const arg = value.kind === "use" ? value.arg : value.kind === "make" && isFailable(stmt.dest.type) ? value.fields[0] : undefined;
    return arg !== undefined && "place" in arg && hollow.has(arg.place.local);
  };
  for (let count = -1; count !== hollow.size; ) {
    count = hollow.size;
    for (const local of hollow) if (!sources.get(local)?.every(isEmpty)) hollow.delete(local);
  }
  return hollow;
}
