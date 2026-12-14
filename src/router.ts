import type { AdapterContext, PeerAdapter, SubmitResult } from "./adapter.js";
import type { AgentMessage, DraftMessage } from "./message.js";
import { createMessage } from "./message.js";

export interface RouterOptions {
  /** Opt-in cap: drop a message whose reply chain has crossed the bridge
   * more than this many times. Unlimited by default — long agent-to-agent
   * collaboration (hundreds of turns) is the intended use. */
  maxHops?: number;
  /** Opt-in cap: max bridged messages per conversation per minute.
   * Unlimited by default. */
  maxPerConversationPerMinute?: number;
  /** Cap on messages queued for a disconnected peer before dropping oldest. */
  maxQueuedPerPeer?: number;
  log?: (line: string) => void;
}

const HOP_MAP_CAP = 2000;

export class Router {
  private readonly adapters = new Map<string, PeerAdapter>();
  private readonly queues = new Map<string, AgentMessage[]>();
  private readonly flushing = new Set<string>();
  /** message id -> hop count, so replies inherit and increment hops. */
  private readonly hopById = new Map<string, number>();
  /** conversation id -> recent send timestamps (ms). */
  private readonly recentSends = new Map<string, number[]>();

  private readonly maxHops: number;
  private readonly maxPerMinute: number;
  private readonly maxQueued: number;
  private readonly log: (line: string) => void;

  constructor(options: RouterOptions = {}) {
    this.maxHops = options.maxHops ?? Number.POSITIVE_INFINITY;
    this.maxPerMinute = options.maxPerConversationPerMinute ?? Number.POSITIVE_INFINITY;
    this.maxQueued = options.maxQueuedPerPeer ?? 100;
    this.log = options.log ?? (() => {});
  }

  register(adapter: PeerAdapter): void {
    if (this.adapters.has(adapter.name)) {
      throw new Error(`peer already registered: ${adapter.name}`);
    }
    this.adapters.set(adapter.name, adapter);
    this.queues.set(adapter.name, []);
  }

  async start(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.start(this.contextFor(adapter.name));
    }
  }

  async stop(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.stop().catch((err) => this.log(`stop ${adapter.name}: ${String(err)}`));
    }
  }

  submit(draft: DraftMessage): SubmitResult {
    const result = this.prepare(draft);
    if (result.ok) {
      this.enqueue(result.message);
      void this.flush(result.message.to);
    }
    return result;
  }

  /** A stdio channel cannot reconnect after its process exits. Report write
   * failures to the caller instead of leaving an invisible retry in memory. */
  async sendNow(draft: DraftMessage): Promise<SubmitResult> {
    const adapter = this.adapters.get(draft.to);
    if (!adapter?.connected) return { ok: false, reason: `${draft.to} channel is not ready` };
    const result = this.prepare(draft);
    if (!result.ok) return result;
    try {
      await adapter.deliver(result.message);
      return result;
    } catch (error) {
      this.log(`write to ${draft.to} failed for ${result.message.id}: ${String(error)}`);
      return { ok: false, reason: `write to ${draft.to} failed, receipt unknown` };
    }
  }

  private prepare(draft: DraftMessage): SubmitResult {
    if (!this.adapters.has(draft.to)) {
      return { ok: false, reason: `unknown peer "${draft.to}"` };
    }

    const hopCount =
      draft.replyTo !== undefined ? (this.hopById.get(draft.replyTo) ?? 0) + 1 : 0;
    if (hopCount > this.maxHops) {
      this.log(`drop ${draft.from}->${draft.to}: hop limit ${this.maxHops} exceeded`);
      return { ok: false, reason: `hop limit reached (${this.maxHops}); let this thread rest` };
    }

    const conversationId = draft.conversationId ?? "main";
    if (!this.underRateLimit(conversationId)) {
      this.log(`drop ${draft.from}->${draft.to}: rate limit in "${conversationId}"`);
      return {
        ok: false,
        reason: `rate limit: >${this.maxPerMinute} bridged messages/minute in this conversation`,
      };
    }

    const message = createMessage(draft, hopCount);
    this.rememberHop(message.id, hopCount);
    return { ok: true, message };
  }

  private contextFor(name: string): AdapterContext {
    return {
      submit: (draft) => this.submit(draft),
      notifyReady: () => void this.flush(name),
      log: (line) => this.log(`${name}: ${line}`),
    };
  }

  private enqueue(message: AgentMessage): void {
    const queue = this.queues.get(message.to);
    if (!queue) return;
    queue.push(message);
    if (queue.length > this.maxQueued) {
      const dropped = queue.shift();
      if (dropped) this.log(`queue full for ${message.to}, dropped oldest ${dropped.id}`);
    }
  }

  private async flush(to: string): Promise<void> {
    if (this.flushing.has(to)) return;
    const adapter = this.adapters.get(to);
    const queue = this.queues.get(to);
    if (!adapter || !queue) return;

    this.flushing.add(to);
    try {
      while (queue.length > 0 && adapter.connected) {
        const message = queue[0];
        if (!message) break;
        try {
          await adapter.deliver(message);
          // Overflow may already have evicted this item during the await.
          if (queue[0] === message) queue.shift();
        } catch (err) {
          this.log(`deliver to ${to} failed, keeping queued: ${String(err)}`);
          break;
        }
      }
    } finally {
      this.flushing.delete(to);
    }
  }

  private underRateLimit(conversationId: string): boolean {
    if (!Number.isFinite(this.maxPerMinute)) return true;
    const now = Date.now();
    const cutoff = now - 60_000;
    const times = (this.recentSends.get(conversationId) ?? []).filter((t) => t > cutoff);
    if (times.length >= this.maxPerMinute) {
      this.recentSends.set(conversationId, times);
      return false;
    }
    times.push(now);
    this.recentSends.set(conversationId, times);
    return true;
  }

  private rememberHop(id: string, hopCount: number): void {
    this.hopById.set(id, hopCount);
    if (this.hopById.size > HOP_MAP_CAP) {
      const oldest = this.hopById.keys().next().value;
      if (oldest !== undefined) this.hopById.delete(oldest);
    }
  }
}
