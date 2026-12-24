import type { Checked } from "./compile.ts";
import { showLimit, showType } from "../sema/types.ts";
import { Bits } from "../sir/flow.ts";
import { findRanges, type Known, type Ranges } from "../sir/ranges.ts";
import { nextOf, operandsOf, type SirFn } from "../sir/sir.ts";

export type Question = { name: string; line?: number };

export type Answer = {
  file: string;
  line: number;
  name: string;
  type: string;
  value: string;
  owner: string;
  isWritten: boolean;
  checks: { line: number; what: string }[];
};

// Answers `//? check name` and `synd check --var name`: what can be said about a variable without running anything.
// Without a line the answer is about the end of the function.
export function inspect(checked: Checked, question: Question): Answer[] {
  const { program, store, entry, mainSir, testSirs } = checked;
  const own = program.fns.filter((fn) => fn.module === entry && fn.body).map((fn) => store.of(fn));
  const all = [...own, ...(mainSir ? [mainSir] : []), ...testSirs].flatMap(withClosures);
  const answers = all.flatMap((sir) => answersIn(checked, sir, question));
  if (question.line === undefined) return answers;
  // The nearest declaration before the question is the one in sight.
  const nearest = answers.reduce((best, answer) => Math.max(best, answer.line), 0);
  return answers.filter((answer) => answer.line === nearest).map((answer) => ({ ...answer, line: question.line ?? answer.line }));
}

export function showAnswer(answer: Answer): string {
  const { file, line, name, type, value, owner, isWritten, checks } = answer;
  const lines = [
    `${file}:${line}: ${name}`,
    `  type: ${type}`,
    `  value: ${value}`,
    `  changed: ${isWritten ? "yes" : "no"}`,
    `  ownership: ${owner}`,
  ];
  const places = [...Map.groupBy(checks, (check) => check.what)].map(([what, all]) => {
    return `${what} (${[...new Set(all.map((check) => check.line))].join(", ")})`;
  });
  lines.push(`  checks at run time: ${places.length > 0 ? `${places.join("; ")} (lines in parentheses)` : "no"}`);
  return lines.join("\n");
}

function withClosures(sir: SirFn): SirFn[] {
  const inner = sir.blocks.flatMap(({ stmts }) =>
    stmts.flatMap((stmt) => (stmt.kind === "assign" && stmt.value.kind === "closure" ? [stmt.value.body] : [])),
  );
  return [sir, ...inner.flatMap(withClosures)];
}

function answersIn({ program }: Checked, sir: SirFn, { name, line }: Question): Answer[] {
  const locals = sir.locals.flatMap((local, id) => (local.name === name && (line === undefined || local.span.line <= line) ? [{ ...local, id }] : []));
  if (locals.length === 0) return [];
  const ranges = findRanges(sir);
  return locals.flatMap((local): Answer[] => {
    const points = pointsOf(sir, ranges, local.id, line);
    if (points.length === 0) return [];
    const isGone = points.every((point) => point === "gone");
    const values = points.filter((point) => point !== "gone");
    const writes = writesOf(sir, local.id);
    const checks = checksOf(sir, ranges, writes);
    const { type } = local;
    const isParam = local.id > 0 && local.id <= sir.paramCount;
    const isRef = type.kind === "ref";
    const holder = isRef ? `a reference${type.isMut ? ", can be changed" : ", read-only"}` : program.solver.isCopy(type) ? "Copy: passed as a copy" : "owns the value";
    return [
      {
        file: local.span.file,
        line: local.span.line,
        name,
        type: `${showType(isRef ? type.to : type)}${local.limit ? showLimit(local.limit) : ""}`,
        value: isGone ? "moved" : showKnown(values, type.kind === "int" || (isRef && type.to.kind === "int")),
        owner: isGone ? "moved earlier" : holder,
        isWritten: writes.size > (isParam ? 0 : 1) || (isRef && type.isMut),
        checks,
      },
    ];
  });
}

type Point = Known | undefined | "gone";

