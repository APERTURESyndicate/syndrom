# @syndrom/fuzzy

Find similar words, and search lists by a few letters the way editors do.

```sh
synd add @syndrom/fuzzy
```

```synd
use pkg/fuzzy

main
	print (fuzzy.distance "kitten" "sitting")
	print "did you mean {fuzzy.closest "instal" ["install", "publish", "remove"] or "nothing"}?"
	for found:ref in fuzzy.search "opf" ["src/profile.synd", "src/openFile.synd", "docs/options.md"]
		print (fuzzy.highlight found (fn part(str) => "[{part}]"))
```

```text
3
did you mean install?
src/[op]en[F]ile.synd
```

- `distance` counts letters that are added, taken out, replaced or swapped with a neighbour; `similarity` gives the same as a number from 0 to 1.
- `closest` is for «did you mean …?»: it gives nothing when no word is near enough.
- `search` puts first what matches at the starts of words and in a row. Case matters only when the pattern has a big letter.

`synd doc` on the source tells about every function. MIT licence.
