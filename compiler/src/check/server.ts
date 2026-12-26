import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import type { Fn, Module } from "../sema/defs.ts";
import type { Hir } from "../sema/hir.ts";
import { derefType, fnOf, intType, isAdt, refOf, showType, u8Type, unitType, type Type } from "../sema/types.ts";
import { splitMark, type CallArg } from "./calls.ts";
import { blockOf, failQuietly, leave, readLocal, type Owner } from "./cx.ts";
import { Tasks } from "./tasks.ts";

// The block `server` with its routes. Everything that can be known about them is checked here; the work
// itself is done by std/net.synd, whose hooks start with `_server_`.

const methods = new Set(["get", "post", "put", "patch", "delete", "head", "options", "ws"]);

type Part = { text: string; name?: string; isTail: boolean };
type Route = { method: string; parts: Part[]; text: string; source: ast.ServerPart; span: Span };

export abstract class Servers extends Tasks {
  abstract body(stmts: ast.Stmt[], wanted: Type | undefined, span: Span): Hir;
  abstract block(stmts: ast.Stmt[], span: Span): Hir;
  abstract finish(value: Hir, span: Span): Hir;

  serverStmt(stmt: ast.StmtOf<"server">): Hir {
    const { span, markers, onFail } = stmt;
    if (this.isBuildTime) fail("E4001", span, "there is no network at build time: a `server` cannot start here");
    const odd = markers.find((marker) => marker.name !== "safe" && marker.name !== "pass");
    if (odd) fail("E1101", odd.span, `\`server\` has no \`:${odd.name}\` marker, only \`:safe\` and \`:pass\``);
    const has = (name: string): boolean => markers.some((marker) => marker.name === name);
    const isSafe = has("safe") || has("pass");
    if (onFail && !isSafe) fail("E1101", onFail.span, "without `:safe` a failure of `server` stops the program; with `on_fail` write `server:safe`");
    if (isSafe && !has("pass") && !onFail) fail("E2301", span, "the error of `server:safe` gets lost: add `on_fail` or `:pass`");
    const net = this.netModule(span);
    const site = { name: "server", isSafe: true, args: stmt.args.map(splitMark), span };
    const made = this.callFns(this.hooks(net, "plan"), site);
    const plan = made.type.kind === "adt" ? made.type.args[0] : undefined;
    if (!plan) throw new Error("server: the plan is not a result");
    if (has("pass")) return this.scoped(() => this.served(net, stmt, this.unwrapPass(made, span)));
    if (!onFail) {
      const stop = (error: Hir | undefined): Hir => this.netCall(net, "cannot", [error ?? this.missingError(span)], span);
      return this.scoped(() => this.served(net, stmt, this.splitFail(made, stop, plan, span)));
    }
    // After the handler the program goes on without the server.
    const over = this.newLabel(unitType);
    const handle = (error: Hir | undefined): Hir =>
      this.scoped(() => {
        const cause = error ?? this.missingError(span);
        const local = this.declare(onFail.error, cause.type);
        const start: Hir = { kind: "let", local, init: cause, type: unitType, span: onFail.span };
        const body = this.block(onFail.body, onFail.span);
        return blockOf(body.type.kind === "never" ? [start, body] : [start, body, leave(over, undefined, span)], undefined, onFail.span);
      });
    const all = this.scoped(() => this.served(net, stmt, this.splitFail(made, handle, plan, span)));
    return over.isUsed ? { kind: "label", label: over, body: all, type: unitType, span } : all;
  }

