import { appleScriptQuote, cmdQuote, posixQuote, powerShellQuote } from "./shell.js";

/** A request to run one command in a terminal surface (pane or window). argv
 * is exec-style; argv[0] is an absolute executable path already resolved by
 * the process resolver (slice 1 owns lookup — nothing here searches PATH). */
export interface SurfaceRequest {
  argv: string[];
  cwd: string;
}

/** How `start` obtains its extra surface on this host. Darwin keeps the
 * existing two-window behavior (acceptance criterion); everywhere else the
 * model is "run one side inline, split the hosting terminal for the other".
 * A Windows shell outside Windows Terminal still gets an automatic second
 * surface: `wt` opens a new window instead of hiding a manual command behind
 * the inline Claude TUI. */
export type SurfaceStrategy =
  | "darwin-window"
  | "wt-split"
  | "wt-new-window"
  | "tmux-split"
  | "print";

export function detectSurfaceStrategy(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
): SurfaceStrategy {
  if (platform === "darwin") return "darwin-window";
  const has = (name: string) => env[name] !== undefined && env[name] !== "";
  if (platform === "win32") return has("WT_SESSION") ? "wt-split" : "wt-new-window";
  if (has("TMUX")) return "tmux-split";
  return "print";
}

/** One launcher invocation, ready for an argv-only spawn (never shell: true). */
export interface SpawnPlan {
  command: string;
  args: string[];
}

/** One token of a wt command line. Contract validated live against Windows
 * Terminal 1.24: tokens must be passed RAW (wt re-quotes spaces/backslashes
 * correctly itself; pre-quoted tokens arrive with literal quotes and fail to
 * launch), except that `;` splits wt subcommands even inside a quoted spawn
 * argument and must be escaped as `\;` — including in the -d value. An
 * embedded `"` collapses argument boundaries and has no working escape, so it
 * is rejected; it cannot occur in a legal Windows path or a validated pair
 * name. */
export function wtToken(value: string): string {
  if (value.includes('"'))
    throw new Error(`wt cannot carry an embedded double quote: ${value}`);
  return value.replaceAll(";", "\\;");
}

/** `-w 0` targets the most recently used window — the closest documented match
 * for "the window this shell lives in"; there is a small focus race and no
 * stronger session-to-window mapping to rely on. */
export function planWindowsTerminalSplit(req: SurfaceRequest, wtPath: string): SpawnPlan {
  return {
    command: wtPath,
    args: ["-w", "0", "split-pane", "-d", wtToken(req.cwd), ...req.argv.map(wtToken)],
  };
}

/** Open the extra side in its own Windows Terminal window when the caller is
 * hosted by PowerShell/cmd/VS Code rather than Windows Terminal. This is also
 * the recovery path if targeting the most-recent WT window fails. */
export function planWindowsTerminalWindow(req: SurfaceRequest, wtPath: string): SpawnPlan {
  return {
    command: wtPath,
    args: ["-w", "new", "new-tab", "-d", wtToken(req.cwd), ...req.argv.map(wtToken)],
  };
}

/** tmux joins multiple trailing arguments with spaces, so hand it one fully
 * POSIX-quoted shell command. -d keeps focus in the caller's pane, which is
 * about to run the inline side. */
export function planTmuxSplit(req: SurfaceRequest, tmuxPath: string): SpawnPlan {
  return {
    command: tmuxPath,
    args: ["split-window", "-d", "-c", req.cwd, req.argv.map(posixQuote).join(" ")],
  };
}

/** The existing macOS behavior: open a fresh Terminal.app/iTerm window running
 * the command. The shell line is built here (cd + argv) because the window
 * starts in the user's login shell, not in req.cwd. */
export function planDarwinWindow(
  req: SurfaceRequest,
  termProgram: string | undefined,
  osascriptPath: string,
): SpawnPlan {
  const commandLine = `cd ${posixQuote(req.cwd)} && ${req.argv.map(posixQuote).join(" ")}`;
  const esc = appleScriptQuote(commandLine);
  const script =
    termProgram === "iTerm.app"
      ? [
          `tell application "iTerm"`,
          `activate`,
          `set newWindow to (create window with default profile)`,
          `tell current session of newWindow to write text ${esc}`,
          `end tell`,
        ]
      : [`tell application "Terminal"`, `activate`, `do script ${esc}`, `end tell`];
  return { command: osascriptPath, args: script.flatMap((line) => ["-e", line]) };
}

export interface PrintedCommand {
  shell: string;
  command: string;
}

/** Fallback when the host terminal can't be split: commands for a human to
 * paste, quoted for each shell they might be pasted into. On Windows both
 * PowerShell and cmd variants are printed with labels — inferring the host
 * shell is less reliable than just showing both. A value cmd cannot represent
 * (e.g. a %…% pair in a path) drops only the cmd variant. */
export function planPrintedCommands(req: SurfaceRequest, platform: NodeJS.Platform): PrintedCommand[] {
  if (platform === "win32") {
    const commands: PrintedCommand[] = [
      {
        shell: "PowerShell",
        command: `Set-Location -LiteralPath ${powerShellQuote(req.cwd)}; & ${req.argv
          .map(powerShellQuote)
          .join(" ")}`,
      },
    ];
    try {
      commands.push({
        shell: "cmd",
        command: `cd /d ${cmdQuote(req.cwd)} && ${req.argv.map(cmdQuote).join(" ")}`,
      });
    } catch {
      // unrepresentable in cmd; the PowerShell line covers it
    }
    return commands;
  }
  return [
    {
      shell: "sh",
      command: `cd ${posixQuote(req.cwd)} && ${req.argv.map(posixQuote).join(" ")}`,
    },
  ];
}
