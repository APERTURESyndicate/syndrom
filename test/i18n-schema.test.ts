import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Diag } from "../compiler/src/diag.ts";
import { buildExe } from "../compiler/src/driver/build.ts";
import { openCatalog, type Opened } from "../compiler/src/locales/catalog.ts";
import { readLanguages } from "../compiler/src/locales/rules.ts";
import { stdFiles } from "../std/index.ts";
import { checkSource } from "./check-source.ts";
import { removeFolder } from "./remove.ts";

type Files = Record<string, string[]>;

const languages = readLanguages((stdFiles.windows["std/_i18n_data"] ?? "").split("\n").filter((line) => /^[a-z]{2,3}(-\w+)?\|/.test(line)));

// Reads the files as a folder `locales` of a program that takes in `used`.
function open(files: Files, used = "ru"): Opened {
  const sources = Object.entries(files).map(([tag, lines]) => ({ tag, file: `locales/${tag}.synx`, text: `${lines.join("\n")}\n` }));
  return openCatalog({ folder: "locales", isPackage: false, files: sources.toSorted((a, b) => (a.tag < b.tag ? -1 : 1)) }, used, languages);
}

function check(files: Files, used?: string): { errors: string[]; warnings: string[] } {
  const { diags, warnings } = open(files, used);
  const show = (list: Diag[]): string[] => list.map(({ code, span, message }) => `${code} ${span.file.split("/").pop()}:${span.line} ${message}`);
  return { errors: show(diags), warnings: show(warnings) };
}

const errorsOf = (files: Files, used?: string): string[] => check(files, used).errors;
const forms = ['  one "{n} piece"', '  few "{n} pieces"', '  many "{n} pieces"', '  other "{n} pieces"'];
const count = ["count", "  {n} plural", ...forms];
const englishCount = ["count", "  {n} plural", '  one "{n} piece"', '  other "{n} pieces"'];

