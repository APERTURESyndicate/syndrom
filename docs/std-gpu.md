# std/gpu: window, game loop, drawing, shaders

`use std/gpu` gives the module `gpu` and, without a prefix, the types `vec2 vec3 vec4 mat4 color color_linear Texture Buffer`. It works on Windows x64 with Direct3D 11 and on Linux x64 with OpenGL 4.3. A program has one window, and everything from `gpu` belongs to the thread that started working with it.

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

`gpu.window:safe name width height`, by name: `resizable true`, `fullscreen false`, `vsync true`, `hidden false` (nobody sees it, the rest works).

`is_open close keep_open width height size set_size set_title set_fullscreen is_fullscreen minimize restore is_minimized scale`

## The loop

`frame dt` is the loop of the window: the `on` and `fixed_step` blocks above it in the same block are its parts. After the window is closed or after `break` the program goes on.

The order of one turn: events, video card errors, the `fixed_step` steps, the frame.

- `dt` is seconds, `f32`. In a frame it is at most 0.25; in `fixed_step 60 dt` it is always 1/60.
- A `fixed_step` that has fallen behind catches up, but at most 8 steps per frame: the rest of the time is lost.
- A minimized window computes and draws nothing, but hears events.
- `next` ends its own block, `break` the whole loop, `ret` works as usual.
- While the loop waits for a frame, other tasks run. Whatever waits inside a frame (the network, `sleep`, reading a file) holds up the picture: the warning W7001 is about this.
- `vsync false` gives frames without waiting. A loop without `gpu.present` runs 60 times a second, and so does a hidden window, unless it presents with `vsync false`: then it runs as fast as the computer can, which is handy for tests.
- While a person drags the window frame, the loop stands still on Windows: that is how the system works. On Linux it goes on.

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

Polling: `gpu.key_down "W"`, `gpu.mouse_down "left"`, `gpu.mouse`. In `frame` they tell what is so now, and inside a handler what was so at the moment of its event. A name from settings is checked by `gpu.is_key name`.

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
| `gpu.draw_text text at color` | `size font bold` |
| `gpu.measure_text text` | `size font bold`, the answer is a `vec2` |
| `gpu.camera at` | `zoom rotation`; `at` ends up in the middle of the picture |
| `gpu.camera_off`, `gpu.to_world pixel` | |
| `gpu.push_clip at size`, `gpu.pop_clip` | draw only inside; nested ones intersect |
| `gpu.present win` | show |

`at` is the top left corner, rotation is around the middle. Drawing goes in the order of the calls. Neighboring calls with one texture and one shader go to the video card together.

Colors are mixed as light, so half of white on black is 188, not 128.

Text is drawn with the system font; a character it does not have is looked up in others. A line break is `\n`. Not there: kerning, color emoji, Arabic script, word wrapping.

### Textures

- `gpu.load_texture:safe "hero.png"`: PNG and JPEG
- `gpu.texture:safe width height bytes`: four bytes per pixel: red, green, blue, opacity
- `gpu.texture:safe picture`: a picture of [`std/image`](std-image.md), after you have cut or drawn it
- `gpu.canvas:safe width height`: you draw into it:

```synd
gpu.draw_to picture fn
	gpu.draw_circle (vec2 50.0 50.0) 50.0 white
```

`smooth false` on any of them leaves the pixels square. `gpu.read_pixels:safe` reads a window or a texture back; `image.from_pixels:safe` makes a picture of the bytes, to save a screenshot.

## Video card errors

Drawing returns nothing. A failure is learned by the `on gpu.error err` of its loop; if there is none, by the function from `gpu.on_error`; if there is none of that either, the program stops. The function of `gpu.on_error` stays until the program ends, so it owns what it uses: `gpu.on_error (fn capture [log:own] err(Error) => …)`.

The video card can disappear: the driver was updated, it hung. The window and the device are created again by themselves, and an error with the code `DeviceLost` arrives. Textures and buffers have to be loaded again: the old ones have `is_lost` and are not drawn. `gpu.lose_device` checks this in a test.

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
- `if`, `for i in 0..15` with known bounds (or the variable has a bound: `count(i32)<0..16>:clamp`), `break`, `next`, `ret`, `:mut` parameters
- `sin cos tan asin acos atan atan2 exp exp2 ln log2 pow sqrt floor ceil round trunc fract abs sign min max clamp saturate mix step smoothstep`
- `dot cross length distance normalize reflect`
- `to_f32 to_int to_i32 to_u32`, without errors
- `picture sample uv`, `picture.size`

A fractional number without a type is `f32` there. Integers are not checked for overflow or division by zero. Everything else (`while`, `match`, strings, lists, ordinary functions, recursion) is a build error.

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
- `win.send_key "W"`, `send_mouse`, `send_button "left" at`, `send_wheel`, `send_text`, `send_close` send the window the same messages a person would: they arrive at the next turn of the loop.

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
