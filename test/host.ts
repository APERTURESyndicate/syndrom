// What the tests can do on the computer that they run on.
export const isWindows = process.platform === "win32";

// Whether a program works here: some modules are only for Windows so far.
export const worksHere = (text: string): boolean => isWindows || !(text.startsWith("// only windows") || /^use std\/(audio|gpu)$/m.test(text));
