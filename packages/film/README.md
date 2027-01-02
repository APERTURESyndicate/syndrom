# @syndrom/film

Films from code. Scenes in time, each a function that draws with `std/gpu`, and sounds at their moments. Try one frame,
watch it in a window, or write the whole film: an mp4 when `ffmpeg` is in PATH, PNG frames and a WAV when it is not.

```sh
synd add @syndrom/film --allow files,programs
```

```synd check
use std/gpu
use pkg/film

fn title shot(film.Shot)
	shown film.ease_out shot.t 0.2 1.1
	y film.mix 420.0 360.0 shown
	words shot.text "title" "Hello"
	gpu.draw_text words (vec2 640.0 y.to_f32) (film.fade white shown) size 120.0 align "center" anchor "middle"

fn:safe setup movie(film.Movie):mut
	movie.background = color 14 12 24
	movie:mut.scene 0.0 5.0 title
	movie:mut.tone 0.2 440.0 0.5

main
	film.run 1280 720 30 setup
```

```sh
synd run --release                        # the preview in a window
synd run --release -- --frame 90          # one frame: out/frame-90.png
synd run --release -- --render            # the film: out/film.mp4
synd run --release -- --render intro.mp4
```

The preview plays again and again, without sound. Space stops it, the arrows step one frame, Home goes to the start.

## Scenes and time

`movie:mut.scene from to draw` takes seconds. Scenes that share a moment are painted in the order they were added; the
film ends with the last of them. `draw` gets a `Shot`: `t` since the scene began, `at` since the film began, `progress`
from 0 to 1, `length`, `width`, `height`.

The picture must depend on the time alone, so that frame 90 looks the same on its own and inside the film: no counters
that grow from frame to frame, and random numbers only from the number of a thing or of a moment.

Moves take a time and the two moments between which they happen, and give 0 to 1: `film.part`, `ease`, `ease_in`,
`ease_out`, `back`. `film.mix a b share` is the value on the way, `film.fade colour share` a colour that appears.

```synd
use pkg/film

main
	shown film.ease 0.5 0.0 1.0
	print shown (film.mix 0.0 300.0 shown) (film.part 3.0 1.0 2.0)
```

```text
0.5 150.0 1.0
```

## Text, shapes and pictures

Everything of [`std/gpu`](https://syndrom.aperturesyndicate.com/guide/) works: `gpu.draw_text`, `draw_rect`,
`draw_circle`, `draw_sprite`, the camera and 3D. Load a picture once, in `setup`, and give it to its scene:

```synd skip
logo gpu.load_texture:pass "logo.png"
movie:mut.scene 0.0 3.0 fn capture [logo:own] shot(film.Shot)
	gpu.draw_sprite logo (vec2 100.0 100.0) tint (film.fade white (film.ease shot.t 0.0 1.0))
```

## Sound

`movie:mut.tone at hz length volume` is a soft beep. `movie:mut.sound:pass at "hit.wav" volume` puts a file at its
moment; a `.wav` of 16 bits or of floats is read by the package, other kinds need `ffmpeg`.

## Settings without building again

Put the words and numbers that you are still trying into `film.synx` beside the program:

```synx
title Syndrom
logo
  size 120
  colour "#4c8dff"
```

`shot.text "title" "…"`, `shot.number "logo.size" 120.0`, `shot.paint "logo.colour" white`. The second value is used when
the file or the key is not there. The preview reads the file again twice a second; `--settings other.synx` names another.

## Without ffmpeg

`--render` then writes `out/film.mp4.frames/00000.png` and so on, and `out/film.mp4.wav`, and prints the command that
joins them.

## Notes

Frames are drawn into pictures in memory, so `--frame` and `--render` open no window. Build with `--release`: writing
PNG frames is many times slower without it. `examples/hello` is a whole film of five seconds.

MIT licence.
