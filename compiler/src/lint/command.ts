import { resolve } from "node:path";
import { sortDiags, type Diag } from "../diag.ts";
import { listPath, readText } from "../fmt/command.ts";
import { lexFile } from "../lex/lexer.ts";
import { parseProgram } from "../parse/parser.ts";
import type { Module } from "../sema/defs.ts";
import { lintFile } from "./rules.ts";

// Looks through the files and folders; `modules` are those of the program that has been checked before.
export function lintPaths(paths: string[], modules: Module[]): Diag[] {
  const known = new Map(modules.map((module) => [resolve(module.file), module]));
  const files = new Map(paths.flatMap((path) => listPath(path, [".synd"])).map((file) => [resolve(file), file.replaceAll("\\", "/")]));
  return [...files].flatMap(([full, file]) => {
    const source = readText(file);
    const module = known.get(full);
    const { tokens } = lexFile(file, source);
    const ast = module?.ast ?? parseProgram(file, tokens);
    const found = lintFile({ source, tokens, ast, ...(module && { module }) });
    return sortDiags(found.map((diag) => ({ ...diag, span: { ...diag.span, file } })));
  });
}
