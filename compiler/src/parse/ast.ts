import type { Span } from "../diag.ts";
import type { Inspect } from "../lex/token.ts";
import type { Line } from "./lines.ts";

// The tree is free of names: what `a b c` means (a call, a declaration, a method) depends on what `a` is,
// so such a line keeps every reading and the checker picks one.

export type Ident = { name: string; span: Span };

// `:mut`, `:align<8>`, `:ref<xs>`.
export type Marker = { name: string; args: TypeArg[]; span: Span };

export type TypeExpr = { span: Span } & (
  | { kind: "name"; path: Ident[]; args: TypeArg[] }
  | { kind: "ref"; to: TypeExpr; isMut: boolean }
  | { kind: "tuple"; items: TypeExpr[] }
);

export type TypeArg = { kind: "type"; type: TypeExpr } | { kind: "value"; value: bigint; span: Span };

export type Constraint = { span: Span } & (
  | { kind: "range"; min?: Expr; max?: Expr }
  | { kind: "enum"; values: Ident[] }
);

export type AssignOp = "=" | "+=" | "-=" | "*=" | "/=" | "%=";
export type ArithOp = "+" | "-" | "*" | "/" | "%";
export type CompareOp = "==" | "!=" | "<" | ">" | "<=" | ">=";
export type WordOp = "has" | "!has" | "in" | "!in" | "starts" | "ends" | "matches";
export type BinaryOp = ArithOp | CompareOp | WordOp | "and" | "or";

const compareOps: ReadonlySet<BinaryOp> = new Set(["==", "!=", "<", ">", "<=", ">="]);

export const isCompareOp = (op: BinaryOp): op is CompareOp => compareOps.has(op);

// `source` and `span` say where the characters of the text stand in the file; `span` of an expression is its brace.
export type StrExprPart = { text: string; source?: string; span?: Span } | { expr: Expr; span?: Span };

// `text`: how an argument of `dbg` is written.
export type Arg = { tag?: Ident; value: Expr; text?: string };

export type Expr = { span: Span } & (
  | { kind: "int"; value: bigint }
  | { kind: "float"; value: number; text: string }
  | { kind: "measure"; value: bigint; unit: string }
  | { kind: "bool"; value: boolean }
  | { kind: "str"; parts: StrExprPart[]; isRaw: boolean }
  | { kind: "none" }
  | { kind: "unit" }
  | { kind: "name"; name: string }
  | { kind: "field"; base: Expr; name: Ident }
  | { kind: "index"; base: Expr; at: bigint }
  // `scores."Ann"`, `items.(i)`.
  | { kind: "at"; base: Expr; key: Expr }
  | { kind: "slice"; base: Expr; from: Expr; to: Expr; isOpen?: true }
  | { kind: "generic"; base: Expr; args: TypeArg[] }
  | { kind: "marked"; base: Expr; markers: Marker[] }
  // Values that stand side by side: a call, a constructor or a receiver with its method.
  // `isGrouped`: the head stood in parentheses, so it is a value of its own.
  | { kind: "seq"; head: Expr; args: Arg[]; isGrouped?: boolean }
  | { kind: "unary"; op: "-" | "!"; arg: Expr }
  | { kind: "binary"; op: BinaryOp; left: Expr; right: Expr }
  // `isOpen`: `0..<n`, where the end is not a part of it.
  | { kind: "range"; from: Expr; to: Expr; isOpen?: true }
  // `isPairs`: `["Ann" -> 7, "Bob" -> 5]`, where every key is followed by its value.
  | { kind: "list"; items: Expr[]; isPairs?: true }
  | { kind: "tuple"; items: Expr[] }
  | { kind: "lambda"; isSafe: boolean; captures: { name: Ident; marker: Marker }[]; params: Param[]; ret?: RetType; body: Expr | Stmt[] }
  // `<x.age >= 18>` after `filter` and `find`.
  | { kind: "angle"; body: Expr }
  // `.pos.x`: a function of one value. The path in it starts at the name "", which nothing else can have.
  | { kind: "member"; body: Expr }
  // `{price:.2}` and `{name:>8}`, only in a string.
  | { kind: "shaped"; value: Expr; shape: Shape }
  | { kind: "pipe"; source: Expr; stages: Expr[] }
  // `match n` on the right side of a line, with its branches below: a branch is one value or a way out.
  | { kind: "match"; subject: Expr; arms: MatchArm[] }
  // `cream if isOwned else dim`.
  | { kind: "choice"; cond: Expr; then: Expr; other: Expr }
  // `jobs.pop or break`: only after `or`, where there is no value to go on with.
  | { kind: "leave"; word: "break" | "next" | "ret" | "fail"; value?: Expr }
  | { kind: "await"; task: Expr; timeout?: Expr }
  | { kind: "task"; markers: Marker[]; call: Expr }
);

export type Param = {
  name: Ident;
  type: TypeExpr;
  constraint?: Constraint;
  markers: Marker[];
  default?: Expr;
  span: Span;
};

