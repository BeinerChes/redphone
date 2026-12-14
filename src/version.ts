import { createRequire } from "node:module";

/** Keep CLI, app-server and MCP handshakes in sync with the installed package. */
export const REDPHONE_VERSION: string = createRequire(import.meta.url)("../package.json").version;
