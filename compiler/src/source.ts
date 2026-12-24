import { readFileSync } from "node:fs";
import { DiagError } from "./diag.ts";

// The BOM is left in the text: the lexer expects it there.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decode(bytes: Uint8Array): string | undefined {
  // UTF-16 without a BOM is valid UTF-8 byte for byte; a source starts with ASCII, so one of the first two is zero.
  if (bytes[0] === 0 || bytes[1] === 0) return undefined;
  try {
    return utf8.decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

// The one way to read a `.synd` file. `file` in the diagnostic is the path as given, with `/`.
export function readSource(path: string): string {
  const text = decode(readFileSync(path));
  if (text !== undefined) return text;
  const span = { file: path.replaceAll("\\", "/"), line: 1, col: 1, len: 0 };
  const message = "the file is not UTF-8 encoded: save it as UTF-8";
  throw new DiagError([{ code: "E1001", span, message }]);
}
