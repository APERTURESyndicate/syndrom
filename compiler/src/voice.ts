// How synd speaks. Its lines often hold words of somebody else: of a package, a registry or a manifest that came from
// the network. Such words must not repaint the terminal, rename its window, hide a link, turn a line around or make a
// line of their own that looks like ours, so everything goes through here.

// Words of somebody else as a part of one line.
export const clean = (text: string): string => text.replace(/[\0-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g, " ");

// A page of text that keeps its lines: help and documentation.
export const cleanLines = (text: string): string => text.split("\n").map(clean).join("\n");

// One thing that is said. Its own further lines are indented; any other end of a line has come with a strange word.
const oneThing = (text: string): string => cleanLines(text.replace(/\n(?! )/g, " "));

export const say = (text: string): void => console.log(oneThing(text));

export const complain = (text: string): void => console.error(oneThing(text));

// A refusal is one line, or as many as it was given.
export class PlainError extends Error {
  constructor(...lines: string[]) {
    super(lines.map(clean).join("\n"));
  }
}
