#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { codexBriefing } from "./briefing.js";
import { REDPHONE_VERSION } from "./version.js";
import type { Pair, PairRoleName } from "./pairs.js";
import {
  PairSessionError,
  beginPairSession,
  redphoneHome,
  claimRole,
  choosePair,
  listPairs,
  logsDir,
  newOwnerId,
  newSessionId,
  pidAlive,
  removeRole,
  updateOwnedRole,
  validateSessionId,
} from "./pairs.js";
import type { PairOwner } from "./pairs.js";
import {
  hiddenStdioNodeCommand,
  requireCommand,
  runForeground,
  spawnCommand,
  terminateProcessTree,
} from "./process.js";
import { pruneStalePairs, stopPair } from "./lifecycle.js";
import {
  detectSurfaceStrategy,
  planDarwinWindow,
  planPrintedCommands,
  planTmuxSplit,
  planWindowsTerminalSplit,
  planWindowsTerminalWindow,
} from "./terminal.js";
import type { SpawnPlan, SurfaceRequest } from "./terminal.js";

const USAGE = `Usage:
  redphone start   [--pair <name>] [--codex-dir <d>] [--claude-dir <d>]
                                                     open both terminals (codex + claude)
  redphone codex   [--pair <name>] [--port <port>]   start codex app-server + TUI here
  redphone claude  [--pair <name>]                   start Claude Code with the bridge here
  redphone stop    --pair <name>                     stop one owned pair deterministically
  redphone prune                                      remove stale owned sessions
  redphone status                                    show pairs, folders, branches
  redphone --version                                 print the installed version
`;

const say = (line: string) => process.stderr.write(`[redphone] ${line}\n`);

// Keep the full UUID in registry ownership checks; terminal UIs only need a
// compact label to distinguish the handful of concurrently visible sessions.
const mcpNameForSession = (sessionId: string) => `redphone-${sessionId.slice(0, 8)}`;

function branchOf(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return undefined;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (typeof address === "object" && address !== null) {
        const port = address.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("no port assigned")));
      }
    });
    srv.on("error", reject);
  });
}

function probe(url: string, timeoutMs = 1000): Promise<boolean> {
  const parsed = new URL(url);
  return new Promise((resolve) => {
    const socket = net.connect({ host: parsed.hostname, port: Number(parsed.port) });
    const done = (up: boolean) => {
      socket.destroy();
      resolve(up);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
  });
}

async function waitFor(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe(url)) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

async function waitForRoleClaim(
  pairName: string,
  role: PairRoleName,
  sessionId: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pair = listPairs().find((candidate) => candidate.name === pairName);
    if (pair?.sessionId === sessionId && pair[role]?.ownerId !== undefined) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/**
 * Brief the codex thread the moment it appears — from the codex launcher, so
 * codex knows about the bridge at session start even when the claude side
 * isn't up yet. Runs in the background while the TUI owns the terminal, so
 * all output goes to the pair's log file.
 */
async function briefCodexThread(
  url: string,
  pairName: string,
  owner: PairOwner,
  logPath: string,
): Promise<void> {
  const logLine = (line: string) => {
    try {
      appendFileSync(logPath, `[redphone] ${line}\n`);
    } catch {
      // never touch the terminal; the TUI owns it
    }
  };
  try {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    let nextId = 0;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as {
        id?: number;
        result?: unknown;
        error?: { message?: unknown };
      };
      if (frame.id === undefined) return;
      const entry = pending.get(frame.id);
      if (!entry) return;
      pending.delete(frame.id);
      if (frame.error !== undefined) entry.reject(new Error(String(frame.error.message)));
      else entry.resolve(frame.result);
    });
    const request = (method: string, params: unknown): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });

    await request("initialize", {
      clientInfo: { name: "redphone-launcher", version: REDPHONE_VERSION },
      capabilities: { experimentalApi: true },
    });
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }));

    const deadline = Date.now() + 120_000;
    let threadId: string | undefined;
    while (threadId === undefined && Date.now() < deadline) {
      const res = (await request("thread/loaded/list", {})) as { data?: string[] };
      threadId = res.data?.[res.data.length - 1];
      if (threadId === undefined) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (threadId === undefined) {
      logLine("briefing skipped: no thread appeared within 2 minutes");
      ws.close();
      return;
    }
    await request("thread/inject_items", {
      threadId,
      items: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: codexBriefing() }] },
      ],
    });
    const briefed = threadId;
    updateOwnedRole(pairName, "codex", owner, (role) => {
      role.briefedThreadId = briefed;
    });
    logLine(`briefing injected into thread ${threadId}`);
    ws.close();
  } catch (err) {
    logLine(`briefing failed: ${String(err)}`);
  }
}

