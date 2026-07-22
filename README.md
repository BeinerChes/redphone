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

