import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { findPostgres, PASSWORD, startPostgres, testCertificate, type Postgres } from "./postgres.ts";
import { buildTests } from "./synd.ts";

// `std/db` with a real PostgreSQL, when there is one on this computer: conformance/postgres. What a wrong server can do
// is in conformance/std/db-fake.synd.
const root = join(import.meta.dir, "..");
const out = join(root, "out", `db-postgres-${process.pid}`);
const bin = findPostgres();
const previousCwd = process.cwd();
let server: Postgres | undefined;

beforeAll(async () => {
  process.chdir(root);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "root.pem"), testCertificate("ROOT"));
  writeFileSync(join(out, "other.pem"), testCertificate("OTHER_ROOT"));
  if (bin !== undefined) server = await startPostgres(bin, join(out, "server"));
}, 120_000);

afterAll(() => {
  server?.stop();
  process.chdir(previousCwd);
  rmSync(out, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

async function run(exe: string, index: number): Promise<string> {
  const env = {
    ...process.env,
    SYNDROM_TEST: String(index),
    SYNDROM_PG_PORT: String(server?.port),
    SYNDROM_PG_ROOT: join(out, "root.pem"),
    SYNDROM_PG_OTHER: join(out, "other.pem"),
    SYNDROM_POOL_BASE: `postgres://strong@127.0.0.1:${server?.port}/base`,
    PGPASSWORD: PASSWORD,
  };
  const child = Bun.spawn([exe], { cwd: out, env, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return code === 0 ? "" : `${code}\n${stdout}${stderr}`;
}

// The second one goes through a pool; test/std-modules.test.ts runs it over SQLite.
const programs = ["conformance/postgres/db-postgres.synd", "conformance/std/db-pool.synd"];

for (const release of [false, true]) {
  test.skipIf(bin === undefined)(
    `PostgreSQL, ${release ? "release" : "debug"}`,
    async () => {
      const said: string[] = [];
      for (const program of programs) {
        const exe = join(out, `${basename(program, ".synd")}-${release ? "release" : "debug"}.exe`);
        const tests = await buildTests(program, exe, { release });
        expect(tests.length).toBeGreaterThan(0);
        // They share tables, so they go one after another.
        for (const [index, { title }] of tests.entries()) {
          const wrong = await run(exe, index);
          if (wrong !== "") said.push(`${title}: ${wrong}`);
        }
      }
      expect(said).toEqual([]);
    },
    240_000,
  );
}
