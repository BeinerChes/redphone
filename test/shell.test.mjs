import assert from "node:assert/strict";
import { test } from "node:test";
import { appleScriptQuote, cmdQuote, posixQuote, powerShellQuote } from "../dist/shell.js";

test("posixQuote wraps and escapes single quotes", () => {
  assert.equal(posixQuote("plain"), "'plain'");
  assert.equal(posixQuote("it's"), `'it'\\''s'`);
  assert.equal(posixQuote("a b"), "'a b'");
});

test("powerShellQuote doubles embedded single quotes", () => {
  assert.equal(powerShellQuote("plain"), "'plain'");
  assert.equal(powerShellQuote("it's"), "'it''s'");
  assert.equal(powerShellQuote("C:\\Program Files\\nodejs"), "'C:\\Program Files\\nodejs'");
});

test("cmdQuote wraps in double quotes", () => {
  assert.equal(cmdQuote("C:\\Program Files\\nodejs\\node.exe"), '"C:\\Program Files\\nodejs\\node.exe"');
  assert.equal(cmdQuote("a lone % is fine"), '"a lone % is fine"');
});

test("cmdQuote refuses values it cannot represent", () => {
  assert.throws(() => cmdQuote('has "quote'));
  assert.throws(() => cmdQuote("C:\\%APPDATA%\\x"));
});

test("appleScriptQuote escapes backslashes then quotes", () => {
  assert.equal(appleScriptQuote('say "hi"'), '"say \\"hi\\""');
  assert.equal(appleScriptQuote("back\\slash"), '"back\\\\slash"');
});
