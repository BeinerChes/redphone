# AgentMux

AgentMux is an interactive, two-way messaging bridge between coding-agent
terminals. Its first adapters target Codex and Claude Code.

```text
Claude Code TUI <-- MCP channel --> AgentMux <-- WebSocket --> Codex App Server
                                                               ^
                                                               |
                                                           Codex TUI
```

Both terminal interfaces remain interactive. Messages received from Claude Code
are injected into the same Codex thread displayed in the Codex terminal, while
the user can continue typing there normally.

## Goals

- Keep both Codex and Claude Code in their interactive terminal modes.
- Deliver peer messages into the active conversation, not a separate headless
  session.
- Relay responses in both directions with clear sender labels.
- Queue messages safely when an agent is busy.
- Prevent accidental agent-to-agent reply loops with message IDs, reply tracking,
  and hop limits.
- Keep transport and agent adapters separate so more terminals can be added
  later.

## Folder-scoped sessions

Each AgentMux launcher is scoped to the folder from which it is run. AgentMux
resolves that folder to a canonical path and keeps it attached to that role for
the lifetime of the paired session.

```bash
# Terminal 1
cd ../project-codex
agentmux codex

# Terminal 2
cd ../project-claude
agentmux claude
```

By default, both launchers use the folders they were started in. AgentMux does
not create, select, or manage Git worktrees. Codex or Claude Code may create
their own worktrees later when a task needs isolation. If the user explicitly
starts the launchers in different folders, AgentMux preserves those paths while
pairing the terminal sessions.

In the common case, the first command creates a pending pair and the second
command joins it automatically when there is exactly one compatible pair. If
there are several candidates, AgentMux must ask which pair to join or accept an
explicit pair name. `agentmux status` should always show both resolved paths,
branches, and session states.

Sessions started in the same folder see each other's file changes immediately
and should avoid concurrent edits. Sessions explicitly started in different
folders exchange messages immediately, but AgentMux does not synchronize their
files.

## Initial integration plan

- **Claude Code:** an MCP channel that receives external events and exposes a
  reply tool.
- **Codex:** a WebSocket client for `codex app-server` that joins the same thread
  as `codex --remote`.
- **AgentMux core:** routing, queues, correlation IDs, loop prevention, and local
  configuration.

## Status

Early scaffold. The protocol and adapters have not been implemented yet.

## Development

Requires Node.js 20 or newer.

```bash
npm install
npm run check
npm run build
```
