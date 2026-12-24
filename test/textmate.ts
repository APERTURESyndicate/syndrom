// A small reader of TextMate grammars, enough for ours: the editor itself reads them with Oniguruma, and the grammar
// keeps to what both kinds of expressions understand.
type Captures = Record<string, { name?: string; patterns?: Rule[] }>;
type Rule = {
  include?: string;
  name?: string;
  match?: string;
  begin?: string;
  end?: string;
  captures?: Captures;
  beginCaptures?: Captures;
  endCaptures?: Captures;
  patterns?: Rule[];
};
export type Grammar = Rule & { scopeName: string; repository: Record<string, Rule> };
type Open = { rule: Rule | undefined; scopes: string[] };

export class Highlighter {
  private readonly made = new Map<string, RegExp>();

  constructor(private readonly grammar: Grammar) {}

  private regex(source: string): RegExp {
    let made = this.made.get(source);
    if (!made) this.made.set(source, (made = new RegExp(source, "dgu")));
    return made;
  }

  // Includes and bare lists stand for what is in them.
  private *flat(rules: Rule[]): Generator<Rule> {
    for (const rule of rules) {
      if (rule.include !== undefined) {
        const found = this.grammar.repository[rule.include.slice(1)];
        if (!found) throw new Error(`the grammar has no ${rule.include}`);
        yield* this.flat([found]);
      } else if (rule.match === undefined && rule.begin === undefined) yield* this.flat(rule.patterns ?? []);
      else yield rule;
    }
  }

  private paint(cells: string[][], line: string, found: RegExpExecArray, scopes: string[], captures: Captures | undefined): void {
    const places = found.indices ?? [];
    const [from, to] = places[0] ?? [0, 0];
    for (let at = from; at < to; at++) cells[at] = scopes;
    for (const [number, capture] of Object.entries(captures ?? {})) {
      const place = places[Number(number)];
      if (!place) continue;
      const inner = capture.name === undefined ? scopes : [...scopes, capture.name];
      for (let at = place[0]; at < place[1]; at++) cells[at] = inner;
      if (capture.patterns) this.read(line, place[0], place[1], [{ rule: { patterns: capture.patterns }, scopes: inner }], cells);
    }
  }

  private read(line: string, start: number, end: number, stack: Open[], cells: string[][]): void {
    let at = start;
    for (let guard = 0; ; guard++) {
      if (guard > 10_000) throw new Error(`the grammar does not advance: ${line}`);
      const open = stack.at(-1);
      if (!open) throw new Error("empty stack");
      let best: { found: RegExpExecArray; rule: Rule | undefined } | undefined;
      const consider = (source: string, rule: Rule | undefined): void => {
        const regex = this.regex(source);
        regex.lastIndex = at;
        const found = regex.exec(line);
        if (found && found.index <= end && (!best || found.index < best.found.index)) best = { found, rule };
      };
      if (open.rule?.end !== undefined) consider(open.rule.end, undefined);
      for (const rule of this.flat(open.rule?.patterns ?? [])) consider(rule.match ?? rule.begin ?? "", rule);
      const stop = best?.found.index ?? end;
      for (let cell = at; cell < Math.min(stop, end); cell++) cells[cell] = open.scopes;
      if (!best || stop >= end + (best.rule ? 0 : 1)) return;
      const { found, rule } = best;
      at = found.index + found[0].length;
      if (!rule) {
        this.paint(cells, line, found, open.scopes, open.rule?.endCaptures);
        stack.pop();
        continue;
      }
      const scopes = rule.name === undefined ? open.scopes : [...open.scopes, rule.name];
      this.paint(cells, line, found, scopes, rule.match === undefined ? rule.beginCaptures : rule.captures);
      if (rule.begin !== undefined) stack.push({ rule, scopes });
      else if (found[0].length === 0) at += 1;
      if (at > end) return;
    }
  }

  // For every line the scopes of each of its characters (UTF-16 units).
  scopes(source: string): string[][][] {
    const stack: Open[] = [{ rule: this.grammar, scopes: [this.grammar.scopeName] }];
    return source.split("\n").map((line) => {
      const cells: string[][] = [];
      this.read(line, 0, line.length, stack, cells);
      return cells;
    });
  }
}