describe("locale files", () => {
  test("the same keys and parameters", () => {
    expect(check({ ru: ['a "A {x}"', ...count], en: ['a "A {x}"', ...englishCount] })).toEqual({ errors: [], warnings: [] });
  });

  test("a missing translation is an error, with `{fallback}` a warning", () => {
    const ru = ['a "A"', 'b "B"', 'c "C"'];
    expect(errorsOf({ ru, en: ['a "A"'] })).toEqual(["E5001 en.synx:1 locales/en.synx: missing translations (2): b, c; add them, or allow taking them from another language with a `{fallback} ru` line at the top of the file"]);
    expect(check({ ru, en: ["{fallback} ru", 'a "A"', 'b ""'] })).toEqual({ errors: [], warnings: ["W5001 en.synx:1 locales/en.synx: missing translations (2), taken from ru: b, c"] });
  });

  test("a used file with `{fallback}` is checked against the end of its chain", () => {
    const files = { "de-AT": ["{fallback} de", 'a "Jänner"'], de: ['a "Januar"', 'b "Hallo"'] };
    expect(check(files, "de-AT")).toEqual({ errors: [], warnings: ["W5001 de-AT.synx:1 locales/de-AT.synx: missing translation, taken from de: b"] });
  });

  test("an extra key", () => {
    expect(errorsOf({ ru: ['play "Play"'], en: ['play "Play"', 'stop "Stop"'] })).toEqual(["E5001 en.synx:2 there is no key `stop` in locales/ru.synx: add it there or remove it here"]);
    expect(errorsOf({ ru: ['play "Play"'], en: ["{fallback} ru", 'plai "Play"'] })).toEqual(["E5001 en.synx:2 there is no key `plai` in locales/ru.synx; did you mean `play`?"]);
  });

  test("a fallback language that does not exist, and a cycle", () => {
    expect(errorsOf({ ru: ['a "A"'], en: ["{fallback} rr", 'a "A"'] })).toEqual(["E5001 en.synx:1 there is no fallback language `rr` next to it; did you mean `ru`?"]);
    const [error] = errorsOf({ ru: ['a "A"'], en: ["{fallback} de", 'a "A"'], de: ["{fallback} en", 'a "A"'] });
    expect(error).toBe("E5001 en.synx:1 fallback languages form a cycle: de → en → de");
  });

  test("parameters: extra, lost, of another format and type", () => {
    const errorOf = (ru: string, en: string): string | undefined => errorsOf({ ru: [`a "${ru}"`], en: [`a "${en}"`] })[0];
    expect(errorOf("{name}", "{nam}")).toBe("E5001 en.synx:1 `a`: there is no parameter {nam} in locales/ru.synx; did you mean `{name}`?");
    expect(errorOf("{name} and {age}", "{name}")).toBe("E5001 en.synx:1 `a`: the translation has lost the parameter {age}, which locales/ru.synx has");
    expect(errorOf("{x:currency EUR}", "{x:currency USD}")).toBe("E5001 en.synx:1 `a`: the parameter {x} is currency USD here, but currency EUR in locales/ru.synx");
    expect(errorOf("{x:number 2}", "{x:plain}")).toBeUndefined();
    expect(errorOf("{x:number} {x}", "{x:date} {x}")).toContain("the parameter {x} is date here, but without a mode in locales/ru.synx");
  });

  test("the plural forms are those the language has", () => {
    expect(errorsOf({ ru: ["count", "  {n} plural", '  one "{n}"', '  other "{n}"'] })).toEqual(["E5001 ru.synx:2 missing plural forms: few, many (language ru)"]);
    expect(errorsOf({ en: ["count", "  {n} plural", '  one "{n}"', '  few "{n}"', '  other "{n}"'] }, "en")).toEqual(["E5001 en.synx:4 the language en has no form `few`; there are: one, other"]);
    expect(errorsOf({ en: ["count", "  {n} plural", '  one "{n}"', '  some "{n}"', '  other "{n}"'] }, "en")[0]).toStartWith("E7001 en.synx:4 `some` is not a plural form");
    // Whole millions have a form of their own in French, `other` stands in for it.
    expect(errorsOf({ fr: ["count", "  {n} plural", '  one "{n}"', '  other "{n}"'] }, "fr")).toEqual([]);
    expect(errorsOf({ eo: ["count", "  {n} plural", '  one "{n}"', '  other "{n}"'] }, "eo")[0]).toContain("the library does not know the plural rules of the language eo");
  });

  test("`select` without `other` and a mixed choice", () => {
    expect(errorsOf({ ru: ["a", "  {who} select", '  he "He"'] })).toEqual(["E5001 ru.synx:2 `select` needs an `other` variant for everything that is not named"]);
    expect(errorsOf({ ru: ["a", "  {on} select", '  true "Yes"', '  false "No"'] })).toEqual([]);
    expect(errorsOf({ ru: ["a", "  {who} chose", '  other "He"'] })).toEqual(["E7001 ru.synx:2 `plural`, `ordinal` or `select` is expected after {who}"]);
  });

  test("the braces hold a name, not an expression", () => {
    const errorOf = (text: string): string | undefined => errorsOf({ ru: [`a "${text}"`] })[0];
    expect(errorOf("{1 + 2}")).toStartWith("E7001 ru.synx:1 `{1 + 2}`: the braces hold only a parameter name and a format");
    expect(errorOf("{name")).toContain("not closed");
    expect(errorOf("name}")).toContain("a lone `}`");
    expect(errorOf("{x:money}")).toContain("there is no format `money`");
    expect(errorOf("{x:currency рубли}")).toContain("write currency EUR");
    expect(errorOf("{x:number 2 3}")).toContain("is an unknown format");
    expect(errorOf("{{{name}}}")).toBeUndefined();
  });

  test("markers are not executed, wherever `!active` stands", () => {
    const active = (file: string): string => `E7001 ${file}.synx:1 this is a static file: markers such as \`:env\` do not work in it`;
    const secret = ["b:env SYNDROM_I18N_PROBE", "c:include locales/en.synx"];
    const heads = [["!active"], ["\uFEFF!active"], ['a "A"', "!active"], ['a "A"', "", "  !active  "], ["###", "note", "###", "!active"], ["#!mode:active"], ['a "A"', "// note", "#!mode:active"]];
    process.env.SYNDROM_I18N_PROBE = "from the environment";
    try {
      for (const head of heads) {
        expect(errorsOf({ ru: [...head, ...secret] })).toEqual([active("ru")]);
        expect(errorsOf({ ru: ['a "A"', 'b "B"'], en: [...head, ...secret] })).toEqual([active("en")]);
      }
      // Without !active a marker is a part of the key, and its value stays as it is written.
      expect(JSON.stringify([...(open({ ru: ['a:env "SYNDROM_I18N_PROBE"'] }).catalog?.main.messages ?? [])])).not.toContain("from the environment");
    } finally {
      delete process.env.SYNDROM_I18N_PROBE;
    }
  });

  test("the words !active in a text and in a comment are not a mode", () => {
    expect(errorsOf({ ru: ["# !active", "###", "!active", "###", 'a "!active"', "b |", "  !active", "  #!mode:active", "  !include x.synx"] })).toEqual([]);
  });

  test("!include", () => {
    const refusal = "this is a static file: `!include` does not work here";
    expect(errorsOf({ ru: ["!include ../secret.synx s", 'a "A"'] })).toEqual([`E7001 ru.synx:1 ${refusal}`]);
    expect(errorsOf({ ru: ['a "A"'], en: ['a "A"', "!include en.synx"] })).toEqual([`E7001 en.synx:1 ${refusal}`]);
  });

  test("long comments and strings are read quickly", () => {
    const from = performance.now();
    expect(errorsOf({ ru: [...Array.from({ length: 50_000 }, () => "# # // # x //"), 'a "A"'] })).toEqual([]);
    expect(errorsOf({ ru: ["# ".repeat(100_000), "// ".repeat(100_000), " ".repeat(100_000), 'a "A"'] })).toEqual([]);
    expect(errorsOf({ ru: [`a "${"x".repeat(100_000)}\u2028x"`] })).toEqual([]);
    expect(performance.now() - from).toBeLessThan(5_000);
  });

  test("non-texts, repeats and file names", () => {
    expect(errorsOf({ ru: ["a 5"] })[0]).toContain("a translation is text, put it in quotes");
    expect(errorsOf({ ru: ["a", "  - x", "  - y"] })[0]).toContain("but this is a list");
    expect(errorsOf({ ru: ['a "1"', 'b "2"', 'a "3"'] })).toEqual(["E2001 ru.synx:3 the key `a` is already above"]);
    expect(errorsOf({ ru: ['a "Number # one"'] })[0]).toContain("the quote is not closed");
    expect(errorsOf({ ru: ['a "A"'], EN: ['a "A"'] })[0]).toContain("the name of a file in the locales folder is a language tag");
    expect(errorsOf({ ru: ['a "A"'], no: ['a "A"'] })[0]).toContain("is now called `nb`");
  });
});

