// The edits that a message asks for, where there is only one way to read it. They are worked out from the message and
// the text it is about, so that the checks know nothing of them. self/fix.synd is the same.
import type { Diag } from "./diag.ts";

// A place in characters, counted as in a message, and what goes there. `note` says it to a person.
export type Fix = { line: number; col: number; len: number; text: string; note: string };

const spaceMessage = "a space at the start of a line: indent with Tab only";
const nameSign = /^[\p{XID_Continue}]$/u;

// ---- Tabs ----

type Shape = { line: number; lead: string; kind: "code" | "comment" | "more"; rest: string };

// What the scan has to remember from one line to the next.
type Open = { parens: number; triple: "" | "text" | "raw" };

// The end of a string that begins with `"` at `from`.
function stringEnd(signs: string[], from: number): number {
  const isRaw = signs.slice(0, from).join("").trimEnd().endsWith("raw");
  let braces = 0;
  for (let at = from + 1; at < signs.length; at++) {
    const sign = signs[at];
    if (isRaw) {
      if (sign === '"') return at + 1;
    } else if (sign === "\\") at++;
    else if (sign === "{" && signs[at + 1] === "{") at++;
    else if (sign === "{") braces++;
    else if (sign === "}" && braces > 0) braces--;
    else if (sign === '"' && braces === 0) return at + 1;
    else if (sign === '"') at = stringEnd(signs, at) - 1;
  }
  return signs.length;
}

function scan(signs: string[], from: number, open: Open): void {
  const isTriple = (at: number): boolean => signs[at] === '"' && signs[at + 1] === '"' && signs[at + 2] === '"';
  for (let at = from; at < signs.length; ) {
    const sign = signs[at];
    if (open.triple !== "") {
      if (isTriple(at)) {
        open.triple = "";
        at += 3;
      } else at += open.triple === "text" && sign === "\\" ? 2 : 1;
    } else if (sign === "#" || (sign === "/" && signs[at + 1] === "/")) return;
    else if (isTriple(at)) {
      open.triple = signs.slice(0, at).join("").trimEnd().endsWith("raw") ? "raw" : "text";
      at += 3;
    } else if (sign === '"') at = stringEnd(signs, at);
    else {
      if (sign === "(" || sign === "[") open.parens++;
      else if ((sign === ")" || sign === "]") && open.parens > 0) open.parens--;
      at++;
    }
  }
}

function shapesOf(lines: string[]): Shape[] {
  const open: Open = { parens: 0, triple: "" };
  return lines.flatMap((text, at): Shape[] => {
    const signs = [...text];
    if (open.triple !== "") {
      scan(signs, 0, open);
      return [];
    }
    const lead = /^[ \t]*/.exec(text)?.[0] ?? "";
    const rest = text.slice(lead.length);
    const isComment = rest.startsWith("//") || rest.startsWith("#");
    const kind = isComment ? "comment" : open.parens > 0 ? "more" : "code";
    scan(signs, lead.length, open);
    return rest === "" ? [] : [{ line: at + 1, lead, kind, rest }];
  });
}

function widthOf(lead: string, step: number): number {
  let width = 0;
  for (const sign of lead) width = sign === "\t" ? (Math.floor(width / step) + 1) * step : width + 1;
  return width;
}

function namedIndent(lead: string): string {
  if (lead === "") return "no indent";
  if (/^ +$/.test(lead)) return lead.length === 1 ? "1 space" : `${lead.length} spaces`;
  return "spaces and tabs";
}

const namedTabs = (count: number): string => (count === 0 ? "no indent" : count === 1 ? "a tab" : `${count} tabs`);

