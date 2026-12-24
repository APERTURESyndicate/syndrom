# @syndrom/colors

Colours and styles for the terminal, and the width of a text on the screen.

```sh
synd add @syndrom/colors
```

```synd
use pkg/colors

main
	word colors.red "one {colors.bold "two"}"
	print (colors.strip word)
	print "{colors.width word} {colors.width "日本 🎈"}"
	print "[{colors.strip (colors.pad (colors.green "ok") 6)}]"
	print (colors.fit "a long story" 7)
```

```text
one two
7 7
[ok    ]
a long…
```

- `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white`, `black`, `gray`; `on_red` and others behind the text; `bold`, `dim`, `italic`, `underline`, `inverse`, `strike`; `rgb` and `hex` for any colour. They can lie in one another.
- `colors.show text` prints colours only where they are wanted: it looks at `NO_COLOR`, `FORCE_COLOR` and `TERM`.
- `strip` takes out every command to the terminal. Do that with a text of a stranger before you print it.
- `width`, `pad` and `fit` count places on the screen: a colour takes none, `日` and `🎈` take two.

`synd doc` on the source tells about every function. MIT licence.
