// The advice "add `use std/text`" is given from a list, which has to say what the library really has.
import { expect, test } from "bun:test";
import { addedMethods } from "../compiler/src/sema/closest-name.ts";
import { stdFiles } from "../std/index.ts";

const heads: Record<string, string> = { str: "impl str", int: "impl<T:_Int> T" };

test.each(Object.entries(addedMethods))("the methods that modules add to %s", (type, { module, names }) => {
  const lines = (stdFiles.windows[module] ?? "").split("\n");
  const at = lines.indexOf(heads[type] ?? "");
  expect(at).toBeGreaterThan(0);
  const end = lines.findIndex((line, i) => i > at && /^[^\t/]/.test(line));
  const found = lines.slice(at, end < 0 ? undefined : end).flatMap((line) => /^\tfn:pub\S* (\w+) self/.exec(line)?.[1] ?? []);
  // `trim` is in the language too, and the module adds another shape of it.
  expect([...new Set(found)].filter((name) => name !== "trim").sort()).toEqual([...names].sort());
});
