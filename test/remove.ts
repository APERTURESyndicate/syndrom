import { rmSync } from "node:fs";

// On Windows a program that has just ended, or an antivirus, may hold a file for a moment longer.
export async function removeFolder(folder: string): Promise<void> {
  for (let left = 30; ; left--) {
    try {
      rmSync(folder, { recursive: true, force: true });
      return;
    } catch (error) {
      if (left === 0) throw error;
      await Bun.sleep(100);
    }
  }
}
