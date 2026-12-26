# @syndrom/ai

One way to ask a language model: Claude by its Messages API, and every service that speaks like OpenAI's chat completions, local ones included. Questions, chats, answers that come by pieces, tools and pictures.

```sh
synd add @syndrom/ai
```

```synd
use std/io
use pkg/ai

fn:safe time_now _input(JsonValue) -> str
	ret "12:00"

main
	words args
	if words.len < 2
		print "usage: synd run -- <model> <question>"
		ret
	chat (ai.claude (env "ANTHROPIC_API_KEY" or "") (words.0 or "")).chat "Answer in one sentence."
	chat:mut.add_tool (ai.tool:pass "time_now" "The time now" "{{\"type\":\"object\",\"properties\":{{}}}}" time_now)
	answer chat:mut.stream:pass (words.1 or "") fn piece
		io.write piece
		io.flush
	print ""
	print "{answer.len} letters, {chat.input_tokens} tokens in, {chat.output_tokens} out"
```

```text
usage: synd run -- <model> <question>
```

## Calls

```synd check
use pkg/ai

main
	key env "OPENAI_API_KEY" or ""
	// A service of your own, such as one on this computer, is named by its address.
	local ai.openai key "my-model" "http://localhost:11434/v1"
	print (local.ask:pass "Why is the sky blue?")
	print (local.ask:pass "What is in the picture?" [ai.image:pass "cat.jpg"])
	chat local.chat "You are a cook."
	print (chat:mut.say:pass "What goes with rice?")
	print (chat:mut.say:pass "And for dessert?")
```

- `ai.claude key model` and `ai.openai key model`. There is no default model: name the one you want.
- `client.ask question` and `client.stream question on_piece` for one question; `client.chat system` for a talk that remembers, with `say`, `stream`, `add_tool` and `remember`.
- A tool is a name, a description, the JSON Schema of its arguments and an `fn:safe` that takes a `JsonValue` and gives a text. When it fails, the model is told why.
- Pictures: `ai.image path`, `ai.image_bytes data "image/png"`, `ai.image_url address`.

## Settings of a client

| Field | What it does |
|---|---|
| `max_tokens` | the longest answer; 16000 for Claude, which demands a bound, and not sent to others |
| `system` | the task of the model in every chat |
| `extra` | more fields of the request, as a JSON object: `client.extra = "{{\"temperature\": 0}}"` for a service that takes it |
| `headers` | more headers, such as `anthropic-beta` |
| `limit_field` | the name of the bound for a compatible service: `max_completion_tokens`, or `max_tokens` for older ones |
| `timeout_sec`, `retries` | how long to wait, and how often a busy service is asked again |
| `root` | the only certificate to trust, for a server of your own |

Claude can hand a declined request to another model by itself. It is off here; turn it on with `client.headers set "anthropic-beta" "server-side-fallback-2026-07-01"` and `client.extra = "{{\"fallbacks\": \"default\"}}"`, for the models that have it.

## Good to know

- A service that is busy (429, 500, 502, 503, 504, 529) is asked again after the time it names. A connection that breaks is not retried: the answer would be paid for twice.
- An error has the status of the answer in its code (`"401"`), `"refusal"` when the model declined, `"truncated"` when a tool call was cut off, or `"rounds"` when the tools went on too long. The key is never in its text.
- A question that failed leaves no trace in the chat.
- `chat.stop_reason` says why the last answer ended; `"max_tokens"` or `"length"` means it is cut off.
- Claude's blocks of thinking and blocks of kinds this library does not know go back to the service as they came.

MIT licence.