  // Puts the routes into the plan and runs it. `server` inside is a handle to what runs.
  private served(net: Module, stmt: ast.StmtOf<"server">, made: Hir): Hir {
    const { span } = stmt;
    const first = this.hidden("plan", made.type, span);
    const start: Hir[] = [{ kind: "let", local: first, init: made, type: unitType, span }];
    const handle = this.netCall(net, "handle", [this.borrow(readLocal(first, span), false)], span);
    const server = this.declare({ name: "server", span }, handle.type);
    server.isHidden = true;
    start.push({ kind: "let", local: server, init: handle, type: unitType, span });
    // The routes look at `server`, so what holds them goes first.
    const plan = this.hidden("plan", made.type, span);
    start.push({ kind: "let", local: plan, init: this.take(readLocal(first, span)), type: unitType, span });
    const into = (): Hir => this.borrow(readLocal(plan, span), true);
    const outer = this.net;
    this.net = net;
    try {
      const routes: Route[] = [];
      for (const part of stmt.parts) {
        if (part.files) continue;
        this.program.attempt(() => {
          if (part.route) routes.push(this.readRoute(part, part.route));
          else start.push(this.netCall(net, "before", [into(), this.answerer(net, part, "before", [])], part.span));
        });
      }
      checkConflicts(routes);
      for (const route of routes.toSorted(byPrecision)) {
        this.program.attempt(() => {
          const { method, text, source } = route;
          const name = `route ${method} "${text}"`;
          const answer = method === "ws" ? this.talker(net, source, name, route.parts) : this.answerer(net, source, name, route.parts);
          const str = (value: string): Hir => this.borrow({ kind: "str", text: value, type: this.program.langType("str"), span: route.span }, false);
          const made = method === "ws" ? this.netCall(net, "chat", [into(), str(text), answer], route.span) : this.netCall(net, "route", [into(), str(method.toUpperCase()), str(text), answer], route.span);
          start.push(made);
        });
      }
      const served = new Map<string, Span>();
      for (const part of stmt.parts) {
        const { files } = part;
        if (files) this.program.attempt(() => void start.push(this.folder(net, files, served, into(), part.span)));
      }
    } finally {
      this.net = outer;
    }
    return blockOf([...start, this.netCall(net, "run", [into()], span)], undefined, span);
  }

