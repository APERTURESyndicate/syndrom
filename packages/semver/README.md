# @syndrom/semver

Read, compare and sort version numbers by [semver.org](https://semver.org), and check them against ranges.

```sh
synd add @syndrom/semver
```

```synd
use pkg/semver

main
	version semver.parse:safe "1.4.2"
		on_fail why
			print "{why}"
			exit 1
	print (semver.bump version semver.Part.Minor)
	print (semver.suits:safe "1.9.0" "^1.4" or false)
	print (semver.suits:safe "2.0.0-beta.1" "^1.4 || ^2" or false)
```

```text
1.5.0
true
false
```

Ranges: `^1.4`, `~1.4.2`, `1.x`, `>=1.2 <3`, `1.2.0 - 1.8.0`, and several of them with `||` between. A version with a tag, such as `2.0.0-beta.1`, suits only a range that names a tag of the same three numbers.

`Version` has an order, so `versions sort` works, and `semver.newest versions range` picks the best one.

`synd doc` on the source tells about every function. MIT licence.
