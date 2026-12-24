import Synx from "@aperturesyndicate/synx-format";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { DiagError, type Diag } from "../diag.ts";
import { findProjectRoot } from "../driver/project.ts";
import { complain } from "../voice.ts";
import { formatSource } from "./format.ts";

export type FmtOptions = {
  paths: string[];
  isCheck: boolean;
  onDiags: (diags: Diag[]) => void;
};

const skippedFolders = new Set(["node_modules", "out"]);

function listFolder(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isFile()) return entry.name.endsWith(".synd") ? [path] : [];
    const isSkipped = !entry.isDirectory() || skippedFolders.has(entry.name) || entry.name.startsWith(".");
    return isSkipped ? [] : listFolder(path);
  });
}

export function listPath(path: string, endings: string[]): string[] {
  const found = statSync(path, { throwIfNoEntry: false });
  if (!found) throw new Error(`there is no file ${path}`);
  if (found.isDirectory()) return listFolder(path).sort();
  if (!endings.includes(extname(path))) throw new Error(`${path}: a ${endings.join(" or ")} file is needed here`);
  return [path];
}

// `Synx.format` sorts keys and drops comments, so a file with comments is left alone.
export function formatSynx(file: string, source: string): string {
  const isComment = (line: string): boolean => /^\s*(#(?!!mode:)|\/\/)/.test(line);
  const reason = source.split("\n").some(isComment) ? "Synx.format would remove the comments" : undefined;
  const result = reason === undefined ? Synx.format(source) : source;
  const options = { basePath: dirname(resolve(file)) };
  const isSame = Bun.deepEquals(Synx.parse(source, options), Synx.parse(result, options), true);
  if (reason === undefined && isSame) return result;
  complain(`synd: ${file} is left as it is: ${reason ?? "Synx.format would change the value"}`);
  return source;
}

// A byte that is not UTF-8 must stop the command: writing the text back would replace it.
export function readText(file: string): string {
  const bytes = readFileSync(file);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw new Error(`${file}: the file is not UTF-8`, { cause: error });
  }
}

// Returns whether the file is not in the canonical form.
function formatFile(file: string, isCheck: boolean): boolean {
  const source = readText(file);
  const result = extname(file) === ".synx" ? formatSynx(file, source) : formatSource(file, source);
  if (result === source) return false;
  if (!isCheck) writeFileSync(file, result);
  console.log(file);
  return true;
}

function defaultFolder(): string {
  return relative(process.cwd(), findProjectRoot(process.cwd()) ?? process.cwd()) || ".";
}

// The exit code: 1 when a file failed, or with `--check` when one is not formatted.
export function runFmt({ paths, isCheck, onDiags }: FmtOptions): number {
  let hasFailed = false;
  const attempt = (work: () => void): void => {
    try {
      work();
    } catch (error) {
      hasFailed = true;
      if (error instanceof DiagError) onDiags(error.diags);
      else complain(`synd: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const files = new Map<string, string>();
  for (const path of paths.length > 0 ? paths : [defaultFolder()]) {
    attempt(() => listPath(path, [".synd", ".synx"]).forEach((file) => files.set(resolve(file), file)));
  }
  let changed = 0;
  for (const file of files.values()) attempt(() => void (changed += Number(formatFile(file, isCheck))));
  return hasFailed || (isCheck && changed > 0) ? 1 : 0;
}
