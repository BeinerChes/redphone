import type { AgentMessage, DraftMessage } from "./message.js";

export type SubmitResult =
  | { ok: true; message: AgentMessage }
  | { ok: false; reason: string };

/** Handed to each adapter on start; scoped to that adapter. */
export interface AdapterContext {
  /** Hand an inbound message to the router. Returns the routed message, or
   * the reason it was dropped (hop limit, rate limit, unknown peer). */
  submit(draft: DraftMessage): SubmitResult;
  /** Tell the router this adapter can deliver again (e.g. after reconnect)
   * so queued messages flush. */
  notifyReady(): void;
  log(line: string): void;
}

export interface PeerAdapter {
  /** Peer id this adapter speaks for, e.g. "claude" or "codex". */
  readonly name: string;
  /** Whether deliver() can succeed right now. While false the router queues. */
  readonly connected: boolean;
  start(ctx: AdapterContext): Promise<void>;
  /** Deliver a message to this peer's terminal. Throw to have the router
   * requeue it and retry on the next notifyReady(). */
  deliver(message: AgentMessage): Promise<void>;
  stop(): Promise<void>;
}
