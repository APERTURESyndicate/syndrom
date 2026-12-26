# @syndrom/telegram

A Telegram bot on one page: commands, buttons, pictures. It asks Telegram for updates by long polling, so no public address is needed, and it waits out broken connections and "too many requests" by itself.

```sh
synd add @syndrom/telegram
```

```synd
use pkg/telegram

fn:safe start message(telegram.Message)
	_ message.reply:pass "Hello, {message.from.first_name}!" [[telegram.button "Again" "again"]]

fn:safe echo message(telegram.Message)
	_ message.reply:pass "You said: {message.text}"

fn:safe again press(telegram.Press)
	press.answer:pass
	_ press.reply:pass "Hello once more"

main
	// @BotFather gives the token. Keep it in the environment, not in the code.
	bot telegram.Bot (env "TELEGRAM_TOKEN" or "")
	bot:mut.on_command "start" start
	bot:mut.on_text echo
	bot:mut.on_press again
	if args has "run"
		bot:mut.run:pass
	else
		print "start the bot with: synd run -- run"
```

```text
start the bot with: synd run -- run
```

## Handlers

A handler is an `fn:safe` with one argument. When it fails, the failure goes into the log and the bot goes on.

| On the bot | Answers |
|---|---|
| `on_command "start" start` | "/start", "/start@your_bot"; what stands after it is `message.args` |
| `on_text echo` | every other text |
| `on_photo look` | a picture; `message.photo_bytes` gives the file |
| `on_press again` | a button made with `telegram.button` |

- A message has `reply`, `quote`, `reply_photo`, `reply_document` and `stop_bot`; a press has `answer`, `reply` and `stop_bot`.
- Outside of handlers: `bot:mut.send:pass chat_id "text"`, `send_photo`, `send_document`.
- Buttons are rows: `[[telegram.button "Yes" "yes", telegram.button "No" "no"], [telegram.link "Site" "https://example.com"]]`.
- `bot:mut.run` returns after `stop`. `bot:mut.poll` asks once and handles what has come.

## Good to know

- One update is handled at a time, in the order of arrival. An update whose handler failed does not come again.
- The token never appears in an error or in the log, and printing a `Bot` hides it.
- A call that was told to wait is sent again. A call that broke off on the way is not: it may have arrived.
- `base` points at a Bot API server of your own: `telegram.Bot token base: "http://127.0.0.1:8081"`.

MIT licence.
