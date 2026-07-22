import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pruneStalePairs, stopPair } from "../dist/lifecycle.js";
import {
  beginPairSession,
  claimRole,
  newOwnerId,
  readPair,
  registerBridge,
} from "../dist/pairs.js";

const freshHome = () => mkdtempSync(join(tmpdir(), "redphone-lifecycle-test-"));
const sleeper = () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });

test("stop removes only observed owners and targets all of their process trees", () => {
  process.env.REDPHONE_HOME = freshHome();
  const children = Array.from({ length: 6 }, sleeper);
  try {
    const [codexLauncher, codexForeground, appServer, claudeLauncher, claudeForeground, bridge] = children;
    assert.ok(children.every((child) => child.pid !== undefined));
    const pair = beginPairSession("stop-me");
    const codexOwner = newOwnerId();
    const claudeOwner = newOwnerId();
    claimRole("stop-me", pair.sessionId, "codex", {
      cwd: process.cwd(),
      joinedAt: "now",
      ownerId: codexOwner,
      pid: codexLauncher.pid,
      foregroundPid: codexForeground.pid,
      serverPid: appServer.pid,
    });
    claimRole("stop-me", pair.sessionId, "claude", {
      cwd: process.cwd(),
      joinedAt: "now",
      ownerId: claudeOwner,
      pid: claudeLauncher.pid,
      foregroundPid: claudeForeground.pid,
    });
    const configPath = join(process.env.REDPHONE_HOME, `mcp-${pair.sessionId}-${claudeOwner}.json`);
    writeFileSync(configPath, "{}\n");
    registerBridge(
      "stop-me",
      { sessionId: pair.sessionId, ownerId: claudeOwner },
      { url: "http://127.0.0.1:1", token: "x", pid: bridge.pid },
    );

    const terminated = [];
    const report = stopPair("stop-me", (pid) => terminated.push(pid));
    assert.equal(report.roles, 2);
    assert.equal(report.bridges, 1);
    assert.equal(report.pairs, 1);
    assert.deepEqual(new Set(terminated), new Set(children.map((child) => child.pid)));
    assert.equal(readPair("stop-me"), undefined);
    assert.equal(existsSync(configPath), false);
  } finally {
    for (const child of children) child.kill();
  }
});

test("prune removes a dead launcher and terminates only its still-live owned children", () => {
  process.env.REDPHONE_HOME = freshHome();
  const foreground = sleeper();
  const server = sleeper();
  try {
    const pair = beginPairSession("stale");
    claimRole("stale", pair.sessionId, "codex", {
      cwd: process.cwd(),
      joinedAt: "then",
      ownerId: newOwnerId(),
      pid: 2_147_483_647,
      foregroundPid: foreground.pid,
      serverPid: server.pid,
    });
    const terminated = [];
    const report = pruneStalePairs((pid) => terminated.push(pid));
    assert.equal(report.roles, 1);
    assert.equal(report.pairs, 1);
    assert.deepEqual(new Set(terminated), new Set([foreground.pid, server.pid]));
    assert.equal(readPair("stale"), undefined);
  } finally {
    foreground.kill();
    server.kill();
  }
});
