#!/usr/bin/env node
// End-to-end smoke test with three fakes/spawns around the real binaries:
// a fake codex app-server (WebSocket, v2 protocol), a fake Claude Code (MCP
// over stdio) driving dist/main.js, and the real dist/codex-tool.js MCP
// server. Verifies the handshake, thread discovery, deliberate tool-based
// codex->claude sends (and that ordinary codex replies are NOT forwarded),
// reply-chain metadata, the opt-in hop cap, and the human chain reset.
// Run with: npm run smoke
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { WebSocketServer } from "ws";

const fail = (msg) => {
  console.error(`smoke FAIL: ${msg}`);
  process.exit(1);
};
setTimeout(() => fail("timed out"), 25_000).unref();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- 0. default router is unlimited: a 100-deep reply chain all goes through
{
  const { Router } = await import("../dist/index.js");
  const sink = (name) => ({
    name,
    connected: true,
    start: async () => {},
    deliver: async () => {},
    stop: async () => {},
  });
  const router = new Router({});
  router.register(sink("claude"));
  router.register(sink("codex"));
  await router.start();
  let last;
  let hops = 0;
  for (let i = 0; i < 100; i++) {
    const result = router.submit({ from: "claude", to: "codex", body: "x", replyTo: last });
    if (!result.ok) fail(`unlimited default dropped a message at depth ${i}: ${result.reason}`);
    last = result.message.id;
    hops = result.message.hopCount;
  }
  if (hops !== 99) fail(`hop tracking broken: expected 99, got ${hops}`);
  console.log("ok: default router bridges a 100-deep reply chain (no caps)");
}

// --- fake codex app-server (v2 JSON-RPC over WebSocket) ----------------------
const THREAD = "t1";
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
await once(wss, "listening");
const port = wss.address().port;

const wsFrames = [];
let wsWaiter = null;
let codexSocket = null;
wss.on("connection", (ws) => {
  codexSocket = ws;
  ws.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    wsFrames.push(frame);
    if (frame.id !== undefined) {
      const results = {
        initialize: {},
        "thread/loaded/list": { data: [THREAD] },
        "thread/resume": { thread: { id: THREAD } },
        "thread/inject_items": {},
        "turn/start": { turn: { id: `turn-${frame.id}` } },
        "turn/steer": { turnId: frame.params.expectedTurnId },
      };
      const result = results[frame.method];
      if (result === undefined) fail(`fake server got unexpected request ${frame.method}`);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
    }
    wsWaiter?.();
  });
});
const nextWsFrame = async (predicate) => {
  for (;;) {
    const hit = wsFrames.find(predicate);
    if (hit) {
      wsFrames.splice(wsFrames.indexOf(hit), 1);
      return hit;
    }
    await new Promise((resolve) => (wsWaiter = resolve));
  }
};
const codexItem = (item) =>
  codexSocket.send(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: THREAD, turnId: "t", completedAtMs: 0, item: { id: "i", ...item } },
    }),
  );
const codexTurnStarted = (turnId) =>
  codexSocket.send(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: THREAD, turn: { id: turnId, status: "inProgress", items: [] } },
    }),
  );

// --- pair registry in a throwaway REDPHONE_HOME ------------------------------
const HOME = mkdtempSync(join(tmpdir(), "redphone-smoke-"));
mkdirSync(join(HOME, "pairs"), { recursive: true });
const pairFile = join(HOME, "pairs", "smoke.json");
const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OWNER_ID = "22222222-2222-4222-8222-222222222222";
writeFileSync(
  pairFile,
  JSON.stringify({
    name: "smoke",
    createdAt: "x",
    sessionId: SESSION_ID,
    codex: { cwd: "/tmp", joinedAt: "x", url: `ws://127.0.0.1:${port}` },
    claude: { cwd: "/tmp", joinedAt: "x", ownerId: OWNER_ID },
  }),
);
const env = {
  ...process.env,
  REDPHONE_HOME: HOME,
  REDPHONE_PAIR: "smoke",
  REDPHONE_SESSION_ID: SESSION_ID,
  REDPHONE_OWNER_ID: OWNER_ID,
  REDPHONE_MAX_HOPS: "2",
};

// --- MCP-over-stdio helper (used for both the bridge and the codex tool) -----
function mcpClient(child) {
  const msgs = [];
  let waiter = null;
  createInterface({ input: child.stdout }).on("line", (line) => {
    msgs.push(JSON.parse(line));
    waiter?.();
  });
  const next = async (predicate) => {
    for (;;) {
      const hit = msgs.find(predicate);
      if (hit) {
        msgs.splice(msgs.indexOf(hit), 1);
        return hit;
      }
      await new Promise((resolve) => (waiter = resolve));
    }
  };
  const rpc = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  let nextId = 1;
  const call = async (method, params) => {
    const id = nextId++;
    rpc({ jsonrpc: "2.0", id, method, params });
    return next((m) => m.id === id);
  };
  const handshake = async (name) => {
    const init = await call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name, version: "0" },
    });
    rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    return init;
  };
  return { next, call, handshake, peek: () => msgs };
}

