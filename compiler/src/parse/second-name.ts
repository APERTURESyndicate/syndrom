import type { Token } from "../lex/token.ts";
import { isKw, isOp } from "./cursor.ts";
import type { Line } from "./lines.ts";

const plainTypes = new Set("int float bool str unit f32 f64 i8 i16 i32 i64 u8 u16 u32 u64".split(" "));
const isUpper = (name: string): boolean => /^\p{Lu}/u.test(name);

// The index after the bracket that closes the one at `from`; nothing when it is never closed.
function afterPair(tokens: Token[], from: number, open: string, close: string): number | undefined {
  let depth = 0;
  for (let at = from; at < tokens.length; at++) {
    if (isOp(tokens[at], open)) depth++;
    else if (isOp(tokens[at], close) && --depth === 0) return at + 1;
  }
  return undefined;
}

// `func<int, unit>` and `u32` are types whatever stands around them; `Hero` and `(Hero, Item)` may be values too.
function kindOf(given: Token[], isOwnType: (name: string) => boolean): "type" | "either" | "value" {
  const tokens = given[0]?.kind === "id" && ["ref", "mut"].includes(given[0].text) && given[1]?.spaceBefore ? given.slice(1) : given;
  const [first] = tokens;
  if (isKw(first, "fn")) return "type";
  if (isOp(first, "(")) {
    if (afterPair(tokens, 0, "(", ")") !== tokens.length || !tokens.some((token) => isOp(token, ","))) return "value";
    const isPlain = tokens.every((token) => token.kind === "id" || isKw(token, "unit") || isOp(token, "(", ")", ",", ".", "<", ">"));
    if (!isPlain) return "value";
    return tokens.some((token) => plainTypes.has(token.text) || isOp(token, "<")) ? "type" : "either";
  }
  if (first?.kind !== "id" && !isKw(first, "unit")) return "value";
  let end = 1;
  while (isOp(tokens[end], ".") && tokens[end]?.spaceBefore === false && tokens[end + 1]?.kind === "id") end += 2;
  const last = tokens[end - 1]?.text ?? "";
  if (end === tokens.length) return plainTypes.has(last) ? "type" : isUpper(last) && (isOwnType(last) || /\p{Ll}/u.test(last)) ? "either" : "value";
  const isGeneric = isOp(tokens[end], "<") && tokens[end]?.spaceBefore === false;
  return isGeneric && afterPair(tokens, end, "<", ">") === tokens.length ? "type" : "value";
}

// `type Act func<int, unit>` gives a type a second name. `type` is a good name for a variable as well, and a line is
// about one when a value follows: `type 5`, `type Hero "Ann"`, and `type Hero Sword`, where `Hero` is a type of the file.
export function isSecondName({ tokens }: Line, isOwnType: (name: string) => boolean): boolean {
  if (tokens[0]?.kind !== "id" || tokens[0].text !== "type") return false;
  let at = 1;
  while (isOp(tokens[at], ":") && tokens[at]?.spaceBefore === false) at += 2;
  const name = tokens[at];
  if (name?.kind !== "id" || !name.spaceBefore) return false;
  at++;
  if (isOp(tokens[at], "<") && tokens[at]?.spaceBefore === false) at = afterPair(tokens, at, "<", ">") ?? tokens.length;
  if (isOp(tokens[at], "=")) at++;
  if (!tokens[at]?.spaceBefore) return false;
  const kind = kindOf(tokens.slice(at), isOwnType);
  return kind === "type" || (kind === "either" && isUpper(name.text) && !isOwnType(name.text));
}
