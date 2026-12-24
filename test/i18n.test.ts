import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExe } from "../compiler/src/driver/build.ts";
import { stdFiles } from "../std/index.ts";
import { isWindows } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { runExe } from "./run-exe.ts";

const root = join(import.meta.dir, "..");
const buildTimeoutMs = 120_000;
const runTimeoutMs = 60_000;

type Job = { ask: string[]; want: string };

// The languages of the library, all but the row for unknown ones.
const tags = [...(stdFiles.windows["std/_i18n_data"] ?? "").matchAll(/^([a-z]{2}(?:-\w+)?)\|/gm)].map(([, tag]) => tag ?? "");

// The library has the data of Bun for Windows, see tools/gen-locales.ts: elsewhere Bun comes with another version of it.
describe("std/i18n writes the same as Intl", () => {
  let dir = "";
  let exe = "";
  let count = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "synd-i18n-"));
    exe = join(dir, "parity.exe");
    await buildExe(join(root, "test/i18n-parity.synd"), exe, { release: true });
  }, buildTimeoutMs);
  afterAll(() => removeFolder(dir));

  // The first few differences are enough to see what is wrong.
  async function compare(jobs: Job[]): Promise<void> {
    const list = join(dir, `jobs-${count++}`);
    writeFileSync(list, jobs.map(({ ask }) => ask.join("\t")).join("\n"));
    const done = await runExe(exe, { argsLine: `"${list}"`, timeoutMs: runTimeoutMs });
    expect({ exit: done.exit, stderr: done.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
    const got = done.stdout.toString().split("\n");
    const wrong = jobs.flatMap(({ ask, want }, at) => (got[at] === want ? [] : [`${ask.join(" ")}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got[at])}`]));
    expect({ count: wrong.length, first: wrong.slice(0, 20) }).toEqual({ count: 0, first: [] });
  }

  test("the languages are in place", () => {
    const wanted = "ru uk be pl cs sk lt lv et fi en de fr es pt it nl sv da nb tr el he ar hi zh ja ko vi id hu ro bg sr hr sl";
    expect(wanted.split(" ").filter((tag) => !tags.includes(tag))).toEqual([]);
  });

  const numbers = [0, 1, -1, 7.5, 12, 0.1234, 0.0005, 999, 1000, -1000, 1234.5, 9999.9995, 10000, 12345.678, 123456.7, -1234567.891, 1e9, 12345678901, 1e15, 2.675, 1.005, 0.045];

  test.skipIf(!isWindows)("numbers and percentages", async () => {
    const jobs: Job[] = [];
    for (const tag of tags) {
      for (const value of numbers) {
        const add = (kind: string, digits: number, options: Intl.NumberFormatOptions): void => {
          const want = new Intl.NumberFormat(tag, options).format(value);
          jobs.push({ ask: [tag, kind, String(value), String(digits)], want });
        };
        add("number", -1, {});
        add("number", 0, { maximumFractionDigits: 0 });
        add("number", 2, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        add("percent", -1, { style: "percent" });
        add("percent", 1, { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 });
      }
    }
    await compare(jobs);
  });

  test.skipIf(!isWindows)("currency", async () => {
    const codes = ["USD", "EUR", "RUB", "UAH", "GBP", "JPY", "CNY", "PLN", "CHF", "INR", "KRW", "BRL", "KWD", "SEK", "TRY", "ILS", "AED", "CZK", "HUF", "VND", "XOF", "XTS"];
    const jobs = tags.flatMap((tag) =>
      codes.flatMap((currency) =>
        [0, 1, 1234.5, -1234.56, 1234567.891].map((value): Job => ({ ask: [tag, "currency", String(value), currency], want: new Intl.NumberFormat(tag, { style: "currency", currency }).format(value) })),
      ),
    );
    await compare(jobs);
  });

  const moments = ["2026-01-05T00:00:00Z", "2026-02-14T09:05:03Z", "2026-03-03T12:00:59Z", "2025-04-30T15:04:09Z", "2024-05-11T23:59:00Z", "1999-06-06T01:02:03Z", "2026-07-17T11:30:00Z", "2005-08-22T13:07:00Z", "2026-09-10T18:45:00Z", "2030-10-31T06:06:06Z", "2026-11-01T10:10:10Z", "2026-12-23T21:21:21Z"].map((text) => new Date(text));
  const dateStyles = ["short", "medium", "long", "full"] as const;
  const timeStyles = ["short", "medium"] as const;

  test.skipIf(!isWindows)("dates and time", async () => {
    const jobs: Job[] = [];
    for (const tag of tags) {
      for (const moment of moments) {
        const add = (kind: string, style: string, options: Intl.DateTimeFormatOptions): void => {
          const want = new Intl.DateTimeFormat(tag, { timeZone: "UTC", ...options }).format(moment);
          jobs.push({ ask: [tag, kind, String(moment.getTime() / 1000), style], want });
        };
        for (const dateStyle of dateStyles) add("date", dateStyle, { dateStyle });
        for (const timeStyle of timeStyles) add("time", timeStyle, { timeStyle });
        for (const dateStyle of dateStyles) add("both", dateStyle, { dateStyle, timeStyle: "short" });
      }
    }
    await compare(jobs);
  });

  test.skipIf(!isWindows)("names of months and days", async () => {
    const jobs: Job[] = [];
    for (const tag of tags) {
      for (const style of ["long", "short"] as const) {
        const nameOf = (options: Intl.DateTimeFormatOptions, date: Date): string => new Intl.DateTimeFormat(tag, { timeZone: "UTC", ...options }).format(date);
        for (let month = 1; month <= 12; month++) jobs.push({ ask: [tag, "month", String(month), style], want: nameOf({ month: style }, new Date(Date.UTC(2026, month - 1, 5))) });
        // 2026-03-02 is a Monday.
        for (let day = 1; day <= 7; day++) jobs.push({ ask: [tag, "weekday", String(day), style], want: nameOf({ weekday: style }, new Date(Date.UTC(2026, 2, 1 + day))) });
      }
    }
    await compare(jobs);
  });

  test("plural", async () => {
    const whole = [...Array.from({ length: 131 }, (_, at) => at), 200, 211, 800, 1000, 1001, 1002, 10000, 100000, 1000000, 2000000, 1000001, 123456789012, 1e15];
    const parts = [0.1, 0.5, 1.1, 1.5, 2.5, 1.21, 10.1, 5.11, 0.01, 1000000.5];
    const jobs = tags.flatMap((tag) => {
      const [cardinal, ordinal] = [new Intl.PluralRules(tag), new Intl.PluralRules(tag, { type: "ordinal" })];
      return [
        ...[...whole, ...parts].map((value): Job => ({ ask: [tag, "plural", String(value)], want: cardinal.select(value) })),
        ...whole.map((value): Job => ({ ask: [tag, "ordinal", String(value)], want: ordinal.select(value) })),
      ];
    });
    await compare(jobs);
  });

  test("the fallback chain of tags and an unknown language", async () => {
    await compare([
      { ask: ["ru_RU.UTF-8", "tag"], want: "ru-RU" },
      { ask: ["ZH-hant-tw", "tag"], want: "zh-Hant-TW" },
      { ask: ["iw", "tag"], want: "he" },
      { ask: ["no-NO", "number", "1234.5"], want: new Intl.NumberFormat("nb").format(1234.5) },
      { ask: ["es-AR", "number", "1234.5"], want: new Intl.NumberFormat("es-419").format(1234.5) },
      { ask: ["en-ZA", "date", "1772723049", "short"], want: "05/03/2026" },
      { ask: ["zh-TW", "date", "1772723049", "full"], want: "2026年3月5日 星期四" },
      { ask: ["eo", "both", "1772723049", "full"], want: "2026-03-05 15:04" },
      { ask: ["eo", "number", "1234.5"], want: "1,234.5" },
      { ask: ["ar", "rtl"], want: "true" },
      { ask: ["az-Arab", "rtl"], want: "true" },
      { ask: ["ur-Latn", "rtl"], want: "false" },
      { ask: ["ru", "rtl"], want: "false" },
    ]);
  });
});
