# @syndrom/table

Tables for the terminal and for Markdown. Columns line up whatever the cells hold, colours and wide signs too.

```sh
synd add @syndrom/table
```

```synd
use pkg/table

main
	heroes table.new ["name", "hp"]
	table.add heroes:mut ["Lyra", "100"]
	table.add heroes:mut ["日本", "7"]
	table.set_align heroes:mut 1 table.Align.Right
	print (table.show heroes)
	heroes.style = table.Style.Markdown
	print (table.show heroes)
```

```text
┌──────┬─────┐
│ name │  hp │
├──────┼─────┤
│ Lyra │ 100 │
│ 日本 │   7 │
└──────┴─────┘
| name |  hp |
| ---- | --: |
| Lyra | 100 |
| 日本 |   7 |
```

Styles are `Lines`, `Plain` (only spaces between the columns) and `Markdown`. `heroes.widest = 20` cuts longer cells with `…`.

It uses `@syndrom/colors`, which `synd add` brings along.

`synd doc` on the source tells about every function. MIT licence.
