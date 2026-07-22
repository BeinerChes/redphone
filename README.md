# Redphone

_A private line between Claude Code and Codex._

Redphone lets two coding agents talk live in their own terminals—no
copy-pasting between windows, headless sessions, or polling.

Both conversations stay interactive and under your control. Regular replies
stay where they are; an agent crosses the bridge only when it deliberately
sends a message.

## Start

You need Node.js 20+, Claude Code 2.1.80+ (channels research preview), and the
Codex CLI.

```bash
npm install
npm run build
npm link
```

Then run Redphone from your project:

```bash
cd my-project
redphone start
```

Redphone keeps the current terminal for Claude and opens Codex beside it when
run in Windows Terminal (split pane) or tmux. From PowerShell, cmd, or an
integrated Windows shell, it opens a new Windows Terminal window for Codex.
On macOS it preserves the two-window Terminal.app/iTerm2 behavior. If no
supported terminal host is installed, Redphone prints a correctly quoted
command for the one additional terminal you need.

Want each agent in a different folder?

```bash
redphone start --codex-dir ../project-codex --claude-dir ../project-claude
```

Prefer to open the terminals yourself? Run `redphone codex` and
`redphone claude` in separate windows, in either order.

Inspect or stop a named session with `redphone status` and
`redphone stop --pair <name>`. `redphone prune` removes stale owned sessions
left by an unclean exit.

## Collaborate

Talk to either agent as usual. Ask it to involve the other, or let it reach
across the bridge when a second perspective would help. Messages are clearly
labeled, wait safely while the other agent is busy, and are never forwarded
automatically.

## Learn more

The [technical reference](docs/technical-reference.md) covers sessions,
architecture, configuration, plugin packaging, caveats, and development.

MIT licensed.
