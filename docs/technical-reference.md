# Technical reference

Implementation details, configuration, and known limitations for Redphone.
For what Redphone is and how to get started, see the [README](../README.md).

## Launching and pairing

`redphone start` preflights both native CLIs and persists a new session owner
before launching either side. In Windows Terminal it splits the current window
for Codex and runs Claude inline in the original pane. From another native
Windows host (PowerShell, cmd, or an integrated terminal), it opens Codex in a
new Windows Terminal window. tmux uses the split/inline model, and macOS
preserves the existing two-window Terminal.app or iTerm2 behavior. Hosts
without a supported terminal launcher print one shell-native command for the
additional terminal. Use `--codex-dir` and `--claude-dir` to give the agents
different working folders.

The commands also work independently, in either order. `redphone codex`
starts a `codex app-server` on a free localhost port, opens the Codex TUI
attached to it with `codex --remote`, and records the pair. `redphone claude`
joins that pair and starts Claude Code with Redphone registered as a
development channel. If the other side is not running yet, Redphone waits for
it.

There is no thread id to copy. Redphone asks the app-server which thread the
Codex TUI has loaded (`thread/loaded/list`) and joins it automatically.

## Architecture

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

Components:

Transport and agent adapters are kept separate so more terminal clients can be
added later.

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
  only the short `[claude via redphone]` sender label. The adapter learns the
  active turn from `thread/resume` plus `turn/started`/`turn/completed`: it uses
  `turn/steer` to add a message to work already in progress without interrupting
  or replacing that work, and `turn/start` while the thread is idle. If
  completion races the steer, the app-server's explicit no-active-turn or
  expected-turn-mismatch rejection permits one safe `turn/start` fallback;
  ambiguous transport failures stay queued for retry.
- **Codex send tool** (`src/codex-tool.ts`): a small MCP server the launcher
  registers on the paired app-server via `-c mcp_servers...` overrides
  (scoped to that app-server, not the user's global codex config). It gives
  codex's agent a `send_to_claude` tool that forwards to the bridge's
  localhost HTTP ingress, authenticated with a per-session token published
  in the pair file. The bridge waits for the MCP transport write before
  reporting success. An uninitialized channel or a failed write returns an
  error to the tool without leaving a copy queued for later delivery.
- **Router** (`src/router.ts`): mints message ids and timestamps, tracks
  reply chains, and queues messages while Codex is disconnected. Reply
  chains are tracked across both sides (codex's answers link to the last
  injected message; a human typing in the Codex TUI resets the chain), so
  hop counts stay meaningful — but nothing is dropped unless an opt-in cap
  (`REDPHONE_MAX_HOPS`, `REDPHONE_MAX_PER_MINUTE`) is set.
- **Launcher** (`src/cli.ts`), **process runner** (`src/process.ts`), and
  **pair registry** (`src/pairs.ts`): PATH/PATHEXT-aware argv-only process
  execution plus the `redphone start|codex|claude|stop|prune|status` commands.
  Pair mutations use a per-pair inter-process lock and atomic replacement;
  session and launcher owner IDs prevent stale cleanup from touching a newer
  generation.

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

Explicit pair names use a portable 1–64 character allow-list (letters, digits,
dot, underscore, and dash, beginning with a letter or digit). Invalid names are
rejected instead of rewritten. Generated Claude configuration files are unique
to the managed session. User-facing MCP entry names use the first eight UUID
characters (for example, `redphone-54d6ac6c`), while registry ownership and
cleanup continue to use the full session and owner UUIDs.

Claude Code can reuse one launcher's generated MCP configuration in a
background continuation without enabling channel notifications in that
process. Redphone reserves the route under the pair lock before starting
either adapter. A second bridge for the same owner exits if the original
bridge process is still alive. It cannot send into Codex, take over the
original route, or remove the route on exit. A new bridge can register
after the original process exits, including after an unclean shutdown.

The destination remains the original interactive session. To resume a
two-way conversation after moving work into a background session, return
to the interactive session or open a fresh pair with `redphone start`.
Use `redphone --version` to check the installed release. Restart both
terminals after updating so both sides load the new code.

Sessions started in the same folder see each other's file changes immediately
and should avoid concurrent edits. Sessions explicitly started in different
folders exchange messages immediately, but Redphone does not synchronize their
files.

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

- Reply chains are unlimited by default. Long agent-to-agent exchanges can use
  significant API tokens; use `REDPHONE_MAX_HOPS` or
  `REDPHONE_MAX_PER_MINUTE` when you want a hard cap.
- Channels are a research preview; the contract may change. Team/Enterprise
  orgs must enable channels, and they require Anthropic auth (not
  Bedrock/Vertex).
- Claude Code [does not acknowledge channel events](https://code.claude.com/docs/en/channels-reference#notification-format).
  A session without an enabled channel can silently drop them. A successful
  tool result includes a message ID and `receipt unconfirmed`. Ask Claude
  for a reply over Redphone when you need confirmation.
- Events queue while Claude is busy and are delivered together on the next
  turn.
- Delivery is at-least-once across an ambiguous app-server transport failure.
  Redphone supplies its message id as `clientUserMessageId` for correlation,
  but codex-cli 0.147.0 does not deduplicate on that field; if acceptance
  succeeds and its response is lost, a later router retry can deliver a
  duplicate.
- The app-server protocol is experimental on the Codex side too; the adapter
  and the MCP tool registration are verified against codex-cli 0.147.0.
- The protocol has `DynamicToolSpec`/`item/tool/call` scaffolding that would
  let the bridge register the send tool directly over its WebSocket
  connection (no MCP shim); in 0.147.0 no client request carries a
  `dynamicTools` field yet, so the MCP route is used. Worth rechecking on
  codex upgrades.

## Development

```bash
npm run check   # type-check
npm run build   # compile to dist/
npm test        # unit and in-process protocol tests
npm run smoke   # end-to-end test: fake app-server + fake MCP client
```
