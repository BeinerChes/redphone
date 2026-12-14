#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { ClaudeChannelAdapter } from "./adapters/claude-channel.js";
import { CodexAdapter } from "./adapters/codex.js";
import { codexBriefing } from "./briefing.js";
import { CLAUDE_PEER, CODEX_PEER } from "./message.js";
import {
  PairInUseError,
  claimRole,
  newOwnerId,
  newSessionId,
  onlyCodexUrl,
  readPair,
  registerBridge,
  removeBridge,
  removeRole,
} from "./pairs.js";
import type { PairOwner } from "./pairs.js";
import { Router } from "./router.js";

// stdout is the MCP transport to Claude Code — all logging goes to stderr.
const log = (line: string) => process.stderr.write(`[redphone] ${line}\n`);

function envInt(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

// No caps by default: long agent-to-agent sessions (hundreds of turns) are
// the intended use. Both limits are opt-in via env.
const maxHops = envInt("REDPHONE_MAX_HOPS");
const maxPerMinute = envInt("REDPHONE_MAX_PER_MINUTE");
const router = new Router({
  log,
  ...(maxHops !== undefined ? { maxHops } : {}),
  ...(maxPerMinute !== undefined ? { maxPerConversationPerMinute: maxPerMinute } : {}),
});

// Codex endpoint, most specific first: explicit env URL, the launcher's pair
// (re-read on every reconnect so a codex side that appears later is picked
// up), or the only pair that has a codex side.
const envUrl = process.env["REDPHONE_CODEX_URL"];
const pairName = process.env["REDPHONE_PAIR"];
const sessionId = process.env["REDPHONE_SESSION_ID"];
const ownerId = process.env["REDPHONE_OWNER_ID"];
let pairOwner: PairOwner | undefined =
  sessionId !== undefined && ownerId !== undefined ? { sessionId, ownerId } : undefined;
let ownsClaudeRole = false;
if ((sessionId === undefined) !== (ownerId === undefined)) {
  throw new Error("REDPHONE_SESSION_ID and REDPHONE_OWNER_ID must be provided together");
}
if (pairName !== undefined && pairOwner === undefined) {
  const selected = readPair(pairName);
  pairOwner = { sessionId: selected?.sessionId ?? newSessionId(), ownerId: newOwnerId() };
  claimRole(pairName, pairOwner.sessionId, "claude", {
    cwd: process.cwd(),
    joinedAt: new Date().toISOString(),
    pid: process.pid,
    ownerId: pairOwner.ownerId,
  });
  ownsClaudeRole = true;
}
if (pairName !== undefined && pairOwner !== undefined) {
  const selected = readPair(pairName);
  if (selected?.sessionId !== pairOwner.sessionId || selected.claude?.ownerId !== pairOwner.ownerId) {
    throw new Error(`pair ${JSON.stringify(pairName)} is not owned by this Claude launcher`);
  }
}
const resolveUrl = (): string | undefined => {
  if (envUrl) return envUrl;
  if (pairName !== undefined) {
    const pair = readPair(pairName);
    if (pairOwner !== undefined && pair?.sessionId !== pairOwner.sessionId) return undefined;
    return pair?.codex?.url;
  }
  return onlyCodexUrl();
};
const codexThread = process.env["REDPHONE_CODEX_THREAD"];

let shuttingDown = false;
const shutdown = (reason: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${reason}, shutting down`);
  if (pairName !== undefined && pairOwner !== undefined) {
    try {
      removeBridge(pairName, pairOwner, process.pid);
      if (ownsClaudeRole) removeRole(pairName, "claude", pairOwner);
    } catch {
      // best effort
    }
  }
  void router.stop().finally(() => process.exit(0));
};

const claude = new ClaudeChannelAdapter({
  peers: [CODEX_PEER],
  onClose: () => shutdown("claude session closed"),
});
const codex = new CodexAdapter({
  resolveUrl,
  ...(codexThread !== undefined ? { threadId: codexThread } : {}),
  briefing: codexBriefing(),
  // The codex launcher briefs the thread at session start; only brief from
  // here when that didn't happen (manual/env setups).
  shouldBrief: (threadId) => {
    if (pairName === undefined) return true;
    const pair = readPair(pairName);
    if (pairOwner !== undefined && pair?.sessionId !== pairOwner.sessionId) return true;
    return pair?.codex?.briefedThreadId !== threadId;
  },
});

router.register(claude);
router.register(codex);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => shutdown(signal));
}

// Local HTTP ingress for the codex-side send_to_claude tool. Codex messages
// cross the bridge only through here — deliberate tool calls, never codex's
// ordinary replies. The bearer token (published via the pair file, which is
// user-readable only) keeps other local users off the port.
const token = randomBytes(16).toString("hex");
const ingress = createServer((req, res) => {
  const respond = (status: number, payload: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };
  if (req.method !== "POST" || req.url !== "/send") {
    respond(404, { ok: false, reason: "POST /send only" });
    return;
  }
  if (req.headers.authorization !== `Bearer ${token}`) {
    respond(403, { ok: false, reason: "bad token" });
    return;
  }
  let body = "";
  req.on("data", (chunk: Buffer) => (body += chunk.toString()));
  req.on("end", async () => {
    let parsed: { text?: unknown; reply_to?: unknown };
    try {
      parsed = JSON.parse(body) as { text?: unknown; reply_to?: unknown };
    } catch {
      respond(400, { ok: false, reason: "invalid JSON" });
      return;
    }
    if (typeof parsed.text !== "string" || parsed.text === "") {
      respond(400, { ok: false, reason: "text required" });
      return;
    }
    const replyTo =
      typeof parsed.reply_to === "string" ? parsed.reply_to : codex.takeReplyContext();
    const result = await router.sendNow({
      from: CODEX_PEER,
      to: CLAUDE_PEER,
      body: parsed.text,
      ...(replyTo !== undefined ? { replyTo } : {}),
    });
    if (result.ok) respond(200, { ok: true, msgId: result.message.id });
    else respond(409, { ok: false, reason: result.reason });
  });
});
await new Promise<void>((resolve) => ingress.listen(0, "127.0.0.1", resolve));
const address = ingress.address();
const ingressUrl =
  typeof address === "object" && address !== null ? `http://127.0.0.1:${address.port}` : undefined;
if (ingressUrl !== undefined && pairName !== undefined && pairOwner !== undefined) {
  // Reserve the route before exposing a send tool or joining the Codex thread.
  // A second process must not create a one-way connection to the same peer.
  try {
    const registered = registerBridge(pairName, pairOwner, { url: ingressUrl, token, pid: process.pid });
    if (registered === undefined) {
      throw new Error(`pair ${JSON.stringify(pairName)} was replaced before its bridge registered`);
    }
  } catch (error) {
    ingress.close();
    if (!(error instanceof PairInUseError)) throw error;
    log(error.message);
    process.exitCode = 1;
  }
}

if (ingress.listening) {
  await router.start();
  log(
    `bridging claude <-> codex (${pairName !== undefined ? `pair "${pairName}"` : (resolveUrl() ?? "no codex endpoint yet")}` +
      `${ingressUrl !== undefined ? `, codex tool ingress ${ingressUrl}` : ""})`,
  );
}
