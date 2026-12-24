import { DiagError } from "../diag.ts";
import { lexFile } from "../lex/lexer.ts";
import { arrangeBlanks } from "./blank-lines.ts";
import { orderMarkers, printLine, splitLines } from "./layout.ts";
import { parseSource, treeText } from "./tree-text.ts";

function print(file: string, source: string): string {
  // CRLF inside a multi-line string reads as `\n` as well, so the meaning stays.
  const text = source.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const lines = splitLines(text, lexFile(file, text).tokens);
  orderMarkers(lines);
  const isScript = lines.some((line) => line.kind === "code" && line.words.some((word) => word.text === "!script"));
  return arrangeBlanks(lines, isScript)
    .map((line) => `${printLine(line)}\n`)
    .join("");
}

// Throws the diagnostics of a source that does not parse, and `fmt: …` instead of damaging a file.
export function formatSource(file: string, source: string): string {
  const before = treeText(parseSource(file, source));
  const result = print(file, source);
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
