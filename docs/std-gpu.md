# std/gpu: window, game loop, drawing, 3D, shaders

`use std/gpu` gives the module `gpu` and, without a prefix, the types `vec2 vec3 vec4 mat4 color color_linear Texture Buffer` and the names of [colors](#colors). It works on Windows x64 with Direct3D 11, on Linux x64 with OpenGL 4.3 and [in a browser](#in-a-browser) with WebGL 2. A program has one window, and everything from `gpu` belongs to the thread that started working with it.

```synd
!script
use std/gpu

win gpu.window:safe "Ball" 800 600
	on_fail err
		print "window: {err}"
		exit 1

at vec2 400.0 300.0
on key_press "Escape"
	break
fixed_step 60 dt
	if gpu.key_down "Right"
		at.x += 300.0 * dt
frame _dt
	gpu.clear (color 20 24 32 255)
	gpu.draw_circle at 40.0 (color 255 180 60 255)
	gpu.draw_text "x = {at.x}" (vec2 10.0 10.0) (color 255 255 255 255) size 24.0
	gpu.present win
```

Positions and sizes are in pixels, x grows to the right, y downward. Angles are in radians clockwise. `win.scale` is how many times the system enlarges everything on this monitor.

## The window

`gpu.window:safe name width height`, by name: `resizable true`, `fullscreen false`, `vsync true`, `hidden false` (nobody sees it, the rest works), `fit false`, `wait false`.

`gpu.window:safe "Snake" 900 760 fit true` draws in 900 × 760 whatever the window is: a person pulls its edge or opens it full screen, and the whole picture grows or shrinks with it. What is left at the sides has the color of `gpu.clear`. The mouse, events, `win.size`, `gpu.camera` and `gpu.push_clip` count in the same 900 × 760, and letters are drawn anew in their real size, so they stay sharp. The size of such a window never changes for the program, so `on resize` does not come. `win.real_size` is the size in pixels of the screen; `win.set_size` and `gpu.read_pixels` count in them. `std/ui` keeps to them too.

`is_open close keep_open width height size real_size set_size set_title set_fullscreen is_fullscreen minimize restore is_minimized scale`

On Windows `synd build` makes a program with a window without a terminal beside it. A terminal does not wait for such a program to end, so a command-line tool that only draws in a hidden window should have `console true` in the `build` section of its `project.synx`: see [the project file](start.md#tests-and-projects).

## The loop

`frame dt` is the loop of the window: the `on` and `fixed_step` blocks above it in the same block are its parts. After the window is closed or after `break` the program goes on.

The order of one turn: events, video card errors, the `fixed_step` steps, the frame.

- `dt` is seconds, `f32`. In a frame it is at most 0.25; in `fixed_step 60 dt` it is always 1/60.
- A `fixed_step` that has fallen behind catches up, but at most 8 steps per frame: the rest of the time is lost.
- A minimized window computes and draws nothing, but hears events.
- `next` ends its own block, `break` the whole loop, `ret` works as usual.
- While the loop waits for a frame, other tasks run. Whatever waits inside a frame (the network, `sleep`, reading a file) holds up the picture: the warning W7001 is about this.
- `vsync false` gives frames without waiting. A loop without `gpu.present` runs 60 times a second, and so does a hidden window, unless it presents with `vsync false`: then it runs as fast as the computer can, which is handy for tests.
- With `wait true` in `gpu.window` the loop sleeps until something happens, see below.
- While a person drags the window frame, the loop stands still on Windows: that is how the system works. On Linux it goes on.

### A window that sleeps

```synd
win gpu.window:safe "Notes" 600 400 wait true
```

`wait true` is for programs in which nothing moves by itself: an editor, a form, a chess board. A frame is drawn when something has happened: an event, a new size, an error, the window has been uncovered. After it comes one more, which shows what the first one has changed, as with `if gpu.button`. While a key or a mouse button is held, frames go on as usual. The rest of the time the program sleeps and does not load the processor.

`gpu.redraw` asks for one more frame when something changes without an event: from another task that has loaded a file, or from the frame itself while something is still moving. `gpu.redraw after 1_s` asks for it later, which is enough for a clock. `std/ui` asks by itself for as long as its elements move. After a sleep `dt` is 0.25 at most, as always.

## Events

| Written as | When |
|---|---|
| `on key_press "W"` | a key was pressed; repeats do not come here |
| `on key_repeat "W"` | a key is held |
| `on key_release "W"` | released |
| `on mouse_click left x y` | a mouse button was pressed |
| `on mouse_release left x y` | released |
| `on mouse_move x y` | the mouse moved |
| `on mouse_wheel dy` | the wheel, upward is above zero |
| `on text_input text` | text was typed: the keyboard layout is already taken into account |
| `on resize w h` | a new size of the window |
| `on close` | the window is being closed; `win.keep_open` keeps it |
| `on gpu.error err` | a video card error |

Instead of a key name you can write a variable, `on key_press key`: every key comes here, and its name is in `key`. Mouse buttons: `left right middle back forward`, any of them is `any`. The names after an event are written all or none.

Polling: `gpu.key_down "W"`, `gpu.mouse_down "left"`, `gpu.mouse`, and `gpu.mouse_move`, how far the mouse has gone since the last frame. In `frame` they tell what is so now, and inside a handler what was so at the moment of its event. A name from settings is checked by `gpu.is_key name`.

`gpu.clipboard` is the text in the clipboard, `gpu.set_clipboard text` puts one there. A program with a hidden window has a clipboard of its own.

### Looking around with the mouse

```synd
gpu.capture_mouse true
frame _dt
	angle += gpu.mouse_move.x * 0.002
```

After `gpu.capture_mouse true` the pointer is hidden and cannot leave the window, and `gpu.mouse_move` goes on past the edge of the screen: it counts the steps of the mouse itself, each about a pixel. Use it in `frame`: a `fixed_step` may run twice in a frame, or not at all. `gpu.mouse` is the middle of the window meanwhile, `on mouse_move` does not come, buttons and the wheel work as usual.

`Escape` and going to another window give the mouse back to the person, and the next click in the window takes it again; the game does nothing for this. `gpu.is_mouse_captured` tells whether the window has it now, so a game can stop while it does not. For a menu write `gpu.capture_mouse false`, and `true` after it.

### Key names

A name with a mistake in the program text is E7001 at build time.

- letters `A`…`Z`, digits `0`…`9`, `F1`…`F12`
- `Escape Enter Space Tab Backspace Delete Insert Home End PageUp PageDown`
- `Left Up Right Down`
- `Shift Ctrl Alt CapsLock NumLock ScrollLock PrintScreen Pause Menu`
- `Num0`…`Num9`, `NumMultiply NumAdd NumSubtract NumDecimal NumDivide`
- `Semicolon Equal Comma Minus Period Slash Backquote LeftBracket Backslash RightBracket Quote`

A name is a place on a keyboard with a Latin layout, not the letter typed. For text there is `text_input`.

## Drawing

| | |
|---|---|
| `gpu.clear color` | paint everything over |
| `gpu.draw_sprite tex at` | `size rotation tint source shader flip_x flip_y`; `source (Rect x y width height)` is a part of the picture, `flip_x true` mirrors it left to right |
| `gpu.draw_rect at size color` | `radius outline rotation shader` |
| `gpu.draw_circle center radius color` | `outline` |
| `gpu.draw_line from to color` | `width` |
| `gpu.draw_polygon points color` | `outline`; a shape by its corners `list<vec2>`, also one that goes inside as a star does; its sides may not cross |
| `gpu.draw_text text at color` | `size font bold align anchor` |
| `gpu.measure_text text` | `size font bold`, the answer is a `vec2` |
| `gpu.button text at size` | `paint text_paint radius text_size font bold enabled`; `true` when it was pressed |
| `gpu.camera at` | `zoom rotation`; `at` ends up in the middle of the picture |
| `gpu.camera_off`, `gpu.to_world pixel` | |
| `gpu.push_clip at size`, `gpu.pop_clip` | draw only inside; nested ones intersect |
| `gpu.present win` | show |

`at` is the top left corner, rotation is around the middle. Drawing goes in the order of the calls. Neighboring calls with one texture and one shader go to the video card together.

Colors are mixed as light, so half of white on black is 188, not 128.

`align "left"` (as it is without it), `"center"` or `"right"` says which side of every line stands at `at`; `anchor "top"`, `"middle"`, `"baseline"` or `"bottom"` says the same about the height. `"middle"` is the middle of the capital letters, so a word stands even in a button:

```synd
gpu.draw_text "Paused" (win.size * 0.5) white size 48.0 align "center" anchor "middle"
```

Text is drawn with the system font; a character it does not have is looked up in others. A line break is `\n`. Not there: kerning, color emoji, Arabic script, word wrapping.

### Colors

`color 76 141 255` is red, green, blue from 0 to 255, and a fourth number is opacity (255 without it). The same as on a web page is `color "#4c8dff"`, short `color "#48f"`, with opacity `color "#4c8dff80"`; a mistake in it is found when the program is built. A text that is known only when the program runs is read by `color:safe text`, which returns a `result`.

Ready names: `white black red green blue yellow orange purple pink gray cyan brown transparent`, the same colors as on web pages. A variable or a function of yours may have such a name, then it is meant.

### Buttons

```synd
if gpu.button "Play" (vec2 350.0 300.0) (vec2 200.0 60.0)
	isPlaying = true
```

It draws a rectangle with the text in its middle, lighter under the mouse, and answers `true` in the frame in which the left button was let go over it after it had been pressed over it too. The module remembers the press by itself, and a click that is over before the next frame counts as well. The camera, `fit` and `gpu.push_clip` are taken into account: a button is pressed where it is seen.

`paint` and `text_paint` are the colors of the rectangle and of the text, `radius 8.0` rounds the corners. Letters are as large as there is room for; `text_size 24.0` sets them. `enabled false` makes it pale, and it answers nothing. The same click still comes to `on mouse_click`. For fields, lists and menus there is [`std/ui`](std-ui.md).

### Textures

- `gpu.load_texture:safe "hero.png"`: PNG and JPEG
- `gpu.texture:safe width height bytes`: four bytes per pixel: red, green, blue, opacity
- `gpu.texture:safe picture`: a picture of [`std/image`](std-image.md), after you have cut or drawn it
- `gpu.texture:safe width height`: an empty one, for `write`
- `gpu.canvas:safe width height`: you draw into it:

```synd
gpu.draw_to picture fn
	gpu.draw_circle (vec2 50.0 50.0) 50.0 white
```

`picture.write bytes` puts new pixels into the same texture: for a picture that the program makes anew every frame, a new texture every time would be slow. It takes what `gpu.texture` takes, also a picture of `std/image`, in the size of the texture. `screen.write numbers palette` is a frame as old games make it: one byte for a pixel, the number of a color in the list `palette`.

```synd
screen gpu.texture:pass 320 200 smooth false
palette [black, red, color "#4c8dff"]
frame _dt
	render numbers:mut
	screen.write numbers palette
	gpu.draw_sprite screen (vec2 0.0 0.0) size win.size
	gpu.present win
```

`smooth false` on any of them leaves the pixels square. `gpu.read_pixels:safe` reads a window or a texture back; `image.from_pixels:safe` makes a picture of the bytes, to save a screenshot.

## 3D

```synd
!script
use std/gpu

win gpu.window:pass "Cubes" 960 540
turn 0.0
frame dt
	turn += dt
	gpu.clear (color "#9cc9f0")
	gpu.camera (vec3 4 3 6) (vec3 0 0 0)
	gpu.draw_plane (vec3 0 0 0) (vec2 10 10) (color "#6ab04c")
	gpu.draw_cube (vec3 0 0.5 0) 1.0 red rotation (vec3 0 turn 0)
	gpu.draw_sphere (vec3 2 0.7 0) 0.7 blue
	gpu.draw_text "3D" (vec2 20 20) white size 32.0
	gpu.present win
```

`gpu.camera at target` stands at `at` and looks at `target`; with places of three numbers it is the 3D camera. x goes right, y goes up, and z comes toward the viewer when the camera looks straight ahead. The size of a unit is yours; a meter is handy. The camera is set in every frame, before the first solid.

| | |
|---|---|
| `gpu.camera at target` | `fov 60.0`: how much is seen from top to bottom, in degrees |
| `gpu.sun at` | `paint white shade 0.3`; where the sun is in the sky, only the direction counts; it stays until the next one |
| `gpu.draw_cube at size color` | `rotation`; `size` is one number, or a `vec3` for a box |
| `gpu.draw_sphere middle radius color` | |
| `gpu.draw_plane at size color` | `rotation`; flat ground, `size` is a `vec2` along x and z |
| `gpu.draw_mesh mesh at` | `scale rotation tint`; a shape of your own or from a file |
| `gpu.ray pixel` | the line into the scene through this pixel |
| `gpu.to_screen place` | the pixel where a place is seen; `none` behind the camera |

`at` is the middle of a cube, a sphere and a plane. `rotation (vec3 x y z)` turns around the three axes, in radians: around z first, then x, then y, so `vec3 0 turn 0` turns a hero on the spot.

Instead of a color you can give a texture, and then there are `tint` and `tile` as well: `gpu.draw_cube at 1.0 crate`. Without `tile` the picture covers every side whole; `gpu.draw_plane at (vec2 100 100) grass tile 2.0` repeats it every two units.

What is nearer hides what is farther, in whatever order you draw. What can be seen through, like water or glass, goes last. Everything in two dimensions works as before, in pixels: what is drawn before the scene lies under it, and what is drawn after it, the score or a button, lies over it. Draw the whole scene first and the letters after it: going back and forth hundreds of times in a frame is slow. A second `gpu.camera` in the same frame draws over the first, so a weapon in the hands never goes into a wall. In `gpu.draw_to` a canvas gets a camera of its own.

A side that looks at the sun has exactly its color, and where the sun does not reach `shade` of it is left. `shade 1.0` turns the light off.

### Your own shapes and models

```synd
ship gpu.load_mesh:pass "ship.glb"
roof gpu.mesh:pass [vec3 -1 0 0, vec3 1 0 0, vec3 0 1 0]
frame _dt
	gpu.camera (vec3 4 3 6) (vec3 0 0 0)
	gpu.draw_mesh ship (vec3 0 0 0) scale (1.0 / ship.size.y)
	gpu.draw_mesh roof (vec3 2 0 0) tint orange
```

`gpu.load_mesh:safe` reads `.glb` and `.obj` with their colors and textures; the `.mtl` and the pictures of an `.obj` lie beside it. Models come in all sizes: `ship.size` and `ship.middle` tell how large this one is and where its middle is. Blender, Blockbench and others export `.glb`. Animation and compression inside of it are not read.

`gpu.mesh:safe points` makes a triangle of every three points. `triangles` is a list of numbers of points, three for each, when triangles share them. `colors`, `uv` and `normals` have one for every point; `uv` is the place in a texture, from 0 to 1. Without `normals` the light makes every triangle flat, and with `smooth true` the edges between them disappear. Both sides of a triangle are seen, and the order of its points does not matter.

Make a mesh once, before the loop, and draw it as often as you like: thousands of the same are cheap.

### What is under the mouse

```synd
on mouse_click left x y
	look gpu.ray (vec2 x y)
	if (look.hit_cube box 1.0) is_some
		print "the box"
	match look.hit_ground
		some place -> target = place
		none -> pass
```

`hit_cube`, `hit_sphere` take the same numbers as `draw_cube` and `draw_sphere`, `hit_ground height` is the level ground. The answer is an `option` with the place where the ray meets it: the nearest has the smallest `(place - look.from).length`. `look.from` and `look.way` are the ray itself. In the middle of the picture, `gpu.ray (win.size * 0.5)`, is what a player in first person aims at. In an `on` block, before the frame has a camera, `gpu.ray` and `gpu.to_screen` go by the camera of the last picture: that is the one the person has seen.

Looking around with the mouse is `gpu.capture_mouse true`, [above](#looking-around-with-the-mouse). `examples/island.synd` is a whole small game: a walk on an island that is made of a mesh.

Not there: shadows, several lights, fog, animated models, shaders for solids.

## Video card errors

Drawing returns nothing. A failure is learned by the `on gpu.error err` of its loop; if there is none, by the function from `gpu.on_error`; if there is none of that either, the program stops. The function of `gpu.on_error` stays until the program ends, so it owns what it uses: `gpu.on_error (fn capture [log:own] err(Error) => …)`.

The video card can disappear: the driver was updated, it hung. The window and the device are created again by themselves, and an error with the code `DeviceLost` arrives. Textures, meshes and buffers have to be loaded again: the old ones have `is_lost` and are not drawn. `gpu.lose_device` checks this in a test.

## Shaders

```synd
fn:shader tint_pixel uv(vec2) picture(Texture) paint(color_linear) amount(f32) -> color_linear
	ret mix (picture sample uv) paint amount
```

```synd
gpu.draw_sprite tex at shader (tint_pixel blue 0.5)
```

The first parameter is the place, from 0 to 1 on each side. If a `Texture` comes right after it, it is the picture of the sprite itself. The rest is passed by the program: `(tint_pixel blue 0.5)` is a value of the type `gpu.Shader`, and it can be put into a variable. The result is multiplied by `tint`, and for `draw_rect` also by the rounded shape. With `source` the place is counted over the whole texture.

Any other signature is a helper: it is called from shaders and cannot be drawn with.

Inside there are:

- the types `f32 i32 u32 int bool vec2 vec3 vec4 color_linear Texture Buffer` and your own structures of numbers; `int` is 32-bit there, so it cannot be a parameter that the program passes
- `if`, `match` over a number, a `bool` or a structure of them, `for i in 0..15` with known bounds (or the variable has a bound: `count(i32)<0..16>:clamp`), `break`, `next`, `ret`, `:mut` parameters
- constants of the program, lists among them: `COLORS.(kind)`, `COLORS.len`, `for tone in COLORS`
- `sin cos tan asin acos atan atan2 exp exp2 ln log2 pow sqrt floor ceil round trunc fract abs sign min max clamp saturate mix step smoothstep`
- `dot cross length distance normalize reflect`
- `to_f32 to_int to_i32 to_u32`, without errors, and `x.floor_int x.round_int x.ceil_int`
- `picture sample uv`, `picture.size`

```synd
COLORS:const [(color_linear 1.0 0.2 0.1 1.0), (color_linear 0.1 0.5 1.0 1.0)]

fn:shader look _uv(vec2) kind(i32) -> color_linear
	match kind
		0, 1 -> ret COLORS.(kind)
		_ -> ret color_linear 1.0 1.0 1.0 1.0
```

An item of a constant list is the value itself, without `or`: past the edge there are zeros, as in a `Buffer`. A list holds numbers, vectors, colors and your structures of them, up to 4096 numbers and vectors in one shader; its `float` is `f32` there. A list that is not a constant goes into a `Buffer`.

A fractional number without a type is `f32` there. Integers are not checked for overflow or division by zero. Everything else (`while`, `option`, strings, lists that are made on the way, ordinary functions, recursion) is a build error.

The compiler checks the code, turns it into HLSL at build time, or into GLSL for Linux, and the system translates it into video card code at the first drawing.

## Buffers and computing

```synd
fn:shader:compute scale i(int) from(Buffer<f32>) to(Buffer<f32>):mut by(f32)
	to.set i ((from get i) * by)

fn:safe work -> list<f32>
	from gpu.buffer<f32>:pass 1000
	to gpu.buffer<f32>:pass 1000
	from.upload [1.0, 2.0, 3.0]
	gpu.dispatch (scale from to:mut 0.5) 1000
	ret to.download:pass
```

`gpu.dispatch work count` runs a shader for the numbers from 0; no window is needed for this. The order of the numbers is unknown, so each one writes into its own place.

- A buffer holds `f32 i32 u32 vec2 vec3 vec4 color_linear` and `:repr_c` structures of them. A new one is filled with zeros.
- `upload list` puts from the beginning or from the place `start`, `download:safe` waits for the video card and returns everything.
- In a shader: `buf get i`, `buf.set i value`, `buf.len`. Past the edge zeros are read, a write there is lost.
- Ordinary shaders can also read a `Buffer` without `:mut`.
- At most 8 textures and buffers for reading, 8 for writing and 63 numbers or vectors.

## Tests

- `SYNDROM_GPU=warp` makes the processor draw, no video card needed; `hardware` is the video card, as without the variable; if there is none, the processor draws too. `bun run test` sets `warp` by itself.
- `hidden true`: nobody sees the window, `gpu.read_pixels` works.
- `win.send_key "W"`, `send_mouse`, `send_mouse_move (vec2 5.0 0.0)` for a captured one, `send_button "left" at`, `send_wheel`, `send_text`, `send_close` send the window the same messages a person would: they arrive at the next turn of the loop.

## On Linux

The same source builds with `--target linux-x64`, from Windows too, and nothing extra is needed for the build. The program opens these libraries when it needs them; desktops have them all:

| What the program does | Library | Package of Ubuntu |
|---|---|---|
| draws | `libEGL.so.1`, `libGL.so.1` | `libegl1`, `libgl1` |
| opens a window | `libX11.so.6` | `libx11-6` |
| writes text | `libfreetype.so.6`, `libfontconfig.so.1` | `libfreetype6`, `libfontconfig1` |
| asks how fast the monitor is | `libXrandr.so.2`, can be absent | `libxrandr2` |
| asks whether the desktop is dark (`std/ui`) | `libdbus-1.so.3`, can be absent | `libdbus-1-3` |
| plays sound (`std/audio`) | `libasound.so.2` | `libasound2t64`, before 24.04 `libasound2` |

- Without a library or a screen `gpu.window:safe` returns an error that names what is missing. Pictures in memory, `gpu.canvas`, need no screen.
- Windows go by way of X11. Under Wayland XWayland shows them; almost every desktop has it.
- The font is the one that the desktop uses for texts without serifs, so letters are a little wider or narrower than on Windows. For the same look everywhere measure the text with `gpu.measure_text`.
- `SYNDROM_GPU=warp` draws with the processor on Linux as well, by way of Mesa.

## In a browser

```
synd build game.synd --target wasm --release
```

This writes `game.html` (or the page named with `--out site/index.html`) with the whole game inside: it opens with a double click and can be put on any site as one file. `examples/apples.synd` is a small game to begin with. Drawing in 2D and 3D, shaders, the keyboard, the mouse, `gpu.capture_mouse`, `std/ui` and `std/audio` work from the same source.

- Pictures, sounds and models that the program names in quotes, `gpu.load_texture:safe "hero.png"`, get into the page by themselves: `png jpg jpeg wav ogg glb obj`. If a name is put together in the program, take the files with `embed_file` or `embed_dir`.
- The window takes the whole page. With `fit true` the picture keeps its proportions, as in a window of Windows.
- Browsers let a page play sound only after the first click or key. Until then sounds go on silently. The first one after it waits until the browser has opened the sound card, for two seconds at most.
- While the tab is hidden the game stands still, like a minimized window.
- `gpu.buffer` and `gpu.dispatch` return an error: WebGL cannot compute. Tasks, the network and `std/fs` are [not there either](limits.md#systems). What `write_file` writes is gone when the page is closed.
- On a phone a finger is the mouse with its left button, one finger at a time. The keyboard of the phone does not come up by itself, so `on text_input` and the text fields of `std/ui` hear only a real one.
- The browser has to be able to wait inside WebAssembly (JSPI): Chrome and Edge since version 137, Firefox since 153, Safari since 27. In one that cannot the page says so.

`game.wasm`, `game.js` and `game.d.ts` beside the page are for a site of your own: `place` is the element that the window appears in.

```js
import { load } from "./game.js";
const { main } = await load({ place: document.querySelector("#game") });
await main();
```