// Every line that is indented with spaces gets Tabs instead, by the depth of its block. Lines of a text in triple
// quotes stay, and one that goes on in brackets stands a Tab deeper than the line it belongs to. Nothing when a line
// steps back to a depth that no line above has.
function tabFixes(lines: string[]): Fix[] {
  const shapes = shapesOf(lines);
  const spaced = shapes.filter(({ kind, lead }) => kind === "code" && /^ +$/.test(lead)).map(({ lead }) => lead.length);
  const step = spaced.length > 0 ? spaced.reduce((least, one) => Math.min(least, one)) : 4;
  const depths = [0];
  let opening = 0;
  const fixes: Fix[] = [];
  for (const { line, lead, kind, rest } of shapes) {
    const width = widthOf(lead, step);
    let level = 0;
    if (kind === "code") {
      if (width > (depths.at(-1) ?? 0)) depths.push(width);
      while ((depths.at(-1) ?? 0) > width) depths.pop();
      if (depths.at(-1) !== width) return [];
      level = opening = depths.length - 1;
    } else if (kind === "more") {
      level = opening + (rest.startsWith(")") || rest.startsWith("]") ? 0 : 1);
    } else {
      level = width > (depths.at(-1) ?? 0) ? depths.length : depths.findLastIndex((depth) => depth <= width);
    }
    const tabs = "\t".repeat(level);
    if (!lead.includes(" ") || lead === tabs) continue;
    fixes.push({ line, col: 1, len: lead.length, text: tabs, note: `${namedIndent(lead)} -> ${namedTabs(level)}` });
  }
  return fixes;
}

// ---- One place ----

const replaced = (line: number, col: number, was: string, now: string): Fix => ({ line, col, len: [...was].length, text: now, note: `\`${was}\` -> \`${now}\`` });

// Where `word` stands as a whole word in `signs`, between `from` and `till`; nothing when it is there twice or not at all.
function placeOf(signs: string[], word: string, from: number, till: number): number | undefined {
  const wanted = [...word];
  const found: number[] = [];
  const joins = (inner: string | undefined, outer: string | undefined): boolean => nameSign.test(inner ?? "") && nameSign.test(outer ?? "");
  for (let at = from; at + wanted.length <= till; at++) {
    if (!wanted.every((sign, i) => signs[at + i] === sign)) continue;
    if (joins(wanted[0], signs[at - 1]) || joins(wanted.at(-1), signs[at + wanted.length])) continue;
    found.push(at);
  }
  return found.length === 1 ? found[0] : undefined;
}

// `; did you mean `count`?` after the name that is meant, which the message has named before.
function nearFix({ span, message }: Diag, signs: string[]): Fix | undefined {
  const parts = message.split("`");
  const at = parts.findIndex((part, i) => i % 2 === 0 && part.endsWith("did you mean "));
  const near = parts[at + 1];
  if (at < 0 || near === undefined || parts[at + 2] !== "?" + (parts[at + 2] ?? "").slice(1)) return undefined;
  for (let i = at - 1; i > 0; i -= 2) {
    const was = parts[i] ?? "";
    const from = span.col - 1;
    const found = was === "" ? undefined : placeOf(signs, was, from, Math.min(from + span.len, signs.length));
    if (found !== undefined) return was === near ? undefined : replaced(span.line, found + 1, was, near);
  }
  return undefined;
}

// Words of other languages that have one word of this one.
const statementWords = new Map([["println", "print"], ["puts", "print"], ["echo", "print"], ["foreach", "for"]]);

// `not x` is `!x` only when nothing after the operand could belong to it.
const soleOperand = /^[\p{XID_Start}_][\p{XID_Continue}.]*[ \t]*(?:$|\/\/|#|\)|and\b|or\b|else\b|,)/u;

function wordFix({ span, message }: Diag, signs: string[]): Fix | undefined {
  const { line, col } = span;
  const stands = (word: string): boolean => placeOf(signs, word, col - 1, Math.min(col - 1 + word.length, signs.length)) === col - 1;
  if (message === "`else if` is written as one word: `elif`") {
    const was = /^else[ \t]+if\b/.exec(signs.slice(col - 1).join(""))?.[0];
    return was === undefined ? undefined : { ...replaced(line, col, was, "elif"), note: "`else if` -> `elif`" };
  }
  const habit = /^Syndrom has no `(\w+)`: /.exec(message)?.[1];
  const other = habit === undefined ? undefined : statementWords.get(habit);
  if (habit !== undefined && other !== undefined) return stands(habit) ? replaced(line, col, habit, other) : undefined;
  const [, was, now] = /^`(\w+)` is written `([^`]+)` in Syndrom$/.exec(message) ?? [];
  if (was === undefined || now === undefined || !stands(was)) return undefined;
  if (was !== "not") return replaced(line, col, was, now);
  const after = signs.slice(col - 1 + was.length).join("");
  const blanks = /^[ \t]*/.exec(after)?.[0] ?? "";
  const operand = after.slice(blanks.length);
  if (!operand.startsWith("(") && !soleOperand.test(operand)) return undefined;
  return { ...replaced(line, col, was + blanks, now), note: "`not` -> `!`" };
}

// `&&` and `||`, with the spaces that a word needs around it.
function signFix({ span, message }: Diag, signs: string[]): Fix | undefined {
  const sign = /^invalid character `(&&|\|\|)`: /.exec(message)?.[1];
  const at = span.col - 1;
  if (sign === undefined || signs.slice(at, at + 2).join("") !== sign) return undefined;
  const word = sign === "&&" ? "and" : "or";
  const before = at > 0 && !/[ \t(]/.test(signs[at - 1] ?? "") ? " " : "";
  const after = /[ \t)]/.test(signs[at + 2] ?? " ") ? "" : " ";
  return { line: span.line, col: span.col, len: 2, text: before + word + after, note: `\`${sign}\` -> \`${word}\`` };
}

