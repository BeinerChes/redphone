# Redphone

_A private line between Claude Code and Codex._

Redphone lets two coding agents talk live in their own terminals—no
copy-pasting between windows, headless sessions, or polling.

Both conversations stay interactive and under your control. Regular replies
stay where they are; an agent crosses the bridge only when it deliberately
sends a message.

## Install or update

You need Node.js 20+, Claude Code 2.1.80+ (channels research preview), and the
Codex CLI.

Finish any work in the old pair and exit both terminals. Run these commands
in PowerShell, Command Prompt, or a Unix shell to install the prebuilt
[v0.2.0 release](https://github.com/BeinerChes/redphone/releases/tag/v0.2.0).

```bash
npm install --global https://github.com/BeinerChes/redphone/releases/download/v0.2.0/redphone-0.2.0.tgz
redphone --version
```

Check that the command prints `0.2.0`. New sessions load the updated bridge.
If you prefer to keep an existing `npm link` to a development checkout,
update the checkout to the release tag and build in the repository instead.

```bash
npm ci
npm run build
npm link
```

## Start

Run Redphone from your project.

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

Talk to either agent as usual. To check the connection, ask Codex to send a
short code to Claude over Redphone and have Claude echo it back over Redphone.
A successful channel write alone cannot confirm that Claude saw the message.

Keep the original interactive Claude session open for two-way messaging.
Background sessions that inherit the same configuration cannot take over its
connection. If you move the whole conversation to the background, return to
the original session or start a fresh pair to resume the exchange.

## Learn more

The [technical reference](docs/technical-reference.md) covers sessions,
architecture, configuration, plugin packaging, caveats, and development.

MIT licensed.
