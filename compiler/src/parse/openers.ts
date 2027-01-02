// Lines that were to open a block but begin with a misspelled word or with one of another language. The reader takes
// such a line for a variable, and its mistake would show up in the lines below.
import type { Token } from "../lex/token.ts";
import { closestName } from "../sema/closest-name.ts";
import { isKw, isOp } from "./cursor.ts";
import type { Line } from "./lines.ts";

const openers = "main loop while for if elif else match struct enum trait impl select on_fail task unsafe extern test".split(" ");
const foreignWords: ReadonlyMap<string, string> = new Map([
  ["class", "struct"],
  ["interface", "trait"],
  ["func", "fn"],
  ["function", "fn"],
  ["def", "fn"],
  ["foreach", "for"],
  ["switch", "match"],
  ["elseif", "elif"],
  ["elsif", "elif"],
  ["return", "ret"],
]);
const codeWords = ["if", "while", "for", "loop", "match", "ret", "yield", "break", "next", "pass", "select", "defer", "fail", "recover", "on", "fn"];
const pairWords = ["none", "some", "ok", "err", "_"];

function hasOuter(tokens: Token[], ...ops: string[]): boolean {
  let depth = 0;
  return tokens.some((token) => {
    if (depth === 0 && isOp(token, ...ops)) return true;
    if (isOp(token, "(", "[")) depth++;
    if (isOp(token, ")", "]")) depth--;
    return false;
  });
}

// Where the word `step` of a loop over a range is; anywhere else it is a name like any other.
export function stepAt(tokens: Token[]): number | undefined {
  let depth = 0;
  let isRange = false;
  for (const [at, token] of tokens.entries()) {
    const last = tokens[at - 1];
    const isEnd = last !== undefined && (last.kind !== "op" || isOp(last, ")", "]"));
    if (isRange && depth === 0 && isEnd && token.kind === "id" && token.text === "step" && token.spaceBefore) return at;
    if (isOp(token, "(", "[")) depth++;
    if (isOp(token, ")", "]")) depth--;
    if (depth === 0 && isOp(token, "..", "..<")) isRange = true;
    // `(0..100).reverse`
    if (depth === 0 && token.text === "reverse" && isOp(tokens[0], "(") && hasOuter(tokens.slice(1, at), "..", "..<")) isRange = true;
  }
  return undefined;
}

// A line that a block of values cannot have: an operator, a name with its type, an arm of `match` with an action, a
// name alone or one with a block of its own.
function isCode({ tokens, children }: Line): boolean {
  const [first] = tokens;
  if (isKw(first, ...codeWords) || isOp(first, ":") || hasOuter(tokens, "=", "+=", "-=", "*=", "/=", "%=")) return true;
  const arrowAt = tokens.findIndex((token) => isOp(token, "->"));
  if (arrowAt >= 0) return pairWords.includes(first?.text ?? "") || isKw(tokens[arrowAt + 1], ...codeWords);
  if (tokens.some((token, at) => isOp(token, "(") && !token.spaceBefore && tokens[at - 1]?.kind === "id")) return true;
  return first?.kind === "id" && (tokens.length === 1 || children.length > 0);
}

export function misspelledOpener(word: string): string | undefined {
  const near = closestName(word, openers);
  return near && `unknown word \`${word}\`; did you mean \`${near}\`?`;
}

// What is wrong with the first word; nothing where the line may be read as it stands.
export function strangeOpener({ tokens, children }: Line): string | undefined {
  const [first, second, third] = tokens;
  const word = first?.text ?? "";
  const native = foreignWords.get(word);
  // Without a block it is a value: `found x in xs`.
  const isLoop = second?.kind === "id" && isKw(third, "in") && children.length > 0;
  // `map fn x(int) -> int`: the block is the body of that function. `word match n`: the branches are below.
  const isOverCode = children.some(isCode) && !tokens.some((token) => isKw(token, "fn", "match"));
  const isHead = ((native === "fn" && second?.kind === "id") || native === "elif") && children.length > 0;
  if (word === "try" && !second && children.length > 0) return "there is no `try` block: an error is caught by `on_fail` below the line that may not succeed";
  const isChoice = native === "match" && children.some((child) => hasOuter(child.tokens, "->"));
  if (native && (native === "ret" || isLoop || isOverCode || isHead || isChoice)) return `\`${word}\` is written \`${native}\` in Syndrom`;
  return isLoop || isOverCode ? misspelledOpener(word) : undefined;
}
