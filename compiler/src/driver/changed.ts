// `synd test --changed`: a test that has passed, reaches the same code as then and takes nothing from outside is not run
// again. What has passed lies in `SYND_HOME/checks`, a file for each program. self/driver/again.synd and
// self/driver/passed.synd do the same for the other compiler, and keep the whole check there as well.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { rightsTable } from "../../../std/index.ts";
import { reachTests, type Reached } from "../llvm/reach.ts";
import { homeFolder } from "../packages/home.ts";
import { ownVersion } from "../packages/version.ts";
import type { System } from "../system.ts";
import { readStaticSynx } from "./synx.ts";

// With another number nothing that is there is taken any more.
const kind = "tests of Syndrom 1";
const mostDays = 7;
const dayMs = 86_400_000;
const ending = ".passed";

type Page = { question: string; passed: string[] };

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

export function calmNames(family: string): Set<string> {
  const { calm } = Object(
    readStaticSynx(rightsTable, (message) => {
      throw new Error(`std/rights.synx: ${message}`);
    }),
  ) as { calm?: Record<string, string> };
  return new Set((calm?.[family] ?? "").split(" "));
}

export type Tested = { title: string; file: string; isTried: boolean };

// What one program has to say about its tests.
export class Passed {
  private readonly question: string;
  private readonly path: string;
  private readonly before: Set<string>;
  private readonly sums: string[];
  private readonly passed: boolean[];

  constructor(file: string, ll: string, tests: Tested[], system: System, release: boolean, seed: number | undefined) {
    this.question = JSON.stringify([kind, ownVersion, resolve(file), system.name, release, seed ?? null, process.env.SYNDROM_SEED ?? null, process.env.SYNDROM_LLVM ?? null]);
    this.path = join(homeFolder(), "checks", `${hashOf(this.question).slice(0, 40)}${ending}`);
    this.before = new Set(this.read());
    const reached = reachTests(ll, tests, calmNames(system.family));
    this.sums = reached.map(({ sum, isCalm }: Reached, at) => (isCalm ? hashOf(JSON.stringify([tests[at]?.title, tests[at]?.file, sum])) : ""));
    // Until they run, the tests are as they were.
    this.passed = this.sums.map((sum) => sum !== "" && this.before.has(sum));
  }

  // A file that is cut short or spoiled is as good as none.
  private read(): string[] {
    try {
      const { sum, page } = JSON.parse(readFileSync(this.path, "utf8")) as { sum: string; page: string };
      const { question, passed } = JSON.parse(page) as Page;
      return sum === hashOf(page) && question === this.question ? passed : [];
    } catch {
      return [];
    }
  }

  // Whether the test has passed and nothing has changed for it.
  has(at: number): boolean {
    return this.passed[at] ?? false;
  }

  hear(at: number, isOk: boolean): void {
    this.passed[at] = isOk && this.sums[at] !== "";
  }

  // The file gets its name in one step, so nobody ever sees half of it. Without it the next run only takes longer.
  save(): void {
    const page = JSON.stringify({ question: this.question, passed: this.sums.filter((_, at) => this.passed[at]) } satisfies Page);
    const folder = join(homeFolder(), "checks");
    const near = `${this.path}.${randomUUID().slice(0, 8)}`;
    try {
      mkdirSync(folder, { recursive: true });
      writeFileSync(near, JSON.stringify({ sum: hashOf(page), page }));
      renameSync(near, this.path);
    } catch {
      rmSync(near, { force: true });
    }
    tidy(folder);
  }
}

// Removes what nobody has asked for in a week. Another run may be doing the same, so a file may be gone already.
function tidy(folder: string): void {
  const now = Date.now();
  try {
    for (const name of readdirSync(folder).filter((one) => one.includes(ending))) {
      const path = join(folder, name);
      const age = now - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? now);
      if (Math.abs(age) > (name.endsWith(ending) ? mostDays : 1) * dayMs) rmSync(path, { force: true });
    }
  } catch {
    // What is left over is removed the next time.
  }
}
