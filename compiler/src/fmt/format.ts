import { DiagError } from "../diag.ts";
import { lexFile } from "../lex/lexer.ts";
import { arrangeBlanks } from "./blank-lines.ts";
import { dropArrows, orderMarkers, printLine, splitLines } from "./layout.ts";
import { parseSource, treeText } from "./tree-text.ts";

function print(file: string, source: string, isScript: boolean): string {
  // CRLF inside a multi-line string reads as `\n` as well, so the meaning stays.
  const text = source.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const lines = splitLines(text, lexFile(file, text).tokens);
  orderMarkers(lines);
  dropArrows(lines);
  return arrangeBlanks(lines, isScript)
    .map((line) => `${printLine(line)}\n`)
    .join("");
}

// Throws the diagnostics of a source that does not parse, and `fmt: …` instead of damaging a file.
export function formatSource(file: string, source: string): string {
  const program = parseSource(file, source);
  const before = treeText(program);
  // Without `main` the lines at the top run one after another, as those of a script do.
  const result = print(file, source, program.isScript || program.loose !== undefined);
  let after: string;
  try {
    after = treeText(parseSource(file, result));
  } catch (error) {
    if (!(error instanceof DiagError)) throw error;
    throw new Error(`fmt: ${file}: the code does not parse after formatting, the file is unchanged`, { cause: error });
  }
  if (after !== before) throw new Error(`fmt: ${file}: formatting would change the meaning, the file is unchanged`);
  return result;
}
