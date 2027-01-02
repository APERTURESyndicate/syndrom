import type { Token } from "../lex/token.ts";
import { sortMarkers } from "./markers.ts";
import { hasSpace, isSign } from "./spacing.ts";

export type CodeLine = {
  kind: "code";
  indent: number;
  words: Token[];
  comment?: string;
  // The line goes on inside a bracket that is still open.
  isContinued: boolean;
};

// `indent` is unknown for a comment that was indented with spaces.
export type Line = CodeLine | { kind: "comment"; indent?: number; text: string } | { kind: "blank" };

const layoutKinds = new Set(["nl", "indent", "dedent", "eof"]);

export function formatComment(comment: string): string {
  const text = comment.replace(/[ \t]+$/, "");
  const sign = text.startsWith("//") ? "//" : "#";
  const rest = text.slice(sign.length);
  const keeps = rest === "" || /^[\s?!]/.test(rest) || rest.startsWith(sign.charAt(0));
  return keeps ? text : `${sign} ${rest}`;
}

// Splits the text into printed lines. Between two tokens there are only blanks, line breaks and comments.
class Splitter {
  private readonly lines: Line[] = [];
  // The indent of the line that opened each bracket which is still open.
  private readonly open: number[] = [];
  private current: CodeLine | undefined;

  run(text: string, tokens: Token[]): Line[] {
    const chars = Array.from(text);
    const starts = [0];
    chars.forEach((char, at) => {
      if (char === "\n") starts.push(at + 1);
    });
    let end = 0;
    for (const token of tokens) {
      if (layoutKinds.has(token.kind)) continue;
      const start = (starts[token.span.line - 1] ?? 0) + token.span.col - 1;
      const length = token.kind === "str" ? Array.from(token.text).length : token.span.len;
      // The source of the token, not its `text`: names there are normalized to NFC.
      this.add({ ...token, text: chars.slice(start, start + length).join("") }, chars.slice(end, start).join(""));
      end = start + length;
    }
    this.readGap(chars.slice(end).join("").split("\n"));
    return this.lines;
  }

  private add(token: Token, gap: string): void {
    const parts = gap.split("\n");
    if (parts.length > 1 || !this.current) {
      const indent = parts.pop() ?? "";
      this.readGap(parts);
      this.current = this.startLine(token, indent.length);
      this.lines.push(this.current);
    }
    this.current.words.push(token);
    if (isSign(token, "(", "[")) this.open.push(this.current.indent);
    else if (isSign(token, ")", "]")) this.open.pop();
  }

  private startLine(first: Token, tabs: number): CodeLine {
    const opener = this.open.at(-1);
    const isClosing = isSign(first, ")", "]");
    const indent = opener === undefined ? tabs : opener + (isClosing ? 0 : 1);
    return { kind: "code", indent, words: [], isContinued: opener !== undefined };
  }

  // The rest of the current line, if there is one, and then whole lines.
  private readGap(parts: string[]): void {
    if (this.current) {
      const comment = (parts.shift() ?? "").trim();
      if (comment) this.current.comment = formatComment(comment);
    }
    for (const part of parts) {
      const comment = part.replace(/^[ \t]+/, "");
      if (!comment) this.lines.push({ kind: "blank" });
      else this.lines.push(this.commentLine(part.slice(0, part.length - comment.length), comment));
    }
  }

  private commentLine(indent: string, comment: string): Line {
    const text = formatComment(comment);
    const opener = this.open.at(-1);
    if (opener !== undefined) return { kind: "comment", indent: opener + 1, text };
    return indent.includes(" ") ? { kind: "comment", text } : { kind: "comment", indent: indent.length, text };
  }
}

export function splitLines(text: string, tokens: Token[]): Line[] {
  return new Splitter().run(text, tokens);
}

// `some x ->` with a block below is written without the arrow, like any other block.
export function dropArrows(lines: Line[]): void {
  const code = lines.filter((line) => line.kind === "code");
  code.forEach((line, at) => {
    const next = code[at + 1];
    if (isSign(line.words.at(-1), "->") && next && !next.isContinued && next.indent > line.indent) line.words.pop();
  });
}

// Markers are reordered in the lines that declare something; a field is told by the `struct` above it.
export function orderMarkers(lines: Line[]): void {
  let isStruct = false;
  for (const line of lines) {
    if (line.kind !== "code" || line.isContinued) continue;
    if (line.indent === 0) isStruct = line.words[0]?.text === "struct";
    line.words = sortMarkers(line.words, isStruct && line.indent === 1);
  }
}

export function printLine(line: Line): string {
  if (line.kind === "blank") return "";
  const tabs = "\t".repeat(line.indent ?? 0);
  if (line.kind === "comment") return tabs + line.text;
  const code = line.words.map((word, at) => {
    const previous = line.words[at - 1];
    return previous && hasSpace(previous, word) ? ` ${word.text}` : word.text;
  });
  return tabs + code.join("") + (line.comment ? ` ${line.comment}` : "");
}
