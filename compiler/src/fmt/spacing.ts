import type { Token } from "../lex/token.ts";

// What both the printer and the tree comparison need to know about a token.
export type Word = Pick<Token, "kind" | "text" | "spaceBefore">;

export const isSign = (word: Word | undefined, ...signs: string[]): boolean =>
  word?.kind === "op" && signs.includes(word.text);

// Only the spaces that the parser does not read are changed: inside brackets, around commas and around arrows.
export function hasSpace(previous: Word, word: Word): boolean {
  if (isSign(previous, "(", "[") || isSign(word, ")", "]", ",")) return false;
  return isSign(previous, ",", "->", "=>") || isSign(word, "->", "=>") || word.spaceBefore;
}
