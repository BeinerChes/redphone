export type AgentPeer = "claude" | "codex";

export interface AgentMessage {
  id: string;
  conversationId: string;
  from: AgentPeer;
  to: AgentPeer;
  body: string;
  createdAt: string;
  hopCount: number;
  replyTo?: string;
}

export const AGENTMUX_VERSION = "0.0.0";