function resolvePair(role: PairRoleName, cwd: string, explicit?: string): Pair {
  const result = choosePair(role, cwd, explicit);
  if (result.kind === "ambiguous") {
    say(`several open pairs: ${result.candidates.map((pair) => pair.name).join(", ")}`);
    say(`pick one with: redphone ${role} --pair <name>`);
    process.exit(1);
  }
  say(result.created ? `created pair "${result.pair.name}"` : `joining pair "${result.pair.name}"`);
  return result.pair;
}

async function cmdCodex(
  explicitPair: string | undefined,
  portArg: string | undefined,
  expectedSessionId?: string,
): Promise<void> {
  const cwd = realpathSync(process.cwd());
  const codexCommand = requireCommand("codex", { cwd });
  const pair = resolvePair("codex", cwd, explicitPair);
  const sessionId = validateSessionId(expectedSessionId ?? pair.sessionId ?? newSessionId());
  const ownerId = newOwnerId();
  const owner: PairOwner = { sessionId, ownerId };

  let url = pair.codex?.url;
  let appServerPid = pair.codex?.serverPid;
  claimRole(pair.name, sessionId, "codex", {
    cwd,
    joinedAt: new Date().toISOString(),
    pid: process.pid,
    ownerId,
    ...(url !== undefined ? { url } : {}),
    ...(appServerPid !== undefined ? { serverPid: appServerPid } : {}),
  });

  if (url !== undefined && (await probe(url))) {
    say(`reusing running app-server at ${url}`);
  } else {
    const port = portArg !== undefined ? Number(portArg) : await freePort();
    url = `ws://127.0.0.1:${port}`;
    mkdirSync(logsDir(), { recursive: true });
    const logFd = openSync(join(logsDir(), `${pair.name}-appserver.log`), "a");
    // Register the redphone MCP server (the send_to_claude tool) on this
    // app-server only — config overrides, not the user's global config.toml.
    const toolPath = join(dirname(fileURLToPath(import.meta.url)), "codex-tool.js");
    const home = process.env["REDPHONE_HOME"];
    const toolEnv =
      `{REDPHONE_PAIR=${JSON.stringify(pair.name)}` +
      `, REDPHONE_SESSION_ID=${JSON.stringify(sessionId)}` +
      `${home !== undefined ? `, REDPHONE_HOME=${JSON.stringify(home)}` : ""}}`;
    const mcpName = mcpNameForSession(sessionId);
    const server = spawnCommand(
      codexCommand,
      [
        "app-server",
        "--listen",
        url,
        "-c",
        `mcp_servers.${mcpName}.command=${JSON.stringify(process.execPath)}`,
        "-c",
        `mcp_servers.${mcpName}.args=[${JSON.stringify(toolPath)}]`,
        "-c",
        `mcp_servers.${mcpName}.env=${toolEnv}`,
      ],
      {
        cwd,
        // A detached console process produces its own Windows Terminal window,
        // and each stdio MCP child can receive another. Keep the service tree
        // attached to the intended Codex console on Windows.
        detached: process.platform !== "win32",
        stdio: ["ignore", logFd, logFd],
      },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("spawn", resolve);
        server.once("error", reject);
      });
    } catch (error) {
      const removed = removeRole(pair.name, "codex", owner);
      if (removed?.serverPid !== undefined) terminateProcessTree(removed.serverPid);
      throw error;
    } finally {
      closeSync(logFd);
    }
    server.unref();
    appServerPid = server.pid;
    if (appServerPid === undefined) throw new Error("codex app-server started without a process id");
    const launchedUrl = url;
    const launchedPid = appServerPid;
    updateOwnedRole(pair.name, "codex", owner, (role) => {
      role.url = launchedUrl;
      role.serverPid = launchedPid;
    });
    const readiness = await Promise.race([
      waitFor(url, 15_000).then((up) => ({ kind: "ready" as const, up })),
      new Promise<{ kind: "exit"; code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        server.once("exit", (code, signal) => resolve({ kind: "exit", code, signal }));
      }),
    ]);
    if (readiness.kind === "exit" || !readiness.up) {
      const detail =
        readiness.kind === "exit"
          ? ` exited early (${readiness.signal ?? `status ${readiness.code ?? "unknown"}`})`
          : ` did not listen on ${url} within 15 seconds`;
      say(
        `codex app-server ${codexCommand.file}${detail}; ` +
          `see ${join(logsDir(), `${pair.name}-appserver.log`)}`,
      );
      const removed = removeRole(pair.name, "codex", owner);
      if (removed?.serverPid !== undefined) terminateProcessTree(removed.serverPid);
      process.exit(1);
    }
    say(`codex app-server listening on ${url}`);
  }

  const codexUrl = url;
  const updated = updateOwnedRole(pair.name, "codex", owner, (role) => {
    role.url = codexUrl;
    if (appServerPid !== undefined) role.serverPid = appServerPid;
  });
  if (updated === undefined) throw new PairSessionError(`pair ${JSON.stringify(pair.name)} was replaced during startup`);
  if (!updated.claude) say(`waiting side: run \`redphone claude\` in the Claude folder to pair`);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      const removed = removeRole(pair.name, "codex", owner);
      if (removed?.serverPid !== undefined) terminateProcessTree(removed.serverPid);
    } catch (error) {
      say(`could not clean up codex ownership: ${String(error)}`);
    }
  };
  // Ctrl-C goes to the TUI (same terminal group) — let it handle exiting;
  // cleanup runs when runForeground resolves. On hangup/terminate of the
  // launcher itself, stop the app-server instead of orphaning it.
  process.on("SIGINT", () => {});
  for (const signal of ["SIGHUP", "SIGTERM"] as const) {
    process.on(signal, () => {
      cleanup();
      process.exit(1);
    });
  }

  // Brief the thread as soon as the TUI creates it, in the background.
  void briefCodexThread(url, pair.name, owner, join(logsDir(), `${pair.name}-appserver.log`));

  let exitCode: number;
  try {
    exitCode = await runForeground(codexCommand, ["--remote", url], cwd, process.env, (child) => {
      if (child.pid !== undefined) {
        const foregroundPid = child.pid;
        updateOwnedRole(pair.name, "codex", owner, (role) => {
          role.foregroundPid = foregroundPid;
        });
      }
    });
  } finally {
    cleanup();
  }
  process.exit(exitCode);
}

