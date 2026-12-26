# __NAME__

A small HTTP server. It listens on http://127.0.0.1:8080, or on the port in the variable `PORT`. Ctrl+C stops it.

| Request | Answer |
|---|---|
| `GET /` | what to try |
| `GET /hello/Ann` | `{"message":"Hello, Ann!"}` |
| `POST /sum` with `{"values": [1, 2, 3]}` | `{"sum":6}` |

```
synd run     start the server
synd test    run the tests
synd build --release   make a program in out/
```

The code is in `src/main.synd`. `AGENTS.md` tells an AI assistant how to write Syndrom.
