import type { ChildProcess, SpawnOptions } from "node:child_process";
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { resolve } from "node:path";
import path from "node:path";
import crossSpawn from "cross-spawn";
import { powerShellQuote } from "./shell.js";

export interface ResolvedCommand {
  requested: string;
  /** Absolute executable or Windows shim path. */
  file: string;
  kind: "executable" | "cmd-shim";
}

export interface ResolveCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export type SafeSpawnOptions = Omit<SpawnOptions, "shell"> & { shell?: false };

export interface CommandInvocation {
  command: string;
  args: string[];
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key];
  const match = Object.keys(env).find((candidate) => candidate.toUpperCase() === key);
  return match === undefined ? undefined : env[match];
}

function executableExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD";
  return raw
    .split(";")
    .filter(Boolean)
    .map((extension) => (extension.startsWith(".") ? extension : `.${extension}`));
}

function commandCandidates(command: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform !== "win32") return [command];
  const extensions = executableExtensions(env);
  const lower = command.toLowerCase();
  if (extensions.some((extension) => lower.endsWith(extension.toLowerCase()))) return [command];
  return extensions.map((extension) => `${command}${extension}`);
}

function isExecutable(file: string, platform: NodeJS.Platform): boolean {
  try {
    if (platform === "win32") {
      // Windows Store/App Execution Aliases (including the usual wt.exe) are
      // executable reparse points for which statSync may return EACCES. lstat
      // plus access recognizes them without mistaking a directory for a file.
      if (lstatSync(file).isDirectory()) return false;
      accessSync(file, constants.F_OK);
      return true;
    }
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve an executable exactly once, including Windows PATHEXT shims. */
export function resolveCommand(
  command: string,
  options: ResolveCommandOptions = {},
): ResolvedCommand | undefined {
  if (command.length === 0) return undefined;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const hasDirectory = pathApi.isAbsolute(command) || command.includes("/") || command.includes("\\");
  const directories = hasDirectory
    ? [""]
    : (envValue(env, "PATH") ?? "")
        .split(pathApi.delimiter)
        .map((directory) =>
          directory.length >= 2 && directory.startsWith('"') && directory.endsWith('"')
            ? directory.slice(1, -1)
            : directory,
        )
        .filter(Boolean);

  for (const directory of directories) {
    for (const candidateName of commandCandidates(command, platform, env)) {
      const candidate = hasDirectory
        ? (pathApi.isAbsolute(candidateName) ? candidateName : resolve(cwd, candidateName))
        : pathApi.resolve(directory, candidateName);
      if (!isExecutable(candidate, platform)) continue;
      return {
        requested: command,
        file: candidate,
        kind: /\.(?:cmd|bat)$/i.test(candidate) ? "cmd-shim" : "executable",
      };
    }
  }
  return undefined;
}

export function requireCommand(command: string, options: ResolveCommandOptions = {}): ResolvedCommand {
  const resolved = resolveCommand(command, options);
  if (resolved !== undefined) return resolved;
  const platform = options.platform ?? process.platform;
  const suffix = platform === "win32" ? " (including PATHEXT shims)" : "";
  throw Object.assign(new Error(`required command ${JSON.stringify(command)} was not found on PATH${suffix}`), {
    code: "ENOENT",
  });
}

/** Spawn without exposing `shell: true`. cross-spawn invokes cmd.exe only for
 * a resolved .cmd/.bat shim and applies its hardened Windows argument quoting. */
export function spawnCommand(
  command: string | ResolvedCommand,
  args: readonly string[] = [],
  options: SafeSpawnOptions = {},
): ChildProcess {
  const resolved =
    typeof command === "string"
      ? requireCommand(command, {
          ...(options.cwd !== undefined && typeof options.cwd !== "number" ? { cwd: options.cwd.toString() } : {}),
          ...(options.env !== undefined ? { env: options.env } : {}),
        })
      : command;
  return crossSpawn(resolved.file, [...args], { ...options, shell: false });
}

export function runForeground(
  command: string | ResolvedCommand,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  onSpawn?: (child: ChildProcess) => void,
): Promise<number> {
  return new Promise((resolveExit, reject) => {
    const child = spawnCommand(command, args, { cwd, env, stdio: "inherit" });
    child.once("spawn", () => onSpawn?.(child));
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      resolveExit(code ?? (signal === null ? 0 : 1));
    });
  });
}

/**
 * Claude Code starts local stdio MCP commands in a detached Windows console.
 * Route the Node entry point through a hidden Windows PowerShell host while
 * keeping stdin/stdout byte streams attached for MCP framing.
 */
export function hiddenStdioNodeCommand(
  scriptPath: string,
  options: ResolveCommandOptions = {},
): CommandInvocation {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { command: process.execPath, args: [scriptPath] };

  const powershell = requireCommand("powershell.exe", options);
  const commandLine = `& ${powerShellQuote(process.execPath)} ${powerShellQuote(scriptPath)}`;
  return {
    command: powershell.file,
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", commandLine],
  };
}

/** Terminate only after the caller has verified registry ownership. Windows
 * needs taskkill /T because a .cmd shim introduces a cmd.exe parent between
 * redphone and the real CLI process. */
export function terminateProcessTree(pid: number, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") {
    const taskkill = resolveCommand("taskkill.exe", { platform });
    if (taskkill !== undefined) {
      const result = crossSpawn.sync(taskkill.file, ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        stdio: "ignore",
      });
      if (result.status === 0) return;
    }
  }
  try {
    process.kill(pid);
  } catch {
    // Already gone.
  }
}

export interface CommandPreflight {
  command: string;
  resolved?: ResolvedCommand;
  error?: string;
}

export function preflightCommands(
  commands: readonly string[],
  options: ResolveCommandOptions = {},
): CommandPreflight[] {
  return commands.map((command) => {
    const resolved = resolveCommand(command, options);
    return resolved === undefined
      ? { command, error: `not found on PATH${(options.platform ?? process.platform) === "win32" ? "/PATHEXT" : ""}` }
      : { command, resolved };
  });
}
