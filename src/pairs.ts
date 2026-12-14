import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { lockSync } from "proper-lockfile";

/** One side of a paired session. Folder paths are canonical (realpath'd by
 * the launcher) and stay attached to the role for the pair's lifetime. */
export interface PairRole {
  cwd: string;
  joinedAt: string;
  /** Unique launcher identity used to reject stale cleanup. Optional only
   * while reading pair files written by redphone 0.1. */
  ownerId?: string;
  /** codex role only: app-server WebSocket endpoint. */
  url?: string;
  /** pid of the launcher process for this role, if any. */
  pid?: number;
  /** pid of the foreground Codex/Claude command (a shim parent on Windows). */
  foregroundPid?: number;
  /** codex role only: pid of the spawned `codex app-server`. */
  serverPid?: number;
  /** codex role only: thread that already received the bridge briefing. */
  briefedThreadId?: string;
}

/** The bridge's local HTTP ingress for the codex-side send tool. Written by
 * the bridge on startup; the token keeps other local users off the port. */
export interface PairBridge {
  url: string;
  token: string;
  pid: number;
  /** Session and Claude-launcher identities which own this bridge. */
  sessionId?: string;
  ownerId?: string;
}

export interface Pair {
  name: string;
  createdAt: string;
  /** A generation token shared by both sides of one managed pairing. Optional
   * only while reading pair files written by redphone 0.1. */
  sessionId?: string;
  codex?: PairRole;
  claude?: PairRole;
  bridge?: PairBridge;
}

export type PairRoleName = "codex" | "claude";

export interface PairOwner {
  sessionId: string;
  ownerId: string;
}

export class PairNameError extends Error {
  override readonly name = "PairNameError";
}

export class PairSessionError extends Error {
  override readonly name = "PairSessionError";
}

export class PairInUseError extends Error {
  override readonly name = "PairInUseError";
}

export const redphoneHome = (): string =>
  process.env["REDPHONE_HOME"] ?? join(homedir(), ".redphone");

const pairsDir = (): string => join(redphoneHome(), "pairs");
export const logsDir = (): string => join(redphoneHome(), "logs");

const PORTABLE_PAIR_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Validate the user-visible name before it becomes part of a filesystem path. */
export function validatePairName(name: string): string {
  if (!PORTABLE_PAIR_NAME.test(name) || WINDOWS_DEVICE_NAME.test(name)) {
    throw new PairNameError(
      `invalid pair name ${JSON.stringify(name)}; use 1-64 letters, digits, dot, underscore, or dash, ` +
        "starting with a letter or digit and avoiding Windows device names",
    );
  }
  return name;
}

export const newSessionId = (): string => randomUUID();
export const newOwnerId = (): string => randomUUID();

export function validateSessionId(sessionId: string): string {
  if (!SESSION_ID.test(sessionId)) throw new PairSessionError("invalid session identity");
  return sessionId;
}

const pairPath = (name: string): string => join(pairsDir(), `${validatePairName(name)}.json`);

function parsePair(text: string): Pair | undefined {
  try {
    const pair = JSON.parse(text) as Partial<Pair>;
    if (typeof pair.name !== "string" || typeof pair.createdAt !== "string") return undefined;
    validatePairName(pair.name);
    return pair as Pair;
  } catch {
    return undefined;
  }
}

