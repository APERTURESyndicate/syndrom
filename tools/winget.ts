// Writes the three files that the catalogue of winget keeps about a version: what it is, where the setup program lies and
// what its bytes add up to. The setup program has to be the very file that is published.
//   bun run winget     after `bun run installer`
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const root = join(import.meta.dir, "..");
const { version } = (await Bun.file(join(root, "package.json")).json()) as { version: string };
const setup = join(root, "out", "release", `syndrom-${version}-windows-x64-setup.exe`);
const id = "APERTURESyndicate.Syndrom";
const site = "https://syndrom.aperturesyndicate.com";
const source = "https://github.com/APERTURESyndicate/syndrom";
const schema = "1.12.0";
const folder = join(root, "out", "winget", "manifests", "a", "APERTURESyndicate", "Syndrom", version);
const hash = createHash("sha256").update(readFileSync(setup)).digest("hex").toUpperCase();

function write(name: string, kind: string, body: string): void {
  const text = `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${kind}.${schema}.schema.json\n\nPackageIdentifier: ${id}\nPackageVersion: ${version}\n${body.trim()}\nManifestType: ${kind}\nManifestVersion: ${schema}\n`;
  writeFileSync(join(folder, `${name}.yaml`), text);
}

mkdirSync(folder, { recursive: true });
write(id, "version", "DefaultLocale: en-US");
write(`${id}.installer`, "installer", `
Platform:
- Windows.Desktop
MinimumOSVersion: 10.0.0.0
InstallerType: nullsoft
Scope: user
InstallModes:
- interactive
- silent
UpgradeBehavior: install
Commands:
- synd
FileExtensions:
- synd
ProductCode: Syndrom
ReleaseDate: ${new Date().toISOString().slice(0, 10)}
ExpectedReturnCodes:
- InstallerReturnCode: 2
  ReturnResponse: packageInUse
- InstallerReturnCode: 3
  ReturnResponse: systemNotSupported
Installers:
- Architecture: x64
  InstallerUrl: ${source}/releases/download/v${version}/${basename(setup)}
  InstallerSha256: ${hash}`);
write(`${id}.locale.en-US`, "defaultLocale", `
PackageLocale: en-US
Publisher: APERTURESyndicate
PublisherUrl: https://aperturesyndicate.com
PublisherSupportUrl: ${source}/issues
PackageName: Syndrom
PackageUrl: ${site}
License: MIT
LicenseUrl: ${source}/blob/v${version}/LICENSE
Copyright: Copyright (c) 2026 APERTURESyndicate
ShortDescription: A compiled programming language for games with mods, servers and apps with plugins.
Description: |-
  Syndrom compiles to machine code through LLVM and has no garbage collector. Limits of numbers are a part of their types,
  an error of a call cannot be lost, plugins run in a sandbox with the rights you give them, and SYNX and JSON are read
  straight into typed values. The package holds the compiler, the standard library and the parts of LLVM they need.
Moniker: syndrom
Tags:
- compiler
- language
- programming-language
- synx
ReleaseNotesUrl: ${source}/releases/tag/v${version}
Documentations:
- DocumentLabel: Guide
  DocumentUrl: ${site}/guide/`);
console.log(`${folder}\nwinget validate "${folder}"`);
