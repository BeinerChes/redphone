import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  hiddenStdioNodeCommand,
  requireCommand,
  resolveCommand,
  spawnCommand,
} from "../dist/process.js";

test("resolver returns an absolute direct executable and missing commands fail before spawn", () => {
  const resolved = requireCommand(process.execPath);
  assert.equal(resolved.kind, "executable");
  assert.equal(resolved.file, process.execPath);
  assert.equal(resolveCommand("redphone-command-that-does-not-exist"), undefined);
  assert.throws(() => requireCommand("redphone-command-that-does-not-exist"), { code: "ENOENT" });
});

const windowsTerminal = process.platform === "win32" ? resolveCommand("wt") : undefined;
test(
  "Windows Store execution aliases are accepted when present",
  { skip: windowsTerminal === undefined },
  () => {
    assert.equal(windowsTerminal.kind, "executable");
    assert.match(windowsTerminal.file, /wt\.exe$/i);
  },
);

test("argv-only spawning preserves shell metacharacters", async () => {
  const expected = ["a&b", "x y", "(z)", "it's", "snow-雪"];
  const child = spawnCommand(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...expected], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (stdout += chunk));
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout), expected);
});

test(
  "Windows PATHEXT resolution and .cmd spawning preserve metacharacters",
  { skip: process.platform !== "win32" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "redphone shim & (snow-雪) "));
    mkdirSync(root, { recursive: true });
    const script = join(root, "echo-args.mjs");
    const shim = join(root, "fake-cli.cmd");
    writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    chmodSync(shim, 0o755);
    const env = { ...process.env, PATH: root, PATHEXT: ".EXE;.CMD" };
    const resolved = requireCommand("fake-cli", { env });
    assert.equal(resolved.file.toLowerCase(), shim.toLowerCase());
    assert.equal(resolved.kind, "cmd-shim");

    const expected = ["a&b", "x y", "(z)", "it's", "snow-雪"];
    const child = spawnCommand(resolved, expected, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const [code] = await once(child, "exit");
    assert.equal(code, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), expected);
  },
);

test(
  "Windows hidden MCP wrapper preserves stdio framing",
  { skip: process.platform !== "win32" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "redphone hidden mcp "));
    const script = join(root, "stdio.mjs");
    writeFileSync(
      script,
      'process.stdin.setEncoding("utf8"); let body = ""; process.stdin.on("data", c => body += c); process.stdin.on("end", () => process.stdout.write(body));\n',
    );
    const invocation = hiddenStdioNodeCommand(script);
    assert.match(invocation.command, /powershell\.exe$/i);
    assert.deepEqual(invocation.args.slice(0, 6), [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-Command",
    ]);

    const child = spawnCommand(invocation.command, invocation.args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdin.end('{"jsonrpc":"2.0","id":1}\n');
    const [code] = await once(child, "exit");
    assert.equal(code, 0, stderr);
    assert.equal(stdout, '{"jsonrpc":"2.0","id":1}\n');
  },
);
