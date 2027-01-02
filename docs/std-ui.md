# std/ui: an interface over std/gpu

`use std/ui` gives `ui Name` components, `draw_ui` inside `frame`, and the module `ui` with themes, focus and help for tests. It has no loop of its own: the window, the events and the frames come from `std/gpu`. It works on Windows x64 and Linux x64; what a program needs there is in [std/gpu](std-gpu.md#on-linux).

```synd
!script
use std/gpu
use std/ui

struct Person
	name(str)
	isOnline(bool)

ui Card person(Person):mut saved(int):mut
	panel title "Properties" width 320
		label "Name: {person.name}"
		input person.name:mut placeholder "Name"
		checkbox "Online" person.isOnline:mut
		row justify end
			button "Save" primary true disabled person.name.is_empty
				saved += 1

win gpu.window:safe "Card" 480 320 or (exit 1)
person Person "Anna" true
saved 0

on key_press "Escape"
	break

frame _dt
	gpu.clear ui.current_theme.window
	draw_ui Card person:mut saved:mut
	gpu.present win
```

`gpu.window:safe "Card" 480 320 wait true` draws only when something happens, and in between the program sleeps: [a window that sleeps](std-gpu.md#a-window-that-sleeps).

## A component

`ui Name parameters` (or `ui:pub`) with a tree of elements below. The name starts with a capital letter.

- A component is a function: it runs once per frame inside `draw_ui`. So `"Name: {person.name}"` is always fresh, and there are no subscriptions and no stored closures.
- Data comes in as parameters. Ownership and borrows are the usual ones: what changes is `:mut`.
- Ordinary code stands between the elements: `if`, `for`, `match`, variables, function calls.
- Another component is just a line: `Card person:mut saved:mut`, and its key is given at the end: `key person.id`.
- `ret` in a component ends it early. It returns no values.
- `draw_ui Name parameters` is written only in `frame`. There may be several per frame: the next one is drawn on top. Each may use the whole window; it does not paint the window's background, `gpu.clear` does.
- `ui:hot Name` changes in a running program: [hot reload](hot.md).

## Handlers

```synd
button "Save" on_click save
button "Delete" on_click (remove world:mut person.id)
button "More"
	count += 1
input name:mut
	on_change
		isDirty = true
	on_submit send
```

A function without parameters, a call in parentheses on the element's line, a call without parentheses on its own line, or a block. The code runs at once at its place in the tree, on the window's thread, one at a time. The elements above have already been described in this frame, so they show the change in the next one. `ret` ends only the handler.

Events: `on_click`, `on_change`, `on_submit` (Enter in an `input`), `on_close` (`modal`). A block without a name is `on_click` for a `button`, and `on_change` for `checkbox switch slider input text_area select tabs`.

## Elements

| Written as | What it is | Its own tags and values without them |
|---|---|---|
| `panel` | a block with a background; a panel inside a panel has another color | `title` none |
| `row`, `column` | a row, a column | |
| `grid columns 3` | a grid of equal columns | `columns` is required |
| `scroll height 200` | vertical scrolling | |
| `space` | empty space: it stretches; `size 16` is exactly that much | `size` none |
| `divider` | a thin line | |
| `label "Text"` | text | `size` and `color` from the theme, `bold false`, `muted false`, `wrap true` (`false` is one line with "…"), `padding 0`, `align start` |
| `heading "Text"` | a heading | `level 2` (1 is larger, 3 smaller), the rest as in `label` |
| `button "Text"` | a button | `primary false`, `danger false`, `quiet false` (without a background), `selected false` |
| `checkbox "Text" isOn:mut`, `switch …` | yes or no | |
| `slider value:mut` | `int`, `f32` or `float` | `min 0`, `max 1`, `step 0` is smooth; for `int` the step is 1 |
| `input text:mut` | a one-line field | `placeholder ""`, `secret false`, `max_length` none, `autofocus false` |
| `text_area text:mut` | a field with line breaks | `rows 4`, `placeholder`, `max_length`, `autofocus` |
| `select chosen:mut names` | a choice from a `list<str>`; `chosen` is a number (`int`) or the text itself (`str`) | `placeholder ""` |
| `tabs page:mut ["Sound", "Network"]` | tabs; `page` as in `select` | |
| `progress done` | progress | `max 1` |
| `image picture` | a `Texture` | `tint` none; the size is its own, with one side given the proportions are kept |
| `canvas size` | your own drawing, see below | 160×120 |
| `modal isOpen:mut` | a window on top of everything | `title` none; with it there is a close cross too |
| `tooltip` | a tooltip with a tree inside; it stands under its element | |
| `menu "File"` | a menu: inside are `button`, `divider`, other `menu`s | `quiet false` |
| `list item in items row 28` | a long list: only the visible rows are drawn | `row` is the height of a row, required; `padding 0` |

`panel row column grid scroll` also have `align justify padding gap background radius selected`. `panel row column grid label image canvas` have `on_click` too: such an element is pressed as a whole and is included in the Tab order.

Common tags:

| Tag | Without it |
|---|---|
| `width height` | by content |
| `min_width max_width min_height max_height` | none |
| `grow 1`, a share of the free space along the container | 0, for `space` without `size` 1 |
| `align_self`: `auto start center end stretch` | `auto` |
| `hidden true`: not visible and takes no room, but the state lives | `false` |
| `disabled true`: pale and cannot be pressed, with everything inside | `false` |
| `key`, a number or a text | the place in the program text |
| `tooltip "Ctrl+S"` | none |

A tag is written `name value` separated by a space, a call in parentheses. An unknown or repeated tag, an extra or missing value, a typo in the name of an element is E7001, a wrong type is E2101.

A word that coincides with a variable is still a tag: `width width` is the width taken from the variable `width`.

## Sizes and places

Numbers are units: pixels at 96 dots per inch. They are multiplied by `win.scale` and by `ui.zoom`.

The first element is as tall as what is in it, not as the window. Write `column grow 1` to give it the height of the window; only then does `grow` inside it have room to share.

- Across: `align start center end stretch`. Without it, in a column containers, texts and fields stretch, while buttons, checkboxes, tabs, images and `canvas` keep their own size at the left edge; in a row panels and columns stretch, the rest is in the middle.
- Along: `justify start center end between`, without it `start`.
- `gap` without the tag is 8, `padding` of a `panel` is 16, of the others 0: both come from the theme.
- When there is not enough room, texts and panels shrink first, then buttons: their text ends with "…". An element does not shrink below its smallest size and goes past the edge; only `scroll`, `list` and `text_area` scroll.
- A `row` does not wrap elements to the next line.

Per frame: the tree is recorded, gets its sizes, is drawn. So the first frame is right at once. The events of the next frame fall into the rectangles that the person sees.

## State and keys

The library keeps only the state of elements: focus, caret, selection, undo, scrolling, open lists. An element is known by its place in the program and its `key`. If it is not drawn in a frame, its state is forgotten; to hide it without forgetting, use `hidden true`.

Elements in a `for` need a `key` if the list changes: without it the state stays with the number, not with the row. Two equal keys under one parent stop the program:

```
trap: ui: the key 7 is used twice under one parent at main.synd:12:3
```

In a `list` the keys are shared by the whole list, and a row may have one element with a key: `row key person.id`.

```synd
list person in people row 28 grow 1
	row key person.id selected (person.id == chosen) on_click (choose chosen:mut person.id)
		label person.name grow 1 wrap false
```

`list` goes over a list, an array, a map (`list key, value in …`) and a range (`list n in 1..count`); with a number it is `list i, item in …`. A row borrows the list, so the list cannot be changed inside: remember the number or the key and change it after `list`.

## The keyboard

- Tab and Shift+Tab go around everything that can be pressed. The focus frame is visible when keys are used.
- Enter and Space press; the arrows, Home and End move `slider`, `tabs`, `select` and an open menu; for the others, together with PageUp and PageDown, they scroll what the focus stands in.
- Escape closes one at a time: first a list or a menu, then a `modal`. If there is none, it takes the focus out of a field.
- An open `modal` takes the keys and the mouse away from everything under it; the first field inside gets the focus, and it returns after closing.

Fields: arrows, Ctrl with arrows moves by words, Home and End, Ctrl+Home and Ctrl+End, Shift selects, Ctrl+A C X V, Ctrl+Z, Ctrl+Y or Ctrl+Shift+Z, Backspace and Delete, with Ctrl a word. The mouse sets the caret and drags a selection, a double click takes a word, a triple one everything. A character is not split: a family emoji, a flag, a letter with an accent are one step. `secret true` shows dots and does not let copy. Undo remembers 200 edits; if the program changes the text, undo starts over.

## What reaches `on`

The window's `on` blocks work as before, but receive only what the interface has not taken:

- pressing, releasing and the wheel over a button, a field, a panel, a background with `background` do not arrive. A `row` and a `column` without a background let the mouse through to the program;
- letters and keys needed by a field or a focused element do not arrive; F5 or Ctrl+S do;
- `mouse_move` does not arrive while something is being dragged in the interface, nor `key_release` if the interface took the press itself.

For polling (`gpu.key_down`, `gpu.mouse`) ask `ui.has_keyboard`, true while the person is typing or a window is open, and `ui.has_mouse`, true while the mouse is over the interface.

After a button is pressed or Enter in a field, the other events wait for the next frame: the handler runs first.

## canvas

```synd
canvas size width 200 height 120
	gpu.clear (color 20 24 32 255)
	gpu.draw_circle (size * 0.5) 40.0 (color 255 180 60 255)
```

Below it is ordinary code that draws with `gpu`; 0, 0 is the corner of the element, `size` (any name) is its size in screen pixels. Nothing is visible past the edge, and the program's camera and `push_clip` have no effect. In the first frame the size comes from `width` and `height`, later from the previous layout.

## Theme

By default it is light or dark, as in the settings of Windows or of the Linux desktop; it changes on the fly.

- `ui.theme look` for always this one, `ui.themes day night` for your own pair
- `ui.light`, `ui.dark` are ready-made, `ui.current_theme` is the current one
- `ui.zoom 1.25` makes everything larger

```synd
look ui.dark
look.accent = color 255 180 60 255
look.radius = 4.0
ui.theme look
```

The fields of `ui.Theme`: the colors `window surface raised control text muted accent on_accent danger on_danger line focus shadow veil` and the numbers `radius 8`, `font_size 14`, `gap 8`, `padding 16`. In both ready themes the text contrast is at least 4.5 : 1, also on a selected row and while pressed. Disabled is paler.

## Functions

| | |
|---|---|
| `ui.focus "name"` | focus the element with this key, now or in the next frame |
| `ui.is_focused "name"` | |
| `ui.copy_text text`, `ui.clipboard_text` | the clipboard |
| `ui.find "name"` | `option<gpu.Rect>`: where the element with this key or text was in the last frame |
| `ui.click win "name"` | the mouse goes there and clicks |

## Tests

```synd
test "the button counts"
	win gpu.window:pass "Test" 400 300 hidden true vsync false
	count 0
	turn 0
	frame _dt
		draw_ui Counter count:mut
		turn += 1
		if turn == 1
			ui.click win "More"
		elif turn == 2
			assert count == 1
			assert (ui.find "Clicked: 1").is_none
		elif turn == 3
			assert (ui.find "Clicked: 1").is_some
			break
```

`ui.click` sends the window the same messages a person would, so the press takes effect in the next frame. If the element is not there, is not visible or is covered by another, the test stops. Keys and text are `win.send_key`, `win.send_text`. In a hidden window there is no waiting: scrolling arrives within a frame, a tooltip appears at once, and the clipboard is its own and does not disturb the person. If a text occurs twice, the one that can be pressed is found, otherwise the first; be precise with `key`.

## What is not there

- accessibility: a screen reader sees nothing, high contrast mode is not taken into account
- animations, except hovering, pressing and scrolling
- horizontal scrolling, line wrapping in a `row`, drag and drop, resizing of panels
- the input suggestion window (Chinese, Japanese) next to the caret: input works, the window stands in a corner
- kerning, color emoji, Arabic script: text is drawn as in `std/gpu`
- search by typing in an open `select`, arrows between the rows of a `list`
- several windows: `std/gpu` has one
