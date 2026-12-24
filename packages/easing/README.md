# @syndrom/easing

Easing curves for animations.

```sh
synd add @syndrom/easing
```

```synd
use pkg/easing

main
	for i in 0..4
		t i.to_float / 4.0
		print "{easing.between 0.0 200.0 t easing.out_cubic}"
	curve easing.by_name "in_out_back" or easing.linear
	print (curve 0.5)
```

```text
0.0
115.625
175.0
196.875
200.0
0.5
```

- `in_`, `out_` and `in_out_` of `sine`, `quad`, `cubic`, `quart`, `quint`, `expo`, `circ`, `back`, `elastic` and `bounce`, as on [easings.net](https://easings.net), and `linear`.
- `bezier t x1 y1 x2 y2` is `cubic-bezier(x1, y1, x2, y2)` of CSS, `steps t 4` is `steps(4, end)`.
- `spring time duration bounce` is a spring that is pulled to 1; its time is in seconds.
- `by_name` and `names` are for settings and editors.

`synd doc` on the source tells about every function. MIT licence.
