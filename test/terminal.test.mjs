import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detectSurfaceStrategy,
  planDarwinWindow,
  planPrintedCommands,
  planTmuxSplit,
  planWindowsTerminalSplit,
  planWindowsTerminalWindow,
  wtToken,
} from "../dist/terminal.js";

const SPACED_NODE = "C:\\Program Files\\nodejs\\node.exe";
const REQ = {
  argv: [SPACED_NODE, "C:\\repo\\dist\\cli.js", "codex", "--pair", "demo"],
  cwd: "C:\\repos\\my project",
};

test("detection: darwin always uses windows, ignoring WT/tmux", () => {
  assert.equal(detectSurfaceStrategy("darwin", {}), "darwin-window");
  assert.equal(detectSurfaceStrategy("darwin", { WT_SESSION: "x", TMUX: "y" }), "darwin-window");
});

test("detection: win32 splits inside Windows Terminal and opens a window elsewhere", () => {
  assert.equal(detectSurfaceStrategy("win32", { WT_SESSION: "guid" }), "wt-split");
  assert.equal(detectSurfaceStrategy("win32", { WT_SESSION: "guid", TMUX: "y" }), "wt-split");
  assert.equal(detectSurfaceStrategy("win32", { TMUX: "y" }), "wt-new-window");
  assert.equal(detectSurfaceStrategy("win32", {}), "wt-new-window");
  assert.equal(detectSurfaceStrategy("win32", { WT_SESSION: "" }), "wt-new-window");
});

test("detection: linux uses tmux when present, else print", () => {
  assert.equal(detectSurfaceStrategy("linux", { TMUX: "/tmp/tmux-1000/default,123,0" }), "tmux-split");
  assert.equal(detectSurfaceStrategy("linux", {}), "print");
});

test("wt plan: tokens stay raw — wt 1.24 re-quotes correctly itself", () => {
  const plan = planWindowsTerminalSplit(REQ, "C:\\wt\\wt.exe");
  assert.equal(plan.command, "C:\\wt\\wt.exe");
  assert.deepEqual(plan.args.slice(0, 5), ["-w", "0", "split-pane", "-d", REQ.cwd]);
  assert.deepEqual(plan.args.slice(5), [SPACED_NODE, "C:\\repo\\dist\\cli.js", "codex", "--pair", "demo"]);
});

test("wt plan: semicolons escaped as \\; in command tokens and -d", () => {
  const req = { argv: [SPACED_NODE, "C:\\repo\\dist\\cli.js", "codex", "--pair", "a;b"], cwd: "C:\\x;y\\p" };
  const plan = planWindowsTerminalSplit(req, "wt.exe");
  assert.equal(plan.args[4], "C:\\x\\;y\\p");
  assert.equal(plan.args.at(-1), "a\\;b");
});

test("wt window plan: creates a new window for callers outside Windows Terminal", () => {
  const plan = planWindowsTerminalWindow(REQ, "C:\\wt\\wt.exe");
  assert.equal(plan.command, "C:\\wt\\wt.exe");
  assert.deepEqual(plan.args.slice(0, 6), ["-w", "new", "new-tab", "-d", REQ.cwd, SPACED_NODE]);
  assert.deepEqual(plan.args.slice(6), ["C:\\repo\\dist\\cli.js", "codex", "--pair", "demo"]);
});

test("wtToken rejects embedded double quotes", () => {
  assert.throws(() => wtToken('has "quote'));
  assert.throws(() => planWindowsTerminalSplit({ argv: ['a"b'], cwd: "C:\\p" }, "wt.exe"));
});

test("tmux plan: one POSIX-quoted shell command, focus kept via -d", () => {
  const req = { argv: ["/usr/bin/node", "/repo/dist/cli.js", "codex", "--pair", "it's"], cwd: "/repos/p" };
  const plan = planTmuxSplit(req, "/usr/bin/tmux");
  assert.deepEqual(plan.args.slice(0, 4), ["split-window", "-d", "-c", "/repos/p"]);
  assert.equal(plan.args.length, 5);
  assert.equal(plan.args[4], `'/usr/bin/node' '/repo/dist/cli.js' 'codex' '--pair' 'it'\\''s'`);
});

test("darwin plan: Terminal.app do script with cd + argv, escaped once", () => {
  const req = { argv: ["/usr/local/bin/node", "/repo/dist/cli.js", "claude"], cwd: "/repos/my project" };
  const plan = planDarwinWindow(req, undefined, "/usr/bin/osascript");
  assert.equal(plan.command, "/usr/bin/osascript");
  assert.match(plan.args.join("\n"), /do script "cd '\/repos\/my project' && /);
});

test("darwin plan: iTerm variant writes into a new window", () => {
  const req = { argv: ["/usr/local/bin/node", "/repo/dist/cli.js", "claude"], cwd: "/repos/p" };
  const plan = planDarwinWindow(req, "iTerm.app", "/usr/bin/osascript");
  assert.match(plan.args.join("\n"), /tell application "iTerm"/);
  assert.match(plan.args.join("\n"), /write text "cd '\/repos\/p' && /);
});

test("print fallback on win32: labelled PowerShell and cmd variants", () => {
  const commands = planPrintedCommands(REQ, "win32");
  assert.deepEqual(
    commands.map((c) => c.shell),
    ["PowerShell", "cmd"],
  );
  assert.equal(
    commands[0].command,
    `Set-Location -LiteralPath 'C:\\repos\\my project'; & '${SPACED_NODE}' 'C:\\repo\\dist\\cli.js' 'codex' '--pair' 'demo'`,
  );
  assert.equal(
    commands[1].command,
    `cd /d "C:\\repos\\my project" && "${SPACED_NODE}" "C:\\repo\\dist\\cli.js" "codex" "--pair" "demo"`,
  );
});

test("print fallback on win32: drops only the cmd variant when unrepresentable", () => {
  const req = { ...REQ, cwd: "C:\\%WEIRD%\\dir" };
  const commands = planPrintedCommands(req, "win32");
  assert.deepEqual(
    commands.map((c) => c.shell),
    ["PowerShell"],
  );
});

test("print fallback elsewhere: single POSIX line", () => {
  const req = { argv: ["/usr/bin/node", "/repo/dist/cli.js", "claude", "--pair", "demo"], cwd: "/repos/p" };
  const commands = planPrintedCommands(req, "linux");
  assert.deepEqual(commands, [
    { shell: "sh", command: `cd '/repos/p' && '/usr/bin/node' '/repo/dist/cli.js' 'claude' '--pair' 'demo'` },
  ]);
});
