import { isIntegrity, isPackageName, parseNeed, type Need } from "./spec.ts";
import { clean, PlainError } from "../voice.ts";
import { compareVersions, parseVersion, type Version } from "./version.ts";

export const usualAddress = "https://syndrom.aperturesyndicate.com";
export const mostPacked = 5 * 1024 * 1024;
const mostText = 16 * 1024 * 1024;
const mostMoves = 5;
const waitMs = 30_000;

export type Release = { version: Version; integrity: string; language: string; needs: Need[]; isYanked: boolean };

export class RegistryError extends PlainError {}

const refuse = (message: string): never => {
  throw new RegistryError(message);
};

const addressParts = /^(https?):\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?([/?][!"$-~]*)?$/;
const isLocal = (host: string): boolean => ["localhost", "127.0.0.1", "[::1]"].includes(host.toLowerCase());

type Address = { origin: string; path: string; isPlain: boolean };

// Without TLS anybody on the way could change the answers, so `http` is for a registry on this computer alone. A name
// and a password in the address are refused too: they would end up in the messages.
function readAddress(text: string): Address | undefined {
  const [, scheme = "", host = "", port = "", path = ""] = addressParts.exec(text) ?? [];
  if (host === "" || (scheme === "http" && !isLocal(host))) return undefined;
  return { origin: `${scheme}://${host}${port}`, path, isPlain: scheme === "http" };
}

// What a server says takes one line, and not a long one.
const brief = (text: string): string => [...clean(text).trim()].slice(0, 300).join("");

type Answer = { status: number; headers: Headers; body: Buffer };

export class Registry {
  readonly address: string;
  private readonly home: Address;

  constructor(text = process.env.SYND_REGISTRY || usualAddress) {
    this.address = text.replace(/\/+$/, "");
    const home = readAddress(this.address);
    if (!home || home.path.includes("?")) refuse(`SYND_REGISTRY is "${brief(text)}", and the address of a registry is https://… (http:// only for localhost)`);
    this.home = home as Address;
  }

  get tokenPage(): string {
    return `${this.address}/packages/token/`;
  }

  // Everything the registry has of a package, the newest first.
  async releases(name: string): Promise<Release[]> {
    const { status, headers, body } = await this.ask(`/api/packages/${name}`, mostText);
    if (status === 404) refuse(`there is no package ${name} in the registry`);
    if (status === 410) refuse(`${name} was removed from the registry`);
    if (status !== 200) this.refuseAnswer(status, headers, body);
    const said = jsonOf(body);
    if (said?.name !== name || !Array.isArray(said.versions)) return this.refuseOdd();
    return said.versions.flatMap((one) => releaseOf(one) ?? []).sort((a, b) => compareVersions(b.version, a.version));
  }

  async archive(name: string, version: string): Promise<Buffer> {
    const { status, headers, body } = await this.ask(`/api/packages/${name}/${version}/download`, mostPacked);
    if (status === 404) refuse(`there is no ${name} ${version} in the registry`);
    if (status === 410) refuse(`${name} was removed from the registry`);
    if (status !== 200) this.refuseAnswer(status, headers, body);
    return body;
  }

  async nameOf(token: string): Promise<string> {
    const { status, headers, body } = await this.fetchOnce(`${this.address}/api/auth/whoami`, mostText, token);
    if (status !== 200) this.refuseAnswer(status, headers, body);
    const nickname = jsonOf(body)?.nickname;
    return typeof nickname === "string" ? brief(nickname) : this.refuseOdd();
  }

  // The answer is the hash that the registry has counted.
  async publish(token: string, archive: Uint8Array): Promise<string> {
    const { status, headers, body } = await this.fetchOnce(`${this.address}/api/packages`, mostText, token, archive);
    if (status !== 201) this.refuseAnswer(status, headers, body);
    const integrity = jsonOf(body)?.integrity;
    return typeof integrity === "string" ? integrity : this.refuseOdd();
  }

  private refuseOdd(): never {
    return refuse(`${this.home.origin} answered with something that synd does not understand`);
  }

  private refuseAnswer(status: number, headers: Headers, body: Buffer): never {
    if (status === 401) refuse("the registry does not accept this token: sign in again with synd login");
    if (status === 429) {
      const seconds = headers.get("retry-after") ?? "";
      refuse(`too many requests to the registry: try again ${/^\d{1,6}$/.test(seconds) ? `in ${seconds} s` : "later"}`);
    }
    if (status >= 500) refuse(`the registry answered ${status}: try again later`);
    const said = jsonOf(body)?.error;
    return refuse(typeof said === "string" && brief(said) !== "" ? `the registry refused: ${brief(said)}` : `the registry answered ${status}`);
  }

  // The archives lie elsewhere, so the registry sends the request on. It goes without the token.
  private async ask(path: string, most: number): Promise<Answer> {
    let url = `${this.address}${path}`;
    for (let moves = 0; ; moves++) {
      const answer = await this.fetchOnce(url, most);
      if (![301, 302, 303, 307, 308].includes(answer.status)) return answer;
      if (moves === mostMoves) refuse(`${this.home.origin} sends the request on and on`);
      const to = answer.headers.get("location") ?? "";
      const next = readAddress(/^\/(?!\/)/.test(to) ? `${readAddress(url)?.origin}${to}` : to);
      if (!next || (next.isPlain && !this.home.isPlain)) return refuse(`${this.home.origin} sends the request to an address that is not https://…`);
      url = next.origin + next.path;
    }
  }

  private async fetchOnce(url: string, most: number, token?: string, archive?: Uint8Array): Promise<Answer> {
    const origin = readAddress(url)?.origin ?? url;
    const stop = new AbortController();
    // Nothing is heard while an archive is on its way there.
    let timer = setTimeout(() => stop.abort(), archive ? waitMs * 10 : waitMs);
    const wait = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => stop.abort(), waitMs);
    };
    try {
      const headers = {
        "user-agent": "synd",
        "accept-encoding": "identity",
        ...(token !== undefined && { authorization: `Bearer ${token}` }),
        ...(archive && { "content-type": "application/gzip" }),
      };
      const body = archive && Buffer.from(archive);
      const answer = await fetch(url, { method: archive ? "POST" : "GET", headers, redirect: "manual", decompress: false, signal: stop.signal, ...(body && { body }) }).catch(() => {
        return refuse(`cannot reach ${origin}: check the network`);
      });
      const parts: Uint8Array[] = [];
      let size = 0;
      const reader = answer.body?.getReader();
      for (;;) {
        wait();
        const part = await reader?.read().catch(() => refuse(`the answer of ${origin} broke off`));
        if (!part || part.done) break;
        size += part.value.length;
        if (size > most) refuse(`the answer of ${origin} is larger than ${most / 1024 / 1024} MB`);
        parts.push(part.value);
      }
      if (size < Number(answer.headers.get("content-length") ?? 0)) refuse(`the answer of ${origin} broke off`);
      return { status: answer.status, headers: answer.headers, body: Buffer.concat(parts) };
    } finally {
      clearTimeout(timer);
      stop.abort();
    }
  }
}

function jsonOf(body: Buffer): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

// A version that this compiler cannot read is not one that it could choose.
function releaseOf(value: unknown): Release | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { version, integrity, language, dependencies, yanked } = value as Record<string, unknown>;
  const read = typeof version === "string" ? parseVersion(version) : undefined;
  if (!read || typeof integrity !== "string" || !isIntegrity(integrity)) return undefined;
  const needs: Need[] = [];
  const listed = typeof dependencies === "object" && dependencies !== null ? Object.entries(dependencies) : [];
  for (const [name, asked] of listed) {
    const need = isPackageName(name) && typeof asked === "string" ? parseNeed(`${name} ${asked}`) : undefined;
    if (!need) return undefined;
    needs.push(need);
  }
  needs.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { version: read, integrity, language: typeof language === "string" ? brief(language) : "", needs, isYanked: yanked === true };
}
