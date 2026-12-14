import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { REDPHONE_VERSION } from "../dist/version.js";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "redphone-continuation-"));
  const folder = join(home, "pairs");
  const file = join(folder, "probe.json");
  const sessionId = randomUUID();
  const ownerId = randomUUID();
  mkdirSync(folder);
  writeFileSync(file, JSON.stringify({
    name: "probe", sessionId, createdAt: "now", claude: { ownerId, cwd: home, joinedAt: "now" },
  }));
  const env = {
    REDPHONE_HOME: home, REDPHONE_PAIR: "probe",
    REDPHONE_SESSION_ID: sessionId, REDPHONE_OWNER_ID: ownerId,
  };
  const route = () => JSON.parse(readFileSync(file, "utf8")).bridge;
  const clients = [];
  function launch(script) {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [`dist/${script}.js`], env, stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "1" });
    const notes = [];
    let logs = "";
    client.fallbackNotificationHandler = (note) => {
      if (note.method === "notifications/claude/channel") notes.push(note.params.content);
    };
    transport.stderr.on("data", (chunk) => (logs += chunk));
    clients.push(client);
    return { client, transport, notes, logs: () => logs, connected: client.connect(transport) };
  }
  async function cleanup() {
    for (const client of clients.reverse()) await client.close();
    unlinkSync(file);
    rmdirSync(folder);
    rmdirSync(home);
  }
  return { launch, route, cleanup };
}

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail("Timed out waiting for bridge state");
    await sleep(20);
  }
}

test("background MCP clients cannot take the live Claude channel or clear its route", async (t) => {
  const { launch, route, cleanup } = fixture();
  t.after(cleanup);
  const original = launch("main");
  await original.connected;
  const tool = launch("codex-tool");
  await tool.connected;
  assert.equal(original.client.getServerVersion().version, REDPHONE_VERSION);
  assert.equal(tool.client.getServerVersion().version, REDPHONE_VERSION);
  const send = (text) => tool.client.callTool({ name: "send_to_claude", arguments: { text } });

  await send("before");
  await until(() => original.notes.length === 1);
  const first = route();
  assert.equal(first.pid, original.transport.pid);

  // A background continuation can start several clients with identical launcher credentials.
  const copies = [launch("main"), launch("main")];
  await Promise.all(copies.map(async (copy) => {
    await assert.rejects(copy.connected);
    assert.match(copy.logs(), /already has a live Claude bridge/);
  }));
  assert.deepEqual(route(), first);
  const result = await send("after");
  assert.match(result.content[0].text, /receipt unconfirmed/);
  await until(() => original.notes.length === 2);
  assert.deepEqual(original.notes, ["before", "after"]);

  await original.client.close();
  assert.equal(route(), undefined);
  assert.equal((await send("offline")).isError, true);
  const replacement = launch("main");
  await replacement.connected;
  assert.equal(route().pid, replacement.transport.pid);
  await send("restarted");
  await until(() => replacement.notes.length === 1);
  assert.deepEqual(replacement.notes, ["restarted"]);
});
