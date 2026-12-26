# @syndrom/discord

A Discord bot on one page: messages, slash commands, files. It talks to the gateway (version 10), sends the heartbeat, resumes a lost session and connects anew when it has to.

```sh
synd add @syndrom/discord
```

```synd
use pkg/discord

fn:safe hello message(discord.Message)
	if message.content == "!hello"
		_ message.reply:pass "Hello, {message.author.username}!"

fn:safe roll slash(discord.Slash)
	text slash.option "sides"
	sides text.to_int:safe or 6
	slash.reply:pass "You rolled {rand (1..(sides max 2))}"

main
	// The token of the bot from the page of the application. Keep it in the environment, not in the code.
	bot discord.Bot (env "DISCORD_TOKEN" or "")
	bot:mut.on_message hello
	bot:mut.on_slash "roll" "Rolls a die" roll [discord.int_param "sides" "How many sides" false]
	if args has "run"
		bot:mut.run:pass
	else
		print "start the bot with: synd run -- run"
```

```text
start the bot with: synd run -- run
```

## What there is

- `on_message` hears the messages of people; the bot does not hear other bots, nor itself. A message has `reply`, `send`, `reply_file` and `stop_bot`.
- `on_slash name description handler [params]` adds a slash command: `discord.text_param`, `discord.int_param`. A slash has `option name`, `reply` (with `private: true` only this person sees it), `reply_file`, `defer_reply`, `edit_reply` and `stop_bot`.
- Outside of handlers: `bot:mut.send:pass channel_id "text"` and `send_file`.
- `bot:mut.run` returns after `stop_bot`. A refused token or intent ends it with an error whose code is `"refused"`.

## Good to know

- To read what people write, turn on **Message Content Intent** on the page of the application. A bot that does without it sets `intents: discord.GUILDS + discord.GUILD_MESSAGES`.
- Slash commands of the bot are registered when it connects and replace those registered before. With `guild_id` they belong to one server and appear at once; for everywhere it may take an hour.
- A slash command has to be answered within three seconds. For longer work call `defer_reply` first.
- Handlers run one after another; the heartbeat goes on while one is at work.
- An answer of the bot does not wake `@everyone`, whatever stands in its text.
- A call that was told to wait ("429") is sent again. The token never appears in an error or in the log.

MIT licence.
