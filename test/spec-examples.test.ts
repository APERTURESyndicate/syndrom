import { describe, expect, test } from "bun:test";
import { lexFile } from "../compiler/src/lex/lexer.ts";
import { parseProgram } from "../compiler/src/parse/parser.ts";
import { checkSource } from "./check-source.ts";
import { fragments, hasSpec, programs, type Example } from "./spec-examples.ts";

// Paragraphs that are not Syndrom: a tree of files, .synx, the grammar itself, tables and continuations of a block.
const notCode = new Set([152, 359, 982, 1356, 1693, 1697, 2274, 2866, 2898, 2979, 2991, 3027, 3062]);
const isGrammar = (line: number): boolean => line >= 2690 && line < 2800;

function parse({ source }: Example): void {
  const { tokens, inspects } = lexFile("spec.synd", source);
  const program = parseProgram("spec.synd", tokens, inspects);
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if ("kind" in node && node.kind === "line" && "call" in node) {
      const { call, init } = node as { call: object; init?: object };
      if ("error" in call && (!init || "error" in init)) throw call.error;
    }
    for (const [key, value] of Object.entries(node)) if (key !== "tokens" && key !== "span") visit(value);
  };
  visit(program);
}

describe.skipIf(!hasSpec)("the examples of the specification parse", () => {
  test.each(programs().map((example): [string, Example] => [example.title, example]))("a program, %s", (_, example) => {
    parse(example);
  });

  const code = fragments().filter(({ line }) => !notCode.has(line) && !isGrammar(line));

  test("there are enough fragments for the check to mean something", () => {
    expect(code.length).toBeGreaterThan(130);
  });

  test.each(code.map((example): [string, Example] => [example.title, example]))("a fragment, %s", (_, example) => {
    const isWhole = /^(main|!script)/m.test(example.source);
    const script = { ...example, source: isWhole ? example.source : `!script\n${example.source}` };
    // `value add 1 2 + 3` is the mistake the specification demonstrates.
    if (example.line === 3220) expect(() => parse(script)).toThrow("E1101");
    else parse(script);
  });
});

test.each(programs().map((example): [string, Example] => [example.title, example]))("a program of the specification is checked, %s", (_, example) => {
  expect(checkSource(example.source).diags).toEqual([]);
});
