---
name: syndrom-tools
description: Write programs in Syndrom (.synd files) and turn one into a tool for an AI assistant with an MCP server. Use when asked to write Syndrom, to make a tool or an MCP server in it, or to connect such a program to Claude.
---

# Writing Syndrom and making a tool of a program

Syndrom is a compiled, statically typed language without a garbage collector. You have probably not seen it: write only
what is shown here or in its guide, and run `synd check` after every change. The errors say what to write instead.

## Install

Only if `synd version` fails. Ask the user before installing anything.

- Windows: the installer from <https://syndrom.aperturesyndicate.com/versions/>. No administrator rights are needed.
- Linux x64: the archive from the same page; it needs clang 18 or newer.

Guide: <https://syndrom.aperturesyndicate.com/guide/>. Help on a module: `synd doc std/fs`.

## The rules that trip up newcomers

- Indent with one Tab per level.
- A function is called without parentheses or commas: `add 1 2`. A call inside an expression is in parentheses.
- `x 5` declares, `x = 6` changes. No `let`.
- `ret`, `next`, `elif`; no `return`, `continue`, `else if`.
- `xs.(i)` is the item and the program stops when there is none, `xs get i or 0` asks for it, `xs add x` appends.
- A function that can fail is `fn:safe`; every call says `:safe` or `:pass`. `fail Error.Custom "why"` makes the error.
- A parameter that the function changes is marked `:mut` on the parameter and in the call.

```synd
fn total prices(list<int>) -> int
	sum 0
	for price in prices
		sum += price
	ret sum

main
	print "total: {total [3, 4]}"
```

## A tool

```sh
synd new mytool
cd mytool
synd add @syndrom/mcp --allow env,programs
```

`src/main.synd`:

```synd
use pkg/mcp

// One struct per tool: its fields are the arguments.
struct:json Find
	word(str)
	limit(int)<1..100> 10

fn:safe find wanted(Find) -> mcp.Reply
	lines read_lines:pass "notes.txt"
	found(list<str>) []
	for line in lines
		if found.len < wanted.limit and wanted.word in line
			found add line.clone
	ret mcp.text (found join "\n")

fn setup server(mcp.Server):mut
	server:mut.tool "find" "Finds lines with a word in the notes" (Find "milk") find params: ["word: what to look for", "limit: the most lines"]

main
	mcp.serve "mytool" "1.0.0" setup
```

- The example `(Find "milk")` gives a value to what is required and leaves the rest to the defaults.
- `main` holds only `mcp.serve`: what stands before it runs twice.
- `print` is safe, it goes to stderr. Never read the keyboard: stdin belongs to the protocol.
- Say in the description of a tool and of each argument what the assistant needs to choose right.
- A tool that changes or deletes something should say so in its description.

## Test, build, connect

```synd
test "the tool finds a line"
	server mcp.server "mytool"
	setup server:mut
	said server.answer "{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}}" or ""
	assert "find" in said, said
```

```sh
synd test
synd build --release
claude mcp add mytool -- /full/path/to/the/built/program
```

`synd build` prints where the program is. The program starts in the folder the client works in, so open files by full
paths unless that folder is meant. In `claude`, `/mcp` shows whether the server answers. For other clients add to their
configuration a server with `command` set to the full path of the program.

After a change build again and restart the client or reconnect the server.
