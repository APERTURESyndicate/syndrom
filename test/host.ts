// What the tests can do on the computer that they run on.
export const isWindows = process.platform === "win32";
export const isMac = process.platform === "darwin";
const isLinux = process.platform === "linux";
// A computer that only runs tests may have no screen, and then no window opens there, not even a hidden one.
const hasScreen = isWindows || (isLinux && (process.env.DISPLAY ?? "") !== "");

// Whether a program works here: windows and sound are for Windows and Linux.
export function worksHere(text: string): boolean {
  if (/^use std\/gpu$/m.test(text) && !hasScreen) return false;
  return isWindows || !(text.startsWith("// only windows") || (!isLinux && /^use std\/audio$/m.test(text)));
}
