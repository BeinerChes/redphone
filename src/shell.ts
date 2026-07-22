/** Per-shell quoting for commands redphone prints or hands to terminal hosts.
 * None of these are general-purpose escapers for adversarial input: pair names
 * are validated upstream (slice 1 allow-list) and the remaining values are
 * filesystem paths chosen by the user. */

export function posixQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function powerShellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Quote one token for pasting into an interactive cmd.exe prompt. cmd expands
 * %VAR% even inside double quotes and offers no in-quote escape for it, so a
 * value containing a %…% pair cannot be represented safely — throw rather than
 * emit a command that silently expands on the user's machine. */
export function cmdQuote(value: string): string {
  if (value.includes('"')) throw new Error(`cmd cannot quote an embedded double quote: ${value}`);
  if (/%[^%]*%/.test(value)) throw new Error(`cmd would expand %…% even inside quotes: ${value}`);
  return `"${value}"`;
}

export function appleScriptQuote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
