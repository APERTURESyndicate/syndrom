import { describe, expect, test } from "bun:test";
import { checkSource, script } from "./check-source.ts";

const places = (text: string): string[] => checkSource(text).diags.map(({ code, span }) => `${code} ${span.line}:${span.col}`);

describe(":regex", () => {
  const at = (line: string): string[] => places(`!script\n${line}\n`);

  test("a pattern error points at its character", () => {
    expect(at('re:regex raw "ab(c"')).toEqual(["E4001 2:17"]);
    expect(at('re:regex "\\\\d+😀(\\u{41}"')).toEqual(["E4001 2:16"]);
    expect(at('re:regex raw """\nab\nc**\n"""')).toEqual(["E4001 4:3"]);
    expect(at("re:regex raw \"\"\"\r\na\r\n[b\"\"\"")).toEqual(["E4001 4:1"]);
  });

  test("the pattern is known at build time", () => {
    expect(at('re:regex "a{{2}}"')).toEqual([]);
    expect(at('re:regex "a{2}"')).toEqual(["E4001 2:12"]);
    expect(script("t (len args)", 're:regex "{t}+"')).toEqual(["E4001:3"]);
    expect(script("re:regex 5")).toEqual(["E2101:2"]);
    expect(script("re:regex")).toEqual(["E1101:2"]);
    expect(script('re:regex:map "a"')).toEqual(["E1101:2"]);
    expect(places('RE:const:regex "a"\nmain\n\tprint (RE matches "a")\n')).toEqual(["E4001 1:1"]);
  });

  test("too big a pattern is advised to be compiled at run time", () => {
    const { diags } = checkSource('!script\nre:regex raw "\\p{L}{900}"\n');
    expect(diags.map(({ code, message }) => `${code} ${message}`)).toEqual([expect.stringMatching(/^E4001 .*regex\.compile:safe`$/)]);
  }, 60_000);
});

describe(":sql", () => {
  // One program for all the queries: they stand in the lines from 9 on.
  const placesOf = (queries: string[]): string[] => {
    const start = ["!script", "use std/db", 't "x"', "n 5", 'col db.name:safe "x"', "\ton_fail e", "\t\texit 1", 'print "{t} {n} {col}"'];
    return places([...start, ...queries.map((query, at) => `_q${at}:sql "${query}"`), ""].join("\n"));
  };

  const good = [
    "SELECT name FROM a WHERE x = {n} AND y IN ({n}, {t}) LIMIT {n} OFFSET {n}",
    "SELECT CAST({n} AS INTEGER), a.b -> {t}, x IS NOT DISTINCT FROM {n} FROM a",
    "SELECT * FROM {col} WHERE {col} = {n} ORDER BY {col} DESC, x = {n}",
    "INSERT INTO a (x, {col}) VALUES ({n}, {t}) ON CONFLICT (x) DO UPDATE SET x = {n}, {col} = {t}",
    "UPDATE a SET x = {t}, y = max({n}, 1) WHERE z = {n}",
    "WITH c(x) AS (SELECT {n} UNION ALL SELECT x + 1 FROM c WHERE x < {n}) SELECT x FROM c GROUP BY x HAVING x > {n}",
    "ATTACH {t} AS {t}",
    "SELECT ';', '?', 'it''s', [a?b]; -- ?",
    "CREATE TRIGGER a AFTER INSERT ON b BEGIN DELETE FROM c; END",
    "SELECT /* a /* b */ {n}, [a {{b}}], x FROM[a b]",
    // PostgreSQL.
    "SELECT {t}::jsonb ->> 'a', x::int[], a.b::text FROM a WHERE b ILIKE {t} AND c = ANY({t}::int[]) AND d @> {t}::jsonb",
    "INSERT INTO a (x, y) VALUES ({n}, ARRAY[{n}, {n} + 1]) ON CONFLICT ON CONSTRAINT k DO NOTHING RETURNING id, x::text",
    "UPDATE a SET tags = ARRAY[{t}, {t}], y[2] = {n}, z = a.b[1:{n}] FROM b WHERE a.id = b.id AND a.i[b.lo:b.hi] = {t} RETURNING *",
    "SELECT ARRAY[[1, {n}], [3, 4]], ARRAY [{n}], ({t}::int[])[{n}], '{{1,2}}'::int[]",
    "SELECT $$it's {{t}} ? :id$$, $q$ $$ ; $q$, E'it\\\\'s ? ', a$b FROM a /* one /* two ? */ :three */ WHERE x = {n}",
    "SELECT extract(year FROM {t}::date), position({t} IN {t}), substring({t} FROM {n} FOR {n}), trim(both FROM {t})",
    "SELECT * FROM a WHERE v @@ to_tsquery({t}) AND w @@websearch_to_tsquery({t}) AND x <@y AND z SIMILAR TO {t}",
    "(SELECT {n}) UNION ALL (SELECT 2) ORDER BY 1",
    "SELECT count(*) FILTER (WHERE x > {n}), row_number() OVER (PARTITION BY y ORDER BY z) FROM a TABLESAMPLE system ({n})",
    "MERGE INTO a USING (SELECT {n} AS id) b ON a.id = b.id WHEN MATCHED THEN UPDATE SET x = {n} WHEN NOT MATCHED THEN INSERT (id, x) VALUES (b.id, {n})",
    "DO $$ BEGIN PERFORM 1; END $$",
    "CREATE OR REPLACE FUNCTION f(a int) RETURNS int BEGIN ATOMIC SELECT a; SELECT a + 1; END",
    "TRUNCATE a",
    "SELECT set_config('app.user', {t}, true)",
  ];
  test("queries with parameters in their places", () => {
    expect(placesOf(good)).toEqual([]);
  });

  const bad: [string, string][] = [
    ["SELECT * FROM {t}", "E7001 15"],
    ["SELECT * FROM a JOIN {t} ON 1", "E7001 22"],
    ["SELECT a.{t} FROM a", "E7001 10"],
    ["INSERT INTO a ({t}) VALUES ({n})", "E7001 16"],
    ["UPDATE a SET x = 1, {t} = 2", "E7001 21"],
    ["SELECT * FROM a ORDER BY x, {t} DESC", "E7001 29"],
    ["SELECT * FROM a WHERE x = '{t}'", "E7001 28"],
    ["SELECT '{col}'", "E7001 9"],
    ["SELECT 1 -- {t}", "E7001 13"],
    ["SELECT ?", "E7001 8"],
    ["SELECT :id", "E7001 8"],
    ["SELECT * FROM a WHERE x IN {n}", "E7001 28"],
    ["SELECT 1 {n}", "E7001 10"],
    ["PRAGMA user_version = {n}", "E7001 23"],
    ["SELECT 1; DELETE FROM a", "E7001 11"],
    ["SELCT 1", "E7001 1"],
    ["(SELCT 1)", "E7001 2"],
    ["SELECT $1", "E7001 8"],
    ["SELECT $a", "E7001 8"],
    ["SELECT :1", "E7001 8"],
    ["SELECT x::{t}", "E7001 11"],
    ["SELECT $${t}$$", "E7001 10"],
    ["SELECT $a$ {n} $a$", "E7001 12"],
    ["SELECT E'\\\\'{n}'", "E7001 13"],
    ["SELECT $$a", "E7001 8"],
    ["SELECT [a {n}]", "E7001 11"],
    ["SELECT ARRAY[1, (2]", "E7001 17"],
    ["SELECT ARRAY[1", "E7001 13"],
    ["SELECT 1]", "E7001 9"],
    ["UPDATE a SET x = ARRAY[1], {t} = 2", "E7001 28"],
    ["SELECT a, b FROM a WHERE a <@ {t} AND b @name", "E7001 41"],
    ["SELECT x FROM a WHERE extract(year FROM y) > 1 AND z IN {n}", "E7001 57"],
    ["SET x = {n}", "E7001 9"],
    ["SELECT (1", "E7001 8"],
    ["SELECT 1)", "E7001 9"],
    ["SELECT 'a", "E7001 8"],
    [" -- nothing", "E7001 0"],
    ["SELECT 'ё\\u{41}\\n', {{t}} FROM {t}", "E7001 32"],
    ['SELECT {["a"]}', "E2101 9"],
  ];
  test("a query error points at its place in it", () => {
    const found = placesOf(bad.map(([query]) => query));
    // The place is counted from the start of the query.
    const wanted = bad.map(([, place], at) => {
      const [code, column] = place.split(" ");
      return `${code} ${at + 9}:${Number(column) + `_q${at}:sql "`.length}`;
    });
    expect(found).toEqual(wanted);
  });

  test("an ordinary string with interpolation does not get into a query", () => {
    const start = ["use std/db", 't "x"', "n 5", 'conn db.open_sql:safe "a"', "\ton_fail e", "\t\texit 1"];
    const one = (line: string): string[] => script(...start, line);
    expect(one('drop (conn exec:safe "DELETE FROM a" or n)')).toEqual([]);
    expect(one('drop (conn exec:safe "DELETE FROM a WHERE x = {t}" or n)')).toEqual(["E2101:8"]);
    expect(one("drop (conn exec:safe t or n)")).toEqual(["E2101:8"]);
    expect(one('drop (db.sql:safe "DELETE FROM a WHERE x = {t}" [])')).toEqual(["E2101:8"]);
    expect(one("q:sql t")).toEqual(["E2101:8"]);
    expect(one('drop (conn exec:safe "DELETE FROM a; DELETE FROM b" or n)')).toEqual(["E7001:8"]);
  });

  test.each([
    '"… {t}" []',
    'params: [] "… {t}"',
    'params: [] text: "… {t}"',
    'text: "… {t}" params: []',
    'params: [] ("… {t}")',
  ])("db.sql %s: the text is checked wherever it stands", (args) => {
    const start = ["use std/db", 't "x"', 'col db.name:safe "x"', "\ton_fail e", "\t\texit 1", 'print "{t} {col}"'];
    const end = ["\ton_fail e", "\t\texit 1", "drop q"];
    expect(script(...start, `q db.sql:safe ${args}`, ...end)).toEqual(["E2101:8"]);
    expect(script(...start, `q db.sql:safe ${args.replace("{t}", "{col}")}`, ...end)).toEqual([]);
  });

  test("a table row is read into a struct without markers if its fields can be in columns", () => {
    const read = (field: string): string[] =>
      places(`use std/db\n\nstruct Row\n\ta(int)\n\t${field}\n\nfn:safe all conn(db.Sql):mut -> list<Row>\n\tret conn query<Row>:pass:safe "SELECT 1"\n\nmain\n\tpass\n`);
    expect(read("b(option<str>)")).toEqual([]);
    expect(read("b(map<int, int>)")).toEqual(["E2101 5:2"]);
  });
});
