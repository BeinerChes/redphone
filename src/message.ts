import { randomUUID } from "node:crypto";

/** Envelope version, independent of the package version, so a newer bridge
 * can still talk to an adapter built against an older envelope. */
export const REDPHONE_PROTOCOL_VERSION = 1;

/** Built-in peer ids. Peers are open strings so more terminals can be
 * registered later without widening a union type. */
export const CLAUDE_PEER = "claude";
export const CODEX_PEER = "codex";

export interface AgentMessage {
  v: number;
  id: string;
  conversationId: string;
  from: string;
  to: string;
  body: string;
  createdAt: string;
  /** Bridge crossings along this reply chain. The router drops messages past
   * its hop limit to stop agent-to-agent echo loops. */
  hopCount: number;
  replyTo?: string;
}

/** What an adapter hands to the router; the router mints id, timestamp and
 * hop count so adapters can't forge them. */
export interface DraftMessage {
  from: string;
  to: string;
  body: string;
  conversationId?: string;
  replyTo?: string;
}

export function createMessage(draft: DraftMessage, hopCount: number): AgentMessage {
  return {
    v: REDPHONE_PROTOCOL_VERSION,
    id: randomUUID(),
    conversationId: draft.conversationId ?? "main",
    from: draft.from,
    to: draft.to,
    body: draft.body,
    createdAt: new Date().toISOString(),
    hopCount,
    ...(draft.replyTo !== undefined ? { replyTo: draft.replyTo } : {}),
  };
}