// `if x > 3:`, when nothing but a comment follows.
function colonFix({ span, message }: Diag, signs: string[]): Fix | undefined {
  if (message !== "`:` is not needed here: a new line indented with a Tab opens the block") return undefined;
  let at = span.col - 1;
  if (signs[at] !== ":" || !/^[ \t]*(?:$|\/\/|#)/.test(signs.slice(at + 1).join(""))) return undefined;
  while (at > 0 && /[ \t]/.test(signs[at - 1] ?? "")) at--;
  return { line: span.line, col: at + 1, len: span.col - at, text: "", note: "removed `:`" };
}

// Whether the line stands right in a function, in `main` or at the top, and not in a block inside of them.
function isInBody(lines: string[], line: number): boolean {
  const deep = (text: string): number => /^\t*/.exec(text)?.[0].length ?? 0;
  const level = deep(lines[line - 1] ?? "");
  if (level === 0) return true;
  const above = lines.slice(0, line - 1).findLast((text) => text.trim() !== "" && deep(text) < level);
  return /^\t*(?:main|fn)(?![\p{XID_Continue}])/u.test(above ?? "");
}

// `x = 5` where nothing has declared `x`. In an inner block the variable may be meant for the lines after it.
function equalsFix({ span, message }: Diag, lines: string[], signs: string[]): Fix | undefined {
  const isAsked = /^(?:a variable is declared|a module constant is written) without `=`: /.test(message) || /^unknown variable `[^`]+`: a declaration has no `=`$/.test(message);
  if (!isAsked || !isInBody(lines, span.line)) return undefined;
  const [, name, sign] = /^([\p{XID_Start}_]\p{XID_Continue}*)([ \t]*=[ \t]*)[^ \t=]/u.exec(signs.slice(span.col - 1).join("")) ?? [];
  if (name === undefined || sign === undefined) return undefined;
  return { line: span.line, col: span.col + [...name].length, len: sign.length, text: " ", note: "removed `=`" };
}

const isQuiet = (text: string): boolean => /^[ \t]*(?:$|\/\/|#|!)/.test(text);

// `use std/math` after the last `use`, or before the first line of code with the comment that belongs to it.
function useFix({ span, message }: Diag, lines: string[], signs: string[]): Fix | undefined {
  const added = /: add `use (std\/\w+)`/.exec(message)?.[1];
  const maybe = /; if it is a module, `use (std\/\w+)` brings it in$/.exec(message)?.[1];
  // Only a name that is asked for something is surely a module.
  const module = added ?? (maybe !== undefined && signs[span.col - 1 + span.len] === "." ? maybe : undefined);
  if (module === undefined || lines.some((text) => text.split(/[ \t]+/).slice(0, 2).join(" ") === `use ${module}`)) return undefined;
  const last = lines.findLastIndex((text) => text.startsWith("use "));
  let at = last + 1;
  let gap = "";
  if (last < 0) {
    const code = lines.findIndex((text) => !isQuiet(text));
    at = code < 0 ? 0 : code;
    while (at > 0 && /^(?:\/\/|#)/.test(lines[at - 1] ?? "")) at--;
    gap = "\n";
  }
  return { line: at + 1, col: 1, len: 0, text: `use ${module}\n${gap}`, note: `added \`use ${module}\`` };
}

