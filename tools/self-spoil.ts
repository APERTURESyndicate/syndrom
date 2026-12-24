// Spoils the trees of a checked program: what is copied is moved, a statement is lost or done twice, a reference allows
// changes. Both compilers have to say the same about who owns what in them.
import { checkOwners, checkProgram } from "../compiler/src/driver/compile.ts";
import type { AnalyzeOptions } from "../compiler/src/check/analyze.ts";
import { DiagError } from "../compiler/src/diag.ts";
import type { Fn } from "../compiler/src/sema/defs.ts";
import { childrenOf, type Body, type Hir } from "../compiler/src/sema/hir.ts";
import { unitType } from "../compiler/src/sema/types.ts";
import { SirStore } from "../compiler/src/sir/store.ts";
import { randomFrom, type Random } from "./self-check.ts";
import { World, type Shape } from "./self-world.ts";

type Undo = () => void;

function nodesOf(top: Hir): Hir[] {
  const all = [top];
  for (const hir of all) all.push(...childrenOf(hir));
  return all;
}

function swap(list: Hir[], a: number, b: number): void {
  const [first, second] = [list[a], list[b]];
  if (first && second) [list[a], list[b]] = [second, first];
}

function spoilNode(hir: Hir, random: Random): Undo | undefined {
  if (hir.kind === "copy" || hir.kind === "move") {
    const { kind } = hir;
    hir.kind = kind === "copy" ? "move" : "copy";
    return () => (hir.kind = kind);
  }
  if (hir.kind === "ref") {
    hir.isMut = !hir.isMut;
    return () => (hir.isMut = !hir.isMut);
  }
  if (hir.kind !== "block" || hir.body.length === 0) return undefined;
  const { body } = hir;
  const [at, to] = [random(body.length), random(body.length)];
  const before = [...body];
  const one = body[at];
  const what = random(3);
  if (what === 0) body.splice(at, 1);
  else if (what === 1 && one) body.splice(to, 0, one);
  else swap(body, at, to);
  return () => body.splice(0, body.length, ...before);
}

// Nothing is left of a change that cannot be lowered at all: a variable without its declaration, say.
function spoilBody(body: Body, random: Random, canLower: () => boolean): void {
  // A value that is used after it has gone hides what is wrong with references: half of the bodies are without that.
  const kinds = random(2) === 0 ? ["copy", "move", "ref", "block"] : ["ref", "block"];
  const nodes = nodesOf(body.value).filter(({ kind }) => kinds.includes(kind));
  for (let left = 1 + random(3); left > 0 && nodes.length > 0; left--) {
    const node = nodes[random(nodes.length)];
    const undo = node && spoilNode(node, random);
    if (undo && !canLower()) undo();
  }
}

function spoilOrigins(fn: Fn, random: Random): void {
  if (fn.origins === undefined || random(3) > 0) return;
  if (random(2) === 0) delete fn.origins;
  else fn.origins = [random(fn.params.length)];
}

export function spoiledWorldOf(path: string, seed: number, options: AnalyzeOptions = {}): { world: Shape; diags: Shape[] } {
  const random = randomFrom(seed);
  const checked = checkProgram(path, options);
  const { program, main, tests, entry } = checked;
  const spoil = (body: Body): void => {
    const canLower = (): boolean => {
      try {
        new SirStore(program).lower(body, { name: "", module: entry, typeParams: [], ret: unitType, span: body.value.span });
        return true;
      } catch (error) {
        if (error instanceof DiagError) throw error;
        return false;
      }
    };
    spoilBody(body, random, canLower);
  };
  const mine = program.fns.filter((fn) => !fn.module.isStd && fn.body);
  for (const fn of mine) spoilOrigins(fn, random);
  for (const { body } of [...mine, ...tests]) if (body) spoil(body);
  if (main) spoil(main);
  const again = checkOwners({ ...checked, store: new SirStore(program) });
  const world = new World(again.program, again);
  return { world: world.all(), diags: again.diags.map((one) => world.diag(one)) };
}
