// The colours of the editor against the lexer of the language: what is a word of the language, a number, a string or a
// comment has to be the same for both.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Glob } from "bun";
import { lexFile } from "../compiler/src/lex/lexer.ts";
import { reservedWords, unitSuffixes, type Token } from "../compiler/src/lex/token.ts";
import { type Grammar, Highlighter } from "./textmate.ts";

const root = join(import.meta.dir, "..");
const folder = join(root, "editors", "vscode");
const grammar = (await Bun.file(join(folder, "syntaxes", "syndrom.tmLanguage.json")).json()) as Grammar;
const highlighter = new Highlighter(grammar);

const wanted: Partial<Record<Token["kind"], RegExp>> = {
  // `:pass` is a marker, and a function or a file may be called `match`.
  kw: /^(keyword|constant\.language|storage|entity\.name\.(function|namespace))/,
  int: /^constant\.numeric/,
  float: /^constant\.numeric/,
  str: /^(string|storage\.type\.string)/,
  directive: /^keyword\.control\.directive/,
  id: /^(?!keyword\.(control|operator\.syndrom)|constant\.(numeric|language)|string|comment)/,
};

function* everyToken(tokens: Token[]): Generator<Token> {
  for (const token of tokens) {
    yield token;
    for (const part of token.parts ?? []) if (part.kind === "expr") yield* everyToken(part.tokens);
  }
}

// What the grammar takes for something else than the lexer.
function differences(file: string, source: string): string[] {
  const lines = source.split("\n");
  const scopes = highlighter.scopes(source);
  const found: string[] = [];
  for (const token of everyToken(lexFile(file, source).tokens)) {
    const rule = wanted[token.kind];
    if (!rule) continue;
    const { line, col } = token.span;
    const at = [...(lines[line - 1] ?? "")].slice(0, col - 1).join("").length;
    const scope = scopes[line - 1]?.[at]?.at(-1) ?? "";
    if (!rule.test(scope)) found.push(`${file}:${line}:${col} ${token.kind} \`${token.text}\` → ${scope}`);
  }
  return found;
}

const scopeAt = (source: string, mark: string): string => highlighter.scopes(source)[0]?.[source.indexOf(mark)]?.at(-1) ?? "";

