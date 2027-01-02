import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import type { Body, Hir } from "./hir.ts";
import type { Limit, TraitRef, Type, TypeParam } from "./types.ts";

// What the declarations of a program turn into: one object per function, type and contract.

export type Module = {
  // The path in `use`, without the extension; the entry file has the name of the file.
  path: string;
  file: string;
  isStd: boolean;
  // A file of the rules of a game: a fraction in it is an exact `Fx`.
  isRules?: boolean;
  ast: ast.Program;
  scope: Map<string, Def>;
  // How `use` names the files that lie in the same folder.
  beside?: string[];
  allowsUnsafe: boolean;
  // Whether the file speaks of tasks, channels and the like at all.
  usesTasks: boolean;
  // Whether it has the word `exit` in it.
  usesExit: boolean;
  // Whether it has the word `server` in it.
  usesServer?: boolean;
  // Where the files that `embed_…` takes must lie, and who is told of them.
  home?: { root: string; onFile: (file: string) => void };
  // What `embed_…` of this file has taken, files and folders.
  embedded?: Set<string>;
  // The file for whose types this one was written by the compiler: it sees their closed fields. One that is not of the
  // library is `before`, and its functions are read as if they stood in that file.
  writtenFor?: Module;
  // A `.synx` file or a record in it: the text of the file, the keys on the way to the record and whether the names are
  // known by now; a file with a mistake has none.
  data?: { text: string; keys: string[]; state: "waiting" | "read" | "broken"; locales?: Locales };
  // The structures named in `query<PlayerRow>`: they are read from rows without a marker.
  rows?: ReadonlySet<string>;
  // Names of `std/gpu` that a file with `use std/gpu` says without `gpu.`; `use` is that line.
  shared?: { names: ReadonlyMap<string, Def>; use?: Extract<Def, { kind: "module" }> };
};

// `extern host "before"`: not the game gives these functions but the rules over which the others are laid.
export const gameBefore = "before";

// The module belongs to a package of the registry: its path begins with the name of that package, `@ann/colors/src/lib`.
// What is odd or tested in there is the business of its author.
export const isFromRegistry = ({ path }: Module): boolean => /^@[^/]+\/[^/]+\//.test(path);

// The files of a folder `locales`, one for a language: the program takes in one of them, `i18n.t` needs them all.
export type Locales = { folder: string; isPackage: boolean; files: { tag: string; file: string; text: string }[] };

// Whether the code of one file may touch what is closed in the other.
export function seesInside(from: Module, owner: Module): boolean {
  return from === owner || from.writtenFor === owner || (from.isStd && owner.isStd);
}

// The struct or the enum that a name of a type means, also by a second name.
export function adtBehind(def: Def | undefined): Adt | undefined {
  if (def?.kind === "adt") return def.adt;
  return def?.kind === "alias" && def.type.kind === "adt" ? def.type.def : undefined;
}

export type Def =
  | { kind: "fn"; fns: Fn[]; span: Span; isPub: boolean }
  | { kind: "adt"; adt: Adt; span: Span; isPub: boolean }
  // `type Act func<int, unit>`, and the type of a field in derived code; `params` are its own.
  | { kind: "alias"; type: Type; params: TypeParam[]; span: Span; isPub: boolean }
  // The default of a field in derived code.
  | { kind: "default"; field: FieldDef; module: Module; span: Span; isPub: boolean }
  | { kind: "trait"; trait: Trait; span: Span; isPub: boolean }
  | { kind: "const"; const: Const; span: Span; isPub: boolean }
  // A key of a `.synx` file whose value a program cannot take by name.
  | { kind: "closed"; why: string; span: Span; isPub: boolean }
  | { kind: "module"; module: Module; span: Span; isPub: boolean; isUsed: boolean };

// A module that no `use` has named: the name is free for a declaration.
export const isImplied = (def: Def): boolean => def.kind === "module" && def.span.line === 0;

export type Const = {
  name: string;
  module: Module;
  decl: ast.Stmt;
  span: Span;
  // Filled on the first use; "busy" while its own value is being computed.
  value?: Hir | "busy" | "failed";
  // Some function reads it: in a script the constant is a variable of the main code too.
  isRead?: boolean;
};

export type FieldDef = {
  name: string;
  type: Type;
  limit?: Limit;
  default?: ast.Expr;
  isPub: boolean;
  isConst: boolean;
  isSecret: boolean;
  isRequired: boolean;
  span: Span;
};

export type Variant = { name: string; fields: FieldDef[]; span: Span };

export type Adt = {
  id: number;
  name: string;
  kind: "struct" | "enum";
  module: Module;
  params: TypeParam[];
  // A structure has one variant with its own name.
  variants: Variant[];
  markers: Set<string>;
  align?: number;
  // The name by which the compiler itself knows a type of the standard library.
  lang?: string;
  span: Span;
};

export type Trait = {
  id: number;
  name: string;
  module: Module;
  self: TypeParam;
  params: TypeParam[];
  methods: Map<string, Fn>;
  lang?: string;
  span: Span;
};

export type Impl = {
  id: number;
  module: Module;
  params: TypeParam[];
  trait?: TraitRef;
  self: Type;
  methods: Map<string, Fn[]>;
  span: Span;
};

export type Passing = "own" | "ref" | "mut";

export type ParamDef = {
  name: string;
  // The declared type and the one that is really passed: `ref T` for a borrowed parameter.
  type: Type;
  passed: Type;
  passing: Passing;
  // Whether `:own` or `:mut` was written, so that a call has to repeat it.
  isMarked: boolean;
  limit?: Limit;
  default?: ast.Expr;
  // A field that is left out gets the zero value of its type.
  hasZero?: boolean;
  span: Span;
};

export type Fn = {
  id: number;
  name: string;
  module: Module;
  // The parameters of the owner (`Self` and those of a trait, those of an `impl`) come before its own.
  typeParams: TypeParam[];
  ownParams: number;
  params: ParamDef[];
  hasSelf: boolean;
  // `result<ok, Error>` for `fn:safe`.
  ret: Type;
  ok: Type;
  isSafe: boolean;
  retLimit?: Limit;
  // Indices of the parameters that a returned reference may point into.
  origins?: number[];
  markers: Set<string>;
  owner?: { kind: "trait"; trait: Trait } | { kind: "impl"; impl: Impl };
  decl?: ast.FnDecl;
  // The constructor of a structure or of one variant.
  makes?: { adt: Adt; variant: number };
  // `slot`: an operation of a COM object, by its number in the table of the object.
  extern?: { abi: string; library: string; slot?: number };
  intrinsic?: string;
  // The body after type checking; std functions are checked on the first use.
  body?: Body;
  // The same of `fn:shader`: it goes to the card and never becomes code of the processor.
  shader?: Body;
  // It has `yield`: a call only makes a `gen`, and the body runs when somebody asks for a value.
  isGen?: boolean;
  state?: "busy" | "done" | "failed";
  span: Span;
};

export function isTracked(fn: Fn): boolean {
  return fn.markers.has("track");
}

export function showFn(fn: Fn): string {
  if (fn.owner?.kind === "trait") return `${fn.owner.trait.name}.${fn.name}`;
  return fn.name;
}