// What is known about the variable at the asked line, or at every end of the function.
function pointsOf(sir: SirFn, ranges: Ranges, id: number, line: number | undefined): Point[] {
  const holds = statesOf(sir, id);
  const found: Point[] = [];
  const later: Point[] = [];
  sir.blocks.forEach((block, at) => {
    const facts = ranges.points[at];
    if (!facts) return;
    const lines = [...block.stmts.map((stmt) => stmt.span.line), ...lineAfter(sir, at)];
    facts.forEach((known, index) => {
      const state = holds[at]?.[index];
      if (state === undefined || state === "absent") return;
      const point: Point = state === "gone" ? "gone" : known.get(id);
      const isEnd = index === facts.length - 1;
      later.push(point);
      if (line === undefined) {
        if (isEnd && nextOf(block.term).length === 0) found.push(point);
        return;
      }
      // The start of a block is the end of the one before it, unless there is nothing but the start.
      const before = index > 0 ? (lines[index - 1] ?? 0) : isEnd ? block.term.span.line : 0;
      const after = isEnd ? Math.max(...lines.slice(index), 0) : (lines[index] ?? 0);
      const isLast = isEnd && nextOf(block.term).length === 0;
      if (before > 0 && before <= line && (after > line || isLast)) found.push(point);
    });
  });
  return found.length > 0 ? found : line === undefined ? later.slice(-1) : later;
}

function lineAfter(sir: SirFn, at: number): number[] {
  const term = sir.blocks[at]?.term;
  return term ? nextOf(term).map((to) => sir.blocks[to]?.stmts[0]?.span.line ?? sir.blocks[to]?.term.span.line ?? 0) : [];
}

type Hold = "absent" | "held" | "gone";

// Whether the variable holds its value before each statement and at the end of each block.
function statesOf(sir: SirFn, id: number): Hold[][] {
  const start: (Hold | undefined)[] = sir.blocks.map((_, at) => (at === 0 ? (id <= sir.paramCount && id > 0 ? "held" : "absent") : undefined));
  const all: Hold[][] = [];
  const seen = new Bits(sir.blocks.length);
  const queue = [0];
  for (const at of queue) {
    const block = sir.blocks[at];
    let state = start[at];
    if (!block || state === undefined || seen.has(at)) continue;
    seen.add(at);
    const states: Hold[] = [state];
    for (const stmt of block.stmts) {
      if (operandsOf(stmt).some((arg) => arg.kind === "move" && arg.place.local === id && arg.place.proj.length === 0)) state = "gone";
      if (stmt.kind === "dead" && stmt.local === id) state = "absent";
      if ("dest" in stmt && stmt.dest.local === id && stmt.dest.proj.length === 0) state = "held";
      states.push(state);
    }
    all[at] = states;
    for (const to of nextOf(block.term)) {
      start[to] ??= state;
      queue.push(to);
    }
  }
  return all;
}

function writesOf(sir: SirFn, id: number): Set<number> {
  const lines = new Set<number>();
  for (const { stmts } of sir.blocks) {
    for (const stmt of stmts) {
      if ("dest" in stmt && stmt.dest.local === id) lines.add(stmt.span.line);
      if (stmt.kind === "assign" && stmt.value.kind === "ref" && stmt.value.isMut && stmt.value.place.local === id) lines.add(stmt.span.line);
    }
  }
  return lines;
}

function checksOf(sir: SirFn, ranges: Ranges, lines: Set<number>): { line: number; what: string }[] {
  return sir.blocks.flatMap(({ stmts }) =>
    stmts.flatMap((stmt) => {
      if (!ranges.checks.has(stmt) || !lines.has(stmt.span.line) || stmt.kind !== "assign") return [];
      const isDivision = stmt.value.kind === "math" && (stmt.value.op === "/" || stmt.value.op === "%");
      const what = stmt.value.kind === "limit" ? "a bound" : isDivision ? "division by zero" : "overflow";
      return [{ line: stmt.span.line, what }];
    }),
  );
}

function showKnown(points: Point[], isInt: boolean): string {
  const known = points.filter((point) => point !== "gone");
  if (known.length === 0 || known.some((point) => point === undefined)) return "unknown";
  const texts = new Set<string>();
  const ranges: { min: bigint; max: bigint }[] = [];
  for (const point of known) {
    if (typeof point !== "object") continue;
    if (point.kind === "int") ranges.push(point);
    else texts.add(typeof point.value === "string" ? JSON.stringify(point.value) : String(point.value));
  }
  ranges.sort((a, b) => (a.min < b.min ? -1 : a.min > b.min ? 1 : 0));
  const joined: { min: bigint; max: bigint }[] = [];
  for (const { min, max } of ranges) {
    const last = joined.at(-1);
    if (last && min <= last.max) last.max = max > last.max ? max : last.max;
    else joined.push({ min, max });
  }
  for (const { min, max } of joined) texts.add(min === max ? `${min}` : `${min}..${max}`);
  const isWhole = isInt && texts.has("-9223372036854775808..9223372036854775807");
  return isWhole ? "unknown" : [...texts].join(" or ");
}
