# @syndrom/mail

Send mail by SMTP: STARTTLS or TLS from the first byte, the sign-ins PLAIN and LOGIN, text, HTML and attachments, names and subjects in any script.

```sh
synd add @syndrom/mail
```

```synd
use pkg/mail

main
	letter mail.letter "Shop <shop@example.com>" "ann@example.com" "Your order" "It is on its way."
	letter.html = "<p>It is <b>on its way</b>.</p>"
	letter.bcc add "archive@example.com"
	// The password comes from the environment, not from the code.
	server mail.server "smtp.example.com" 587 "shop@example.com" (env "MAIL_PASSWORD" or "")
	if args has "send"
		server.send:pass letter
		print "sent"
	else
		print "send it with: synd run -- send"
```

```text
send it with: synd run -- send
```

## Parts

- `mail.server host port user password`. Port 465 means TLS at once, every other port STARTTLS. Leave the name out for a server that asks for none.
- `mail.letter from to subject text`. More people: `to`, `cc`, `bcc`, each a list; `reply_to` for the answers.
- `letter.attach path`, or `letter.attach_bytes name data` for what is not a file. The type is told by the end of the name.
- `letter.compose` gives the message as it goes to the server, to look at it or to keep a copy.

## Settings of a server

| Field | What it does |
|---|---|
| `security` | `"starttls"`, `"tls"`, or `"none"` for a server on this computer |
| `root` | the only certificate to trust, for a server of your own |
| `hello` | the name this computer gives in its greeting |
| `timeout_sec` | how long to wait for the server |

## Good to know

- A server that does not offer STARTTLS gets nothing: the letter is never sent in the open by itself. With `"none"` a password goes to `localhost` only.
- A refusal has the number of the server in its code, such as `"535"` for a wrong password or `"550"` for an unknown address. The password is never in the text of an error.
- When one recipient is refused, the letter goes to nobody.
- An address is written with English letters; the name beside it may be in any script.
- Reading mail is not here.

MIT licence.
