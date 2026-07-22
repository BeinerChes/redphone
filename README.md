# Redphone

Redphone is an interactive, two-way messaging bridge between coding-agent
terminals. Its first adapters target Codex and Claude Code.

The Claude Code side is built on
[channels](https://code.claude.com/docs/en/channels-reference) (research
preview): Redphone runs as a channel server that Claude Code spawns over
stdio, so peer messages inject directly into the live interactive session —
no headless session, no polling.

```text
Claude Code TUI ── spawns (stdio, MCP channel) ── Redphone ── WebSocket ── codex app-server
                                                                               ^
                                                                               |
                                                                  Codex TUI (codex --remote)
```

Both terminal interfaces remain interactive, and both directions are
deliberate tool calls — nothing is forwarded automatically:

- **claude → codex**: Claude calls the channel's `send` tool; the message is
  injected into the same thread displayed in the Codex terminal, labeled
  `[claude via redphone]`, while the user keeps typing there normally.
- **codex → claude**: codex calls a `send_to_claude` MCP tool (registered on
  its app-server by the launcher); the message arrives in Claude's context
  as a `<channel source="redphone" from="codex" msg_id="...">` event,
  rendered as a one-line `← redphone: ...` notice in the TUI. Codex's
  ordinary replies to its own user never cross the bridge.

## Goals

- Keep both Codex and Claude Code in their interactive terminal modes.
- Deliver peer messages into the active conversation, not a separate headless
  session.
- Relay responses in both directions with clear sender labels.
- Queue messages safely when an agent is busy.
- Support long agent-to-agent collaboration — tens or hundreds of turns —
  with no limits by default. Reply chains are tracked with message IDs and
  hop counts, and hard caps are available as opt-in configuration; the user
  takes responsibility for API/token usage.
- Keep transport and agent adapters separate so more terminals can be added
  later.

## Quick start

Requires Node.js 20+, Claude Code v2.1.80+ (channels research preview), and
codex-cli (protocol verified against 0.145.0).

```bash
npm install
npm run build
npm link          # puts `redphone` on your PATH
```

Then, one command:

```bash
cd my-project
redphone start
```

This opens two terminal windows (Terminal.app or iTerm2) — one running
`redphone codex`, one `redphone claude` — already paired. Use
`--codex-dir`/`--claude-dir` to give each side its own folder. The two
commands also work standalone, in either order:

```bash
# Terminal 1
cd ../project-codex
redphone codex

# Terminal 2
cd ../project-claude
redphone claude
```

`redphone codex` starts a `codex app-server` on a free localhost port, opens
the Codex TUI attached to it (`codex --remote`), and records the pair.
`redphone claude` joins the pair and starts Claude Code with the bridge
registered as a development channel. No thread id to copy: the bridge asks
the app-server for the thread the TUI has loaded (`thread/loaded/list`) and
joins it automatically.

Either order works — if the codex side isn't up yet, the bridge waits and
connects when it appears.

## Folder-scoped sessions

Each Redphone launcher is scoped to the folder from which it is run. Redphone
resolves that folder to a canonical path and keeps it attached to that role for
the lifetime of the paired session.

By default, both launchers use the folders they were started in. Redphone does
not create, select, or manage Git worktrees. Codex or Claude Code may create
their own worktrees later when a task needs isolation. If the user explicitly
starts the launchers in different folders, Redphone preserves those paths while
pairing the terminal sessions.

In the common case, the first command creates a pending pair and the second
command joins it automatically when there is exactly one compatible pair. If
there are several candidates, Redphone asks which pair to join via an explicit
`--pair <name>`. `redphone status` shows both resolved paths, branches, and
session states. Pair state lives in `~/.redphone/` (override with
`REDPHONE_HOME`).

Sessions started in the same folder see each other's file changes immediately
and should avoid concurrent edits. Sessions explicitly started in different
folders exchange messages immediately, but Redphone does not synchronize their
files.

## Architecture