function readPairPath(path: string): Pair | undefined {
  try {
    return parsePair(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

const lockWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

/** proper-lockfile provides the atomic mkdir lease/stale handling. Its sync API
 * intentionally has no retry option, so retry briefly here without a shell or
 * an additional lock protocol. Registry critical sections contain only local
 * reads/writes and should normally resolve on the first attempt. */
function withPairLock<T>(name: string, action: (path: string) => T): T {
  const path = pairPath(name);
  mkdirSync(dirname(path), { recursive: true });
  const deadline = Date.now() + 5_000;
  let release: (() => void) | undefined;
  for (;;) {
    try {
      release = lockSync(path, { realpath: false, stale: 10_000, update: 2_000 });
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ELOCKED" || Date.now() >= deadline) throw error;
      Atomics.wait(lockWaitBuffer, 0, 0, 10);
    }
  }
  try {
    return action(path);
  } finally {
    release();
  }
}

/** Write completely beside the destination, flush it, then atomically replace
 * the visible JSON while the per-pair lock is held. */
function writePairUnlocked(path: string, pair: Pair): void {
  validatePairName(pair.name);
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify(pair, null, 2)}\n`, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(tempPath, { force: true });
  }
}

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
    const pair = readPairPath(join(pairsDir(), entry));
    // The filename must agree with the validated embedded name. This also
    // ignores files created by old path-traversing explicit names.
    if (pair !== undefined && entry === `${pair.name}.json`) pairs.push(pair);
  }
  return pairs;
}

export function readPair(name: string): Pair | undefined {
  return readPairPath(pairPath(name));
}

/** Transactionally create a complete pair. Existing records must be changed
 * through a locked mutation so a stale snapshot cannot clobber fresh fields. */
export function savePair(pair: Pair): void {
  withPairLock(pair.name, (path) => {
    if (readPairPath(path) !== undefined) {
      throw new PairInUseError(`pair ${JSON.stringify(pair.name)} already exists; use a registry mutation`);
    }
    pair.sessionId ??= newSessionId();
    writePairUnlocked(path, pair);
  });
}

/** Delete only the expected session generation. */
export function deletePair(name: string, expectedSessionId: string): boolean {
  return withPairLock(name, (path) => {
    const pair = readPairPath(path);
    if (pair?.sessionId !== expectedSessionId) return false;
    rmSync(path, { force: true });
    return true;
  });
}

/** Locked read-modify-atomic-replace. Creates the pair if it does not exist. */
export function updatePair(name: string, mutate: (pair: Pair) => void): Pair {
  return withPairLock(name, (path) => {
    const pair =
      readPairPath(path) ??
      ({ name: validatePairName(name), createdAt: new Date().toISOString(), sessionId: newSessionId() } satisfies Pair);
    mutate(pair);
    if (pair.name !== name) throw new PairNameError("a pair mutation cannot change its name");
    writePairUnlocked(path, pair);
    return pair;
  });
}

function pairHasLiveOwner(pair: Pair): boolean {
  return (
    pidAlive(pair.codex?.pid) ||
    pidAlive(pair.codex?.serverPid) ||
    pidAlive(pair.claude?.pid) ||
    pidAlive(pair.bridge?.pid)
  );
}

/** Start and persist a fresh managed generation before either terminal opens. */
export function beginPairSession(name: string, sessionId = newSessionId()): Pair {
  validatePairName(name);
  validateSessionId(sessionId);
  return withPairLock(name, (path) => {
    const existing = readPairPath(path);
    if (existing !== undefined && pairHasLiveOwner(existing)) {
      throw new PairInUseError(`pair ${JSON.stringify(name)} still has a running process`);
    }
    const pair: Pair = { name, createdAt: new Date().toISOString(), sessionId };
    writePairUnlocked(path, pair);
    return pair;
  });
}

/** Register one launcher, requiring the generation selected by `start` (or
 * creating/persisting a generation for a manual role launch). */
export function claimRole(
  name: string,
  sessionId: string | undefined,
  role: PairRoleName,
  value: PairRole & { ownerId: string },
): Pair {
  if (sessionId !== undefined) validateSessionId(sessionId);
  validateSessionId(value.ownerId);
  return withPairLock(name, (path) => {
    const pair =
      readPairPath(path) ??
      ({ name: validatePairName(name), createdAt: new Date().toISOString(), sessionId: sessionId ?? newSessionId() } satisfies Pair);
    pair.sessionId ??= sessionId ?? newSessionId();
    if (sessionId !== undefined && pair.sessionId !== sessionId) {
      throw new PairSessionError(`pair ${JSON.stringify(name)} belongs to a newer session`);
    }
    const existing = pair[role];
    if (existing?.ownerId !== value.ownerId && pidAlive(existing?.pid)) {
      throw new PairInUseError(`${role} is already running for pair ${JSON.stringify(name)}`);
    }
    pair[role] = value;
    writePairUnlocked(path, pair);
    return pair;
  });
}

/** Mutate a role only while both its session and launcher identities match. */
export function updateOwnedRole(
  name: string,
  role: PairRoleName,
  owner: PairOwner,
  mutate: (role: PairRole) => void,
): Pair | undefined {
  validateSessionId(owner.sessionId);
  validateSessionId(owner.ownerId);
  return withPairLock(name, (path) => {
    const pair = readPairPath(path);
    const current = pair?.[role];
    if (pair?.sessionId !== owner.sessionId || current?.ownerId !== owner.ownerId) return undefined;
    mutate(current);
    writePairUnlocked(path, pair);
    return pair;
  });
}

/** Remove a role only for its owning launcher and return the removed record so
 * cleanup can act only on PIDs it demonstrably owned. */
export function removeRole(name: string, role: PairRoleName, owner: PairOwner): PairRole | undefined {
  validateSessionId(owner.sessionId);
  validateSessionId(owner.ownerId);
  return withPairLock(name, (path) => {
    const pair = readPairPath(path);
    const current = pair?.[role];
    if (pair?.sessionId !== owner.sessionId || current?.ownerId !== owner.ownerId) return undefined;
    delete pair[role];
    if (
      role === "claude" &&
      pair.bridge?.sessionId === owner.sessionId &&
      pair.bridge.ownerId === owner.ownerId
    ) {
      delete pair.bridge;
    }
    if (!pair.codex && !pair.claude) rmSync(path, { force: true });
    else writePairUnlocked(path, pair);
    return current;
  });
}

/** Claude can reuse a launcher's MCP config in a background process without
 * enabling the channel there. Only the first live bridge may own the route.
 * Check and publish under the same lock, including on concurrent starts. */
export function registerBridge(
  name: string,
  owner: PairOwner,
  bridge: Omit<PairBridge, "sessionId" | "ownerId">,
): Pair | undefined {
  validateSessionId(owner.sessionId);
  validateSessionId(owner.ownerId);
  return withPairLock(name, (path) => {
    const pair = readPairPath(path);
    if (pair?.sessionId !== owner.sessionId || pair.claude?.ownerId !== owner.ownerId) return undefined;
    const active = pair.bridge;
    if (
      active?.sessionId === owner.sessionId &&
      active.ownerId === owner.ownerId &&
      active.pid !== bridge.pid &&
      pidAlive(active.pid)
    ) {
      throw new PairInUseError(
        `pair ${JSON.stringify(name)} already has a live Claude bridge (pid ${active.pid}). ` +
          "Use the original interactive Claude session for Redphone.",
      );
    }
    pair.bridge = { ...bridge, ...owner };
    writePairUnlocked(path, pair);
    return pair;
  });
}

export function removeBridge(name: string, owner: PairOwner, pid?: number): boolean {
  validateSessionId(owner.sessionId);
  validateSessionId(owner.ownerId);
  return withPairLock(name, (path) => {
    const pair = readPairPath(path);
    const bridge = pair?.bridge;
    if (
      pair?.sessionId !== owner.sessionId ||
      bridge?.sessionId !== owner.sessionId ||
      bridge.ownerId !== owner.ownerId ||
      (pid !== undefined && bridge.pid !== pid)
    ) {
      return false;
    }
    delete pair.bridge;
    writePairUnlocked(path, pair);
    return true;
  });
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

/** A pair is open for a role if that role is absent or its launcher is dead. */
function openForRole(pair: Pair, role: PairRoleName): boolean {
  const existing = pair[role];
  return existing === undefined || !pidAlive(existing.pid);
}

export type ChoosePairResult =
  | { kind: "chosen"; pair: Pair; created: boolean }
  | { kind: "ambiguous"; candidates: Pair[] };

function generatedPairBase(cwd: string): string {
  let base = basename(cwd).replace(/[^A-Za-z0-9._-]/g, "-");
  base = base.replace(/^[^A-Za-z0-9]+/, "").slice(0, 64) || "pair";
  if (WINDOWS_DEVICE_NAME.test(base)) base = `pair-${base}`.slice(0, 64);
  return validatePairName(base);
}

/** Pairing per the README: an explicit name always wins (created if missing);
 * otherwise join the single open pair, or choose a fresh portable name. */
export function choosePair(role: PairRoleName, cwd: string, explicitName?: string): ChoosePairResult {
  if (explicitName !== undefined) {
    validatePairName(explicitName);
    const existing = readPair(explicitName);
    if (existing) return { kind: "chosen", pair: existing, created: false };
    return {
      kind: "chosen",
      pair: {
        name: explicitName,
        createdAt: new Date().toISOString(),
        sessionId: newSessionId(),
      },
      created: true,
    };
  }

  const pairs = listPairs();
  const open = pairs.filter((pair) => openForRole(pair, role));
  if (open.length === 1 && open[0]) return { kind: "chosen", pair: open[0], created: false };
  if (open.length > 1) return { kind: "ambiguous", candidates: open };

  const taken = new Set(pairs.map((pair) => pair.name));
  const base = generatedPairBase(cwd);
  let name = base;
  for (let n = 2; taken.has(name); n++) {
    const suffix = `-${n}`;
    name = `${base.slice(0, 64 - suffix.length)}${suffix}`;
  }
  return {
    kind: "chosen",
    pair: { name, createdAt: new Date().toISOString(), sessionId: newSessionId() },
    created: true,
  };
}

/** The codex endpoint the bridge should use when no pair name was given. */
export function onlyCodexUrl(): string | undefined {
  const withCodex = listPairs().filter((pair) => pair.codex?.url !== undefined);
  return withCodex.length === 1 ? withCodex[0]?.codex?.url : undefined;
}

/** The bridge ingress the codex send tool should use when no pair name was given. */
export function onlyBridge(): PairBridge | undefined {
  const withBridge = listPairs().filter((pair) => pair.bridge !== undefined && pidAlive(pair.bridge.pid));
  return withBridge.length === 1 ? withBridge[0]?.bridge : undefined;
}
