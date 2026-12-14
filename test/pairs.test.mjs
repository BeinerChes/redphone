import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  PairInUseError,
  beginPairSession,
  claimRole,
  newOwnerId,
  readPair,
  registerBridge,
  removeBridge,
  removeRole,
  updatePair,
  validatePairName,
} from "../dist/pairs.js";

const freshHome = () => mkdtempSync(join(tmpdir(), "redphone-pairs-test-"));

test("explicit pair names are portable and cannot escape the registry", () => {
  for (const name of ["../escape", "a/b", "a\\b", "bad:name", "bad?name", ".hidden", "CON", "com1.log"]) {
    assert.throws(() => validatePairName(name), { name: "PairNameError" });
  }
  assert.equal(validatePairName("pair.good-_2"), "pair.good-_2");
});

test("a stale role owner cannot remove or mutate its replacement", () => {
  process.env.REDPHONE_HOME = freshHome();
  const pair = beginPairSession("owned");
  const oldOwner = newOwnerId();
  const newOwner = newOwnerId();
  claimRole("owned", pair.sessionId, "codex", {
    cwd: process.cwd(),
    joinedAt: "old",
    ownerId: oldOwner,
  });
  claimRole("owned", pair.sessionId, "codex", {
    cwd: process.cwd(),
    joinedAt: "new",
    ownerId: newOwner,
  });

  assert.equal(removeRole("owned", "codex", { sessionId: pair.sessionId, ownerId: oldOwner }), undefined);
  assert.equal(readPair("owned")?.codex?.ownerId, newOwner);
  assert.equal(
    removeRole("owned", "codex", { sessionId: pair.sessionId, ownerId: newOwner })?.joinedAt,
    "new",
  );
});

test("a live pair cannot be replaced with a new managed generation", () => {
  process.env.REDPHONE_HOME = freshHome();
  const pair = beginPairSession("live");
  claimRole("live", pair.sessionId, "claude", {
    cwd: process.cwd(),
    joinedAt: "now",
    ownerId: newOwnerId(),
    pid: process.pid,
  });
  assert.throws(() => beginPairSession("live"), PairInUseError);
});

test("bridge registration and cleanup require the owning Claude launcher", () => {
  process.env.REDPHONE_HOME = freshHome();
  const pair = beginPairSession("bridge");
  const ownerId = newOwnerId();
  const owner = { sessionId: pair.sessionId, ownerId };
  claimRole("bridge", pair.sessionId, "claude", {
    cwd: process.cwd(),
    joinedAt: "now",
    ownerId,
  });
  assert.ok(registerBridge("bridge", owner, { url: "http://127.0.0.1:1", token: "t", pid: 123 }));
  assert.equal(removeBridge("bridge", { sessionId: pair.sessionId, ownerId: newOwnerId() }, 123), false);
  assert.equal(readPair("bridge")?.bridge?.token, "t");
  assert.equal(removeBridge("bridge", owner, 123), true);
  assert.equal(readPair("bridge")?.bridge, undefined);
});

test("a bridge can replace a dead process, and late cleanup cannot erase the live route", () => {
  process.env.REDPHONE_HOME = freshHome();
  const { sessionId } = beginPairSession("restart");
  const owner = { sessionId, ownerId: newOwnerId() };
  claimRole("restart", sessionId, "claude", {
    cwd: process.cwd(), joinedAt: "now", ownerId: owner.ownerId,
  });
  const stale = { url: "http://127.0.0.1:1", token: "old", pid: 2_147_483_647 };
  const live = { url: "http://127.0.0.1:2", token: "new", pid: process.pid };
  assert.ok(registerBridge("restart", owner, stale));
  assert.ok(registerBridge("restart", owner, live));
  assert.ok(registerBridge("restart", owner, live));
  assert.throws(() => registerBridge("restart", owner, stale), PairInUseError);
  assert.equal(removeBridge("restart", owner, stale.pid), false);
  assert.deepEqual(readPair("restart").bridge, { ...owner, ...live });
});

test("concurrent registry writers retain every field and leave one valid JSON file", async () => {
  const home = freshHome();
  process.env.REDPHONE_HOME = home;
  updatePair("race", () => {});
  const worker = join(process.cwd(), "scripts", "fixtures", "pair-update-worker.mjs");
  const children = Array.from({ length: 16 }, (_, index) =>
    spawn(process.execPath, [worker, "race", `worker${index}`, String(index)], {
      env: { ...process.env, REDPHONE_HOME: home },
      stdio: ["ignore", "ignore", "pipe"],
    }),
  );
  const results = await Promise.all(
    children.map(async (child) => {
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const [code] = await once(child, "exit");
      return { code, stderr };
    }),
  );
  assert.deepEqual(
    results.filter((result) => result.code !== 0),
    [],
    JSON.stringify(results),
  );
  const pair = readPair("race");
  for (let index = 0; index < children.length; index++) {
    assert.equal(pair?.[`worker${index}`], String(index));
  }
  assert.deepEqual(readdirSync(join(home, "pairs")), ["race.json"]);
});
