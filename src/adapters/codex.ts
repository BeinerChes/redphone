import WebSocket from "ws";
import type { AdapterContext, PeerAdapter } from "../adapter.js";
import type { AgentMessage } from "../message.js";
import { CODEX_PEER } from "../message.js";

/** Label prepended to messages injected into the Codex thread, so the Codex
 * TUI shows who they came from and the bridge can tell its own injections
 * apart from what the human types. */
const senderLabel = (from: string) => `[${from} via redphone] `;
const LABEL_RE = /^\[[^\]]+ via redphone\] /;

export interface CodexAdapterOptions {
  /** Resolved on every (re)connect attempt so a pair created after startup is
   * picked up; return undefined while the codex side hasn't appeared yet. */
  resolveUrl: () => string | undefined;
  /** Join this thread instead of auto-discovering the TUI's loaded thread. */
  threadId?: string;
  /** One-time bridge briefing, injected into the thread's model-visible
   * history as a developer message when the bridge joins (no turn started,
   * no project files touched). Falls back to riding along with the first
   * bridged message if injection isn't supported. */
  briefing?: string;
  /** Return false to skip briefing a thread (e.g. the launcher already
   * briefed it — recorded in the pair file). Defaults to always brief. */
  shouldBrief?: (threadId: string) => boolean;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;
const DISCOVER_POLL_MS = 1500;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) =>
        typeof item === "object" && item !== null && typeof (item as { text?: unknown }).text === "string"
          ? (item as { text: string }).text
          : "",
      )
      .join("");
  }
  if (typeof content === "object" && content !== null) {
    const text = (content as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return "";
}

/**
 * WebSocket client for `codex app-server` speaking its v2 JSON-RPC protocol
 * (verified against codex-cli 0.145.0 via `codex app-server
 * generate-json-schema`). Joins the same running thread the Codex TUI has
 * open (`codex --remote <url>`), forwards the agent's completed messages to
 * the router, and injects bridged messages with `turn/start`.
 */
export class CodexAdapter implements PeerAdapter {
  readonly name = CODEX_PEER;
  private readonly options: CodexAdapterOptions;
  private ctx: AdapterContext | undefined;
  private ws: WebSocket | undefined;
  private stopped = false;
  private backoffMs = 1000;
  private nextRequestId = 1;
  private readonly pending = new Map<number, Pending>();
  private threadId: string | undefined;
  private joined = false;
  private loggedWaiting = false;
  /** Threads that already got the one-time bridge briefing. */
  private readonly introducedThreads = new Set<string>();
  /** Set when history injection failed: the briefing rides along with the
   * next bridged message instead. */
  private pendingInlineBriefing: string | undefined;
  /** Id of the last bridged message injected into the thread. Codex's next
   * agent message is treated as a reply to it (then the tail is consumed),
   * so hop counting spans both directions of a ping-pong while messages
   * codex produces on its own stay hop 0. Cleared when the human types. */
  private chainTail: string | undefined;

  constructor(options: CodexAdapterOptions) {
    this.options = options;
  }

  get connected(): boolean {
    return this.joined && this.ws?.readyState === WebSocket.OPEN;
  }

  async start(ctx: AdapterContext): Promise<void> {
    this.ctx = ctx;
    this.connect();
  }

  async deliver(message: AgentMessage): Promise<void> {
    if (!this.connected || !this.threadId) throw new Error("not joined to a codex thread");
    const inline =
      this.pendingInlineBriefing !== undefined ? `\n\n[${this.pendingInlineBriefing}]` : "";
    // Fails while codex is mid-turn; the router requeues and we retry on the
    // turn/completed notification.
    await this.request("turn/start", {
      threadId: this.threadId,
      input: [{ type: "text", text: senderLabel(message.from) + message.body + inline }],
    });
    this.pendingInlineBriefing = undefined;
    this.chainTail = message.id;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.rejectPending(new Error("adapter stopped"));
    this.ws?.close();
  }

  private connect(): void {
    if (this.stopped || !this.ctx) return;
    const ctx = this.ctx;

    const url = this.options.resolveUrl();
    if (!url) {
      if (!this.loggedWaiting) {
        ctx.log("waiting for a codex pair (run `redphone codex` in the codex folder)");
        this.loggedWaiting = true;
      }
      this.scheduleReconnect();
      return;
    }

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.on("open", () => {
      this.loggedWaiting = false;
      void this.handshake(ws, ctx).catch((err) => {
        ctx.log(`handshake failed: ${String(err)}`);
        ws.close();
      });
    });

    ws.on("message", (data) => this.onFrame(data.toString(), ctx));

    ws.on("error", (err) => ctx.log(`socket error: ${err.message}`));

    ws.on("close", () => {
      this.joined = false;
      if (this.options.threadId === undefined) this.threadId = undefined;
      this.rejectPending(new Error("connection closed"));
      if (this.stopped) return;
      ctx.log(`disconnected, retrying in ${this.backoffMs / 1000}s`);
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    setTimeout(() => this.connect(), this.backoffMs);
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
  }

  private async handshake(ws: WebSocket, ctx: AdapterContext): Promise<void> {
    await this.request("initialize", {
      clientInfo: { name: "redphone", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    this.notifyServer("initialized", {});

    let threadId = this.options.threadId;
    while (threadId === undefined && this.live(ws)) {
      const res = (await this.request("thread/loaded/list", {})) as { data?: string[] };
      const loaded = res.data ?? [];
      if (loaded.length > 0) {
        threadId = loaded[loaded.length - 1];
        if (loaded.length > 1) {
          ctx.log(`multiple loaded threads (${loaded.join(", ")}), joining ${threadId}`);
        }
      } else {
        await sleep(DISCOVER_POLL_MS);
      }
    }
    if (threadId === undefined || !this.live(ws)) return;

    await this.request("thread/resume", { threadId });

    // One-time briefing, appended to the thread's model-visible history
    // without starting a turn — codex learns how the bridge works at pairing
    // time instead of via per-message notes or AGENTS.md edits.
    if (
      this.options.briefing !== undefined &&
      !this.introducedThreads.has(threadId) &&
      (this.options.shouldBrief?.(threadId) ?? true)
    ) {
      try {
        await this.request("thread/inject_items", {
          threadId,
          items: [
            {
              type: "message",
              role: "developer",
              content: [{ type: "input_text", text: this.options.briefing }],
            },
          ],
        });
        ctx.log("bridge briefing injected into thread history");
      } catch (err) {
        ctx.log(`briefing injection failed (${String(err)}); attaching to first message instead`);
        this.pendingInlineBriefing = this.options.briefing;
      }
      this.introducedThreads.add(threadId);
    }

    this.threadId = threadId;
    this.joined = true;
    this.backoffMs = 1000;
    ctx.log(`joined codex thread ${threadId}`);
    ctx.notifyReady();
  }

  private live(ws: WebSocket): boolean {
    return !this.stopped && this.ws === ws && ws.readyState === WebSocket.OPEN;
  }

  private onFrame(raw: string, ctx: AdapterContext): void {
    let frame: unknown;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof frame !== "object" || frame === null) return;
    const msg = frame as {
      id?: unknown;
      result?: unknown;
      error?: { code?: unknown; message?: unknown };
      method?: unknown;
      params?: unknown;
    };

    if (typeof msg.id === "number" && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error !== undefined) {
        pending.reject(new Error(`app-server error ${String(msg.error.code)}: ${String(msg.error.message)}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (typeof msg.method === "string") this.onNotification(msg.method, msg.params, ctx);
  }

  /** Reply-chain context for a deliberate codex->peer send (the send_to_*
   * tool): consumes the id of the last message injected into the thread, so
   * codex's answer threads back to what it answers. Codex's ordinary agent
   * messages are NOT forwarded — only tool sends cross the bridge. */
  takeReplyContext(): string | undefined {
    const tail = this.chainTail;
    this.chainTail = undefined;
    return tail;
  }

  private onNotification(method: string, params: unknown, ctx: AdapterContext): void {
    if (method === "turn/completed") {
      // Codex finished a turn; retry anything queued while it was busy.
      ctx.notifyReady();
      return;
    }
    if (method !== "item/completed") return;

    const p = params as {
      threadId?: unknown;
      item?: { type?: unknown; content?: unknown };
    };
    if (p?.threadId !== this.threadId || !p.item) return;

    if (p.item.type === "userMessage" && !LABEL_RE.test(extractText(p.item.content))) {
      // The human typed in the Codex TUI: any pending reply chain is theirs
      // now, not agent ping-pong.
      this.chainTail = undefined;
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("app-server not connected"));
    }
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }), (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  private notifyServer(method: string, params: unknown): void {
    this.ws?.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  private rejectPending(err: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }
}
