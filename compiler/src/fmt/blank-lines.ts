import type { Token } from "../lex/token.ts";
import type { CodeLine, Line } from "./layout.ts";

const itemWords = new Set(["use", "fn", "struct", "enum", "trait", "impl", "extern", "test", "main"]);

// `ui Inspector world(World)`: `ui` is a word only there.
const isUi = ([first, second, , name]: Token[]): boolean => first?.text === "ui" && /^\p{Lu}/u.test((second?.text === ":" ? name : second)?.text ?? "");

const isCode = (line: Line): line is CodeLine => line.kind === "code";

function nextCode(lines: Line[], from: number): CodeLine | undefined {
  for (let at = from; at < lines.length; at++) {
    const line = lines[at];
    if (line && isCode(line)) return line;
  }
  return undefined;
}

// A comment indented with spaces goes where the code below it is.
function placeComments(lines: Line[]): void {
  lines.forEach((line, at) => {
    if (line.kind === "comment") line.indent ??= nextCode(lines, at)?.indent ?? 0;
  });
}

// One blank line at most, none at the start or the end of the file and none at the start of a block.
function dropBlanks(lines: Line[]): Line[] {
  const kept: Line[] = [];
  lines.forEach((line, at) => {
    const previous = kept.at(-1);
    if (line.kind !== "blank") kept.push(line);
    else if (previous && previous.kind !== "blank") {
      const opensBlock = isCode(previous) && (nextCode(lines, at)?.indent ?? 0) > previous.indent;
      if (!opensBlock) kept.push(line);
    }
  });
  if (kept.at(-1)?.kind === "blank") kept.pop();
  return kept;
}

const isTopStart = (line: Line): line is CodeLine =>
  isCode(line) && line.indent === 0 && !line.isContinued && !["elif", "else"].includes(line.words[0]?.text ?? "");

// In a script only items are declarations; elsewhere every top-level line is one.
function isDeclarationWithBody(unit: Line[], isScript: boolean): boolean {
  const [head] = unit;
  if (!head || !isCode(head)) return false;
  const [first] = head.words;
  const isDeclaration = (first?.kind === "kw" && itemWords.has(first.text)) || (first?.text === "bench" && head.words[1]?.kind === "str") || isUi(head.words) || (!isScript && first?.kind !== "directive");
  return isDeclaration && unit.some((line) => isCode(line) && !line.isContinued && line.indent > 0);
}

// The comments right above a declaration stay with it.
function separatorPlace(lines: Line[], start: number): number | undefined {
  let place = start;
  for (let at = start - 1; at >= 0; at--) {
    const line = lines[at];
    if (!line || line.kind === "blank") return undefined;
    if (line.kind === "code") return place;
    if (line.indent === 0 && place === at + 1) place = at;
  }
  return undefined;
}

function separate(lines: Line[], isScript: boolean): Line[] {
  const starts = lines.flatMap((line, at) => (isTopStart(line) ? [at] : []));
  const hasBody = starts.map((start, i) => isDeclarationWithBody(lines.slice(start, starts[i + 1]), isScript));
  // Directives are not declarations: what follows them may stay close.
  const isDirective = (start: number): boolean => {
    const line = lines[start];
    return line?.kind === "code" && line.words[0]?.kind === "directive";
  };
  const places = new Set(
    starts.flatMap((start, i) => {
      const isNeeded = i > 0 && (hasBody[i] || hasBody[i - 1]) && !isDirective(starts[i - 1] ?? 0);
      return isNeeded ? [separatorPlace(lines, start)] : [];
    }),
  );
  return lines.flatMap((line, at): Line[] => (places.has(at) ? [{ kind: "blank" }, line] : [line]));
}

export function arrangeBlanks(lines: Line[], isScript: boolean): Line[] {
  placeComments(lines);
  return separate(dropBlanks(lines), isScript);
}