// Whether the variable is given away for good: no loop around the line, and nothing below that names it again.
function isLastUse(lines: string[], line: number, name: string): boolean {
  const deep = (text: string): number => /^\t*/.exec(text)?.[0].length ?? 0;
  let level = deep(lines[line - 1] ?? "");
  for (let at = line - 2; at >= 0 && level > 0; at--) {
    const text = lines[at] ?? "";
    if (text.trim() === "" || deep(text) >= level) continue;
    level = deep(text);
    if (/^\t*(?:for|while|loop)\b/.test(text)) return false;
  }
  for (let at = line; at < lines.length; at++) {
    const text = lines[at] ?? "";
    if (text !== "" && deep(text) === 0) break;
    const signs = [...text];
    if (signs.some((_, from) => placeOf(signs, name, from, from + [...name].length) === from)) return false;
  }
  return true;
}

// The marker that the message asks for, after the argument.
function markFix({ span, message }: Diag, lines: string[], signs: string[]): Fix | undefined {
  const isMut = /is changed by the function: (?:the call|it) needs the `:mut` marker$/.test(message);
  if (!isMut && !/takes the value: write the `:own` marker(?: or pass a copy|$)/.test(message)) return undefined;
  const from = span.col - 1;
  if (signs[from - 1] === ".") return undefined;
  const path = /^[\p{XID_Start}_]\p{XID_Continue}*(?:\.[\p{XID_Start}_]\p{XID_Continue}*)*/u.exec(signs.slice(from).join(""))?.[0];
  if (path === undefined) return undefined;
  const end = from + [...path].length;
  if (/[.(:<]/.test(signs[end] ?? "") || (!isMut && !isLastUse(lines, span.line, path))) return undefined;
  const marker = isMut ? ":mut" : ":own";
  return { line: span.line, col: end + 1, len: 0, text: marker, note: `added \`${marker}\`` };
}

// The lines of a text as a message counts them: without the ends of lines and the BOM.
export const linesOf = (text: string): string[] => text.replace(/^\uFEFF/, "").split("\n").map((line) => line.replace(/\r$/, ""));

// What every message can be put right with, in the order of the messages. The first one about spaces brings the Tabs of
// the whole file, each of the others those of its own line.
export function fixesOf(diags: Diag[], textOf: (file: string) => string | undefined): Fix[][] {
  const pages = new Map<string, { lines: string[]; tabs?: Fix[] }>();
  return diags.map((diag) => {
    const { file, line } = diag.span;
    if (!file.endsWith(".synd")) return [];
    let page = pages.get(file);
    if (!page) pages.set(file, (page = { lines: linesOf(textOf(file) ?? "") }));
    if (diag.message === spaceMessage) {
      if (page.tabs) return page.tabs.filter((fix) => fix.line === line);
      return (page.tabs = tabFixes(page.lines));
    }
    const signs = [...(page.lines[line - 1] ?? "")];
    const fix =
      nearFix(diag, signs) ?? wordFix(diag, signs) ?? signFix(diag, signs) ?? colonFix(diag, signs) ?? equalsFix(diag, page.lines, signs) ?? useFix(diag, page.lines, signs) ?? markFix(diag, page.lines, signs);
    return fix ? [fix] : [];
  });
}

// ---- Putting them in ----

// The edits of one file that do not get in each other's way, in the order of the text. Two insertions at one place wait
// for the next check.
export function apart(fixes: Fix[]): Fix[] {
  const taken: Fix[] = [];
  for (const fix of [...fixes].sort((a, b) => a.line - b.line || a.col - b.col || a.len - b.len)) {
    const last = taken.at(-1);
    const isClear = !last || last.line !== fix.line || (fix.col >= last.col + last.len && fix.col !== last.col);
    if (isClear) taken.push(fix);
  }
  return taken;
}

// The ends of lines and the BOM stay as they are.
export function applied(text: string, fixes: Fix[]): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines = text.slice(bom.length).split("\n");
  for (const fix of [...fixes].reverse()) {
    const signs = [...(lines[fix.line - 1] ?? "")];
    signs.splice(fix.col - 1, fix.len, fix.text.replaceAll("\n", eol));
    lines[fix.line - 1] = signs.join("");
  }
  return bom + lines.join("\n");
}
