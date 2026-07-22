import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

function pathEnv(base, first) {
  const env = { ...base };
  for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
  env.PATH = `${first}${delimiter}${process.env.PATH ?? ""}`;
  return env;
}

test(
  "Windows start resolves .cmd agents, plans wt split/window launches, and loads the exact Claude entry",
  { skip: process.platform !== "win32" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "redphone start test "));
    const work = join(root, "space & (semi;) snow-雪");
    const bin = join(root, "fake bin");
    const home = join(root, "redphone home");
    mkdirSync(work, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const probe = join(root, "probe.mjs");
    const wtMarker = join(root, "wt.json");
    const claudeMarker = join(root, "claude.json");
    writeFileSync(
      probe,
      [
        'import { randomUUID } from "node:crypto";',
        'import { readFileSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const [marker, ...args] = process.argv.slice(2);",
        'const index = args.indexOf("--mcp-config");',
        'const config = index >= 0 ? JSON.parse(readFileSync(args[index + 1], "utf8")) : undefined;',
        'if (args.includes("split-pane") || args.includes("new-tab")) {',
        '  const pairIndex = args.indexOf("--pair");',
        '  const pairPath = join(process.env.REDPHONE_HOME, "pairs", `${args[pairIndex + 1]}.json`);',
        '  const pair = JSON.parse(readFileSync(pairPath, "utf8"));',
        '  pair.codex = { cwd: process.cwd(), joinedAt: new Date().toISOString(), pid: process.pid, ownerId: randomUUID() };',
        '  writeFileSync(pairPath, JSON.stringify(pair));',
        '}',
        'writeFileSync(marker, JSON.stringify({ args, cwd: process.cwd(), config }));',
      ].join("\n"),
    );
    const shim = (name, marker) =>
      writeFileSync(
        join(bin, `${name}.cmd`),
        `@echo off\r\n"${process.execPath}" "${probe}" "${marker}" %*\r\n`,
      );
    shim("wt", wtMarker);
    shim("claude", claudeMarker);
    shim("codex", join(root, "codex-unused.json"));

    const env = pathEnv(process.env, bin);
    Object.assign(env, {
      REDPHONE_HOME: home,
      WT_SESSION: "test-session",
      TMUX: "",
      PATHEXT: ".EXE;.CMD",
    });
    const child = spawn(
      process.execPath,
      ["dist/cli.js", "start", "--pair", "integration", "--codex-dir", work, "--claude-dir", work],
      { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const [code] = await once(child, "exit");
    assert.equal(code, 0, stderr);

    const wt = JSON.parse(readFileSync(wtMarker, "utf8"));
    const claude = JSON.parse(readFileSync(claudeMarker, "utf8"));
    assert.deepEqual(wt.args.slice(0, 4), ["-w", "0", "split-pane", "-d"]);
    assert.equal(wt.args[4], work.replaceAll(";", "\\;"));
    const sessionIndex = wt.args.indexOf("--session");
    assert.ok(sessionIndex > 0);
    const sessionId = wt.args[sessionIndex + 1];
    const mcpName = `redphone-${sessionId.slice(0, 8)}`;
    assert.match(sessionId, /^[0-9a-f-]{36}$/);
    assert.equal(claude.cwd, work);

    const configIndex = claude.args.indexOf("--mcp-config");
    const channelIndex = claude.args.indexOf("--dangerously-load-development-channels");
    assert.ok(configIndex >= 0 && channelIndex >= 0);
    assert.match(
      claude.args[configIndex + 1],
      new RegExp(`mcp-${sessionId}-[0-9a-f-]{36}\\.json$`, "i"),
    );
    const channel = claude.args[channelIndex + 1];
    assert.equal(channel, `server:${mcpName}`);
    assert.deepEqual(Object.keys(claude.config.mcpServers), [mcpName]);
    const entry = claude.config.mcpServers[mcpName];
    assert.match(entry.command, /powershell\.exe$/i);
    assert.deepEqual(entry.args.slice(0, 6), [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-Command",
    ]);
    assert.equal(entry.env.REDPHONE_PAIR, "integration");
    assert.equal(entry.env.REDPHONE_SESSION_ID, sessionId);
    assert.match(entry.env.REDPHONE_OWNER_ID, /^[0-9a-f-]{36}$/);

    env.WT_SESSION = "";
    const outsideWt = spawn(
      process.execPath,
      [
        "dist/cli.js",
        "start",
        "--pair",
        "integration-window",
        "--codex-dir",
        work,
        "--claude-dir",
        work,
      ],
      { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let outsideStderr = "";
    outsideWt.stderr.setEncoding("utf8");
    outsideWt.stderr.on("data", (chunk) => (outsideStderr += chunk));
    const [outsideCode] = await once(outsideWt, "exit");
    assert.equal(outsideCode, 0, outsideStderr);

    const wtWindow = JSON.parse(readFileSync(wtMarker, "utf8"));
    assert.deepEqual(wtWindow.args.slice(0, 4), ["-w", "new", "new-tab", "-d"]);
    assert.equal(wtWindow.args[4], work.replaceAll(";", "\\;"));
    assert.ok(wtWindow.args.indexOf("--session") > 0);
  },
);
