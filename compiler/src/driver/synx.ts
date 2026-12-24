import type { SynxObject, SynxValue } from "@aperturesyndicate/synx-format";
// The first half of `Synx.parse`: the package does not export it, and its second half carries the markers out, so that
// a file could read variables and other files of the computer that builds.
import { parseData } from "../../../node_modules/@aperturesyndicate/synx-format/dist/parser.js";

// The parser hangs the marks of an active file on its records as a property that is not listed.
function isMarked(value: SynxValue): boolean {
  if (typeof value !== "object" || value === null) return false;
  return Object.getOwnPropertyDescriptor(value, "__synx")?.enumerable === false || Object.values(value).some(isMarked);
}

// Data as it is written: `refuse` hears of what would make it depend on the computer.
export function readStaticSynx(text: string, refuse: (message: string) => never): SynxObject {
  const { root, mode, includes = [] } = parseData(text, { nondeterministicHints: false });
  // `!active` alone changes nothing: it is the marks beside the keys that would be carried out.
  if (mode === "active" && isMarked(root)) refuse("this is a static file: markers such as `:env` do not work in it");
  if (includes.length > 0) refuse("this is a static file: `!include` does not work here");
  return root;
}
