# @syndrom/noise

Noise in layers for games: hills, clouds, caves and cells. It stands on `Noise` of `std/math`, which gives one layer.

```sh
synd add @syndrom/noise
```

```synd
use std/math
use pkg/noise

main
	world math.Noise.new 7
	map noise.height_map world 48 8 20.0
	for row in 0..7
		line ""
		for column in 0..47
			height map.(row * 48 + column) or 0.0
			line add (" .:-=+*#" slice ((height * 7.99).floor.to_int:safe or 0) 1 or " ")
		print line
```

```text
--=++-::::--==+*******#*-----:::::--===--===-:..
:-===:..:-==+++****#**++-----::.:-==++=---==-:::
:--=-:.::==++***++****+===--=---:-=++*+=--====-:
:----::--==++*+===+*##+=====-=-::-=++++=-=====--
:.::-:-==+++++++=-+*###*=+==--:..:-============-
. .:::-++****+++==+*###**+==--:. .:--==+++====-:
.  ..:-+**#**======*###***=---:.  ..-=++**+====-
. ..:-=+***++===+++*##***+=--::    .-=+****++===
```

- `fractal` and `fractal_3d` for hills and clouds, `ridged` for mountains and rivers, `billow` for smoke and stone, `warped` for marble and strange coasts.
- `cells` for stones, scales, cracks and borders of lands.
- `tiled` goes on without a seam: for textures and for worlds that one can walk around.
- `height_map` fills a whole map with numbers from 0 to 1.

`noise.layers 6 2.0 0.55` says how many layers there are, how much finer and how much weaker each next one is. The same seed always gives the same world.

`synd doc` on the source tells about every function. MIT licence.
