# std/db: SQLite and PostgreSQL

One type `Sql` for both databases: the address decides which one. There is also a local key–value store (`db.open_kv`); `synd doc std/db` describes it.

```synd
use std/db

struct Player
	id(int)
	name(str)
	hp(option<int>)

fn:safe strong conn(db.Sql):mut from(int) -> list<Player>
	q:sql "SELECT id, name, hp FROM players WHERE hp >= {from} ORDER BY id"
	ret conn query<Player>:pass q

fn:safe rename conn(db.Sql):mut id(int) name(str)
	tx conn begin:pass
	q:sql "UPDATE players SET name = {name} WHERE id = {id}"
	if (conn exec:pass q) != 1
		fail Error.Missing "there is no player {id}"
	tx commit:pass

fn:safe work
	conn db.open_sql:pass (env:pass "DATABASE_URL")
	conn.set_timeout 5_s
	rename:pass conn:mut 1 "O'Neil"
	for player in strong:pass conn:mut 10
		print "{player.name}: {player.hp or 0}"
```

- `exec` gives how many rows changed, `query<T>` all the rows, `one<T>` one or `none`; a second row is `Error.Range`. `T` is a structure with fields named after the columns, or a single value.
- A transaction without `commit` rolls back by itself: on an error, on cancellation and at the end of its life.
- One connection serves one task. Several tasks need a pool.

## The address

- `"data/app.db"` is an SQLite file, `":memory:"` is a database in memory.
- `postgres://user:password@host:port/database?parameter=value`. The default port is 5432, the default database is named after the user. The characters `/ ? # % @` in a password are written as `%2F %3F %23 %25 %40`.

Without a password in the address, `PGPASSWORD` is taken. Neither the password nor any other piece of the address gets into error texts.

| Parameter | What it means |
|---|---|
| `sslmode=verify-full` | encryption, the server's certificate and its name are checked. **This is the default for any computer but your own** |
| `sslmode=require` | encryption without checking who you are talking to: a fake server will read the queries and may ask for the password in plain text |
| `sslmode=disable` | in the open; for a closed network of your own. The default for `127.0.0.1` and `::1` |
| `sslrootcert=ca.pem` | whom to trust instead of the system's certificates; `system` for the system's own |
| `connect_timeout=5` | seconds for connecting and logging in, 10 by default; 0 for as long as it takes |
| `application_name`, `options` | as in libpq: `options=-c%20search_path%3Dgame` |

- A server without TLS is refused: the library never switches to an open connection by itself, there is no `prefer` and no `allow`.
- Logging in: trust, password, md5, SCRAM-SHA-256. A password and md5 without encryption go only to your own computer. In SCRAM the server also proves that it knows the password.
- Not there: Unix sockets, several hosts in one address, client certificates, `channel_binding=require`.

## The query

A query is `q:sql "…"`, values are `{x}` without quotes. To PostgreSQL they go apart from the text, as `$1`, `$2`.

**What is checked at build time.** Which database will answer is not known at build time, so the check is common to both. Quotes, parentheses, the order of words, the place of every `{x}`, one statement per query, no `?` or `$1` written by hand: otherwise it is a build error. Words of one dialect (`$$…$$`, `::type`, `RETURNING`, `ON CONFLICT`, `ILIKE`, `ARRAY[…]`, `` `name` ``) pass, and the other database refuses when the query runs. Protection against injected text is no weaker for this: a value never becomes part of the query.

- A table or column name cannot be a value: use `db.name`.
- The jsonb operators `?`, `?|`, `?&` are taken by the parameter mark: there are `jsonb_exists`, `jsonb_exists_any`, `jsonb_exists_all`.
- `SET` takes no parameters: use `SELECT set_config('app.user', {id}, true)`.

| Syndrom | PostgreSQL → program | program → PostgreSQL |
|---|---|---|
| `bool` | `bool` | `bool` |
| `int` and other integers | `int2`, `int4`, `int8`; `numeric` without a fractional part | `int4`, large ones `int8` |
| `float` | `float4`, `float8`, `numeric` | `numeric` |
| `str` | everything else, as the server writes it: `text`, `uuid`, `jsonb`, `date`, `timestamptz`, arrays; `numeric` without loss | text, and the type comes from its place in the query |
| `buf<u8>`, `list<u8>` | `bytea` | `bytea` |
| `option<T>` | `NULL` is `none` | `none` is `NULL` |

- Time is in ISO: `2026-12-23 10:11:12.5+02`.
- When the type cannot be seen from the place (`concat({x})`), the server says so; the answer is `{x}::text`.
- An array is passed as text: `id = ANY({"{{1,2}}"}::int[])`.
- The number of a new row: `last_id` in SQLite, `INSERT … RETURNING id` with `one<int>` in PostgreSQL.

## Deadline and cancellation

`conn.set_timeout 5_s` is how long one query may take, including waiting for someone else's lock. After that comes `Error.Timeout`; `0_s` removes the deadline. Without it SQLite waits 5 seconds for a busy database, and a query runs as long as it needs.

Canceling a task (`await job timeout 5_s`, the end of a `select`, leaving a function) stops the query in the database too. In PostgreSQL a separate connection tells it (CancelRequest); if the server has not answered in 2 seconds, the connection is closed, and the next query says "the connection is lost".

An interrupted query changes nothing. Inside a transaction SQLite may then roll the whole of it back, PostgreSQL waits for `rollback`. If a `commit` was cut off, only the database knows whether it went through.

## The pool

```synd
use std/db
use std/net

struct:json Score
	name(str)
	points(int)

fn:safe serve
	pool db.open_pool:pass (env:pass "DATABASE_URL") 10
	server 8080
		route get "/top"
			conn pool.take:pass 2_s
			conn.set_timeout 1_s
			rows conn query<Score>:pass "SELECT name, points FROM scores ORDER BY points DESC LIMIT 10"
			ret (json_response rows)
```

- `db.open_pool address size` opens the first connection at once: a mistake in the address shows at startup. The others are opened when needed and are not closed.
- `pool.take` waits for a free one in turn, 10 seconds by default, `0_s` for as long as it takes; then `Error.Timeout`.
- A connection returns by itself, at the end of the variable's life or on `close`. An open transaction is rolled back. The next one gets nothing from the previous one: in PostgreSQL there is `DISCARD ALL`, in SQLite a connection is reopened after `PRAGMA`, `ATTACH`, `CREATE` and other commands that are not ordinary.
- A broken connection is replaced by the pool itself, at the next `take`.
- A pool is a handle: `clone` leads to the same pool, and it can be given to `task:parallel` and to `server`. A connection itself is not given to another thread.
- `:memory:` does not suit a pool: every connection would have a database of its own.

## Errors

| Error | When |
|---|---|
| `IO` | the database's answer. For PostgreSQL the code is at the end: `… (SQLSTATE 23505)`. The server's details (`DETAIL`) are not shown: they may contain data |
| `Timeout` | the deadline of a query, of logging in or of waiting in the pool has passed |
| `Convert`, `Decode` | a column of the wrong type; a value the database will not accept; the server answered outside the protocol |
| `Range` | a second row in `one`; a response that is too large |

After a server error the connection can be used further.

**Limits of a PostgreSQL response**: a row is 64 MiB, the whole response 256 MiB, the `bytea` bytes in one row 8 MiB. Anything bigger goes in parts, through `LIMIT` and `substring`.

**Not there**: `COPY`, `LISTEN` notifications, reading a response row by row, several statements in one query.
