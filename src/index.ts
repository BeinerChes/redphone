export const REDPHONE_VERSION = "0.1.0";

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
  redphoneHome,
  choosePair,
  deletePair,
  listPairs,
  readPair,
  removeRole,
  savePair,
} from "./pairs.js";
export type { Pair, PairRole, PairRoleName } from "./pairs.js";
