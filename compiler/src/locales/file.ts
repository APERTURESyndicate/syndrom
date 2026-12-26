import type { SynxObject, SynxValue } from "@aperturesyndicate/synx-format";
import { utf8Size } from "../bytes.ts";
import { DiagError, type Diag, type Span } from "../diag.ts";
import { readStaticSynx } from "../driver/synx.ts";
import { fail } from "../parse/cursor.ts";
import type { Locales } from "../sema/defs.ts";
import { categories, categoriesOf, letterOf, type Languages } from "./rules.ts";
import { readTemplate, type Branch, type Mode, type Piece } from "./text.ts";

export type Message = { pieces: Piece[]; isEmpty: boolean; span: Span };

// A locale file as it was read. A message with a mistake is in `broken`: it is there, but nothing more is said of it.
export type LocaleFile = {
  tag: string;
  // `locales/ru.synx`, for messages.
  name: string;
  fallback?: { tag: string; span: Span };
  messages: Map<string, Message>;
  broken: Set<string>;
  // The file as a whole was turned down: which messages it has is not known.
  isRefused: boolean;
  sections: Set<string>;
  top: Span;
};

const modes: readonly string[] = ["plural", "ordinal", "select"] satisfies Mode[];
const isMode = (word: SynxValue | undefined): word is Mode => typeof word === "string" && modes.includes(word);
const isRecord = (value: SynxValue | undefined): value is SynxObject => typeof value === "object" && value !== null && !Array.isArray(value);
const isService = (key: string): boolean => /^\{.*\}$/.test(key);

// The tag of a language as BCP 47 spells it.
const tagForm = /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|\d{3}))?$/;
const newNames: Record<string, string> = { no: "nb", iw: "he", in: "id" };

const joined = (path: string[]): string => path.join(".");

// The format gives values without their places: the lines are found by the indents, as the format itself finds them.
class Places {
  private readonly lines = new Map<string, number>();
  readonly repeated: { key: string; line: number }[] = [];

