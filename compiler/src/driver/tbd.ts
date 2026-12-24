// A library for the linker alone, in the text form that Apple itself uses for the libraries of the system: what it is
// called and which names it has. The real one is found when the program starts, so a program for a Mac can be linked
// anywhere.
export function dylibStub(library: string, names: Iterable<string>): string {
  const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`;
  // C puts a line in front of every name.
  const symbols = [...names].sort().map((name) => quoted(`_${name}`));
  return [
    "--- !tapi-tbd",
    "tbd-version: 4",
    "targets: [ arm64-macos ]",
    `install-name: ${quoted(library)}`,
    // The program asks for this version at least: any that there is will do.
    "current-version: 1.0",
    "compatibility-version: 1.0",
    "exports:",
    "  - targets: [ arm64-macos ]",
    `    symbols: [ ${symbols.join(", ")} ]`,
    "...",
    "",
  ].join("\n");
}
