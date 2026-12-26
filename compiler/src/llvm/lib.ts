import type { LibFn } from "../sir/lib.ts";
import type { Type } from "../sema/types.ts";
import type { System } from "../system.ts";
import { Registers } from "./abi.ts";
import type { Layouts } from "./layout.ts";

// A function of a library as C calls it: it takes and gives back structures by the rules of C for the system, holds the
// lock of the library, and leaves the rest to the wrapper of sir/lib.ts, whose arguments are numbers and addresses.

const isSmall = (type: Type): type is Type & { kind: "int" } => type.kind === "int" && type.bits < 32;

// The caller may count on the whole register.
const widened = (type: Type): string => (type.kind === "bool" ? "zeroext " : isSmall(type) ? (type.isSigned ? "signext " : "zeroext ") : "");

const visible = ({ family }: System): string => (family === "windows" ? "dllexport " : "");

export function libThunk(shape: LibFn, inner: string, system: System, layouts: Layouts): string {
  const { fn, params, ret, retType, isSafe } = shape;
  const registers = new Registers(system.abi, layouts);
  const heads: string[] = [];
  const lines: string[] = [];
  const args: string[] = [];
  const isWhole = ret === "struct" && !isSafe;
  const made = isWhole ? registers.result(retType) : undefined;
  const { size, align } = layouts.of(retType);
  if (made && made.kind !== "pieces") heads.push(`ptr sret([${size} x i8]) align ${align} %made`);
  if (made?.kind === "pieces") lines.push(`%made = alloca [${size} x i8], align ${Math.max(align, 8)}`);
  const scalar = (ll: string, name: string): void => {
    registers.scalar(ll);
    heads.push(`${ll} ${name}`);
    args.push(`${ll} ${name}`);
  };
  params.forEach(({ kind, type }, at) => {
    const name = `%a${at}`;
    if (kind === "str" || kind === "buf" || kind === "list") {
      scalar("ptr", name);
      return scalar("i64", `${name}.len`);
    }
    if (kind !== "struct") return scalar(layouts.scalar(type) ?? "i8", name);
    const own = layouts.of(type);
    const passing = registers.argument(type);
    const room = Math.max(own.align, 8);
    args.push(`ptr ${name}`);
    if (passing.kind === "address") return heads.push(`ptr ${name}`);
    if (passing.kind === "stack") return heads.push(`ptr byval([${own.size} x i8]) align ${room} ${name}`);
    lines.push(`${name} = alloca [${passing.kind === "whole" ? passing.size : own.size} x i8], align ${room}`);
    const pieces = passing.kind === "whole" ? [{ ll: passing.ll, offset: 0 }] : passing.pieces;
    pieces.forEach(({ ll, offset }, number) => {
      const part = `${name}.${number}`;
      heads.push(`${ll} ${part}`);
      lines.push(`${part}.at = getelementptr inbounds i8, ptr ${name}, i64 ${offset}`, `store ${ll} ${part}, ptr ${part}.at, align ${alignAt(room, offset)}`);
    });
  });
  // Where the results go that do not come back by themselves.
  if (ret === "str" || ret === "buf" || ret === "list") {
    if (isSafe) scalar("ptr", "%to");
    scalar("ptr", "%len");
  } else if (isSafe && ret !== "unit") scalar("ptr", "%to");
  if (isWhole) args.push("ptr %made");

  const type = isSafe ? "i8" : ret === "str" || ret === "buf" || ret === "list" ? "ptr" : ret === "unit" || isWhole ? "void" : (layouts.scalar(retType) ?? "void");
  lines.push("call void @syn_lib_in()", `${type === "void" ? "" : "%given = "}call ${type} ${inner}(${args.join(", ")})`, "call void @syn_lib_out()");
  let shown = `${isSafe ? "zeroext " : widened(retType)}${type}`;
  if (made?.kind === "pieces") {
    const { pieces } = made;
    shown = pieces.length === 1 ? (pieces[0]?.ll ?? "void") : `{ ${pieces.map(({ ll }) => ll).join(", ")} }`;
    pieces.forEach(({ ll, offset }, at) => {
      lines.push(`%r${at}.at = getelementptr inbounds i8, ptr %made, i64 ${offset}`, `%r${at} = load ${ll}, ptr %r${at}.at, align ${alignAt(Math.max(align, 8), offset)}`);
      if (pieces.length > 1) lines.push(`%all${at} = insertvalue ${shown} ${at === 0 ? "poison" : `%all${at - 1}`}, ${ll} %r${at}, ${at}`);
    });
    lines.push(`ret ${shown} ${pieces.length === 1 ? "%r0" : `%all${pieces.length - 1}`}`);
  } else lines.push(type === "void" ? "ret void" : `ret ${type} %given`);
  return `define ${visible(system)}${shown} @${fn.name}(${heads.join(", ")}) #0 {\n  ${lines.join("\n  ")}\n}`;
}

// How well a place is aligned that lies so far from an aligned one.
const alignAt = (align: number, offset: number): number => (offset === 0 ? align : Math.min(align, offset & -offset));

// What every library has besides its own functions. The text of an error belongs to the thread, so nobody waits for it.
export function libOwn(name: string, free: string, lastError: string, system: System): string[] {
  const mark = visible(system);
  return [
    `define ${mark}void @${name}_free(ptr %block) #0 {\n  call void @syn_lib_in()\n  call void ${free}(ptr %block)\n  call void @syn_lib_out()\n  ret void\n}`,
    `define ${mark}ptr @${name}_last_error() #0 {\n  %text = call ptr ${lastError}()\n  ret ptr %text\n}`,
  ];
}
