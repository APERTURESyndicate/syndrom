import { basename, isAbsolute, relative } from "node:path";
import type { Span } from "../diag.ts";
import type { Program } from "./collect.ts";

// The place that a message of a running program names. The same rules give the same file wherever they lie, so their places
// do not begin with a folder of this machine. Code that the compiler has written stands where the function is that it is for.
export function placeIn({ writtenLines, isInGame, root, modules }: Program, span: Span): Span {
  const own = writtenLines.get(span.file)?.[span.line - 1] ?? span;
  if (!isInGame || modules.some((module) => module.isStd && module.file === own.file)) return own;
  const way = relative(root, own.file).replaceAll("\\", "/");
  return { ...own, file: way.startsWith("..") || isAbsolute(way) ? basename(way) : way };
}
