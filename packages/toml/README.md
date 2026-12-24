# @syndrom/toml

Read and write [TOML 1.0](https://toml.io/en/v1.0.0). What breaks its rules is an error with its line.

```sh
synd add @syndrom/toml
```

```synd
use pkg/toml

struct:json Server
	host(str)
	ports(list<int>)

struct:json Config
	title(str)
	server(Server)

main
	file toml.parse:safe "title = \"Demo\"\n\n[server]\nhost = \"localhost\"\nports = [8000, 8001]\n"
		on_fail why
			print "{why}"
			exit 1
	print (toml.text_at file "server.host" or "?")
	print (toml.int_at file "server.ports.1" or 0)
	config Config:from_json:safe (toml.to_json:safe file or "")
		on_fail why
			print "{why}"
			exit 1
	print "{config.title}: {config.server.ports.len} ports"
```

```text
localhost
8001
Demo: 2 ports
```

- `get`, `text_at`, `int_at`, `float_at` and `bool_at` take a path: keys and numbers of items with dots between.
- `Toml` is an enum, so `match` sees everything a file can hold. Dates are texts in `Toml.Moment`.
- `to_json` turns a file into JSON, and with it into your own struct.
- `write` makes a file again: plain values first, then the tables. Comments are not kept.

`synd doc` on the source tells about every function. MIT licence.
