import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  deletePair,
  listPairs,
  pidAlive,
  readPair,
  redphoneHome,
  removeBridge,
  removeRole,
} from "./pairs.js";
import type { Pair, PairOwner, PairRole, PairRoleName } from "./pairs.js";
import { terminateProcessTree } from "./process.js";

export interface LifecycleReport {
  pairs: number;
  roles: number;
  bridges: number;
  processes: number;
  warnings: string[];
}

type Terminator = (pid: number) => void;

const emptyReport = (): LifecycleReport => ({
  pairs: 0,
  roles: 0,
  bridges: 0,
  processes: 0,
  warnings: [],
});

function ownerFor(pair: Pair, role: PairRoleName): PairOwner | undefined {
  const ownerId = pair[role]?.ownerId;
  return pair.sessionId !== undefined && ownerId !== undefined
    ? { sessionId: pair.sessionId, ownerId }
    : undefined;
}

function terminateOwned(
  pids: Array<number | undefined>,
  terminate: Terminator,
  report: LifecycleReport,
): void {
  const unique = new Set(pids.filter((pid): pid is number => pid !== undefined && pid !== process.pid));
  for (const pid of unique) {
    try {
      terminate(pid);
      report.processes++;
    } catch (error) {
      report.warnings.push(`could not terminate pid ${pid}: ${String(error)}`);
    }
  }
}

function releaseRole(
  pair: Pair,
  roleName: PairRoleName,
  terminate: Terminator,
  report: LifecycleReport,
  stopLiveProcesses: boolean,
): PairRole | undefined {
  const owner = ownerFor(pair, roleName);
  if (owner === undefined) {
    if (pair[roleName] !== undefined) report.warnings.push(`${pair.name}/${roleName} has no owner identity; left untouched`);
    return undefined;
  }
  const removed = removeRole(pair.name, roleName, owner);
  if (removed === undefined) return undefined;
  report.roles++;
  if (roleName === "claude") {
    rmSync(join(redphoneHome(), `mcp-${owner.sessionId}-${owner.ownerId}.json`), { force: true });
  }
  const pids = stopLiveProcesses
    ? [removed.foregroundPid, removed.serverPid, removed.pid]
    : [removed.foregroundPid, removed.serverPid];
  terminateOwned(pids.filter((pid) => pidAlive(pid)), terminate, report);
  return removed;
}

/** Explicitly stop exactly the session generation and launcher owners observed
 * at the beginning of the command. Replacement owners make removals no-op. */
export function stopPair(name: string, terminate: Terminator = terminateProcessTree): LifecycleReport {
  const report = emptyReport();
  const pair = readPair(name);
  if (pair === undefined) {
    report.warnings.push(`pair ${JSON.stringify(name)} does not exist`);
    return report;
  }

  const bridge = pair.bridge;
  if (pair.sessionId !== undefined && bridge?.sessionId === pair.sessionId && bridge.ownerId !== undefined) {
    if (removeBridge(pair.name, { sessionId: pair.sessionId, ownerId: bridge.ownerId }, bridge.pid)) {
      report.bridges++;
      terminateOwned([bridge.pid].filter((pid) => pidAlive(pid)), terminate, report);
    }
  } else if (bridge !== undefined) {
    report.warnings.push(`${pair.name}/bridge has no matching owner identity; left untouched`);
  }

  for (const role of ["codex", "claude"] as const) releaseRole(pair, role, terminate, report, true);

  const remaining = readPair(name);
  if (remaining === undefined) report.pairs++;
  else if (!remaining.codex && !remaining.claude && remaining.sessionId !== undefined) {
    if (deletePair(name, remaining.sessionId)) report.pairs++;
  }
  return report;
}

/** Remove dead owned launchers and their owned children. Live roles are never
 * touched; every mutation rechecks session and owner identity under lock. */
export function pruneStalePairs(terminate: Terminator = terminateProcessTree): LifecycleReport {
  const report = emptyReport();
  for (const snapshot of listPairs()) {
    const bridge = snapshot.bridge;
    if (
      bridge !== undefined &&
      !pidAlive(bridge.pid) &&
      snapshot.sessionId !== undefined &&
      bridge.sessionId === snapshot.sessionId &&
      bridge.ownerId !== undefined &&
      removeBridge(snapshot.name, { sessionId: snapshot.sessionId, ownerId: bridge.ownerId }, bridge.pid)
    ) {
      report.bridges++;
    }

    for (const roleName of ["codex", "claude"] as const) {
      const role = snapshot[roleName];
      if (role !== undefined && !pidAlive(role.pid)) {
        if (
          roleName === "claude" &&
          snapshot.sessionId !== undefined &&
          role.ownerId !== undefined &&
          snapshot.bridge?.sessionId === snapshot.sessionId &&
          snapshot.bridge.ownerId === role.ownerId &&
          removeBridge(snapshot.name, { sessionId: snapshot.sessionId, ownerId: role.ownerId }, snapshot.bridge.pid)
        ) {
          report.bridges++;
          terminateOwned([snapshot.bridge.pid].filter((pid) => pidAlive(pid)), terminate, report);
        }
        releaseRole(snapshot, roleName, terminate, report, false);
      }
    }

    const remaining = readPair(snapshot.name);
    if (remaining !== undefined && !remaining.codex && !remaining.claude && remaining.sessionId !== undefined) {
      if (deletePair(snapshot.name, remaining.sessionId)) report.pairs++;
    } else if (remaining === undefined) {
      report.pairs++;
    }
  }
  return report;
}
