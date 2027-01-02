// What the packages of a project reach outside the program: files, the network, other programs, variables of the
// environment and code that is not checked. It follows from their calls down to the library, whose functions have their
// rights in std/rights.synx. What is in doubt counts.
import { sep } from "node:path";
import { rightsTable } from "../../../std/index.ts";
import { keyOf } from "../driver/load.ts";
import { readStaticSynx } from "../driver/synx.ts";
import type { Diag, Span } from "../diag.ts";
import { doing, inOrderOfRights, packageRights, parseRights, showRights, type PackageRight } from "../packages/allow.ts";
import type { Program } from "../sema/collect.ts";
import { isFromRegistry, type Fn, type Module } from "../sema/defs.ts";
import { childrenOf, type Body, type Hir } from "../sema/hir.ts";

// A package that `deps` names. `folders` are its own and those of the packages that it uses, its own first. `allowed` is
// what project.synx allows it, and nothing when it does not say.
export type Guest = { alias: string; folders: string[]; allowed?: PackageRight[] };

// The first place that needs the right, and the package it lies in when that is not the one from `deps`.
export type Need = { right: PackageRight; span: Span; through?: string };

// A test that `synd test` runs.
type Tested = { module: Module; body: Body };

let table: Map<string, PackageRight[]> | undefined;

export function libraryRights(): Map<string, PackageRight[]> {
  if (table) return table;
  const refuse = (message: string): never => {
    throw new Error(`std/rights.synx: ${message}`);
  };
  table = new Map();
  for (const [name, said] of Object.entries(Object(readStaticSynx(rightsTable, refuse).rights))) {
    const read = parseRights(String(said));
    if ("odd" in read) refuse(`${name}: there is no right ${read.odd}`);
    else table.set(name, read.rights);
  }
  return table;
}

// `std/net.Identity.load`, then `std/net.Identity`, then `std/net`.
export function rightsOfLibrary({ module, name, owner }: Fn): PackageRight[] {
  const all = libraryRights();
  const self = owner?.kind === "impl" ? owner.impl.self : undefined;
  const type = self?.kind === "adt" ? `.${self.def.name}` : "";
  return all.get(`${module.path}${type}.${name}`) ?? all.get(`${module.path}${type}`) ?? all.get(module.path) ?? [];
}

// `tests` are those that run together with the program: a package on the disk brings its own, one of the registry does not.
export function needsOf(program: Program, { folders: [own = "", ...others] }: Guest, tests: Tested[]): Need[] {
  const { modules } = program;
  const keys = new Map<string, string>();
  const key = (path: string): string => {
    const known = keys.get(path) ?? keyOf(path);
    keys.set(path, known);
    return known;
  };
  const isIn = (module: Module, folders: string[]): boolean => !module.isStd && folders.some((folder) => isOf(key(module.file), key(module.home?.root ?? ""), key(folder)));
  const places = new Map(modules.map((module, at) => [module.file, { module, at }]));
  const found = new Map<PackageRight, { span: Span; order: number[] }>();
  // The place in the package itself is the best, then the first one in the order of the files.
  const note = (right: PackageRight, span: Span): void => {
    const place = places.get(span.file);
    const order = [place && isIn(place.module, [own]) ? 0 : 1, place?.at ?? modules.length, span.line, span.col];
    const old = found.get(right);
    const difference = old ? order.map((part, at) => part - (old.order[at] ?? 0)).find((one) => one !== 0) : -1;
    if (difference !== undefined && difference < 0) found.set(right, { span, order });
  };
  const seen = new Set<Fn>();
  const waiting: Fn[] = [];
  const unchecked = new Set<Module>();
  const trust = (module: Module): void => {
    const span = module.ast.unsafeSpan;
    if (!span || unchecked.has(module)) return;
    unchecked.add(module);
    note("native", span);
  };
  const reach = (fn: Fn): void => {
    if (seen.has(fn)) return;
    seen.add(fn);
    waiting.push(fn);
  };
  const look = (hir: Hir): void => {
    if (hir.kind === "call" || hir.kind === "fnValue") {
      const { fn } = hir;
      if (fn.module.isStd) for (const right of rightsOfLibrary(fn)) note(right, hir.span);
      // Whatever it calls is a part of what it does, also a file that lies elsewhere.
      else reach(fn);
    }
    childrenOf(hir).forEach(look);
  };
  for (const module of modules) if (isIn(module, [own])) trust(module);
  // A method may be called through a contract or by the program itself, so it counts for all who have its package.
  for (const fn of program.fns) if (isIn(fn.module, [own]) || (fn.owner && isIn(fn.module, others))) reach(fn);
  // The default of a field or a parameter goes into the code of whoever leaves the value out.
  for (const { module, value } of program.defaultValues) if (isIn(module, [own])) look(value);
  for (const { module, body } of tests) {
    if (!isIn(module, [own, ...others])) continue;
    trust(module);
    look(body.value);
  }
  for (let fn = waiting.shift(); fn; fn = waiting.shift()) {
    trust(fn.module);
    if (fn.extern) note("native", fn.span);
    if (fn.body) look(fn.body.value);
  }
  return packageRights.flatMap((right) => {
    const place = found.get(right);
    if (!place) return [];
    const module = places.get(place.span.file)?.module;
    const through = module && !isIn(module, [own]) ? packageOf(module) : undefined;
    return [{ right, span: place.span, ...(through !== undefined && { through }) }];
  });
}

// A file of the package is its code also when the program has opened it by a path of its own, `use ../geo/src/lib`. A
// project that lies inside the package, such as an example, is not a part of it, and only the files in its own folder are
// its own. `root` is the folder of the package or the project that has opened the file.
function isOf(file: string, root: string, folder: string): boolean {
  const isInside = (path: string, of: string): boolean => path.startsWith(`${of}${sep}`);
  return root === folder || (isInside(file, folder) && !(isInside(root, folder) && isInside(file, root)));
}

// `@ann/colors/src/lib` and `pkg/geo/src/lib`; a file that the program has opened itself is of no package.
function packageOf(module: Module): string | undefined {
  const [first = "", second = ""] = module.path.split("/");
  return isFromRegistry(module) ? `${first}/${second}` : first === "pkg" ? second : undefined;
}

// What the packages of the project do and project.synx does not allow.
export function judgeGuests(program: Program, guests: Guest[], tests: Tested[]): Diag[] {
  return guests.flatMap((guest): Diag[] => {
    const { alias, allowed } = guest;
    const needs = needsOf(program, guest, tests);
    const lacking = needs.filter(({ right }) => !allowed?.includes(right));
    const command = `synd allow ${alias} ${showRights(inOrderOfRights([...(allowed ?? []), ...needs.map(({ right }) => right)]))}`;
    return lacking.map(({ right, span, through }) => {
      const way = through === undefined ? "" : ` through \`${through}\``;
      return { code: "E9001", span, message: `the package \`${alias}\` ${doing[right]}${way}, and project.synx does not say that it may; to allow it: ${command}` };
    });
  });
}
