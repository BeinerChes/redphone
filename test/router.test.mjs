import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Router } from "../dist/router.js";

const draft = (body) => ({ from: "codex", to: "claude", body });

test("a channel write must finish before success, and a failed send is never retried", async () => {
  const router = new Router();
  const attempts = [];
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const channel = {
    name: "claude",
    connected: false,
    async deliver(message) {
      attempts.push(message.body);
      await blocked;
      if (message.body === "broken") throw new Error("write failed");
    },
  };
  router.register(channel);
  assert.equal((await router.sendNow(draft("early"))).ok, false);
  channel.connected = true;
  let finished = false;
  const pending = router.sendNow(draft("broken")).then((result) => {
    finished = true;
    return result;
  });
  await setImmediate();
  assert.equal(finished, false);
  release();
  assert.equal((await pending).ok, false);
  assert.equal((await router.sendNow(draft("next"))).ok, true);
  router.submit(draft("queued"));
  await setImmediate();
  assert.deepEqual(attempts, ["broken", "next", "queued"]);
});

test("immediate writes use the same hop and rate limits as queued sends", async () => {
  const router = new Router({ maxHops: 0, maxPerConversationPerMinute: 1 });
  const written = [];
  router.register({ name: "claude", connected: true, async deliver(m) { written.push(m.body); } });
  assert.match((await router.sendNow({ ...draft("reply"), replyTo: "x" })).reason, /hop limit/);
  assert.equal((await router.sendNow(draft("first"))).ok, true);
  assert.match((await router.sendNow(draft("second"))).reason, /rate limit/);
  assert.deepEqual(written, ["first"]);
});

test("overflow while a send is in progress does not skip the next message", async () => {
  const router = new Router({ maxQueuedPerPeer: 2 });
  const written = [];
  router.register({ name: "claude", connected: true, async deliver(m) { written.push(m.body); } });
  for (const body of ["one", "two", "three"]) router.submit(draft(body));
  await setImmediate();
  assert.deepEqual(written, ["one", "two", "three"]);
});
