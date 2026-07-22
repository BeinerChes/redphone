import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/** One side of a paired session. Folder paths are canonical (realpath'd by
 * the launcher) and stay attached to the role for the pair's lifetime. */
export interface PairRole {
  cwd: string;
  joinedAt: string;
  /** codex role only: app-server WebSocket endpoint. */
  url?: string;
  /** pid of the launcher process for this role, if any. */
  pid?: number;
  /** codex role only: pid of the spawned `codex app-server`, persisted so
   * any later launcher (or cleanup) can stop it — even one that only
   * reused it. */
  serverPid?: number;
  /** codex role only: thread that already received the bridge briefing, so
   * launcher and bridge don't both inject it. */
  briefedThreadId?: string;
}

/** The bridge's local HTTP ingress for the codex-side send tool. Written by
 * the bridge on startup; the token keeps other local users off the port. */
export interface PairBridge {
  url: string;
  token: string;
  pid: number;
}

export interface Pair {
  name: string;
  createdAt: string;
  codex?: PairRole;
  claude?: PairRole;
  bridge?: PairBridge;
}

export type PairRoleName = "codex" | "claude";

export const redphoneHome = (): string =>
  process.env["REDPHONE_HOME"] ?? join(homedir(), ".redphone");

const pairsDir = (): string => join(redphoneHome(), "pairs");
export const logsDir = (): string => join(redphoneHome(), "logs");

const pairPath = (name: string): string => join(pairsDir(), `${name}.json`);

export function listPairs(): Pair[] {
  let entries: string[];
  try {
    entries = readdirSync(pairsDir());
  } catch {
    return [];
  }
  const pairs: Pair[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      pairs.push(JSON.parse(readFileSync(join(pairsDir(), entry), "utf8")) as Pair);
    } catch {
      // unreadable pair file; skip
    }
  }
  return pairs;
}

export function readPair(name: string): Pair | undefined {
  try {
    return JSON.parse(readFileSync(pairPath(name), "utf8")) as Pair;
  } catch {
    return undefined;
  }
}

export function savePair(pair: Pair): void {
  mkdirSync(pairsDir(), { recursive: true });
  writeFileSync(pairPath(pair.name), `${JSON.stringify(pair, null, 2)}\n`);
}

export function deletePair(name: string): void {
  rmSync(pairPath(name), { force: true });
}

/** Read-modify-write so concurrent writers (launchers, the bridge) don't
 * clobber each other's fields. Creates the pair if it doesn't exist. */
export function updatePair(name: string, mutate: (pair: Pair) => void): Pair {
  const pair = readPair(name) ?? { name, createdAt: new Date().toISOString() };
  mutate(pair);
  savePair(pair);
  return pair;
}

/** Remove one role; delete the file once both roles are gone. */
export function removeRole(name: string, role: PairRoleName): void {
  const pair = readPair(name);
  if (!pair) return;
  delete pair[role];
  if (!pair.codex && !pair.claude) deletePair(name);
  else savePair(pair);
}

export function pidAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A pair is open for a role if that role is absent — or present but its
 * launcher process is dead (stale leftover from an unclean exit). */
function openForRole(pair: Pair, role: PairRoleName): boolean {
  const existing = pair[role];
  return existing === undefined || !pidAlive(existing.pid);
}

export type ChoosePairResult =
  | { kind: "chosen"; pair: Pair; created: boolean }
  | { kind: "ambiguous"; candidates: Pair[] };

/**
 * Pairing per the README: an explicit name always wins (created if missing);
 * otherwise join the single open pair, or create a fresh one named after the
 * folder when there is none. Several open pairs is ambiguous — the caller
 * asks the user to pass an explicit name.
 */
export function choosePair(role: PairRoleName, cwd: string, explicitName?: string): ChoosePairResult {
  if (explicitName !== undefined) {
    const existing = readPair(explicitName);
    if (existing) return { kind: "chosen", pair: existing, created: false };
    return {
      kind: "chosen",
      pair: { name: explicitName, createdAt: new Date().toISOString() },
      created: true,
    };
  }

  const open = listPairs().filter((pair) => openForRole(pair, role));
  if (open.length === 1 && open[0]) return { kind: "chosen", pair: open[0], created: false };
  if (open.length > 1) return { kind: "ambiguous", candidates: open };

  const taken = new Set(listPairs().map((pair) => pair.name));
  const base = basename(cwd).replace(/[^A-Za-z0-9._-]/g, "-") || "pair";
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
  return { kind: "chosen", pair: { name, createdAt: new Date().toISOString() }, created: true };
}

/** The codex endpoint the bridge should use when no pair name was given:
 * unambiguous only if exactly one pair has a codex side. */
export function onlyCodexUrl(): string | undefined {
  const withCodex = listPairs().filter((pair) => pair.codex?.url !== undefined);
  return withCodex.length === 1 ? withCodex[0]?.codex?.url : undefined;
}

/** The bridge ingress the codex send tool should use when no pair name was
 * given: unambiguous only if exactly one pair has a live bridge. */
export function onlyBridge(): PairBridge | undefined {
  const withBridge = listPairs().filter((pair) => pair.bridge !== undefined);
  return withBridge.length === 1 ? withBridge[0]?.bridge : undefined;
}