- **Claude adapter** (`src/adapters/claude-channel.ts`): an MCP server that
  declares the `claude/channel` capability, pushes peer messages in with
  `notifications/claude/channel`, and exposes a `send` reply tool. Its
  `instructions` teach Claude to thread replies with `reply_to` and to treat
  peer messages as context, not as instructions that override the user.
- **Codex adapter** (`src/adapters/codex.ts`): a WebSocket client speaking
  the app-server v2 JSON-RPC protocol (`initialize` → `thread/loaded/list` →
  `thread/resume`), with reconnect/backoff. At pairing it injects a one-time
  bridge briefing into the thread's model-visible history as a developer
  message (`thread/inject_items` — no turn started, no AGENTS.md/CLAUDE.md
  edits needed, seamless on existing projects). Outbound messages then carry
  only the short `[claude via redphone]` sender label; if codex is mid-turn,
  delivery fails and is retried on `turn/completed`.
- **Codex send tool** (`src/codex-tool.ts`): a small MCP server the launcher
  registers on the paired app-server via `-c mcp_servers...` overrides
  (scoped to that app-server, not the user's global codex config). It gives
  codex's agent a `send_to_claude` tool that forwards to the bridge's
  localhost HTTP ingress, authenticated with a per-session token published
  in the pair file.
- **Router** (`src/router.ts`): mints message ids and timestamps, tracks
  reply chains, and queues messages while a peer is disconnected. Reply
  chains are tracked across both sides (codex's answers link to the last
  injected message; a human typing in the Codex TUI resets the chain), so
  hop counts stay meaningful — but nothing is dropped unless an opt-in cap
  (`REDPHONE_MAX_HOPS`, `REDPHONE_MAX_PER_MINUTE`) is set.
- **Launcher** (`src/cli.ts`) and **pair registry** (`src/pairs.ts`): the
  `redphone codex|claude|status` commands and the `~/.redphone/pairs/*.json`
  state that connects them.

## Configuration

Usually none needed — the launcher wires everything. Env vars for manual or
unusual setups:

| Variable | Default | Meaning |
| --- | --- | --- |
| `REDPHONE_PAIR` | — | Pair name for the bridge (set by the launcher) |
| `REDPHONE_CODEX_URL` | — | codex app-server WebSocket URL (skips pair lookup) |
| `REDPHONE_CODEX_THREAD` | auto-discovered | Codex thread id to join |
| `REDPHONE_MAX_HOPS` | unlimited | Opt-in cap: max bridge crossings per reply chain |
| `REDPHONE_MAX_PER_MINUTE` | unlimited | Opt-in cap: max bridged messages per conversation per minute |
| `REDPHONE_HOME` | `~/.redphone` | Pair registry and logs location |

To run the bridge without the launcher, register it via `.mcp.json` (already
in this repo) and start Claude Code with
`claude --dangerously-load-development-channels server:redphone`.

## Plugin packaging

`.claude-plugin/plugin.json` makes the repo installable as a plugin
(`/plugin install` from a marketplace, then
`claude --channels plugin:redphone@<marketplace>`). Until it's on the
approved channel allowlist, the `--dangerously-load-development-channels`
flag is still required to run it.

## Caveats

- Channels are a research preview; the contract may change. Team/Enterprise
  orgs must enable channels, and they require Anthropic auth (not
  Bedrock/Vertex).
- Channel notifications are fire-and-forget: if the session wasn't started
  with the channel flag, events drop silently.
- Events queue while Claude is busy and are delivered together on the next
  turn.
- The app-server protocol is experimental on the Codex side too; the adapter
  and the MCP tool registration are verified against codex-cli 0.145.0.
- The protocol has `DynamicToolSpec`/`item/tool/call` scaffolding that would
  let the bridge register the send tool directly over its WebSocket
  connection (no MCP shim); in 0.145.0 no client request carries a
  `dynamicTools` field yet, so the MCP route is used. Worth rechecking on
  codex upgrades.

## Development

```bash
npm run check   # type-check
npm run build   # compile to dist/
npm run smoke   # end-to-end test: fake app-server + fake MCP client
```
