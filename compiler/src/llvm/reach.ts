// What the tests of a finished program reach: the functions, the constants and the files in the program, all the way down.
// The text for LLVM has every one of them, also those that a contract, a closure or the end of a value leads to, and the
// names of its constants are hashes of what is in them. So when everything that a test reaches has the same text again,
// the test does the same again. self/llvm/reach.synd does this too.
import { createHash } from "node:crypto";
import { namesIn, readProgram, withoutPlace, type Piece } from "./split.ts";

export type Reached = {
  // Of all that the test reaches. Lines of the source do not count: a line more above moves everything below.
  sum: string;
  // Whether it takes nothing from outside that may be different the next time.
  isCalm: boolean;
};

// The names of places: `@"at main.synd:12:3"` and `@"deep drop<Hero> at main.synd:4:2"`.
const places = /@"(?:at|deep) [^"\n]*"/g;
const isPlace = (name: string): boolean => /^@"(?:at|deep) /.test(name);

// The runner asks these for the values of a test, and there a variable of the environment says what the runner wants.
const triesHome = "std/core/_tries";
const isEnv = (name: string): boolean => name.startsWith('@"_os_env#');

// `_test_start` finds out which test it is to be, and `_try_more` goes on to the next values.
const runner = '@"_test_start#0"';
const tries = '@"_try_more#0"';

export function reachTests(ll: string, tests: { isTried: boolean }[], calm: Set<string>): Reached[] {
  const pieces = new Map<string, Piece>();
  const known = new Map<string, { uses: string[]; sum: string }>();
  readProgram(ll, (piece) => void pieces.set(piece.name, piece));
  const look = ({ name, kind, text, home }: Piece): { uses: string[]; sum: string } => {
    const found = known.get(name);
    if (found) return found;
    const own = kind === "function" ? withoutPlace(text) : text;
    const uses = namesIn(own).filter((one) => one !== name && pieces.has(one) && !isPlace(one) && !(home === triesHome && isEnv(one)));
    // A test is called by its number, and that says nothing.
    const sum = createHash("sha256").update(own.replace(name.startsWith("@test.") ? name : "", "").replace(places, "@at")).digest("hex");
    const made = { uses, sum };
    known.set(name, made);
    return made;
  };
  const sumOf = (piece: Piece): string => look(piece).sum;
  const runnerSum = [runner, tries].map((name) => pieces.get(name)).map((piece) => (piece ? sumOf(piece) : ""));
  return tests.map(({ isTried }, at): Reached => {
    const seen = new Set([`@test.${at}`]);
    const hash = createHash("sha256").update(`${runnerSum[0]} ${isTried ? runnerSum[1] : ""}\n`);
    let isCalm = true;
    for (const name of seen) {
      const piece = pieces.get(name);
      if (!piece) continue;
      if (piece.kind === "declaration") isCalm &&= name.startsWith("@llvm.") || name.startsWith("@blob.") || calm.has(name.slice(1));
      const { uses, sum } = look(piece);
      hash.update(`${name.startsWith("@test.") ? "" : name} ${sum}\n`);
      for (const use of uses) seen.add(use);
    }
    return { sum: hash.digest("hex"), isCalm };
  });
}
