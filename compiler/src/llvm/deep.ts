// The functions that can come back to themselves, directly or through others. Only they can use up the whole stack, so
// only they get a mark in front of them, by which the end of the program tells where it was. A function may be called by
// its name, by what kind of a function value it is, or by its place in the table of a `dyn`.
export class Deep {
  private readonly ids = new Map<string, number>();
  private readonly calls: number[][] = [];

  private idOf(key: string): number {
    const known = this.ids.get(key);
    if (known !== undefined) return known;
    this.ids.set(key, this.calls.length);
    return this.calls.push([]) - 1;
  }

  link(from: string, to: string): void {
    this.calls[this.idOf(from)]?.push(this.idOf(to));
  }

  // Finds the circles of calls: https://en.wikipedia.org/wiki/Tarjan%27s_strongly_connected_components_algorithm, with
  // a list in place of recursion.
  settle(): (key: string) => boolean {
    const { calls } = this;
    const order = calls.map(() => 0);
    const low = calls.map(() => 0);
    const next = calls.map(() => 0);
    const isOpen = calls.map(() => false);
    const isDeep = calls.map((to, at) => to.includes(at));
    const open: number[] = [];
    let count = 0;
    for (const start of calls.keys()) {
      if (order[start] !== 0) continue;
      const path = [start];
      while (path.length > 0) {
        const at = path.at(-1) ?? 0;
        if (order[at] === 0) {
          count += 1;
          order[at] = count;
          low[at] = count;
          open.push(at);
          isOpen[at] = true;
        }
        const to = calls[at]?.[next[at] ?? 0];
        if (to !== undefined) {
          next[at] = (next[at] ?? 0) + 1;
          if (order[to] === 0) path.push(to);
          else if (isOpen[to]) low[at] = Math.min(low[at] ?? 0, order[to] ?? 0);
          continue;
        }
        path.pop();
        const before = path.at(-1);
        if (before !== undefined) low[before] = Math.min(low[before] ?? 0, low[at] ?? 0);
        if (low[at] !== order[at]) continue;
        const circle = open.splice(open.lastIndexOf(at));
        for (const one of circle) {
          isOpen[one] = false;
          if (circle.length > 1) isDeep[one] = true;
        }
      }
    }
    return (key) => isDeep[this.ids.get(key) ?? -1] ?? false;
  }
}
