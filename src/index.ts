export { REDPHONE_VERSION } from "./version.js";

export {
  REDPHONE_PROTOCOL_VERSION,
  CLAUDE_PEER,
  CODEX_PEER,
  createMessage,
} from "./message.js";
export type { AgentMessage, DraftMessage } from "./message.js";
export type { AdapterContext, PeerAdapter, SubmitResult } from "./adapter.js";
export { Router } from "./router.js";
export type { RouterOptions } from "./router.js";
export { ClaudeChannelAdapter } from "./adapters/claude-channel.js";
export type { ClaudeChannelOptions } from "./adapters/claude-channel.js";
export { CodexAdapter } from "./adapters/codex.js";
export type { CodexAdapterOptions } from "./adapters/codex.js";
export {
  PairInUseError,
  PairNameError,
  PairSessionError,
  beginPairSession,
  claimRole,
  redphoneHome,
  choosePair,
  deletePair,
  listPairs,
  newOwnerId,
  newSessionId,
  readPair,
  registerBridge,
  removeBridge,
  removeRole,
  savePair,
  updateOwnedRole,
  updatePair,
  validatePairName,
  validateSessionId,
} from "./pairs.js";
export type { Pair, PairBridge, PairOwner, PairRole, PairRoleName } from "./pairs.js";
export {
  preflightCommands,
  requireCommand,
  resolveCommand,
  runForeground,
  spawnCommand,
  terminateProcessTree,
} from "./process.js";
export type {
  CommandPreflight,
  ResolveCommandOptions,
  ResolvedCommand,
  SafeSpawnOptions,
} from "./process.js";
export { pruneStalePairs, stopPair } from "./lifecycle.js";
export type { LifecycleReport } from "./lifecycle.js";