export type RetType = { type: TypeExpr; constraint?: Constraint; markers: Marker[] };

export type GenericParam = { name: Ident; bounds: TypeExpr[] };

export type OnFail = { error: Ident; body: Stmt[]; span: Span };

// A reading of a line that turned out to be impossible keeps its diagnostic.
export type Reading<T> = { ok: T } | { error: Error };

export type Pattern = { span: Span } & (
  | { kind: "wild" }
  | { kind: "expr"; expr: Expr }
  // `1, 2 -> …`
  | { kind: "either"; patterns: Pattern[] }
);

export type MatchArm = { pattern: Pattern; guard?: Expr; body: Stmt[]; span: Span };

// `for (name, age) in pairs` has `parts`, and `name` is all that stands in the parentheses.
export type Binding = { name: Ident; marker?: Marker; parts?: Ident[] };

// The parameter of a lambda that is written without its type.
export const isBareType = (type: TypeExpr): boolean => type.kind === "name" && type.path[0]?.name === "_";

export type SelectArm = { event: Expr; name?: Ident; body: Stmt[]; span: Span };

// The lines under a declaration that are neither `| stage` nor `on_fail`: entries of a list, a map
// or a structure, or the body of a DSL block. Their meaning depends on the line above.
// How a value is written in a string: `>8`, `<8`, `03`, `,` and `.2`. `text` is all of it as it stands there.
export type Shape = { text: string; side?: "left" | "right" | "zeros"; width?: number; isGrouped: boolean; digits?: number; base?: "x" | "X" | "b" };

export type Tail = { block: Line[]; onFail?: OnFail };

export type Stmt = { span: Span } & (
  // `isTemp`: written `:name value`, for a variable that never leaves its block.
  | ({ kind: "decl"; name: Ident; type?: TypeExpr; constraint?: Constraint; markers: Marker[]; init?: Expr; isTemp?: true } & Tail)
  // `a b c`: a declaration of `a` or a call, whichever `a` allows. `init` is absent when nothing follows `a`.
  | ({ kind: "line"; head: Ident; init?: Reading<Expr>; call: Reading<Expr> } & Tail)
  | ({ kind: "expr"; expr: Expr } & Tail)
  // The target may be a tuple, and then the value is one too or gives one: `a, b = b, a`.
  | { kind: "assign"; target: Expr; op: AssignOp; value: Expr; onFail?: OnFail }
  | { kind: "unpack"; names: Ident[]; value: Expr; onFail?: OnFail }
  // `if :hero team.0`: the branch runs when there is a value, and `name` stands for it.
  | { kind: "if"; arms: { name?: Ident; cond: Expr; body: Stmt[] }[]; else?: Stmt[] }
  | { kind: "while"; name?: Ident; cond: Expr; body: Stmt[] }
  | { kind: "loop"; body: Stmt[] }
  | { kind: "for"; bindings: Binding[]; iter: Expr; step?: Expr; body: Stmt[] }
  | { kind: "match"; subject: Expr; arms: MatchArm[] }
  | { kind: "ret"; values: Expr[] }
  // In a function whose result is a `gen<…>`: gives a value out and waits until the next one is asked for.
  | { kind: "yield"; values: Expr[] }
  | { kind: "fail"; value: Expr }
  | { kind: "recover"; value: Expr }
  | { kind: "assert"; value: Expr; message?: Expr }
  | { kind: "defer"; body: Stmt[] }
  | { kind: "unsafe"; body: Stmt[] }
  | { kind: "task"; markers: Marker[]; body: Stmt[] }
  | { kind: "select"; arms: SelectArm[] }
  // `every 1000` with a block.
  | { kind: "every"; time: Expr; body: Stmt[] }
  // `undo hero, shop.stock` with a block: an error that leaves it puts the values back.
  | { kind: "undo"; places: Expr[]; body: Stmt[] }
  // `frame dt` and `fixed_step 60 dt` with a block.
  | { kind: "frame"; name: Ident; body: Stmt[] }
  | { kind: "fixed_step"; rate: Expr; name: Ident; body: Stmt[] }
  // `server 8080` with its routes below.
  | { kind: "server"; markers: Marker[]; args: Arg[]; parts: ServerPart[]; onFail?: OnFail }
  // `on sock.message msg` with a block: what to do at every such event.
  | { kind: "on"; event: Expr; name?: Ident; body: Stmt[] }
  // `cli "name" version "1.0"` with a block.
  | ({ kind: "cli"; name: Ident; version: Expr; about?: Expr; commands: CliCommand[] } & CliBlock)
  // `fs.watch "src" event` with a block. `on_fail` right under it learns why the watch is over.
  | { kind: "watch"; module: Expr; path: Expr; event: Ident; body: Stmt[]; onFail?: OnFail }
  // `profile "shadows"` with a block: it runs like any other, and only `synd profile` measures it.
  | { kind: "profile"; name: string; body: Stmt[] }
  // A line of the tree under `ui`: `button "Save" on_click save`. `items` is only in `list`,
  // `tip` is the block `tooltip` under an element that has no children otherwise.
  | { kind: "element"; name: Ident; values: Expr[]; tags: UiTag[]; events: UiEvent[]; items?: { bindings: Binding[]; iter: Expr }; body: Stmt[]; tip?: Stmt[] }
  // Another component inside of the tree: `Inspector world key world.name`.
  | { kind: "component"; call: Expr; key?: Expr }
  | { kind: "draw_ui"; call: Expr }
  | { kind: "break" | "next" | "pass" }
);