  constructor(
    private readonly file: string,
    private readonly source: string[],
  ) {
    const open: { indent: number; key: string }[] = [];
    let block = -1;
    let isComment = false;
    source.forEach((line, at) => {
      const text = line.trim();
      const indent = line.length - line.trimStart().length;
      if (text === "" || (block >= 0 && indent > block)) return;
      block = -1;
      if (text === "###") isComment = !isComment;
      if (isComment || /^(#|\/\/|!|- )/.test(text)) return;
      const [, key = text, value = ""] = /^([^\s[:(]+)\S*\s*(.*)$/s.exec(text) ?? [];
      while ((open.at(-1)?.indent ?? -1) >= indent) open.pop();
      open.push({ indent, key });
      const path = joined(open.map((one) => one.key));
      if (this.lines.has(path)) this.repeated.push({ key: path, line: at + 1 });
      else this.lines.set(path, at + 1);
      if (value.startsWith("|")) block = indent;
    });
  }

  line(line: number): Span {
    const text = this.source[line - 1] ?? "";
    const col = text.length - text.trimStart().length + 1;
    return { file: this.file, line, col, len: Math.max(Array.from(text.trim()).length, 1) };
  }

  of(path: string[]): Span {
    return this.line(this.lines.get(joined(path)) ?? 1);
  }
}

export class LocaleReader {
  readonly diags: Diag[] = [];

  constructor(private readonly languages: Languages) {}

  private attempt<T>(run: () => T): T | undefined {
    try {
      return run();
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      this.diags.push(...error.diags);
      return undefined;
    }
  }

  read({ tag, file, text }: Locales["files"][number]): LocaleFile {
    const places = new Places(file, text.split(/\r?\n/));
    const found: LocaleFile = { tag, name: file.split("/").slice(-2).join("/"), messages: new Map(), broken: new Set(), isRefused: false, sections: new Set(), top: { file, line: 1, col: 1, len: 1 } };
    this.attempt(() => this.checkTag(found));
    const isRead = this.attempt(() => {
      for (const { key, line } of places.repeated) this.attempt(() => fail("E2001", places.line(line), `the key \`${key}\` is already above`));
      const data = this.parse(text, found.top);
      const { "{fallback}": fallback, ...messages } = data;
      if (fallback !== undefined) {
        const span = places.of(["{fallback}"]);
        if (typeof fallback !== "string") fail("E7001", span, "the fallback language is written as a tag: {fallback} en");
        found.fallback = { tag: fallback, span };
      }
      this.readSection(found, places, messages, []);
      return true;
    });
    found.isRefused = !isRead;
    return found;
  }

  private checkTag({ tag, top }: LocaleFile): void {
    const isOld = newNames[tag.replace(/-.*$/, "")];
    if (isOld) fail("E5001", top, `the language \`${tag}\` is now called \`${isOld}\`: rename the file to ${tag.replace(/^[a-z]+/, isOld)}.synx`);
    if (!tagForm.test(tag)) fail("E5001", top, `the name of a file in the locales folder is a language tag, such as ru.synx, pt-BR.synx or zh-Hant.synx, not \`${tag}\``);
  }

  private parse(text: string, span: Span): SynxObject {
    return readStaticSynx(text, (message) => fail("E7001", span, message));
  }

  private readSection(file: LocaleFile, places: Places, data: SynxObject, path: string[]): void {
    for (const [name, value] of Object.entries(data)) {
      const inner = [...path, name];
      const key = joined(inner);
      const isDone = this.attempt(() => {
        const span = places.of(inner);
        if (isService(name)) fail("E7001", span, `${name} is a word of the locale file format: \`{fallback}\` goes at the top of the file, and a choice such as \`{count} plural\` inside a message`);
        if (isRecord(value) && !Object.keys(value).some(isService)) {
          file.sections.add(key);
          this.readSection(file, places, value, inner);
        } else {
          const pieces = this.readValue(file.tag, places, value, inner);
          file.messages.set(key, { pieces, isEmpty: pieces.length === 0, span });
        }
        return true;
      });
      if (!isDone) file.broken.add(key);
    }
  }

  // A text or a choice between texts.
  private readValue(tag: string, places: Places, value: SynxValue | undefined, path: string[]): Piece[] {
    const span = places.of(path);
    if (isRecord(value)) return [this.readChoice(tag, places, value, path)];
    if (Array.isArray(value)) fail("E2101", span, `\`${joined(path)}\`: a translation is text, but this is a list`);
    if (typeof value !== "string") fail("E2101", span, `\`${joined(path)}\`: a translation is text, put it in quotes: "${value ?? ""}"`);
    if (value.startsWith('"') && !value.endsWith('"')) {
      fail("E7001", span, `\`${joined(path)}\`: the quote is not closed; \` #\` and \` //\` start a comment in SYNX even inside quotes, so write such text as a \`|\` block`);
    }
    return readTemplate(value.replaceAll("\r\n", "\n"), span);
  }

  private readChoice(tag: string, places: Places, data: SynxObject, path: string[]): Piece {
    const service = Object.keys(data).filter(isService);
    const [head = "", other] = service;
    const span = places.of([...path, head]);
    if (other !== undefined) fail("E7001", places.of([...path, other]), `a message has one choice: a second one goes inside a variant of the first`);
    const name = head.slice(1, -1);
    const mode = data[head];
    if (!isMode(mode)) fail("E7001", span, `\`plural\`, \`ordinal\` or \`select\` is expected after ${head}`);
    if (!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)) fail("E7001", span, `a parameter name is expected in ${head}`);
    const branches = Object.entries(data)
      .filter(([key]) => key !== head)
      .map(([key, value]): Branch => ({ key, body: this.readValue(tag, places, value, [...path, key]) }));
    if (mode === "select") return { kind: "choice", name, mode, branches: options(branches, span), span };
    const known = categoriesOf(this.languages, tag, mode === "ordinal");
    const keyOf = (key: string): Span => places.of([...path, key]);
    return { kind: "choice", name, mode, branches: numbered(branches, tag, known, keyOf, span), span };
  }
}

const nameLimit = 60;

// `true` and `false` need no `other`: there is nothing else.
function options(branches: Branch[], span: Span): Branch[] {
  const names = branches.map(({ key }) => key);
  const isBool = names.length === 2 && names.includes("true") && names.includes("false");
  if (!isBool && !names.includes("other")) fail("E5001", span, "`select` needs an `other` variant for everything that is not named");
  const long = names.find((name) => utf8Size(name) > nameLimit);
  if (long !== undefined || names.length > nameLimit) fail("E7001", span, `\`select\` has at most ${nameLimit} variants, and the name of each is at most ${nameLimit} bytes long`);
  const last = branches.filter(({ key }) => key === "other").map(({ body }) => ({ key: "*", body }));
  return [...branches.filter(({ key }) => key !== "other").map(({ key, body }) => ({ key: `'${key}`, body })), ...last];
}

// The exact numbers go first, `other` last: a program takes the first branch that fits.
function numbered(branches: Branch[], tag: string, known: { known: string[]; required: string[] } | undefined, placeOf: (key: string) => Span, span: Span): Branch[] {
  const has = known ?? { known: ["other"], required: ["other"] };
  for (const { key } of branches) {
    if (/^(0|[1-9]\d{0,14})$/.test(key) || has.known.includes(key)) continue;
    if (!categories.includes(key)) fail("E7001", placeOf(key), `\`${key}\` is not a plural form: there are ${has.known.join(", ")} and the exact numbers 0, 1, 2`);
    const why = known ? `the language ${tag} has no form \`${key}\`` : `the library does not know the plural rules of the language ${tag}`;
    fail("E5001", placeOf(key), `${why}; there are: ${has.known.join(", ")}`);
  }
  const lacking = has.required.filter((name) => !branches.some(({ key }) => key === name));
  if (lacking.length > 0) fail("E5001", span, `missing plural forms: ${lacking.join(", ")} (language ${tag})`);
  const rankOf = (key: string): number => (key === "other" ? 2 : categories.includes(key) ? 1 : 0);
  return branches
    .toSorted((a, b) => rankOf(a.key) - rankOf(b.key))
    .map(({ key, body }) => ({ key: ["=" + key, "#" + letterOf(key), "*"][rankOf(key)] ?? "*", body }));
}