  // `static "/assets" "public"`: a folder of the disk, or what `embed_dir` has put into the program.
  private folder(net: Module, { address, source }: NonNullable<ast.ServerPart["files"]>, served: Map<string, Span>, plan: Hir, span: Span): Hir {
    const written = address.kind === "str" && address.parts.every((part) => "text" in part) ? address.parts.map((part) => ("text" in part ? part.text : "")).join("") : undefined;
    if (written === undefined || !written.startsWith("/") || /[?#{}%\s]/.test(written)) fail("E1101", address.span, 'the address of `static` is a plain path such as "/assets"');
    const key = written.split("/").filter((piece) => piece !== "").join("/");
    const other = served.get(key);
    if (other) fail("E2001", address.span, `line ${other.line} already serves \`/${key}\``);
    served.set(key, address.span);
    const from = this.expr(source);
    const type = derefType(from.type);
    if (type.kind === "error") failQuietly();
    const isDisk = isAdt(type, "str");
    const isBuiltIn = isAdt(type, "map") && type.kind === "adt" && type.args[0] !== undefined && isAdt(type.args[0], "str") && type.args[1] !== undefined && isAdt(type.args[1], "buf") && type.args[1].kind === "adt" && type.args[1].args[0] === u8Type;
    if (!isDisk && !isBuiltIn) fail("E2101", source.span, `\`static\` serves a folder of the disk, written as a text, or what \`embed_dir\` gives, and this is \`${showType(type)}\``);
    const fn = this.hooks(net, "static")[isDisk ? 0 : 1];
    if (!fn) throw new Error("server: std/net has no _server_static");
    const str: Hir = { kind: "str", text: written, type: this.program.langType("str"), span: address.span };
    return { kind: "call", fn, typeArgs: [], args: [plan, this.borrow(str, false), this.borrow(this.strip(from), false)], type: fn.ret, span };
  }

  private netModule(span: Span): Module {
    const found = [...this.module.scope.values()].find((def) => def.kind === "module" && def.module.path === "std/net");
    if (found?.kind !== "module") fail("E2001", span, "`server` is a part of std/net: add `use std/net` at the top of the file");
    found.isUsed = true;
    return found.module;
  }

  private hooks(net: Module, name: string): Fn[] {
    const def = net.scope.get(`_server_${name}`);
    if (def?.kind !== "fn") throw new Error(`server: std/net has no _server_${name}`);
    return def.fns;
  }

  private netCall(net: Module, name: string, args: Hir[], span: Span): Hir {
    const [fn] = this.hooks(net, name);
    if (!fn) throw new Error(`server: _server_${name} is empty`);
    return { kind: "call", fn, typeArgs: [], args, type: fn.ret, span };
  }

  // The function that answers a request, or looks at it before that.
  private answerer(net: Module, part: ast.ServerPart, name: string, parts: Part[]): Hir {
    const { span } = part;
    const response = this.netType(net, "Response", span);
    const isRoute = part.route !== undefined;
    const ok = isRoute ? response : this.program.langType("option", response);
    const ret = this.program.langType("result", ok, this.program.langType("error"));
    const owner: Owner = { name, ok, ret, isSafe: true, isMain: false, answers: isRoute ? "route" : "before" };
    const request = refOf(this.netType(net, "Request", span), true);
    if (part.name && isRoute) checkParams(part.body, isNamed(part.name.name), parts);
    const { result, frame } = this.inFrame(owner, new Map(), () => {
      const param = part.name ? this.declare(part.name, request) : this.hidden("request", request, span);
      const body = this.body(part.body, isRoute ? ret : unitType, span);
      const isOpen = !isRoute && body.type.kind !== "never";
      return { param, body: isOpen ? blockOf([body, this.finish(this.noAnswer(ok, span), span)], undefined, span) : body };
    });
    return { kind: "closure", frame, params: [result.param], body: result.body, type: fnOf([request], ret), span };
  }

  // The function that talks by WebSocket; the socket closes together with it.
  private talker(net: Module, part: ast.ServerPart, name: string, parts: Part[]): Hir {
    const { span } = part;
    const ret = this.program.langType("result", unitType, this.program.langType("error"));
    const owner: Owner = { name, ok: unitType, ret, isSafe: true, isMain: false };
    const socket = this.netType(net, "WebSocket", span);
    const named = part.name?.name;
    if (named !== undefined) checkParams(part.body, (base) => base.kind === "field" && base.name.name === "request" && isNamed(named)(base.base), parts);
    const outer = this.net;
    this.net = undefined;
    try {
      const { result, frame } = this.inFrame(owner, new Map(), () => {
        const param = part.name ? this.declare(part.name, socket) : this.hidden("socket", socket, span);
        return { param, body: this.body(part.body, ret, span) };
      });
      return { kind: "closure", frame, params: [result.param], body: result.body, type: fnOf([socket], ret), span };
    } finally {
      this.net = outer;
    }
  }

  private netType(net: Module, name: string, span: Span): Type {
    return this.program.names.type({ kind: "name", path: [{ name, span }], args: [], span }, { module: net, params: new Map() });
  }

  private noAnswer(type: Type, span: Span): Hir {
    return { kind: "make", variant: 1, fields: [], type, span };
  }

  // `ret 200 "pong"`, `ret 204`, `ret (json_response x)`.
  answer(stmt: ast.StmtOf<"ret">): Hir {
    const { values, span } = stmt;
    const { net, owner } = this;
    const [first, extra] = values;
    if (!net) throw new Error("server: an answer outside of a server");
    if (!first) {
      if (owner.answers === "before") return this.finish(this.noAnswer(owner.ok, span), span);
      fail("E2101", span, "a route answers with `ret`: `ret 200 \"text\"` or `ret 204`");
    }
    if (extra) fail("E1101", extra.span, "the status and the body of a response are separated by a space: ret 200 \"text\"");
    const args = this.statusAndBody(first);
    const [status] = args;
    if (status?.value.kind === "int" && (status.value.value < 200n || status.value.value > 599n)) {
      fail("E2101", status.value.span, `a response status is from 200 to 599, but this is ${status.value.value}`);
    }
    const body = args.at(-1);
    if (body && body.value.kind !== "int") {
      body.hir = this.expr(body.value);
      const type = derefType(body.hir.type);
      const isFine = type.kind === "error" || type.kind === "never" || (type === intType && args.length === 1) || isAdt(type, "str") || isAdt(type, "buf") || isAdt(type, "response");
      if (!isFine) {
        this.rejectWrapped(body.hir, "the response body needs the value itself");
        fail("E2101", body.value.span, `a response body is a string, a buf<u8> or a ready response, but this is \`${showType(type)}\`: for example, \`ret 200 (json_response x)\``);
      }
    }
    const def = net.scope.get("_reply");
    if (def?.kind !== "fn") throw new Error("server: std/net has no _reply");
    const made = this.callFns(def.fns, { name: "ret", isSafe: false, args, span });
    const isOption = owner.answers === "before";
    return this.finish(isOption ? { kind: "make", variant: 0, fields: [made], type: owner.ok, span } : made, span);
  }

  // A number before another value is the status.
  private statusAndBody(expr: ast.Expr): CallArg[] {
    if (expr.kind !== "seq") return [splitMark({ value: expr })];
    const { head, args } = expr;
    const local = head.kind === "name" ? this.lookup(head.name) : undefined;
    const isStatus = head.kind === "int" || (local !== undefined && local !== "broken" && derefType(local.type) === intType);
    return isStatus ? [{ value: head }, ...args.map(splitMark)] : [{ value: expr }];
  }

  private readRoute(source: ast.ServerPart, { method, path }: NonNullable<ast.ServerPart["route"]>): Route {
    if (!methods.has(method.name)) fail("E2001", method.span, `there is no method \`${method.name}\`; there are: ${[...methods].join(", ")}`);
    if (method.name === "ws" && !source.name) fail("E1101", method.span, "a `ws` route needs a name for the socket: route ws \"/chat\" client");
    if (path.kind !== "str") fail("E1101", path.span, "a path in quotes follows the method: route get \"/ping\" req");
    const text = path.parts.map((part) => ("text" in part ? part.text : fail("E1101", path.span, "the path of a route is known in advance: a parameter is written in double braces, {{id}}"))).join("");
    return { method: method.name, text, parts: readTemplate(text, path.span), source, span: path.span };
  }
}

function readTemplate(text: string, span: Span): Part[] {
  if (!text.startsWith("/")) fail("E1101", span, "the path of a route starts with `/`");
  if (/[?#\s]/.test(text)) fail("E1101", span, "the path of a route has no `?`, `#` or spaces: what follows `?` is in `query`");
  if (text.includes("%")) fail("E1101", span, "the path of a route is written already decoded, without `%`");
  const names = new Set<string>();
  const pieces = text.slice(1).split("/");
  return pieces.map((piece, at): Part => {
    if (piece.startsWith(":")) fail("E1101", span, `a path parameter is written in double braces: \`/{{${piece.slice(1) || "id"}}}\`, not \`${piece}\``);
    if (!/[{}]/.test(piece)) return { text: piece, isTail: false };
    const [, name, tail] = /^\{([\p{L}_][\p{L}\p{N}_]*)(\.\.\.)?\}$/u.exec(piece) ?? [];
    if (name === undefined) fail("E1101", span, `a parameter takes a whole segment of the path: \`/{{id}}\`, not \`${piece}\``);
    if (tail && at < pieces.length - 1) fail("E1101", span, `\`${piece}\` takes the whole rest of the path and comes last`);
    if (names.has(name)) fail("E2001", span, `parameter \`${name}\` is repeated in the path`);
    names.add(name);
    return { text: piece, name, isTail: tail !== undefined };
  });
}

// `/user/me` is asked before `/user/{id}`, and that one before `/user/{rest...}`.
const rank = (part: Part | undefined): number => (!part ? 0 : part.isTail ? 3 : part.name !== undefined ? 2 : 1);

function byPrecision(a: Route, b: Route): number {
  for (let at = 0; at < Math.max(a.parts.length, b.parts.length); at++) {
    const order = rank(a.parts[at]) - rank(b.parts[at]);
    if (order !== 0) return order;
  }
  return 0;
}

function checkConflicts(routes: Route[]): void {
  const known = new Map<string, Route>();
  for (const route of routes) {
    const shape = route.parts.map((part) => (part.name === undefined ? `=${part.text}` : part.isTail ? "..." : "*")).join("/");
    const key = `${route.method} ${shape}`;
    const other = known.get(key);
    if (other) fail("E2001", route.span, `route \`${other.text}\` on line ${other.span.line} already answers \`${route.method} ${route.text}\``);
    known.set(key, route);
  }
}

const isNamed = (name: string) => (expr: ast.Expr): boolean => expr.kind === "name" && expr.name === name;

// `req.params get "id"` has to name a parameter of the path.
function checkParams(node: unknown, isRequest: (expr: ast.Expr) => boolean, parts: Part[]): void {
  if (Array.isArray(node)) return node.forEach((one) => checkParams(one, isRequest, parts));
  if (typeof node !== "object" || node === null) return;
  const expr = node as ast.Expr;
  if (expr.kind === "seq" && expr.head.kind === "field") {
    const { base, name } = expr.head as { base?: ast.Expr; name: ast.Ident };
    const [how, key] = expr.args;
    const isParams = name.name === "params" && base !== undefined && isRequest(base);
    const isRead = how?.value.kind === "name" && ["get", "get_clone", "has"].includes(how.value.name);
    if (isParams && isRead && key?.value.kind === "str") {
      const [first, more] = key.value.parts;
      const wanted = first && !more && "text" in first ? first.text : undefined;
      const names = parts.flatMap((part) => part.name ?? []);
      if (wanted !== undefined && !names.includes(wanted)) {
        fail("E2001", key.value.span, `the route path has no parameter \`${wanted}\`; ${names.length > 0 ? `there are: ${names.join(", ")}` : "it has none"}`);
      }
    }
  }
  for (const value of Object.values(node)) checkParams(value, isRequest, parts);
}
