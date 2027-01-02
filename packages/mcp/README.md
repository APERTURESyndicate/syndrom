# @syndrom/mcp

Makes your program a tool for Claude and other AI assistants. It speaks the Model Context Protocol over stdin and
stdout, and a tool is described by an ordinary struct.

```sh
synd add @syndrom/mcp --allow env,programs
```

```synd check
use pkg/mcp

struct:json Add
	a(int)
	b(int) 0

fn:safe add numbers(Add) -> mcp.Reply
	ret mcp.text "{numbers.a + numbers.b}"

fn setup server(mcp.Server):mut
	server:mut.tool "add" "Adds two numbers" (Add 1) add params: ["a: the first number", "b: the second one"]

main
	mcp.serve "calc" "1.0.0" setup
```

`main` is that one line: `serve` runs until the client leaves. Build the program and give it to the client:

```sh
synd build --release
claude mcp add calc -- /full/path/to/the/built/program
```

## Arguments

The names and the types of a tool's arguments are the fields of its struct, marked `:json`. The third value of `tool`
is an example of it.

- A field is **required** when the example gives it a value and the struct has no default for it. Above, `a` is required
  and `b` is not.
- A default that is not empty, such as `times(int) 2`, is shown to the assistant.
- `params` holds lines `"name: what it is"`.
- A bound such as `limit(int)<1..100>` is checked, and the assistant reads what was wrong.
- A field with an enum needs the enum marked `:json` too.

A tool without arguments is `server:mut.action "name" "What it does" run`.

## What a tool gives back

`mcp.text "…"` or `mcp.image bytes "image/png"`, and both in one: `reply:mut.add_text`, `reply:mut.add_image`. A tool that
fails with `fail` answers with the error, so the assistant can try again.

## Resources and prompts

```synd skip
server:mut.resource "notes://all" "All notes" all_notes media: "application/json"
server:mut.prompt "summary" "Sum up the notes" (Summary) summary params: ["style: short or long"]
```

A resource is read by a function without parameters, a prompt takes a struct whose fields are all texts. The whole server
of notes is in `examples/notes`.

## print

Standard output belongs to the protocol. So `serve` starts the program a second time and the first one passes messages
between it and the client: `print` of your code comes out on stderr. For this the package needs `env` and `programs`.
A trap in a tool ends only the second program: the client gets an error, and the next request starts it again. What the
program kept in memory is gone then, so keep what matters in files.

## In a test

`mcp.server` makes a server that is not running, and `answer` takes one line of a client:

```synd
use pkg/mcp

fn setup server(mcp.Server):mut
	server:mut.action "hello" "Says hello" hello

fn:safe hello -> mcp.Reply
	ret mcp.text "hello"

main
	server mcp.server "greeter"
	setup server:mut
	print (server.answer "{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{{\"name\":\"hello\"}}}}" or "")
```

```text
{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"hello"}],"isError":false}}
```

## The protocol

Both ways are spoken: version 2026-07-28, where every request carries its version and `server/discover` tells what the
server is, and the older ones that begin with `initialize` (2025-11-25 back to 2024-11-05). `ping`, `tools/list`,
`tools/call`, `resources/list`, `resources/read`, `prompts/list` and `prompts/get` are answered; notifications are taken
without an answer. Lists come whole, without pages. There are no subscriptions, progress messages or requests to the
client, and no transport over HTTP.

The skill `skill/SKILL.md` teaches an assistant to write Syndrom and to make a tool of a program.

MIT licence.
