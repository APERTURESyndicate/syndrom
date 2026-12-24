import type { ProfilePlace } from "../sema/collect.ts";

// The file that a profiled program counts in: std/core/_profile.synd writes the same words.
const wordBytes = 8;
const headWords = 16;
const placeWords = 1900;
const basketsAt = 12;
const basketCount = placeWords - basketsAt;
const head = { stage: 0, places: 1, from: 2, to: 3, fromNs: 4, toNs: 5, cpu: 6, allocs: 7, bytes: 8, probe: 9, spin: 10, spinCpu: 11, clock: 12, clockNs: 13 };
const isOver = 3;

// With fewer calls than this the fifth part of a hundred is a single one.
const enoughCalls = 20;

export type Share = { wallNs: number; cpuNs: number; allocs: number; bytes: number };

export type Block = {
  name: string;
  kind: "fn" | "block";
  file: string;
  line: number;
  calls: number;
  // Those that the end of the program has cut off; their time is counted, but not in the three numbers below.
  unfinished: number;
  // With everything that has run inside, and without the other blocks in it.
  total: Share;
  own: Share;
  p50Ns: number | null;
  p95Ns: number | null;
  maxNs: number | null;
};

export type Profile = {
  // Absent when something has killed the program: nobody has written the sums down.
  whole: Share | undefined;
  // What one measurement costs.
  probeNs: number;
  blocks: Block[];
};

export function counterFile(places: ProfilePlace[]): Uint8Array {
  // One more place for what the program measures at its start.
  const count = places.length + 1;
  const bytes = new Uint8Array((headWords + count * placeWords) * wordBytes);
  new DataView(bytes.buffer).setBigInt64(head.places * wordBytes, BigInt(count), true);
  return bytes;
}

// Nothing when the program has not come to its first line.
export function readProfile(bytes: Uint8Array, places: ProfilePlace[]): Profile | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (at: number): number => Number(view.getBigInt64(at * wordBytes, true));
  if (word(head.stage) === 0) return undefined;
  const isWhole = word(head.stage) === isOver;
  const tickNs = isWhole
    ? (word(head.toNs) - word(head.fromNs)) / Math.max(1, word(head.to) - word(head.from))
    : word(head.clockNs) / Math.max(1, word(head.clock));
  const cycleNs = (tickNs * word(head.spin)) / Math.max(1, word(head.spinCpu));
  const share = (wall: number, cpu: number, allocs: number, bytes: number): Share => ({
    wallNs: Math.round(wall * tickNs),
    cpuNs: Math.round(cpu * cycleNs),
    allocs,
    bytes,
  });
  // One task is on one processor at a time; what does not fit is the error of short measurements.
  const shareAt = (at: number): Share => {
    const { cpuNs, ...rest } = share(word(at), word(at + 1), word(at + 2), word(at + 3));
    return { ...rest, cpuNs: Math.min(Math.max(cpuNs, 0), rest.wallNs) };
  };
  const blocks = places.map(({ name, isFn, span }, at): Block => {
    const from = headWords + at * placeWords;
    const [calls, ended, longest] = [word(from), word(from + 1), word(from + 2)];
    const timeOf = (part: number): number | null => {
      if (ended < enoughCalls) return null;
      return Math.round(Math.min(longest, percentile(ended, part, (basket) => word(from + basketsAt + basket))) * tickNs);
    };
    return {
      name,
      kind: isFn ? "fn" : "block",
      file: span.file,
      line: span.line,
      calls,
      unfinished: calls - ended,
      total: shareAt(from + 4),
      own: shareAt(from + 8),
      p50Ns: timeOf(0.5),
      p95Ns: timeOf(0.95),
      maxNs: ended > 0 ? Math.round(longest * tickNs) : null,
    };
  });
  const whole = isWhole ? share(word(head.to) - word(head.from), word(head.cpu), word(head.allocs), word(head.bytes)) : undefined;
  return { whole, probeNs: Math.round(word(head.probe) * tickNs), blocks };
}

function percentile(count: number, part: number, basketAt: (basket: number) => number): number {
  let left = Math.ceil(count * part);
  for (let basket = 0; basket < basketCount; basket++) {
    left -= basketAt(basket);
    if (left <= 0) return middleOf(basket);
  }
  return Number.POSITIVE_INFINITY;
}