// --- 1. bridge up: channel capability + app-server join ----------------------
const bridge = spawn("node", ["dist/main.js"], { env, stdio: ["pipe", "pipe", "inherit"] });
const claudeSide = mcpClient(bridge);
const init = await claudeSide.handshake("smoke");
if (!init.result?.capabilities?.experimental?.["claude/channel"]) {
  fail("claude/channel capability not declared");
}
console.log("ok: handshake declares claude/channel");

await nextWsFrame((f) => f.method === "initialize");
await nextWsFrame((f) => f.method === "thread/resume");
console.log("ok: discovered and joined the TUI's loaded thread");

const briefing = await nextWsFrame((f) => f.method === "thread/inject_items");
const briefingText = briefing.params.items?.[0]?.content?.[0]?.text ?? "";
if (briefing.params.items?.[0]?.role !== "developer" || !briefingText.includes("send_to_claude")) {
  fail(`bad briefing injection: ${JSON.stringify(briefing.params)}`);
}
console.log("ok: briefing injected once into thread history, no turn started");

// --- 2. bridge publishes its codex tool ingress in the pair file -------------
while (JSON.parse(readFileSync(pairFile, "utf8")).bridge === undefined) await sleep(100);
console.log("ok: bridge ingress registered in pair file");

// --- 3. claude -> codex: labeled turn with one-time intro note ---------------
const sendTool = (args) => claudeSide.call("tools/call", { name: "send", arguments: args });
const msgId = (res) => /msg_id: ([0-9a-f-]+)/.exec(res.result.content[0].text)?.[1];
const nextChannelNote = () => claudeSide.next((m) => m.method === "notifications/claude/channel");

const sent = await sendTool({ to: "codex", text: "hi codex" });
const turn = await nextWsFrame((f) => f.method === "turn/start");
const injected = turn.params.input?.[0]?.text ?? "";
if (turn.params.threadId !== THREAD || injected !== "[claude via redphone] hi codex") {
  fail(`message should carry only the short label: ${JSON.stringify(turn.params)}`);
}
codexTurnStarted("active-turn");
console.log("ok: bridged message carries only the short sender label");

// --- 4. codex -> claude goes through the send_to_claude MCP tool -------------
const toolChild = spawn("node", ["dist/codex-tool.js"], { env, stdio: ["pipe", "pipe", "inherit"] });
const codexSide = mcpClient(toolChild);
await codexSide.handshake("fake-codex");
const tools = await codexSide.call("tools/list", {});
if (!tools.result?.tools?.some((t) => t.name === "send_to_claude")) {
  fail("send_to_claude tool not listed");
}
const delivered = await codexSide.call("tools/call", {
  name: "send_to_claude",
  arguments: { text: "codex answers" },
});
if (delivered.result.isError) fail(`tool send failed: ${JSON.stringify(delivered.result)}`);
const note = await nextChannelNote();
if (note.params.content !== "codex answers" || note.params.meta.from !== "codex") {
  fail(`bad channel notification: ${JSON.stringify(note.params)}`);
}
if (note.params.meta.reply_to !== msgId(sent) || note.params.meta.hop_count !== "1") {
  fail(`tool send should chain to claude's message at hop 1: ${JSON.stringify(note.params.meta)}`);
}
console.log("ok: send_to_claude delivered and chained to claude's message");

// --- 5. ordinary codex agent messages are NOT forwarded ----------------------
codexItem({ type: "agentMessage", text: "internal musing, not for claude" });
await sleep(400);
if (claudeSide.peek().some((m) => m.method === "notifications/claude/channel")) {
  fail("ordinary agentMessage must not be auto-forwarded");
}
console.log("ok: ordinary codex replies stay out of the bridge");

// --- 6. opt-in hop cap works when explicitly set (REDPHONE_MAX_HOPS=2) -------
const second = await sendTool({ to: "codex", text: "hop 2", reply_to: note.params.meta.msg_id });
const steered = await nextWsFrame((f) => f.method === "turn/steer");
if (
  steered.params.expectedTurnId !== "active-turn" ||
  steered.params.input?.[0]?.text !== "[claude via redphone] hop 2"
) {
  fail(`active Codex turn should receive a labeled steer: ${JSON.stringify(steered.params)}`);
}
const blocked = await sendTool({ to: "codex", text: "hop 3", reply_to: msgId(second) });
if (!blocked.result.isError || !blocked.result.content[0].text.includes("hop limit")) {
  fail(`hop limit not enforced: ${JSON.stringify(blocked.result)}`);
}
console.log("ok: active Codex turn was steered and the opt-in hop cap cut the reply chain");

// --- 7. human typing in the codex TUI resets the chain -----------------------
codexItem({ type: "userMessage", content: [{ type: "text", text: "human note" }] });
await sleep(200);
await codexSide.call("tools/call", {
  name: "send_to_claude",
  arguments: { text: "fresh after human input" },
});
const fresh = await nextChannelNote();
if (fresh.params.meta.hop_count !== "0" || fresh.params.meta.reply_to !== undefined) {
  fail(`human input should reset the chain: ${JSON.stringify(fresh.params.meta)}`);
}
console.log("ok: human input reset the reply chain");

toolChild.kill();
bridge.kill();
wss.close();
console.log("smoke ok");
process.exit(0);