describe("highlighting", () => {
  for (const pattern of ["conformance/run/**/*.synd", "conformance/std/**/*.synd", "std/**/*.synd", "self/**/*.synd"]) {
    test(`${pattern}: the words, numbers and strings are the same as in the lexer`, async () => {
      const wrong: string[] = [];
      let count = 0;
      for (const file of new Glob(pattern).scanSync(root)) {
        if (file.replaceAll("\\", "/").includes("/out/")) continue;
        wrong.push(...differences(file, (await Bun.file(join(root, file)).text()).replaceAll("\r\n", "\n")));
        count += 1;
      }
      expect(count).toBeGreaterThan(10);
      expect(wrong.slice(0, 20)).toEqual([]);
    }, 60_000);
  }

  test("all words of the language are coloured, and after a dot they are names", () => {
    for (const word of reservedWords) {
      expect(`${word}: ${scopeAt(`x ${word}`, word)}`).toMatch(/: (keyword|constant\.language|storage\.type)/);
      expect(`${word}: ${scopeAt(`x.${word}`, word)}`).not.toMatch(/: (keyword|constant|storage)/);
    }
    for (const unit of unitSuffixes.keys()) expect(scopeAt(`x 5_${unit}`, "5")).toStartWith("constant.numeric");
  });

  test("strings, interpolations and comments", () => {
    const text = 'print "a {name:safe "in"} \\n {{b}}" // rest "';
    expect(scopeAt(text, "a {")).toStartWith("string.quoted.double");
    expect(scopeAt(text, "name")).toStartWith("meta.embedded");
    expect(scopeAt(text, ":safe")).toStartWith("storage.modifier");
    expect(scopeAt(text, "in")).not.toBe("");
    expect(scopeAt(text, 'n"}')).toStartWith("string.quoted.double");
    expect(scopeAt(text, "\\n")).toStartWith("constant.character.escape");
    expect(scopeAt(text, "{{b")).toStartWith("constant.character.escape");
    expect(scopeAt(text, "rest")).toStartWith("comment.line");
    expect(scopeAt('x raw "a {b} \\" # c', "{b}")).toStartWith("string.quoted.double.raw");
    expect(scopeAt('x raw "a {b} \\" # c', "c")).toStartWith("comment.line");
    expect(highlighter.scopes('x """a\nif "b" {c}\n"""\nif c').map((line) => line[0]?.at(-1)?.split(".")[0])).toEqual(["source", "string", "string", "keyword"]);
    // A string that is not closed yet does not paint the rest of the file.
    expect(highlighter.scopes('x "a {b\nif c')[1]?.[0]?.at(-1)).toStartWith("keyword");
  });

  test("declarations", () => {
    expect(scopeAt("fn:pub:safe read path(str) -> str", "read")).toStartWith("entity.name.function");
    expect(scopeAt("fn:pub:safe read path(str) -> str", ":pub")).toStartWith("storage.modifier");
    expect(scopeAt("fn:pub:safe read path(str) -> str", "path")).toStartWith("variable.parameter");
    expect(scopeAt("fn:pub:safe read path(str) -> str", "str")).toStartWith("support.type");
    expect(scopeAt("\tfn + self other(Vec) -> Vec", "+")).toStartWith("entity.name.function");
    expect(scopeAt("struct:json Hero", "Hero")).toStartWith("entity.name.type");
    expect(scopeAt("type:pub Act func<int, unit>", "type")).toStartWith("storage.type");
    expect(scopeAt("type:pub Act func<int, unit>", "Act")).toStartWith("entity.name.type");
    expect(scopeAt('type Hero "Ann"', "type")).toStartWith("source");
    expect(scopeAt("use std/fs as files", "std")).toStartWith("entity.name.namespace");
    expect(scopeAt("\tundo hero, shop", "undo")).toStartWith("keyword.operator.word");
    expect(scopeAt("\trich hero with gold: 5", "with")).toStartWith("keyword.operator.word");
    expect(scopeAt("\tfor n in 0..20 step 10", "step")).toStartWith("keyword.operator.word");
    expect(scopeAt("\tstep hero", "step")).not.toStartWith("keyword");
    expect(scopeAt("\t:line 5", ":line")).toStartWith("variable.other");
    expect(scopeAt("LIMIT:const 5", "LIMIT")).toStartWith("variable.other.constant");
  });
});

describe("the files of the extension", () => {
  test("everything package.json refers to lies next to it", async () => {
    const manifest = await Bun.file(join(folder, "package.json")).json();
    const [language] = manifest.contributes.languages;
    const paths = [manifest.main, manifest.icon, language.icon.light, language.icon.dark, language.configuration, manifest.contributes.grammars[0].path, "README.md"];
    for (const path of paths) expect(`${path} ${await Bun.file(join(folder, path)).exists()}`).toBe(`${path} true`);
    expect(manifest.dependencies ?? {}).toEqual({});
    expect(manifest.version).toBe((await Bun.file(join(root, "package.json")).json()).version);
  });

  test("after a line with a block the indentation grows, after leaving it shrinks", async () => {
    const { onEnterRules, wordPattern } = await Bun.file(join(folder, "language-configuration.json")).json();
    const [deeper, back] = onEnterRules.map((rule: { beforeText: { pattern: string; flags: string } }) => new RegExp(rule.beforeText.pattern, rule.beforeText.flags));
    for (const line of ["fn f -> int", "\tif a == b", "\telse", "main", "\tmatch x", "\t\ttask", "struct:pub Name"]) expect(`${line} ${deeper.test(line)}`).toBe(`${line} true`);
    for (const line of ["\ttask work 5", "\tform 5", "\tmains 1", "x 5"]) expect(`${line} ${deeper.test(line)}`).toBe(`${line} false`);
    for (const line of ["\tret 5", "\tpass", "\tnext"]) expect(`${line} ${back.test(line)}`).toBe(`${line} true`);
    expect(back.test("\tpassed 5")).toBe(false);
    expect("при_вет x2".match(new RegExp(wordPattern.pattern, `${wordPattern.flags}g`))).toEqual(["при_вет", "x2"]);
  });
});