async function cmdClaude(explicitPair: string | undefined, expectedSessionId?: string): Promise<void> {
  const cwd = realpathSync(process.cwd());
  const claudeCommand = requireCommand("claude", { cwd });
  const pair = resolvePair("claude", cwd, explicitPair);
  const sessionId = validateSessionId(expectedSessionId ?? pair.sessionId ?? newSessionId());
  const ownerId = newOwnerId();
  const owner: PairOwner = { sessionId, ownerId };

  const updated = claimRole(pair.name, sessionId, "claude", {
    cwd,
    joinedAt: new Date().toISOString(),
    pid: process.pid,
    ownerId,
  });
  if (!updated.codex?.url) {
    say("codex side not up yet; the bridge will connect once `redphone codex` runs");
  }

  // The bridge is spawned by Claude Code itself (stdio MCP channel); hand it
  // the pair name through the server env in a generated MCP config.
  const bridgePath = join(dirname(fileURLToPath(import.meta.url)), "main.js");
  const bridgeCommand = hiddenStdioNodeCommand(bridgePath, { cwd });
  mkdirSync(redphoneHome(), { recursive: true });
  const mcpName = mcpNameForSession(sessionId);
  const mcpConfigPath = join(redphoneHome(), `mcp-${sessionId}-${ownerId}.json`);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      removeRole(pair.name, "claude", owner);
    } catch (error) {
      say(`could not clean up claude ownership: ${String(error)}`);
    } finally {
      rmSync(mcpConfigPath, { force: true });
    }
  };
  try {
    writeFileSync(
      mcpConfigPath,
      `${JSON.stringify(
        {
          mcpServers: {
            [mcpName]: {
              command: bridgeCommand.command,
              args: bridgeCommand.args,
              env: {
                REDPHONE_PAIR: pair.name,
                REDPHONE_SESSION_ID: sessionId,
                REDPHONE_OWNER_ID: ownerId,
                ...(process.env["REDPHONE_HOME"] !== undefined
                  ? { REDPHONE_HOME: process.env["REDPHONE_HOME"] }
                  : {}),
              },
            },
          },
        },
        null,
        2,
      )}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch (error) {
    cleanup();
    throw error;
  }
  process.on("SIGINT", () => {});
  for (const signal of ["SIGHUP", "SIGTERM"] as const) {
    process.on(signal, () => {
      cleanup();
      process.exit(1);
    });
  }

  let exitCode: number;
  try {
    exitCode = await runForeground(
      claudeCommand,
      ["--mcp-config", mcpConfigPath, "--dangerously-load-development-channels", `server:${mcpName}`],
      cwd,
      process.env,
      (child) => {
        if (child.pid !== undefined) {
          const foregroundPid = child.pid;
          updateOwnedRole(pair.name, "claude", owner, (role) => {
            role.foregroundPid = foregroundPid;
          });
        }
      },
    );
  } finally {
    cleanup();
  }
  process.exit(exitCode);
}

async function executePlan(plan: SpawnPlan, cwd: string): Promise<void> {
  const exitCode = await runForeground(plan.command, plan.args, cwd);
  if (exitCode !== 0) throw new Error(`${plan.command} exited with status ${exitCode}`);
}

function printSurface(
  role: PairRoleName,
  request: SurfaceRequest,
  write: (line: string) => void = say,
): void {
  for (const printed of planPrintedCommands(request, process.platform)) {
    write(`${role} (${printed.shell}): ${printed.command}`);
  }
}

async function cmdStart(opts: {
  pair?: string;
  codexDir?: string;
  claudeDir?: string;
  print?: boolean;
}): Promise<void> {
  const codexDir = realpathSync(opts.codexDir ?? process.cwd());
  const claudeDir = realpathSync(opts.claudeDir ?? process.cwd());

  // Settle the pair name up front and hand it to both sides explicitly, so
  // they can never mispair even with other open pairs around.
  const chosen = choosePair("codex", codexDir, opts.pair);
  if (chosen.kind === "ambiguous") {
    say(`several open pairs: ${chosen.candidates.map((pair) => pair.name).join(", ")}`);
    say("pick one with: redphone start --pair <name>");
    process.exit(1);
  }
  const name = chosen.pair.name;

  const cliPath = fileURLToPath(import.meta.url);
  const requestFor = (dir: string, role: PairRoleName, sessionId: string): SurfaceRequest => ({
    cwd: dir,
    argv: [process.execPath, cliPath, role, "--pair", name, "--session", sessionId],
  });

  if (opts.print === true) {
    const sessionId = validateSessionId(chosen.pair.sessionId ?? newSessionId());
    printSurface("codex", requestFor(codexDir, "codex", sessionId), console.log);
    printSurface("claude", requestFor(claudeDir, "claude", sessionId), console.log);
    return;
  }

  // Resolve both agent CLIs before persisting or opening anything, so a bad
  // installation cannot leave half a managed session behind.
  requireCommand("codex", { cwd: codexDir });
  requireCommand("claude", { cwd: claudeDir });

  let strategy = detectSurfaceStrategy(process.platform, process.env);
  let hostCommand: string | undefined;
  if (strategy === "darwin-window") hostCommand = requireCommand("osascript").file;
  else if (strategy === "wt-split" || strategy === "wt-new-window") {
    try {
      hostCommand = requireCommand("wt").file;
    } catch (error) {
      say(`Windows Terminal is not available (${String(error)}); using manual fallback`);
      strategy = "print";
    }
  } else if (strategy === "tmux-split") {
    try {
      hostCommand = requireCommand("tmux").file;
    } catch (error) {
      say(`tmux is not available (${String(error)}); using manual fallback`);
      strategy = "print";
    }
  }

  const session = beginPairSession(name);
  const sessionId = validateSessionId(session.sessionId ?? "");
  const codexRequest = requestFor(codexDir, "codex", sessionId);
  const claudeRequest = requestFor(claudeDir, "claude", sessionId);

  if (strategy === "darwin-window" && hostCommand !== undefined) {
    await executePlan(planDarwinWindow(codexRequest, process.env["TERM_PROGRAM"], hostCommand), codexDir);
    await executePlan(planDarwinWindow(claudeRequest, process.env["TERM_PROGRAM"], hostCommand), claudeDir);
    say(`opened codex + claude terminals (pair "${name}")`);
    return;
  }

  if (strategy === "wt-split" && hostCommand !== undefined) {
    try {
      await executePlan(planWindowsTerminalSplit(codexRequest, hostCommand), codexDir);
      if (!(await waitForRoleClaim(name, "codex", sessionId, 5_000))) {
        say("Windows Terminal accepted the split but Codex did not start; opening a new window instead");
        strategy = "wt-new-window";
      }
    } catch (error) {
      say(`Windows Terminal split failed (${String(error)}); opening a new Codex window instead`);
      strategy = "wt-new-window";
    }
  }

  if (strategy === "wt-new-window" && hostCommand !== undefined) {
    try {
      await executePlan(planWindowsTerminalWindow(codexRequest, hostCommand), codexDir);
      if (!(await waitForRoleClaim(name, "codex", sessionId, 8_000))) {
        say("Windows Terminal accepted the launch but Codex did not register");
        printSurface("codex", codexRequest);
        throw new Error("Codex terminal did not start; Claude was not launched");
      }
    } catch (error) {
      if (error instanceof Error && error.message === "Codex terminal did not start; Claude was not launched") {
        throw error;
      }
      say(`Windows Terminal launch failed (${String(error)}); Codex command:`);
      printSurface("codex", codexRequest);
      throw new Error("Codex terminal did not start; Claude was not launched");
    }
  } else if (strategy === "tmux-split" && hostCommand !== undefined) {
    try {
      await executePlan(planTmuxSplit(codexRequest, hostCommand), codexDir);
    } catch (error) {
      say(`tmux split failed (${String(error)}); open the codex side manually:`);
      strategy = "print";
    }
  }

  if (strategy === "print") {
    say("this terminal cannot be split automatically; open the codex side in another terminal:");
    printSurface("codex", codexRequest);
  }

  process.chdir(claudeDir);
  await cmdClaude(name, sessionId);
}

function reportLifecycle(action: string, report: ReturnType<typeof stopPair>): void {
  say(
    `${action}: ${report.roles} role(s), ${report.bridges} bridge(s), ` +
      `${report.processes} process(es), ${report.pairs} pair record(s)`,
  );
  for (const warning of report.warnings) say(`warning: ${warning}`);
}

function cmdStop(pairName: string | undefined): void {
  if (pairName === undefined) throw new Error("stop requires --pair <name>");
  reportLifecycle(`stopped pair "${pairName}"`, stopPair(pairName));
}

function cmdPrune(): void {
  reportLifecycle("pruned stale sessions", pruneStalePairs());
}

async function cmdStatus(): Promise<void> {
  const pairs = listPairs();
  if (pairs.length === 0) {
    say("no pairs");
    return;
  }
  for (const pair of pairs) {
    console.log(`${pair.name}  (created ${pair.createdAt})`);
    for (const role of ["codex", "claude"] as const) {
      const side = pair[role];
      if (!side) {
        console.log(`  ${role.padEnd(6)} —`);
        continue;
      }
      const branch = branchOf(side.cwd);
      const alive = side.url !== undefined ? ((await probe(side.url)) ? "up" : "down") : undefined;
      const bits = [
        side.cwd,
        branch !== undefined ? `branch ${branch}` : "not a git repo",
        side.url !== undefined ? `${side.url} (${alive})` : undefined,
        pidAlive(side.pid) ? "session running" : "session gone",
      ].filter((bit): bit is string => bit !== undefined);
      console.log(`  ${role.padEnd(6)} ${bits.join("  ·  ")}`);
    }
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    pair: { type: "string" },
    session: { type: "string" },
    port: { type: "string" },
    "codex-dir": { type: "string" },
    "claude-dir": { type: "string" },
    print: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
  },
});

const command = positionals[0];
if (values.version) {
  console.log(REDPHONE_VERSION);
  process.exit(0);
}
if (values.help === true || command === undefined) {
  process.stderr.write(USAGE);
  process.exit(command === undefined ? 1 : 0);
}

try {
  switch (command) {
    case "start":
      await cmdStart({
        ...(values.pair !== undefined ? { pair: values.pair } : {}),
        ...(values["codex-dir"] !== undefined ? { codexDir: values["codex-dir"] } : {}),
        ...(values["claude-dir"] !== undefined ? { claudeDir: values["claude-dir"] } : {}),
        ...(values.print !== undefined ? { print: values.print } : {}),
      });
      break;
    case "codex":
      await cmdCodex(values.pair, values.port, values.session);
      break;
    case "claude":
      await cmdClaude(values.pair, values.session);
      break;
    case "stop":
      cmdStop(values.pair);
      break;
    case "prune":
      cmdPrune();
      break;
    case "status":
      await cmdStatus();
      break;
    default:
      process.stderr.write(USAGE);
      process.exit(1);
  }
} catch (error) {
  say(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
