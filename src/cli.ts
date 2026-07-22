#!/usr/bin/env node
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { codexBriefing } from "./briefing.js";
import type { Pair, PairRoleName } from "./pairs.js";
import {
  redphoneHome,
  choosePair,
  listPairs,
  logsDir,
  pidAlive,
  removeRole,
  updatePair,
} from "./pairs.js";

const USAGE = `Usage:
  redphone start   [--pair <name>] [--codex-dir <d>] [--claude-dir <d>]
                                                     open both terminals (codex + claude)
  redphone codex   [--pair <name>] [--port <port>]   start codex app-server + TUI here
  redphone claude  [--pair <name>]                   start Claude Code with the bridge here
  redphone status                                    show pairs, folders, branches
`;

const say = (line: string) => process.stderr.write(`[redphone] ${line}\n`);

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

function runForeground(command: string, args: string[], cwd: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 0));
  });
}

/**
 * Brief the codex thread the moment it appears — from the codex launcher, so
 * codex knows about the bridge at session start even when the claude side
 * isn't up yet. Runs in the background while the TUI owns the terminal, so
 * all output goes to the pair's log file.
 */
async function briefCodexThread(url: string, pairName: string, logPath: string): Promise<void> {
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
      clientInfo: { name: "redphone-launcher", version: "0.1.0" },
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
    updatePair(pairName, (pair) => {
      if (pair.codex) pair.codex.briefedThreadId = briefed;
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

async function cmdCodex(explicitPair: string | undefined, portArg: string | undefined): Promise<void> {
  const cwd = realpathSync(process.cwd());
  const pair = resolvePair("codex", cwd, explicitPair);

  let url = pair.codex?.url;
  let appServerPid = pair.codex?.serverPid;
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
      `${home !== undefined ? `, REDPHONE_HOME=${JSON.stringify(home)}` : ""}}`;
    const server = spawn(
      "codex",
      [
        "app-server",
        "--listen",
        url,
        "-c",
        `mcp_servers.redphone.command=${JSON.stringify(process.execPath)}`,
        "-c",
        `mcp_servers.redphone.args=[${JSON.stringify(toolPath)}]`,
        "-c",
        `mcp_servers.redphone.env=${toolEnv}`,
      ],
      {
        cwd,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      },
    );
    server.unref();
    appServerPid = server.pid;
    if (!(await waitFor(url, 15_000))) {
      say(`codex app-server did not come up on ${url}; see ${join(logsDir(), `${pair.name}-appserver.log`)}`);
      process.exit(1);
    }
    say(`codex app-server listening on ${url}`);
  }

  const codexUrl = url;
  const updated = updatePair(pair.name, (fresh) => {
    fresh.codex = {
      cwd,
      url: codexUrl,
      joinedAt: new Date().toISOString(),
      pid: process.pid,
      ...(appServerPid !== undefined ? { serverPid: appServerPid } : {}),
    };
  });
  if (!updated.claude) say(`waiting side: run \`redphone claude\` in the Claude folder to pair`);

  const cleanup = () => {
    if (appServerPid !== undefined) {
      try {
        process.kill(appServerPid);
      } catch {
        // already gone
      }
    }
    removeRole(pair.name, "codex");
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
  void briefCodexThread(url, pair.name, join(logsDir(), `${pair.name}-appserver.log`));

  const exitCode = await runForeground("codex", ["--remote", url], cwd);
  cleanup();
  process.exit(exitCode);
}

async function cmdClaude(explicitPair: string | undefined): Promise<void> {
  const cwd = realpathSync(process.cwd());
  const pair = resolvePair("claude", cwd, explicitPair);

  const updated = updatePair(pair.name, (fresh) => {
    fresh.claude = { cwd, joinedAt: new Date().toISOString(), pid: process.pid };
  });
  if (!updated.codex?.url) {
    say("codex side not up yet; the bridge will connect once `redphone codex` runs");
  }

  // The bridge is spawned by Claude Code itself (stdio MCP channel); hand it
  // the pair name through the server env in a generated MCP config.
  const bridgePath = join(dirname(fileURLToPath(import.meta.url)), "main.js");
  mkdirSync(redphoneHome(), { recursive: true });
  const mcpConfigPath = join(redphoneHome(), "mcp.json");
  writeFileSync(
    mcpConfigPath,
    `${JSON.stringify(
      {
        mcpServers: {
          redphone: {
            command: process.execPath,
            args: [bridgePath],
            env: { REDPHONE_PAIR: pair.name },
          },
        },
      },
      null,
      2,
    )}\n`,
  );

  process.on("SIGINT", () => {});
  for (const signal of ["SIGHUP", "SIGTERM"] as const) {
    process.on(signal, () => {
      removeRole(pair.name, "claude");
      process.exit(1);
    });
  }

  const exitCode = await runForeground(
    "claude",
    ["--mcp-config", mcpConfigPath, "--dangerously-load-development-channels", "server:redphone"],
    cwd,
  );
  removeRole(pair.name, "claude");
  process.exit(exitCode);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function openTerminalWindow(command: string): void {
  const esc = command.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  const script =
    process.env["TERM_PROGRAM"] === "iTerm.app"
      ? [
          `tell application "iTerm"`,
          `activate`,
          `set newWindow to (create window with default profile)`,
          `tell current session of newWindow to write text "${esc}"`,
          `end tell`,
        ]
      : [`tell application "Terminal"`, `activate`, `do script "${esc}"`, `end tell`];
  execFileSync(
    "osascript",
    script.flatMap((line) => ["-e", line]),
  );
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
  const cmdFor = (dir: string, role: PairRoleName) =>
    `cd ${shellQuote(dir)} && ${shellQuote(process.execPath)} ${shellQuote(cliPath)} ${role} --pair ${shellQuote(name)}`;
  const commands = [cmdFor(codexDir, "codex"), cmdFor(claudeDir, "claude")];

  if (opts.print === true) {
    for (const command of commands) console.log(command);
    return;
  }
  if (process.platform !== "darwin") {
    say("start opens terminal windows on macOS only — run these in two terminals:");
    for (const command of commands) say(`  ${command}`);
    process.exit(1);
  }
  for (const command of commands) openTerminalWindow(command);
  say(`opened codex + claude terminals (pair "${name}")`);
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
    port: { type: "string" },
    "codex-dir": { type: "string" },
    "claude-dir": { type: "string" },
    print: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

const command = positionals[0];
if (values.help === true || command === undefined) {
  process.stderr.write(USAGE);
  process.exit(command === undefined ? 1 : 0);
}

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
    await cmdCodex(values.pair, values.port);
    break;
  case "claude":
    await cmdClaude(values.pair);
    break;
  case "status":
    await cmdStatus();
    break;
  default:
    process.stderr.write(USAGE);
    process.exit(1);
}
