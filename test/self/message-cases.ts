// Folders `locales`, right and wrong, and calls of i18n.t and i18n.get: `self/locales` has to read them as the compiler in
// TypeScript does.
export type Files = Record<string, string[]>;
export type Case = { files: Files; main: string[]; uses: string[] };
const forms = ['  one "{n} piece"', '  few "{n} pieces"', '  many "{n} pieces"', '  other "{n} pieces"'];
const count = ["count", "  {n} plural", ...forms];
const englishCount = ["count", "  {n} plural", '  one "{n} piece"', '  other "{n} pieces"'];
export const messageCases: Case[] = [];
const files = (all: Files, main: string[] = ["\tpass"], uses = ["use locales/ru.synx as lang"]): void =>
  void messageCases.push({ files: all, main, uses: [...uses, "use std/i18n"] });
files({ ru: ['a "A {x}"', ...count], en: ['a "A {x}"', ...englishCount] }, ["\tprint (i18n.t lang.a x 5)", "\tprint (i18n.t lang.count n 5)"]);
const ru = ['a "A"', 'b "B"', 'c "C"'];
files({ ru, en: ['a "A"'] });
files({ ru, en: ["{fallback} ru", 'a "A"', 'b ""'] }, ["\tprint (i18n.t lang.a)", "\tprint (i18n.t lang.b)"]);
files({ "de-AT": ["{fallback} de", 'a "Jänner"'], de: ['a "Januar"', 'b "Hallo"'] }, ["\tprint (i18n.t lang.a)", "\tprint (i18n.t lang.b)"], ["use locales/de-AT.synx as lang"]);
files({ ru: ['play "Play"'], en: ['play "Play"', 'stop "Stop"'] });
files({ ru: ['play "Play"'], en: ["{fallback} ru", 'plai "Play"'] });
files({ ru: ['a "A"'], en: ["{fallback} rr", 'a "A"'] });
files({ ru: ['a "A"'], en: ["{fallback} xxxxx", 'a "A"'] });
files({ ru: ['a "A"'], en: ["{fallback} de", 'a "A"'], de: ["{fallback} en", 'a "A"'] });
files({ ru: ['a "A"'], en: ["{fallback} en", 'a "A"'] });
files({ ru: ['a "A"'], en: ["{fallback} 5", 'a "A"'] });
files({ ru: ['a "A"', "{fallback} en"], en: ['a "A"', 'b "B"'] });
for (const [a, b] of [["{name}", "{nam}"], ["{name} and {age}", "{name}"], ["{x:currency EUR}", "{x:currency USD}"], ["{x:number 2}", "{x:plain}"], ["{x:number} {x}", "{x:date} {x}"], ["{x:date long} {x:time}", "{x:datetime short medium}"], ["{x:percent 1}", "{x:percent}"], ["{x:currency EUR} {x:currency USD}", "{x:currency USD} {x:currency EUR}"], ["{abc}", "{zzzzzz}"]]) files({ ru: [`a "${a}"`], en: [`a "${b}"`] });
const numbered = (lines: string[]): string[] => lines.map((line, at) => `k${at} ${line}`);
const quoted = (texts: string[]): string[] => numbered(texts.map((text) => `"${text}"`));
files({ ru: quoted(["{1 + 2}", "{name", "name}", "{x:money}", "{x:currency рубли}", "{x:number 2 3}", "{}", "{:number}", "{x:}", "{x: }", "{x:date nope}", "{x:datetime a b}", "{x:datetime long long long}", "{x:plain 2}", "{x:number 22}", "{x:currency}", "{x:currency EUR USD}", "{x :number}", "{ x}", "{1x}", "\u{1}a", "a\u{85}b", "{नमस्ते}"]) });
files(
  { ru: quoted(["a\tb", "{{", "}}", "{{x}}", "{{{x}}}", "{x:datetime long}", "{x:time}", "{имя_1}", "{_x}", "{x²}", "{x}{y}{x}", "ä̈{ä}", "{ὼ}", "{x:number  2 }", "{x:percent 1} {x:plain}", "{x:currency EUR}"]) },
  ["\tprint (i18n.t lang.k3)", "\tprint (i18n.t lang.k4 x 5)", "\tprint (i18n.t lang.k5 x time.now)", "\tprint (i18n.t lang.k7 имя_1 5)", "\tprint (i18n.t lang.k10 y 5 x 6)", "\tprint (i18n.t lang.k14 x 5)"],
  ["use locales/ru.synx as lang", "use std/time"],
);
files({ ru: ["count", "  {n} plural", '  one "{n}"', '  other "{n}"'] });
files({ en: ["count", "  {n} plural", '  one "{n}"', '  few "{n}"', '  other "{n}"'] }, ["\tpass"], ["use locales/en.synx as lang"]);
files({ en: ["count", "  {n} plural", '  one "{n}"', '  some "{n}"', '  other "{n}"'] }, ["\tpass"], ["use locales/en.synx as lang"]);
files({ en: ["count", "  {n} ordinal", '  one "{n}st"', '  two "{n}nd"', '  few "{n}rd"', '  12 "{n}!"', '  0 "zero"', '  other "{n}th"'] }, ["\tprint (i18n.t lang.count n 4)"], ["use locales/en.synx as lang"]);
files({ en: ["count", "  {n} plural", '  0 "no"', '  00 "{n}"', '  other "{n}"', '  one "x"'] }, ["\tpass"], ["use locales/en.synx as lang"]);
files({ fr: ["count", "  {n} plural", '  one "{n}"', '  other "{n}"'] }, ["\tprint (i18n.t lang.count n 4)"], ["use locales/fr.synx as lang"]);
files({ eo: ["count", "  {n} plural", '  one "{n}"', '  other "{n}"'] }, ["\tpass"], ["use locales/eo.synx as lang"]);
files({ ar: ["count", "  {n} plural", '  one "{n}"', '  other "{n}"'] }, ["\tpass"], ["use locales/ar.synx as lang"]);
files({ ja: ["count", "  {n} plural", '  other "{n}"'] }, ["\tprint (i18n.t lang.count n 4)"], ["use locales/ja.synx as lang"]);
files({ "pt-BR": ["count", "  {n} plural", '  one "{n}"', '  other "{n}"'], "zh-Hant-TW": ["count", "  {n} plural", '  other "{n}"'] }, ["\tprint (i18n.t lang.count n 4)"], ["use locales/pt-BR.synx as lang"]);
files({ ru: ["a", "  {who} select", '  he "He"'] });
files({ ru: ["a", "  {yes} select", '  true "Yes"', '  false "No"'] }, ["\tprint (i18n.t lang.a yes true)", "\tprint (i18n.t lang.a yes 5)"]);
files({ ru: ["a", "  {yes} select", '  true "Yes"', '  false "No"'] }, ["\tprint (i18n.t lang.a yes true)"]);
files({ ru: ["a", "  {who} chose", '  other "He"'] });
files({ ru: ["a", "  {who} 5", '  other "He"'] });
files({ ru: ["a", "  {who there} select", '  other "He"'] });
files({ ru: ["a", "  {who} select", "  {n} plural", '  other "He"'] });
files({ ru: ["a", "  {who} select", `  ${"x".repeat(61)} "Он"`, '  other "He"'] });
files({ ru: ["a", "  {who} select", ...Array.from({ length: 61 }, (_, i) => `  k${i} "Он"`), '  other "He"'] });
files({ ru: ["a", "  {who} select", "  he", "    {n} plural", ...forms.map((one) => `  ${one}`), '  other "Он {who}"'] }, ["\tprint (i18n.t lang.a who \"he\" n 5)"]);
files({ ru: ["a", "  {who} select", "  he", "    x \"1\"", '  other "Он {who}"'] });
files({ ru: ["a {b}", "{c} plural", '{d}e "x"'] });
files({ ru: ["!active", 'a "A"', "b:env HOME"] });
files({ ru: ["\uFEFF!active", 'a "A"'] });
files({ ru: ["\uFEFFa \"А\"", 'a "Б"', "b", '  c "{"'] });
files({ ru: ["###", "note", "###", "#!mode:active"] });
files({ ru: ["# !active", "###", "!active", "###", 'a "!active"', "b |", "  !active", "  #!mode:active", "  !include x.synx"] }, ["\tprint (i18n.t lang.b)"]);
files({ ru: ["!include ../secret.synx s", 'a "A"'] });
files({ ru: ['a "A"'], en: ['a "A"', "!include en.synx"] });
files({ ru: numbered(["5", "5.5", "true", "null", "-0.0", "9007199254740993", "", '"a # b"', '"a" b', '"a']) });
const values = ["1e3", "1.0e21", "~", "12345678901234567890123", "[]", "0x10", "1_000", ".5", '""', "''", '"', "привет мир", 'a"', '"a\\nb"', "(x)", '"  a  "'];
files({ ru: numbered(values) }, values.map((_, at) => `\tprint (i18n.t lang.k${at})`));
files({ ru: ["a", "  - x", "  - y"] });
files({ ru: ["a[type:str] 5", "b(x) \"y\"", "c:env HOME", "d:list a, b"] });
files({ ru: ['a "1"', 'b "2"', 'a "3"'] });
files({ ru: ["a", '  b "1"', '  b "2"', "c", '  b "2"', "a", '  d "1"'] });
files({ ru: ['a "A"'], EN: ['a "A"'] });
files({ ru: ['a "A"'], no: ['a "A"'], "no-NO": ['a "A"'], iw: ['a "A"'], in: ['a "A"'] });
files({ ru: ['a "A"'], "en-us": ['a "A"'], "en-US-x": ['a "A"'], "es-419": ['a "A"'], "zh-Hant": ['a "A"'] });
files({ ru: ["5 \"пять\"", "2 \"два\"", "b \"B\"", "1", "  9 \"x\"", "  z \"x\"", "  3 \"x\"", "01 \"y\"", "4294967295 \"y\"", "4294967294 \"y\"", "-1 \"q\""] }, ["\tprint (i18n.t lang.5)", "\tprint (i18n.t lang.1.9)", "\tprint (i18n.t lang.\"01\")"]);
files({ ru: ["a |", "  one", "    two", "", "  three {x}", "b |", "  z", "c \"x\""] }, ["\tprint (i18n.t lang.a x 5)"]);
files({ ru: ["a", "\tb \"x\"", "\tc", "\t\td \"y\""] }, ["\tprint (i18n.t lang.a.c.d)"]);
files({ ru: [`a "${Array.from({ length: 61 }, (_, i) => `{p${i}}`).join("")}"`] });
files({ ru: ["a", "  {n} select", '  other "{n:number}"'], en: ["a", "  {n} plural", '  one "x"', '  other "{n}"'] });
files({ ru: ['a "{n:date}"'], en: ["a", "  {n} plural", '  one "x"', '  other "{n:date}"'] });
files({ ru: ["a", '  b "x"', "z"], en: ["a", '  b "x"', "z"] }, ["\tprint (i18n.t lang.a)"]);
files({ ru: ["a |", "  one {x", "  } {y:number", "  2}", "b |", "  {x: number 2 }"] }, ["\tprint (i18n.t lang.a)"]);
files({ ru: ["a |", "  one {x:number", "  2}"] }, ["\tprint (i18n.t lang.a)"]);
files({ ru: ["a", "  - {", "b \"{\"\r", "c |\r", "  one\r", "  two {x}\r", "c 5\r"] }, ["\tprint (i18n.t lang.c)"]);
files({ ru: ["q \"x\"", "x\u00a0b \"x\"", "x\u00a0c \"x\"", "a\u00a0b \"{\"", "\u00a0c \"{\"", "d\tb \"{\"", "e[x]y  z \"{\"", "[k] \"{\"", ":k \"{\"", "(k) \"{\""] });
files({ ru: ['"a b" "{"', "'c' \"{\"", "a.b \"{\"", "a", "  b \"{\""] });
files({ ru: ["a \"😀{x}\"", "  b \"😀 {\"", "ключ \"{y\""] });
files({ ru: ["", "", "  a \"{\"", " b \"{\"", "c \"{\""] });
files({ ru: [] }, ["\tprint (i18n.t lang.a)"]);
files({ ru: ["# only"], en: ["a \"x\""] }, ["\tprint (i18n.get:safe \"a\" or \"?\")"]);
// The calls.
const good: Files = { ru: ['a "A"', 'hello "Привет, {name}, {n:number}, {d:date}"', "ui", '  play "Играть"', '  "sign-in" "Войти"', '  x-y "Войти"', "  empty", ...count.map((one) => `  ${one}`), "who", "  {yes} select", '  true "Yes"', '  false "No"', "word", "  {w} select", '  a "1"', '  other "2"'] };
const lang = ["use locales/ru.synx as lang", "use std/time"];
const calls = (all: string[]): void => files(good, ["\twho 5", '\ttext "a"', ...all.map((line) => `\tprint (${line})`), "\tprint who", "\tprint text"], lang);
calls([
  "i18n.t lang.ui.play", 'i18n.t lang.ui."x-y"', 'i18n.t lang.hello name "A" n 5 d time.now', 'i18n.t lang.hello name: "A" n: 5 d: time.now', 'i18n.t lang.hello n 5 d time.now name "A"',
  "i18n.t lang.hello name time.now n 5 d time.now", "i18n.t lang.hello name [1] n 5.5 d time.now", "i18n.t lang.hello name text n who d time.now", "i18n.t lang.who yes true", 'i18n.t lang.word w "a"', "i18n.t lang.word w 5",
  "i18n.t lang.ui.count n who", "i18n.t lang.ui.count n who:own", 'i18n.get:safe "ui.play" or "?"', 'i18n.get:safe "ui.play" name "A" n 5 or "?"', 'i18n.get:safe text or "?"', 'i18n.get:safe text name [1] or "?"',
]);
calls([
  "i18n.t", "i18n.t 5", 'i18n.t "a"', "i18n.t lang", "i18n.t lang.b", "i18n.t lang.ui", "i18n.t lang.ui.empty", "i18n.t lang.ui.pla", 'i18n.t lang.ui."{5}"', "i18n.t lang.ui.play.more",
  'i18n.t lang.hello name "A"', 'i18n.t lang.hello name "A" name "B" n 5 d time.now', "i18n.t lang.hello nam 5 n 5 d time.now", 'i18n.t lang.hello name "A" n "5" d time.now', 'i18n.t lang.hello name "A" n 5 d 5',
  "i18n.t lang.hello name", "i18n.t lang.hello 5", "i18n.t lang.hello name 5 6", "i18n.t lang.hello name n: 5", "i18n.t lang.hello name (some 5) n 5 d time.now", 'i18n.t lang.hello name ("5" to_int) n 5 d time.now',
  "i18n.t lang.hello name nothing n 5 d time.now", "i18n.t lang.a zzz 5", "i18n.t lang.who yes 1", "i18n.t lang.word w time.now", "i18n.t other.a", "i18n.t nothing.a",
  "i18n.get", 'i18n.get "ui.play"', 'i18n.get:safe "ui.play" name "A" name 5 or "?"', "i18n.get:safe lang.ui.play", "i18n.get:safe 5", "i18n.get:safe key: 5", 'i18n.get:safe "a" 5', 'i18n.get:safe "a" name', "i18n.get:safe lang", 'i18n.nothing "a"',
]);
// Each of these stops the check before the others are seen.
for (const line of ["i18n.t:safe lang.a", "i18n.t:pass lang.a", "i18n.t lang.ui.count n who:mut", "i18n.t lang.hello name text:own n 5 d time.now"]) calls([line]);
files({ ...good, "../other": ['a "x"'] }, ["\tprint (i18n.t other.a)"], ["use locales/ru.synx as lang", "use other.synx as other"]);
files({ ru: ['a "A"', 'c "C"'], en: ['a "A"', 'c "C"'], "../shop/locales/ru": ['a "Б"', 'b "{x}"'] }, ["\tprint (i18n.t lang.a)", "\tprint (i18n.t shop.a)"], ["use locales/ru.synx as lang", "use shop/locales/ru.synx as shop"]);
files({ ru: ['a "A"', 'c "C"'], en: ['a "A"', 'c "C"'], "../shop/locales/ru": ['a "Б"', 'b "{x}"', 'A "z"'], "../shop/locales/en": ['a "B"', 'b "{x}"', 'A "z"'] }, ["\tprint (i18n.t lang.a)", "\tprint (i18n.t shop.a)", "\tprint (i18n.t shop.b x 5)"], ["use locales/ru.synx as lang", "use shop/locales/ru.synx as shop"]);
files({ ru: ['a "A"'], en: ['a "A"'] }, ["\tprint (i18n.t lang.a)", "\tprint (i18n.t eng.a)"], ["use locales/ru.synx as lang", "use locales/en.synx as eng"]);
// Without std/i18n it is a file with data.
messageCases.push({ files: { ru: ['a "A"'], en: ['b "A"'] }, main: ["\tprint lang.a"], uses: ["use locales/ru.synx as lang"] });

