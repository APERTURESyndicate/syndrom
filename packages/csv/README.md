# @syndrom/csv

Read and write CSV as [RFC 4180](https://www.rfc-editor.org/rfc/rfc4180) describes it: quotes, commas and line ends inside cells, other separators. A mistake is an error with its line.

```sh
synd add @syndrom/csv
```

```synd
use std/io
use pkg/csv

main
	heroes csv.parse_records:safe "name,hp\nLyra,100\n\"Grom, the Old\",40\n"
		on_fail why
			print "{why}"
			exit 1
	for hero:ref in heroes
		print "{hero get_clone "name" or ""}: {hero get_clone "hp" or ""}"
	io.write (csv.write:safe [["a", "b"], ["1", "two, three"]] or "")
```

```text
Lyra: 100
Grom, the Old: 40
a,b
1,"two, three"
```

- `parse` gives rows of cells, `parse_records` takes the names of the columns from the first row.
- `write` and `write_records` put quotes only where they are needed.
- The last argument is the separator: `csv.parse:safe text ";"` for files of Excel, `"\t"` for tabs.
- `harmless` guards a cell that came from a stranger: a spreadsheet would run `=…` as a formula.

`synd doc` on the source tells about every function. MIT licence.
