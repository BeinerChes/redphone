#!/usr/bin/env node
// MCP server the codex app-server spawns (registered by `redphone codex` via
// -c mcp_servers overrides). Gives codex's agent one tool, send_to_claude,
// which forwards deliberate messages to the bridge's local HTTP ingress.
// Nothing codex says crosses the bridge unless it calls this tool.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { PairBridge } from "./pairs.js";
import { onlyBridge, readPair } from "./pairs.js";
import { REDPHONE_VERSION } from "./version.js";

function findBridge(): PairBridge | { error: string } {
  const name = process.env["REDPHONE_PAIR"];
  const sessionId = process.env["REDPHONE_SESSION_ID"];
  const pair = name !== undefined ? readPair(name) : undefined;
  if (sessionId !== undefined && pair?.sessionId !== sessionId) {
    return { error: "this redphone session was replaced; restart the codex side" };
  }
  const bridge = name !== undefined ? pair?.bridge : onlyBridge();
  if (!bridge) {
    return {
      error:
        "claude side is not connected — the bridge registers itself when " +
        "`redphone claude` is running in the paired folder.",
    };
  }
  if (sessionId !== undefined && bridge.sessionId !== sessionId) {
    return { error: "the claude bridge belongs to a different redphone session" };
  }
  return bridge;
}

const mcp = new Server(
  { name: "redphone", version: REDPHONE_VERSION },
  {
    capabilities: { tools: {} },
    instructions:
      "Bridge to a paired claude-code session. Messages from claude arrive in the " +
      "conversation labeled [claude via redphone]. Use send_to_claude to answer or to " +
      "message claude; ordinary replies are not relayed.",
  },
);

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "send_to_claude",
      description:
        "Send to the original interactive Claude session. Success reports a channel write. " +
        "Ask for a reply when receipt matters. Ordinary replies stay local.",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "The message to send" },
          reply_to: {
            type: "string",
            description: "Optional msg_id of the claude message this answers",
          },
        },
        required: ["text"],
      },
    },
  ],
}));

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name !== "send_to_claude") {
    throw new Error(`unknown tool: ${req.params.name}`);
  }
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  const text = typeof args["text"] === "string" ? args["text"] : "";
  if (!text) {
    return { content: [{ type: "text", text: "send_to_claude needs text" }], isError: true };
  }
  const bridge = findBridge();
  if ("error" in bridge) {
    return { content: [{ type: "text", text: bridge.error }], isError: true };
  }
  try {
    const res = await fetch(`${bridge.url}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({
        text,
        ...(typeof args["reply_to"] === "string" ? { reply_to: args["reply_to"] } : {}),
      }),
    });
    const data = (await res.json()) as { ok?: boolean; msgId?: string; reason?: string };
    if (data.ok !== true) {
      return {
        content: [{ type: "text", text: `not delivered: ${data.reason ?? res.status}` }],
        isError: true,
      };
    }
    return {
      content: [{ type: "text", text: `sent to Claude channel (msg_id: ${data.msgId}), receipt unconfirmed` }],
    };
  } catch (err) {
    return {
      content: [
        {
          type: "text",
          text: `claude bridge not reachable (${String(err)}) — is the claude session running?`,
        },
      ],
      isError: true,
    };
  }
});

process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
await mcp.connect(new StdioServerTransport());
