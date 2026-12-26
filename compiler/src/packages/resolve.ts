import { RegistryError, type Release } from "./registry.ts";
import type { Need } from "./spec.ts";
import { isInRange, isKnownLanguage } from "./version.ts";

// Who asks for a package: `project.synx`, the manifest of a package on the disk or `@bob/table 1.2.0`.
export type Asked = Need & { by: string };

export type Shelf = (name: string) => Promise<Release[]>;

export type Choice = Map<string, Release>;

const mostSteps = 10_000;

// Picks one version of every package that is asked for, by the project or by other packages: the one that the lock has,
// and otherwise the newest that suits everybody. What suits nobody is told with the names of those who asked.
export class Resolver {
  private steps = 0;
  private firstTrouble: string[] | undefined;

  constructor(
    private readonly shelf: Shelf,
    // Versions that the lock has already.
    private readonly kept: ReadonlyMap<string, string>,
    // Versions that may stay although they are yanked. `synd update` does not prefer what the lock has, but holds it.
    private readonly held: ReadonlyMap<string, string> = kept,
  ) {}

  async choose(asked: Asked[]): Promise<Choice> {
    const choice = await this.pick(asked, asked, new Map());
    if (!choice) throw new RegistryError(...(this.firstTrouble ?? ["no versions of the packages suit each other"]));
    const circle = circleIn(choice);
    if (circle) throw new RegistryError(`packages use each other in a circle: ${circle.join(" -> ")}`);
    return choice;
  }

  // `waiting` is what has not been looked at, `all` is everything that has been asked for on the way here.
  private async pick(waiting: Asked[], all: Asked[], chosen: Choice): Promise<Choice | undefined> {
    const [first, ...rest] = waiting;
    if (!first) return chosen;
    if (++this.steps > mostSteps) throw new RegistryError("the packages ask for each other in too many ways: name exact versions in deps");
    const { name } = first;
    const asked = all.filter((one) => one.name === name);
    const known = chosen.get(name);
    if (known) {
      if (isInRange(known.version, first.range)) return this.pick(rest, all, chosen);
      return this.fail(await this.whyNone(name, asked));
    }
    const suitable = await this.suitable(name, asked);
    for (const release of suitable) {
      const by = `${name} ${release.version.text}`;
      const needs = release.needs.map((need) => ({ ...need, by }));
      const found = await this.pick([...rest, ...needs], [...all, ...needs], new Map([...chosen, [name, release]]));
      if (found) return found;
    }
    return suitable.length > 0 ? undefined : this.fail(await this.whyNone(name, asked));
  }

  // The first trouble is about the newest versions, and that is what the reader has in mind.
  private fail(why: string[]): undefined {
    this.firstTrouble ??= why;
    return undefined;
  }

  private async suitable(name: string, asked: Asked[]): Promise<Release[]> {
    const kept = this.kept.get(name);
    const held = this.held.get(name);
    const all = (await this.shelf(name)).filter(({ version, language, isYanked }) => {
      return isKnownLanguage(language) && (!isYanked || version.text === held) && asked.every(({ range }) => isInRange(version, range));
    });
    const others = all.filter(({ version }) => version.text !== kept);
    return [...all.filter(({ version }) => version.text === kept), ...others.filter(({ isYanked }) => !isYanked), ...others.filter(({ isYanked }) => isYanked)];
  }

  private async whyNone(name: string, asked: Asked[]): Promise<string[]> {
    const releases = await this.shelf(name);
    const lines = asked.map(({ by, range }) => `  ${by} asks for ${range.text}`);
    const has = releases.slice(0, 10).map(({ version, language, isYanked }) => {
      const why = isYanked ? " (yanked)" : !isKnownLanguage(language) ? ` (for Syndrom ${language || "?"})` : "";
      return `${version.text}${why}`;
    });
    if (releases.length > 10) has.push("…");
    return [`no version of ${name} suits everybody:`, ...new Set(lines), `  the registry has ${has.join(", ") || "none"}`];
  }
}

function circleIn(choice: Choice): string[] | undefined {
  const done = new Set<string>();
  const visit = (name: string, path: string[]): string[] | undefined => {
    if (path.includes(name)) return [...path.slice(path.indexOf(name)), name];
    if (done.has(name)) return undefined;
    for (const need of choice.get(name)?.needs ?? []) {
      const circle = visit(need.name, [...path, name]);
      if (circle) return circle;
    }
    done.add(name);
    return undefined;
  };
  for (const name of choice.keys()) {
    const circle = visit(name, []);
    if (circle) return circle;
  }
  return undefined;
}
