# @syndrom/ini

Read and write INI files, and change one value without losing the comments.

```sh
synd add @syndrom/ini
```

```synd
use std/io
use pkg/ini

main
	source "; the window\n[video]\nwidth = 1280 ; pixels\n"
	file ini.parse:safe source or (ini.new)
	print (ini.get file "video" "width" or "?")
	io.write (ini.replace:safe source "video" "width" "1920" or "")
```

```text
1280
; the window
[video]
width = 1920 ; pixels
```

Sections are written `[name]`, comments begin with `;` or `#`, and a value in double quotes is taken as it stands. What comes before the first section is under the empty name: `ini.get file "" "title"`.

`replace` works on the text of the file and leaves every other line alone; `write` makes a new text of an `Ini`.

`synd doc` on the source tells about every function. MIT licence.
