# std/image: pictures in memory

Reading, changing and writing pictures. It is written in Syndrom and needs no library of the system, so it works on Windows, Linux, macOS and in WebAssembly (its files there are those that the page gives to `load`).

```synd
use std/image

main
	hero image.load:safe "hero.png" or (exit 1)
	big hero.resize (hero.width * 4) (hero.height * 4) smooth false
	sheet image.new 256 64 (color 0 0 0 0)
	sheet.draw big 0 0
	sheet.draw big.flip_x 128 0
	sheet.save:safe "sheet.png" or (exit 1)
```

A pixel is red, green, blue and opacity, each from 0 to 255; `color` comes with `use std/image`, and so do `color "#4c8dff"` and the names `white black red green blue yellow orange purple pink gray cyan brown transparent` ([more](std-gpu.md#colors)). `x` goes right and `y` goes down, from the upper left corner.

## Making a picture

| | |
|---|---|
| `image.load:safe path` | a PNG, JPEG or BMP file; `max_pixels` |
| `image.decode:safe bytes` | the same from memory (`buf<u8>` or `list<u8>`); `max_pixels` |
| `image.new width height color` | filled with one color, transparent without it |
| `image.from_pixels:safe width height bytes` | four bytes per pixel, row after row, as `gpu.read_pixels` gives them |

## Looking and changing

| | |
|---|---|
| `picture.width`, `picture.height`, `picture.pixels` | size and bytes |
| `picture.get x y` | the color, or nothing outside the picture |
| `picture.set x y color` | one pixel; outside the picture the program stops |
| `picture.fill color`, `picture.fill_rect x y width height color` | the color replaces what was there, opacity included |
| `picture.draw other x y` | another picture on top, its transparent pixels let this one through |

These give a new picture and leave the old one:

| | |
|---|---|
| `picture.crop x y width height` | a part; it has to lie inside |
| `picture.resize width height` | smooth; `smooth false` keeps pixels square, for pixel art |
| `picture.flip_x`, `picture.flip_y` | mirrored left to right, top to bottom |
| `picture.rotate 90` | clockwise; 180, 270 and -90 too |
| `picture.gray` | without colors |

## Writing

| | |
|---|---|
| `picture.save:safe path` | by the end of the name: `.png` or `.bmp` |
| `picture.encode_png`, `picture.encode_bmp` | the bytes of a file |

## What is read

- PNG: every color type and depth, palettes with transparency, interlacing; the check sums are tested. 16 bits become 8.
- JPEG: baseline and progressive, gray or three colors, any of the usual subsamplings. The orientation from EXIF is applied. Not read: arithmetic coding, 12 bits, CMYK.
- BMP: 24 and 32 bits, not packed.

Writing JPEG is not there. A side of a picture is up to 16384 pixels and a picture up to 67108864 pixels; `max_pixels` lowers that for files from strangers. A damaged file is an error with a message, never a stop of the program.
