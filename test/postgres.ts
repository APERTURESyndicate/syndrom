import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A PostgreSQL of the tests' own: its data lies in a folder of theirs, it hears nobody but this computer, and it is
// gone after them. A server that runs on the computer already is not touched.
const isWindows = process.platform === "win32";
const root = join(import.meta.dir, "..");

const versionOf = (name: string): number => Number.parseInt(name, 10) || 0;

// The folder with the newest `initdb`, if there is one; SYNDROM_POSTGRES names another.
export function findPostgres(): string | undefined {
  const named = process.env.SYNDROM_POSTGRES;
  if (named !== undefined) return named || undefined;
  const home = isWindows ? "C:/Program Files/PostgreSQL" : "/usr/lib/postgresql";
  const versions = existsSync(home) ? readdirSync(home).toSorted((a, b) => versionOf(b) - versionOf(a)) : [];
  return versions.map((version) => join(home, version, "bin")).find((folder) => existsSync(join(folder, isWindows ? "initdb.exe" : "initdb")));
}

// The certificate for `localhost` is the one of the tests of HTTPS.
export function testCertificate(name: "ROOT" | "CHAIN" | "KEY" | "OTHER_ROOT"): string {
  const source = readFileSync(join(root, "conformance/std/https.synd"), "utf8");
  const [, text] = new RegExp(`^${name}:const "(.*)"`, "m").exec(source) ?? [];
  if (text === undefined) throw new Error(`https.synd: ${name}`);
  return text.replaceAll("\\n", "\n");
}

// Every role enters in a way of its own, all with the password `пароль 1`.
export const PASSWORD = "пароль 1";
const roles = { trusted: "trust", clear: "password", old: "md5", strong: "scram-sha-256" };

function freePort(): number {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = server;
  server.stop(true);
  return port;
}

async function run(bin: string, name: string, args: string[], input = ""): Promise<void> {
  // The server outlives `pg_ctl` and would keep its pipes open.
  const isStart = args.includes("start");
  const out = isStart ? "ignore" : "pipe";
  const child = Bun.spawn([join(bin, name), ...args], { stdin: new Blob([input]), stdout: out, stderr: out, env: { ...process.env, PGPASSWORD: "", LC_ALL: "C" } });
  const said = isStart ? "" : await new Response(child.stderr).text();
  if ((await child.exited) !== 0) throw new Error(`${name} ${args.join(" ")}: ${said}`);
}

export type Postgres = { port: number; stop: () => void };

export async function startPostgres(bin: string, folder: string): Promise<Postgres> {
  const data = join(folder, "data");
  const port = freePort();
  mkdirSync(folder, { recursive: true });
  await run(bin, "initdb", ["-D", data, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--locale=C", "-N"]);
  for (const [file, text] of [["server.crt", testCertificate("CHAIN")], ["server.key", testCertificate("KEY")]] as const) {
    writeFileSync(join(data, file), text);
    if (!isWindows) chmodSync(join(data, file), 0o600);
  }
  const settings = [
    "listen_addresses = '127.0.0.1'",
    ...(isWindows ? [] : ["unix_socket_directories = ''"]),
    `port = ${port}`,
    "ssl = on",
    "fsync = off",
    "max_connections = 40",
    "deadlock_timeout = 200ms",
    "logging_collector = off",
  ];
  writeFileSync(join(data, "postgresql.conf"), `\n${settings.join("\n")}\n`, { flag: "a" });
  const local = "127.0.0.1/32";
  const access = [
    `host all postgres ${local} trust`,
    ...Object.entries(roles).map(([role, way]) => `host all ${role} ${local} ${way}`),
    `hostssl all hidden ${local} scram-sha-256`,
  ];
  writeFileSync(join(data, "pg_hba.conf"), `${access.join("\n")}\n`);
  const stop = (): void => {
    Bun.spawnSync([join(bin, "pg_ctl"), "stop", "-D", data, "-m", "immediate", "-w"], { stdout: "ignore", stderr: "ignore" });
  };
  await run(bin, "pg_ctl", ["start", "-D", data, "-w", "-t", "60", "-l", join(folder, "server.log")]);
  // Whatever ends the tests ends the server.
  process.on("exit", stop);
  const kinds = [...Object.entries(roles), ["hidden", "scram-sha-256"]];
  const make = kinds.map(([role, way]) => `SET password_encryption = '${way === "md5" ? "md5" : "scram-sha-256"}'; CREATE ROLE ${role} LOGIN PASSWORD '${PASSWORD}';`);
  const grants = "CREATE DATABASE base; GRANT ALL ON DATABASE base TO PUBLIC;";
  const psql = (base: string): string[] => ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", base];
  try {
    await run(bin, "psql", psql("postgres"), `${make.join("\n")}\n${grants}\n`);
    await run(bin, "psql", psql("base"), "GRANT ALL ON SCHEMA public TO PUBLIC;\n");
  } catch (error) {
    stop();
    throw error;
  }
  return { port, stop };
}