describe("translations in the program", () => {
  test("without std/i18n a file in locales is ordinary data", () => {
    const others = { "locales/ru.synx": "a 5\nb {x\n", "locales/en.synx": "zzz 1\n" };
    expect(checkSource("use locales/ru.synx as lang\nmain\n\tprint lang.a\n\tprint lang.b\n", others).diags).toEqual([]);
  });

  test("a file outside of the locales folder gives no keys", () => {
    const { diags } = checkSource("use config/app.synx as app\nuse std/i18n\nmain\n\tprint app.title\n\tprint (i18n.t app.title)\n", { "config/app.synx": 'title "Game"\n' });
    expect(diags.map(({ code, message }) => `${code} ${message}`)).toEqual(["E2101 config/app.synx is not a locale file: translations live in the `locales` folder, one file per language"]);
  });

  test("an environment variable does not get into the program", () => {
    const { diags, checked } = checkSource("use locales/ru.synx as lang\nuse std/i18n\nmain\n\tprint (i18n.t lang.a)\n", { "locales/ru.synx": 'a "A"\nb "B"\n', "locales/en.synx": 'a "A"\n!active\nb:env PATH\n' });
    expect(diags.map(({ code, span }) => `${code} ${span.file.split("/").pop()}`)).toEqual(["E7001 en.synx"]);
    expect(checked).toBeUndefined();
  });

  test("two folders speak the same languages", () => {
    const { diags } = checkSource("use locales/ru.synx as lang\nuse shop/locales/ru.synx as shop\nuse std/i18n\nmain\n\tprint (i18n.t lang.a)\n\tprint (i18n.t shop.a)\n", {
      "locales/ru.synx": 'a "A"\n',
      "locales/en.synx": 'a "A"\n',
      "shop/locales/ru.synx": 'a "B"\n',
    });
    expect(diags.map(({ code, message }) => `${code} ${message.replace(/the folder \S+shop/, "the folder shop")}`)).toEqual(["E5001 the folder shop/locales lacks en.synx, while another locales folder has these languages"]);
  });
});

describe("what gets into the program", () => {
  const buildTimeoutMs = 120_000;
  let dir = "";
  beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "synd-i18n-size-"))));
  afterAll(() => removeFolder(dir));

  async function build(name: string, lines: string[], locales: Record<string, string> = {}): Promise<Buffer> {
    for (const [tag, text] of Object.entries(locales)) await Bun.write(join(dir, name, "locales", `${tag}.synx`), text);
    const [source, exe] = [join(dir, name, "t.synd"), join(dir, name, "t.exe")];
    await Bun.write(source, `${lines.join("\n")}\n`);
    await buildExe(source, exe, { release: true });
    return readFileSync(exe);
  }

  test("only the languages of the translations", async () => {
    const program = await build("one", ["use locales/ru.synx as lang", "use std/i18n", "", "main", "\tprint (i18n.t lang.a)", "\tprint (i18n.month_name 1)"], { ru: 'a "Hello"\n', pl: 'a "Cześć"\n' });
    for (const text of ["Hello", "Cześć", "январь", "styczeń"]) expect([text, program.includes(text)]).toEqual([text, true]);
    for (const text of ["janvier", "Januar", "1月"]) expect([text, program.includes(text)]).toEqual([text, false]);
  }, buildTimeoutMs);

  test("nothing without std/i18n", async () => {
    const program = await build("none", ["use locales/ru.synx as lang", "", "main", "\tprint lang.a"], { ru: 'a "Hello"\n', pl: 'a "Cześć"\n' });
    expect(program.includes("Hello")).toBe(true);
    for (const text of ["Cześć", "январ", "January"]) expect([text, program.includes(text)]).toEqual([text, false]);
  }, buildTimeoutMs);
});
