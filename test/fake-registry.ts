// A registry of packages for tests, as docs/packages.md describes it, on a port of this computer. It can also lie.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { packTar, type PackedFile } from "../compiler/src/packages/tar.ts";

export type Release = {
  version: string;
  archive: Uint8Array;
  dependencies: Record<string, string>;
  language: string;
  yanked: boolean;
  integrity: string;
};

export type Seen = { method: string; path: string; token: string | null };

// Instead of what a registry should answer to a path; `undefined` leaves the usual answer.
export type Trick = (path: string, url: URL) => Response | undefined;

export const goodToken = "synd_test_token_0123456789";

export const hashOf = (data: Uint8Array): string => `sha256-${createHash("sha256").update(data).digest("hex")}`;

export type Source = { version?: string; deps?: Record<string, string>; language?: string; files?: Record<string, string>; code?: string };

export function manifestOf(name: string, { version = "1.0.0", deps = {}, language = "1.0" }: Source): string {
  const listed = Object.entries(deps).map(([other, range]) => `  ${other.replace(/^.*\//, "").replaceAll("-", "_")} "${other} ${range}"\n`);
  const about = `project\n  name "${name}"\n  version "${version}"\n  language "${language}"\n  entry "src/lib.synd"\n  description "A test"\n  license "MIT"\n  keywords\n    - test\n`;
  return listed.length > 0 ? `${about}deps\n${listed.join("")}` : about;
}

export const asFiles = (files: Record<string, string>): PackedFile[] => Object.entries(files).map(([name, text]) => ({ name, data: Buffer.from(text) }));

export function archiveOf(name: string, source: Source): Buffer {
  const { code = `fn:pub name -> str\n\tret "${name} ${source.version ?? "1.0.0"}"\n`, files = {} } = source;
  return gzipSync(packTar(asFiles({ "README.md": `# ${name}\n`, "project.synx": manifestOf(name, source), "src/lib.synd": code, ...files })));
}

export class FakeRegistry {
  readonly packages = new Map<string, Release[]>();
  readonly removed = new Set<string>();
  readonly seen: Seen[] = [];
  // What the place where the archives lie has been asked for.
  readonly seenByBucket: Seen[] = [];
  trick: Trick = () => undefined;

  private readonly bucket = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => this.give(request) });
  private readonly server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => this.answer(request) });

  get address(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  get bucketAddress(): string {
    return `http://127.0.0.1:${this.bucket.port}`;
  }

  add(name: string, source: Source = {}): Release {
    return this.put(name, source, archiveOf(name, source));
  }

  // The same with an archive that need not be right.
  put(name: string, { version = "1.0.0", deps = {}, language = "1.0" }: Source, archive: Uint8Array): Release {
    const release: Release = { version, archive, dependencies: deps, language, yanked: false, integrity: hashOf(archive) };
    this.packages.set(name, [...(this.packages.get(name) ?? []), release]);
    return release;
  }

  async stop(): Promise<void> {
    await Promise.all([this.server.stop(true), this.bucket.stop(true)]);
  }

  private note(list: Seen[], request: Request): URL {
    const url = new URL(request.url);
    list.push({ method: request.method, path: url.pathname, token: request.headers.get("authorization") });
    return url;
  }

  private give(request: Request): Response {
    const { pathname } = this.note(this.seenByBucket, request);
    const [, scope, name, version] = decodeURIComponent(pathname).split("/");
    const release = this.packages.get(`${scope}/${name}`)?.find((one) => one.version === version);
    return release ? new Response(release.archive as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/gzip" } }) : new Response("no such file", { status: 404 });
  }

  private async answer(request: Request): Promise<Response> {
    const url = this.note(this.seen, request);
    const path = decodeURIComponent(url.pathname);
    const refuse = (status: number, error: string): Response => Response.json({ error }, { status });
    const odd = this.trick(path, url);
    if (odd) return odd;
    const isKnown = request.headers.get("authorization") === `Bearer ${goodToken}`;
    if (path === "/api/auth/whoami") return isKnown ? Response.json({ nickname: "ann" }) : refuse(401, "unknown token");
    if (path === "/api/packages" && request.method === "POST") {
      const archive = new Uint8Array(await request.arrayBuffer());
      if (!isKnown) return refuse(401, "unknown token");
      if (request.headers.get("content-type") !== "application/gzip") return refuse(400, "not an archive");
      return this.take(archive, refuse);
    }
    const [, scope, name, version, what] = /^\/api\/packages\/(@[^/]+)\/([^/]+)(?:\/([^/]+)(?:\/(download))?)?$/.exec(path) ?? [];
    const full = `${scope}/${name}`;
    const releases = this.packages.get(full);
    if (this.removed.has(full)) return refuse(410, "the package was removed");
    if (!releases) return refuse(404, "no such package");
    const one = releases.find((release) => release.version === version);
    if (what) return one ? Response.redirect(`${this.bucketAddress}/${full}/${version}`, 302) : refuse(404, "no such version");
    const listed = releases.map((release) => ({
      version: release.version,
      integrity: release.integrity,
      size: release.archive.length,
      language: release.language,
      dependencies: release.dependencies,
      yanked: release.yanked,
      tarballUrl: `${this.bucketAddress}/${full}/${release.version}`,
      publishedAt: "2026-12-23T00:00:00.000Z",
    }));
    return Response.json({ name: full, description: "A test", author: "ann", license: "MIT", keywords: [], repository: "", readme: "", latestVersion: releases.at(-1)?.version, versions: listed });
  }

  private take(archive: Uint8Array, refuse: (status: number, error: string) => Response): Response {
    const text = Buffer.from(Bun.gunzipSync(archive as Uint8Array<ArrayBuffer>)).toString("latin1");
    const [, name = ""] = /^ +name "?([^"\n]+)"?$/m.exec(text) ?? [];
    const [, version = ""] = /^ +version "?([^"\n]+)"?$/m.exec(text) ?? [];
    if (name.startsWith("@syndrom/")) return refuse(403, "this scope is closed");
    if (this.packages.get(name)?.some((release) => release.version === version)) return refuse(409, `${name} ${version} is published already`);
    const { integrity } = this.put(name, { version }, archive);
    return Response.json({ ok: true, name, version, integrity, size: archive.length }, { status: 201 });
  }
}
