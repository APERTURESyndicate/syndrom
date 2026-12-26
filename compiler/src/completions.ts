import bash from "../../runtime/completions/bash.sh" with { type: "text" };
import powershell from "../../runtime/completions/powershell.ps1" with { type: "text" };
import zsh from "../../runtime/completions/zsh.zsh" with { type: "text" };
import { commandNames, flagsOf, shells, type Shell } from "./args.ts";
import { templates } from "./driver/new.ts";
import { targetNames } from "./system.ts";

const texts: Record<Shell, string> = { powershell, bash, zsh };

// The commands and the flags come from the table that reads the command line, so the script cannot fall behind it.
export function completionScript(shell: Shell): string {
  const flags = commandNames.map((name) =>
    shell === "powershell" ? `        '${name}' = '${flagsOf(name).join(" ")}'` : `        ${name}) flags="${flagsOf(name).join(" ")}" ;;`,
  );
  const gaps: Record<string, string> = {
    COMMANDS: [...commandNames, "help"].join(" "),
    TARGETS: targetNames.join(" "),
    TEMPLATES: templates.join(" "),
    SHELLS: shells.join(" "),
    FLAGS: flags.join("\n"),
  };
  return texts[shell].replace(/@([A-Z]+)@/g, (whole, name: string) => gaps[name] ?? whole);
}