// `_basket_of` the other way round.
function middleOf(basket: number): number {
  if (basket < 32) return basket;
  const width = 2 ** (Math.floor(basket / 32) - 1);
  return (32 + (basket % 32)) * width + width / 2;
}

export function toJson({ whole, probeNs, blocks }: Profile, run: { program: string; exitCode: number }): string {
  return `${JSON.stringify({ ...run, isWhole: whole !== undefined, whole: whole ?? null, probeNs, blocks }, undefined, 2)}\n`;
}

const titles = ["place", "", "calls", "total", "own", "CPU", "p50", "p95", "max", "allocations", "memory"];

export function showProfile({ whole, probeNs, blocks }: Profile): string {
  const lines = [whole ? `profile: ${sumOf(whole)}` : "profile: the program was stopped from outside, unfinished calls are not counted"];
  if (blocks.length === 0) return `${lines[0]}\nthe program has neither \`profile "name"\` blocks nor \`fn:profile\` functions`;
  const isKnown = ({ calls, unfinished }: Block): boolean => (whole ? calls > 0 : calls > unfinished);
  const rows = blocks.toSorted((a, b) => b.total.wallNs - a.total.wallNs).map((block) => rowOf(block, isKnown(block)));
  lines.push("", ...table([titles, ...rows]), "");
  const cut = blocks.filter((block) => block.unfinished > 0).map(({ name, unfinished }) => `${name} — ${showCount(unfinished)}`);
  if (cut.length > 0) lines.push(`not finished when the program exited: ${cut.join(", ")}`);
  lines.push(`\`own\` leaves out the other places inside; p50 and p95 need ${enoughCalls} calls; each measurement costs about ${showTime(probeNs)}`);
  return lines.join("\n");
}

const sumOf = ({ wallNs, cpuNs, allocs, bytes }: Share): string =>
  `${showTime(wallNs)}, CPU ${showTime(cpuNs)}, allocations ${showCount(allocs)}, memory ${showBytes(bytes)}`;

function rowOf({ name, file, line, calls, total, own, p50Ns, p95Ns, maxNs }: Block, isKnown: boolean): string[] {
  const place = `${file.replace(/^.*\//, "")}:${line}`;
  if (!isKnown) return [name, place, showCount(calls), ...titles.slice(3).map(() => "—")];
  const times = [total.wallNs, own.wallNs, total.cpuNs, p50Ns, p95Ns, maxNs].map((time) => (time === null ? "—" : showTime(time)));
  return [name, place, showCount(calls), ...times, showCount(total.allocs), showBytes(total.bytes)];
}

// The two columns of names go to the left, the numbers to the right.
function table(rows: string[][]): string[] {
  const widths = titles.map((_, at) => Math.max(...rows.map((row) => widthOf(row[at] ?? ""))));
  const pad = (text: string, at: number): string => {
    const space = " ".repeat((widths[at] ?? 0) - widthOf(text));
    return at < 2 ? text + space : space + text;
  };
  return rows.map((row) => row.map(pad).join("  ").trimEnd());
}

const widthOf = (text: string): number => Bun.stringWidth(text);

const showCount = (count: number): string => String(count).replace(/\B(?=(\d{3})+$)/g, " ");

type Unit = { from: number; name: string };
const timeUnits: Unit[] = [{ from: 1e9, name: "s" }, { from: 1e6, name: "ms" }, { from: 1e3, name: "µs" }];
const byteUnits: Unit[] = [{ from: 2 ** 30, name: "GB" }, { from: 2 ** 20, name: "MB" }, { from: 2 ** 10, name: "KB" }];

function showIn(value: number, units: Unit[], smallest: string): string {
  const unit = units.find(({ from }) => value >= from);
  if (!unit) return `${value} ${smallest}`;
  const scaled = value / unit.from;
  return `${scaled.toFixed(scaled < 10 ? 2 : scaled < 100 ? 1 : 0)} ${unit.name}`;
}

const showTime = (ns: number): string => showIn(ns, timeUnits, "ns");
const showBytes = (bytes: number): string => showIn(bytes, byteUnits, "B");
