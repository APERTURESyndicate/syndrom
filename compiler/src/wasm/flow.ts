// WebAssembly has no jumps, only blocks to leave and loops to go on with. This finds how the blocks of a function
// stand inside of each other: a block stands after all that leads to it, inside of the one that nobody gets by.

export type Flow = {
  // The number of a block in the order of a walk from the first one, where all that leads forward goes upwards.
  order: number[];
  isLoop: boolean[];
  // Several ways lead here, not counting those that go back.
  isMeeting: boolean[];
  // The blocks with several ways to them that stand right after this one, the nearest first.
  after: number[][];
};

// Nothing for a function with a loop that can be entered in the middle: such ones do not come from the source, but
// what comes out of the lowering is not promised to have none.
export function findFlow(next: number[][]): Flow | undefined {
  const line = walk(next);
  const order: number[] = next.map(() => -1);
  line.forEach((block, at) => (order[block] = at));
  const from: number[][] = next.map(() => []);
  for (const block of line) for (const to of next[block] ?? []) from[to]?.push(block);
  const above = findDominators(line, order, from);
  const isLoop = next.map(() => false);
  const isMeeting = next.map(() => false);
  for (const block of line) {
    let forward = 0;
    for (const one of from[block] ?? []) {
      if ((order[one] ?? 0) < (order[block] ?? 0)) forward++;
      else if (isAbove(block, one, above)) isLoop[block] = true;
      else return undefined;
    }
    isMeeting[block] = forward > 1;
  }
  const after: number[][] = next.map(() => []);
  for (const block of line) if (isMeeting[block]) after[above[block] ?? 0]?.push(block);
  return { order, isLoop, isMeeting, after };
}

function walk(next: number[][]): number[] {
  const seen = new Set([0]);
  const done: number[] = [];
  const path = [{ block: 0, at: 0 }];
  for (let top = path.at(-1); top; top = path.at(-1)) {
    const to = next[top.block]?.[top.at++];
    if (to === undefined) {
      done.push(top.block);
      path.pop();
    } else if (!seen.has(to)) {
      seen.add(to);
      path.push({ block: to, at: 0 });
    }
  }
  return done.reverse();
}

// The nearest block that every way to this one goes through.
function findDominators(line: number[], order: number[], from: number[][]): (number | undefined)[] {
  const above: (number | undefined)[] = [];
  above[0] = 0;
  const meet = (a: number, b: number): number => {
    let [x, y] = [a, b];
    while (x !== y) {
      while ((order[x] ?? 0) > (order[y] ?? 0)) x = above[x] ?? 0;
      while ((order[y] ?? 0) > (order[x] ?? 0)) y = above[y] ?? 0;
    }
    return x;
  };
  for (let isChanged = true; isChanged; ) {
    isChanged = false;
    for (const block of line.slice(1)) {
      const known = (from[block] ?? []).filter((one) => above[one] !== undefined);
      const found = known.reduce((a, b) => meet(a, b));
      if (above[block] === found) continue;
      above[block] = found;
      isChanged = true;
    }
  }
  return above;
}

function isAbove(block: number, under: number, above: (number | undefined)[]): boolean {
  for (let at = under; ; at = above[at] ?? 0) {
    if (at === block) return true;
    if (at === 0) return false;
  }
}