// Lines of good files, spoiled at random.
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
export function spoiledCases(amount: number, seed: number): Case[] {
  const next = random(seed);
  const pick = <T>(all: readonly T[]): T => all[Math.floor(next() * all.length)] as T;
  const pool = [...(good.ru as string[]), ...forms, ...englishCount, 'x "{a} {b:number} {c:currency EUR}"', "  {a} select", "  {b} ordinal", "z |", "    text {a}", "{fallback} ru", "{fallback} en", "###", "# note", '  0 "нет"', '  other "x"', "- item", "a 5", "- {x}"];
  const change = (line: string): string => {
    const at = Math.floor(next() * (line.length + 1));
    switch (Math.floor(next() * 8)) {
      case 0: return line.slice(0, at) + line.slice(at + 1);
      case 1: return line.slice(0, at) + pick(["{", "}", '"', " ", ":", ".", "x", "0", "|", "#", "(", "[", "-", "é"]) + line.slice(at);
      case 2: return `  ${line}`;
      case 3: return line.replace(/^ {2}/, "");
      case 4: return pick(pool);
      case 5: return "";
      case 6: return line.replace(/\w+/, pick(["other", "one", "few", "n", "name", "count", "true", "12"]));
      default: return line;
    }
  };
  return Array.from({ length: amount }, () => {
    const base = good.ru as string[];
    const spoilt = (source: string[], most: number): string[] => {
      const lines = [...source];
      for (let left = Math.floor(next() * most); left > 0; left--) {
        const at = Math.floor(next() * lines.length);
        if (next() < 0.2) lines.splice(at, 1);
        else if (next() < 0.2) lines.splice(at, 0, pick(pool));
        else lines[at] = change(lines[at] ?? "");
      }
      return lines;
    };
    const main = base.slice(0, 2).concat(base.slice(2 + Math.floor(next() * 6)));
    const files: Files = { ru: spoilt(main, 3), en: spoilt([...(next() < 0.5 ? ["{fallback} ru"] : []), ...main.filter((one) => !/^ *(few|many) /.test(one))], 5) };
    if (next() < 0.3) files.de = spoilt(["{fallback} en", ...main.slice(0, 4)], 4);
    return { files, main: ["\tprint (i18n.t lang.a)", '\tprint (i18n.t lang.hello name "A" n 5 d time.now)'], uses: ["use locales/ru.synx as lang", "use std/time", "use std/i18n"] };
  });
}
