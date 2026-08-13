import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocketServer } from "ws";

import { CodexAdapter } from "../dist/adapters/codex.js";
import { Router } from "../dist/router.js";

const THREAD_ID = "thread-1";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, description, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(10);
  }
  throw new Error(`timed out waiting for ${description}`);
}

function turn(id, status = "inProgress") {
  return {
    id,
    items: [],
    itemsView: "full",
    status,
    error: null,
    startedAt: null,
    completedAt: null,
    durationMs: null,
  };
}

function message(id, body = "hello") {
  return {
    v: 1,
    id,
    conversationId: "main",
    from: "claude",
    to: "codex",
    body,
    createdAt: "2026-01-01T00:00:00.000Z",
    hopCount: 0,
  };
}

async function fakeAppServer({ resumeTurns = [] } = {}) {
  const requests = [];
  const sockets = new Set();
  let responder = () => undefined;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const address = wss.address();
  assert.equal(typeof address, "object");

  const defaultResponse = (frame) => {
    switch (frame.method) {
      case "initialize":
        return { result: {} };
      case "thread/resume":
        return { result: { thread: { id: THREAD_ID, turns: resumeTurns } } };
      case "turn/start":
        return { result: { turn: turn(`started-${frame.id}`) } };
      case "turn/steer":
        return { result: { turnId: frame.params.expectedTurnId } };
      default:
        throw new Error(`unexpected app-server request ${frame.method}`);
    }
  };

  wss.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.id === undefined) return;
      requests.push(frame);
      const response = responder(frame) ?? defaultResponse(frame);
      if (response.close) {
        socket.close();
      } else if (response.error) {
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: response.error }));
      } else {
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: response.result }));
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${address.port}`,
    requests,
    setResponder(next) {
      responder = next;
    },
    notify(method, params) {
      const frame = JSON.stringify({ jsonrpc: "2.0", method, params });
      for (const socket of sockets) socket.send(frame);
    },
    disconnect() {
      for (const socket of sockets) socket.close();
    },
    async close() {
      for (const socket of sockets) socket.close();
      await new Promise((resolve) => wss.close(resolve));
    },
  };
}

async function connectedAdapter(server, options = {}) {
  const logs = [];
  let readyCount = 0;
  const adapter = new CodexAdapter({
    resolveUrl: () => server.url,
    threadId: THREAD_ID,
    ...options,
  });
  await adapter.start({
    submit: () => ({ ok: false, reason: "unused" }),
    notifyReady: () => readyCount++,
    log: (line) => logs.push(line),
  });
  await waitFor(() => adapter.connected, "Codex adapter handshake");
  return { adapter, logs, readyCount: () => readyCount };
}

async function stopAdapter(adapter, server) {
  await adapter.stop();
  await server.close();
}

test("idle delivery starts a turn with the redphone label and stable client id", async () => {
  const server = await fakeAppServer();
  const { adapter } = await connectedAdapter(server);
  try {
    const sent = message("message-idle", "idle hello");
    await adapter.deliver(sent);

    const starts = server.requests.filter((frame) => frame.method === "turn/start");
    assert.equal(starts.length, 1);
    assert.equal(server.requests.filter((frame) => frame.method === "turn/steer").length, 0);
    assert.equal(starts[0].params.clientUserMessageId, sent.id);
    assert.equal(starts[0].params.input[0].text, "[claude via redphone] idle hello");
    assert.equal(adapter.takeReplyContext(), sent.id);

    const followup = message("message-followup", "while started turn is active");
    await adapter.deliver(followup);
    const steer = server.requests.find((frame) => frame.method === "turn/steer");
    assert.equal(steer?.params.expectedTurnId, `started-${starts[0].id}`);
    assert.equal(steer?.params.clientUserMessageId, followup.id);
    assert.equal(adapter.takeReplyContext(), followup.id);
  } finally {
    await stopAdapter(adapter, server);
  }
});

test("turn/started steers into a human-started active turn and preserves chain reset rules", async () => {
  const server = await fakeAppServer();
  const { adapter } = await connectedAdapter(server);
  try {
    server.notify("turn/started", { threadId: THREAD_ID, turn: turn("human-turn") });
    await delay(20);

    const first = message("message-steered", "busy hello");
    await adapter.deliver(first);
    const steers = server.requests.filter((frame) => frame.method === "turn/steer");
    assert.equal(steers.length, 1);
    assert.equal(steers[0].params.expectedTurnId, "human-turn");
    assert.equal(steers[0].params.clientUserMessageId, first.id);
    assert.equal(steers[0].params.input[0].text, "[claude via redphone] busy hello");

    server.notify("item/completed", {
      threadId: THREAD_ID,
      item: { type: "userMessage", content: [{ type: "text", text: steers[0].params.input[0].text }] },
    });
    await delay(20);
    assert.equal(adapter.takeReplyContext(), first.id, "labeled steer must not clear the reply chain");

    const second = message("message-before-human");
    await adapter.deliver(second);
    server.notify("item/completed", {
      threadId: THREAD_ID,
      item: { type: "userMessage", content: [{ type: "text", text: "human input" }] },
    });
    await delay(20);
    assert.equal(adapter.takeReplyContext(), undefined, "human input must still clear the reply chain");
  } finally {
    await stopAdapter(adapter, server);
  }
});

test("thread/resume discovers a turn that was already active when redphone joined", async () => {
  const server = await fakeAppServer({ resumeTurns: [turn("preexisting-turn")] });
  const { adapter } = await connectedAdapter(server);
  try {
    await adapter.deliver(message("message-after-attach"));
    const steer = server.requests.find((frame) => frame.method === "turn/steer");
    assert.equal(steer?.params.expectedTurnId, "preexisting-turn");
    assert.equal(server.requests.filter((frame) => frame.method === "turn/start").length, 0);
  } finally {
    await stopAdapter(adapter, server);
  }
});

test("an inline briefing survives a rejected steer and is cleared only after delivery", async () => {
  const server = await fakeAppServer({ resumeTurns: [turn("briefing-turn")] });
  let rejectSteer = true;
  server.setResponder((frame) => {
    if (frame.method === "thread/inject_items") {
      return { error: { code: -32601, message: "unsupported" } };
    }
    if (frame.method === "turn/steer" && rejectSteer) {
      return { error: { code: -32600, message: "cannot steer a compact turn" } };
    }
    return undefined;
  });
  const { adapter } = await connectedAdapter(server, { briefing: "bridge briefing" });
  try {
    const sent = message("message-with-briefing");
    await assert.rejects(adapter.deliver(sent), /cannot steer a compact turn/);
    rejectSteer = false;
    await adapter.deliver(sent);
    await adapter.deliver(message("message-after-briefing"));

    const steers = server.requests.filter((frame) => frame.method === "turn/steer");
    assert.equal(steers.length, 3);
    assert.equal(
      steers[0].params.input[0].text,
      "[claude via redphone] hello\n\n[bridge briefing]",
    );
    assert.deepEqual(steers[1].params.input, steers[0].params.input);
    assert.equal(steers[2].params.input[0].text, "[claude via redphone] hello");
  } finally {
    await stopAdapter(adapter, server);
  }
});

test("turn lifecycle notifications from other threads do not corrupt delivery state", async () => {
  const server = await fakeAppServer();
  const { adapter, readyCount } = await connectedAdapter(server);
  try {
    server.notify("turn/started", { threadId: "other-thread", turn: turn("other-turn") });
    await delay(20);
    await adapter.deliver(message("message-after-other-start"));
    assert.equal(server.requests.filter((frame) => frame.method === "turn/start").length, 1);

    server.notify("turn/started", { threadId: THREAD_ID, turn: turn("current-turn") });
    server.notify("turn/completed", {
      threadId: "other-thread",
      turn: turn("other-turn", "completed"),
    });
    await delay(20);
    await adapter.deliver(message("message-after-other-complete"));
    const steer = server.requests.find((frame) => frame.method === "turn/steer");
    assert.equal(steer?.params.expectedTurnId, "current-turn");

    const readyBeforeUnknownCompletion = readyCount();
    server.notify("turn/completed", { threadId: THREAD_ID, turnId: "future-shape" });
    await waitFor(
      () => readyCount() > readyBeforeUnknownCompletion,
      "unconditional ready signal for turn/completed",
    );
  } finally {
    await stopAdapter(adapter, server);
  }
});

for (const rejection of [
  "no active turn to steer",
  "expected active turn id `stale-turn` but found `new-turn`",
]) {
  test(`a rejected steer falls back exactly once: ${rejection}`, async () => {
    const server = await fakeAppServer({ resumeTurns: [turn("stale-turn")] });
    server.setResponder((frame) =>
      frame.method === "turn/steer"
        ? { error: { code: -32600, message: rejection } }
        : undefined,
    );
    const { adapter } = await connectedAdapter(server);
    try {
      const sent = message(`message-race-${rejection.length}`);
      await adapter.deliver(sent);
      const steers = server.requests.filter((frame) => frame.method === "turn/steer");
      const starts = server.requests.filter((frame) => frame.method === "turn/start");
      assert.equal(steers.length, 1);
      assert.equal(starts.length, 1);
      assert.equal(starts[0].params.clientUserMessageId, sent.id);
      assert.deepEqual(starts[0].params.input, steers[0].params.input);
      assert.equal(adapter.takeReplyContext(), sent.id);
    } finally {
      await stopAdapter(adapter, server);
    }
  });
}

test("a non-race steer failure stays queued until turn/completed retries it", async () => {
  const server = await fakeAppServer({ resumeTurns: [turn("compact-turn")] });
  let rejectSteer = true;
  server.setResponder((frame) => {
    if (frame.method === "turn/steer" && rejectSteer) {
      return { error: { code: -32600, message: "cannot steer a compact turn" } };
    }
    return undefined;
  });

  const logs = [];
  const adapter = new CodexAdapter({ resolveUrl: () => server.url, threadId: THREAD_ID });
  const router = new Router({ log: (line) => logs.push(line) });
  router.register(adapter);
  router.register({
    name: "claude",
    connected: true,
    start: async () => {},
    deliver: async () => {},
    stop: async () => {},
  });
  await router.start();
  await waitFor(() => adapter.connected, "Codex adapter handshake");

  try {
    const submitted = router.submit({ from: "claude", to: "codex", body: "retry me" });
    assert.equal(submitted.ok, true);
    await waitFor(
      () => logs.some((line) => line.includes("keeping queued")),
      "failed steer to remain queued",
    );
    assert.equal(server.requests.filter((frame) => frame.method === "turn/start").length, 0);

    rejectSteer = false;
    server.notify("turn/completed", {
      threadId: THREAD_ID,
      turn: turn("compact-turn", "completed"),
    });
    const start = await waitFor(
      () => server.requests.find((frame) => frame.method === "turn/start"),
      "queued delivery retry",
    );
    assert.equal(start.params.clientUserMessageId, submitted.message.id);
    await waitFor(
      () => adapter.takeReplyContext() === submitted.message.id,
      "reply chain after retry",
    );
  } finally {
    await router.stop();
    await server.close();
  }
});

test("an ambiguous socket failure never triggers a turn/start fallback", async () => {
  const server = await fakeAppServer({ resumeTurns: [turn("active-turn")] });
  server.setResponder((frame) =>
    frame.method === "turn/steer" ? { close: true } : undefined,
  );
  const { adapter } = await connectedAdapter(server);
  try {
    await assert.rejects(adapter.deliver(message("message-disconnected")), /connection closed/);
    assert.equal(server.requests.filter((frame) => frame.method === "turn/steer").length, 1);
    assert.equal(server.requests.filter((frame) => frame.method === "turn/start").length, 0);
  } finally {
    await stopAdapter(adapter, server);
  }
});

test("reconnect clears a stale active turn before the next delivery", async () => {
  const server = await fakeAppServer();
  const { adapter } = await connectedAdapter(server);
  try {
    server.notify("turn/started", { threadId: THREAD_ID, turn: turn("turn-before-close") });
    await delay(20);
    server.disconnect();
    await waitFor(() => !adapter.connected, "adapter disconnect");
    await waitFor(() => adapter.connected, "adapter reconnect", 2500);

    const before = server.requests.length;
    await adapter.deliver(message("message-after-reconnect"));
    const delivery = server.requests.slice(before).filter((frame) => frame.method.startsWith("turn/"));
    assert.equal(delivery.length, 1);
    assert.equal(delivery[0].method, "turn/start");
  } finally {
    await stopAdapter(adapter, server);
  }
});
