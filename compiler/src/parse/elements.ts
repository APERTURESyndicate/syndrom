// The elements of `ui`: what a line of the tree may consist of. The parser asks for names and children, the
// checker for the rest. The library behind them is std/core/_ui_*.synd.

import { closestName } from "../sema/closest-name.ts";

// What a value has to be. `place` is a variable that the element changes, `name` is a new name for the block below.
export type ValueKind = "number" | "count" | "bool" | "text" | "color" | "key" | "place" | "options" | "picture" | "name" | "across" | "along" | "own";

export type Slot = { name: string; kind: ValueKind };

export type ElementShape = {
  // The number of the element in std/core/_ui_tree.synd: `_UI_LABEL` and the like.
  kind: number;
  shape: string;
  // What stands right after the name, in this order.
  values: Slot[];
  tags: Readonly<Record<string, ValueKind>>;
  // Tags that cannot be left out.
  required?: string[];
  // What may happen to it. The first one is what a block without a name handles.
  events: string[];
  // Below it stand other elements and not a handler.
  hasChildren?: boolean;
};

const common: Readonly<Record<string, ValueKind>> = {
  width: "number",
  height: "number",
  min_width: "number",
  max_width: "number",
  min_height: "number",
  max_height: "number",
  grow: "number",
  align_self: "own",
  hidden: "bool",
  disabled: "bool",
  key: "key",
  tooltip: "text",
};
const box: Readonly<Record<string, ValueKind>> = { align: "across", justify: "along", padding: "number", gap: "number", background: "color", radius: "number", selected: "bool" };
const words: Readonly<Record<string, ValueKind>> = { align: "across", padding: "number", color: "color", size: "number" };
const face: Readonly<Record<string, ValueKind>> = { primary: "bool", danger: "bool", quiet: "bool", selected: "bool" };
const field: Readonly<Record<string, ValueKind>> = { placeholder: "text", autofocus: "bool", max_length: "count" };

const text = (name: string): Slot => ({ name, kind: "text" });
const place = (name: string): Slot => ({ name, kind: "place" });

const list: Readonly<Record<string, Omit<ElementShape, "kind">>> = {
  panel: { shape: 'panel title "Properties" width 320', values: [], tags: { ...box, title: "text" }, events: ["on_click"], hasChildren: true },
  row: { shape: "row gap 8", values: [], tags: box, events: ["on_click"], hasChildren: true },
  column: { shape: "column gap 8", values: [], tags: box, events: ["on_click"], hasChildren: true },
  grid: { shape: "grid columns 3", values: [], tags: { ...box, columns: "count" }, required: ["columns"], events: ["on_click"], hasChildren: true },
  scroll: { shape: "scroll height 200", values: [], tags: box, events: [], hasChildren: true },
  space: { shape: "`space` or `space size 16`", values: [], tags: { size: "number" }, events: [] },
  divider: { shape: "divider", values: [], tags: {}, events: [] },
  label: { shape: 'label "Text"', values: [text("text")], tags: { ...words, bold: "bool", muted: "bool", wrap: "bool" }, events: ["on_click"] },
  heading: { shape: 'heading "Heading"', values: [text("text")], tags: { ...words, level: "count" }, events: [] },
  button: { shape: 'button "Save" on_click save', values: [text("text")], tags: face, events: ["on_click"] },
  checkbox: { shape: 'checkbox "Sound" is_on:mut', values: [text("text"), place("bool")], tags: {}, events: ["on_change"] },
  switch: { shape: 'switch "Sound" is_on:mut', values: [text("text"), place("bool")], tags: {}, events: ["on_change"] },
  slider: { shape: "slider volume:mut min 0 max 100", values: [place("a number")], tags: { min: "number", max: "number", step: "number" }, events: ["on_change"] },
  input: { shape: 'input name:mut placeholder "Name"', values: [place("str")], tags: { ...field, secret: "bool" }, events: ["on_change", "on_submit"] },
  text_area: { shape: "text_area note:mut rows 6", values: [place("str")], tags: { ...field, rows: "count" }, events: ["on_change"] },
  select: { shape: "select chosen:mut names", values: [place("int or str"), { name: "list<str>", kind: "options" }], tags: { placeholder: "text" }, events: ["on_change"] },
  tabs: { shape: 'tabs page:mut ["Sound", "Screen"]', values: [place("int or str"), { name: "list<str>", kind: "options" }], tags: {}, events: ["on_change"] },
  progress: { shape: "progress done max 100", values: [{ name: "a number", kind: "number" }], tags: { max: "number" }, events: [] },
  image: { shape: "image photo width 64", values: [{ name: "Texture", kind: "picture" }], tags: { tint: "color" }, events: ["on_click"] },
  canvas: { shape: "canvas size width 200 height 120", values: [{ name: "a name for the size", kind: "name" }], tags: {}, events: ["on_click"] },
  modal: { shape: 'modal is_open:mut title "Delete?"', values: [place("bool")], tags: { title: "text", padding: "number", gap: "number", align: "across" }, events: ["on_close"], hasChildren: true },
  tooltip: { shape: "tooltip", values: [], tags: { padding: "number", gap: "number" }, events: [], hasChildren: true },
  menu: { shape: 'menu "File"', values: [text("text")], tags: { quiet: "bool" }, events: [], hasChildren: true },
  list: { shape: "list item in items row 28 height 240", values: [], tags: { row: "number", padding: "number" }, required: ["row"], events: [], hasChildren: true },
};

export const elements: ReadonlyMap<string, ElementShape> = new Map(
  Object.entries(list).map(([name, shape], at) => [name, { ...shape, kind: at + 1, tags: { ...shape.tags, ...common } }]),
);

// The element that a word may be a typo of. `rows` next to `row` is a good name for a variable.
export function elementLike(word: string): string | undefined {
  const near = closestName(word, [...elements.keys()]);
  return near === undefined || word === `${near}s` ? undefined : near;
}

export const uiEvents: ReadonlySet<string> = new Set([...elements.values()].flatMap(({ events }) => events));
export const acrossWords = ["start", "center", "end", "stretch"];
// How an element stands across its container: what the container says or its own word.
export const ownWords = ["auto", ...acrossWords];
export const alongWords = ["start", "center", "end", "between"];