export type UiTag = { name: Ident; value: Expr };
// `on_click save` or `on_click` with a block below.
export type UiEvent = { event: Ident; act?: Expr; body?: Stmt[]; span: Span };

// `route get "/ping" req` or `before req` with a block.
// `files` is a line `static "/assets" "public"`, which has no body.
export type ServerPart = { route?: { method: Ident; path: Expr }; files?: { address: Expr; source: Expr }; name?: Ident; body: Stmt[]; span: Span };

// `arg input(str) "Path"` or `flag out(str) "a.txt" "Where" short "-o" aliases ["--output"]`.
export type CliItem = {
  kind: "arg" | "flag";
  name: Ident;
  type: TypeExpr;
  constraint?: Constraint;
  default?: Expr;
  note: Expr;
  short?: Ident;
  aliases: Ident[];
  span: Span;
};

export type CliBlock = {
  items: CliItem[];
  // `exclusive json xml`: at most one of these flags at a time.
  exclusive: { names: Ident[]; span: Span }[];
  run?: { body: Stmt[]; span: Span };
};

export type CliCommand = { name: Ident; note: Expr; span: Span } & CliBlock;

export type StmtOf<K extends Stmt["kind"]> = Extract<Stmt, { kind: K }>;
export type ExprOf<K extends Expr["kind"]> = Extract<Expr, { kind: K }>;

export type FnDecl = {
  kind: "fn";
  name: Ident;
  markers: Marker[];
  generics: GenericParam[];
  params: Param[];
  ret?: RetType;
  body: Stmt[];
  // Declared by `ui`: only `draw_ui` and other components may call it.
  isUi?: true;
  span: Span;
};

export type FnHead = Omit<FnDecl, "body">;

export type Field = {
  name: Ident;
  type: TypeExpr;
  constraint?: Constraint;
  markers: Marker[];
  default?: Expr;
  span: Span;
};

export type StructDecl = {
  kind: "struct";
  name: Ident;
  markers: Marker[];
  generics: GenericParam[];
  fields: Field[];
  span: Span;
};

export type EnumDecl = {
  kind: "enum";
  name: Ident;
  markers: Marker[];
  generics: GenericParam[];
  variants: { name: Ident; params: Param[]; span: Span }[];
  span: Span;
};

export type TraitDecl = {
  kind: "trait";
  name: Ident;
  markers: Marker[];
  generics: GenericParam[];
  // With a body it is what a type has when its `impl` says nothing else.
  methods: (FnHead & { body?: Stmt[] })[];
  span: Span;
};

// `trait` is absent in an inherent `impl`, which only the standard library may have.
export type ImplDecl = {
  kind: "impl";
  generics: GenericParam[];
  trait?: TypeExpr;
  type: TypeExpr;
  methods: FnDecl[];
  span: Span;
};

// `type Act func<Pair, unit>`: one more name of the same type.
export type AliasDecl = { kind: "alias"; name: Ident; markers: Marker[]; generics: GenericParam[]; type: TypeExpr; span: Span };

export type ExternDecl = { kind: "extern"; abi: string; library?: string; fns: FnHead[]; span: Span };

export type UseDecl = { kind: "use"; path: string; alias?: Ident; span: Span };

// An isolated test starts in an empty folder of its own; in an instant one waiting takes no time.
// `bench "name"` is read like a test and is told apart by `isBench`.
export type TestDecl = { kind: "test"; title: string; isIsolated: boolean; isInstant: boolean; isBench: boolean; params: Param[]; body: Stmt[]; span: Span };

export type Item = FnDecl | StructDecl | EnumDecl | TraitDecl | ImplDecl | ExternDecl | UseDecl | TestDecl | AliasDecl;

export type Program = {
  file: string;
  directives: Set<string>;
  // The line `!unsafe`.
  unsafeSpan?: Span;
  isScript: boolean;
  items: Item[];
  // The body of `main`, or the statements of a script.
  main: Stmt[];
  mainSpan?: Span;
  // Declarations at the top level of a module that is not a script.
  consts: Stmt[];
  // The first line that only runs, in a file with neither `main` nor `!script`: then `consts` holds every line, and the
  // main file is a script.
  loose?: Span;
  inspects: Inspect[];
};
