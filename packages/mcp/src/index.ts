/**
 * @ocmgr/mcp — the MCP surface: tool definitions (Zod in, Zod out),
 * `ocmgr://docs/*` resources, the `setup_ocmgr` prompt, the stdio
 * server behind `ocmgr mcp`, and the parity matrix CI checks.
 *
 * The tool definitions are transport-agnostic on purpose: `direct` mode binds
 * them to the engine in-process (here), and the hosted streamable-HTTP
 * transport in `apps/api` binds the same list behind OAuth without changing a
 * tool.
 */

export { GrantTargets, ResetTwoFactorInput } from './access-schemas.js';
export { ActInput, ActOutput } from './act/protocol.js';
export * from './admin-schemas.js';
export * from './agent-privacy.js';
export * from './context.js';
export * from './db-statements.js';
export {
  hostedHeaderError,
  hostedProtocolRequest,
  hostedProtocolResponse,
} from './events-protocol.js';
export * from './explore/allowlist.js';
export { ExploreEnvironment } from './explore/config.js';
export { EXPLORE_LIMITS, ExploreInput, ExploreOutput } from './explore/protocol.js';
export { guidanceText, withoutTerminalAsides } from './guidance.js';
export { providedInputKeys } from './input-aliases.js';
export * from './parity.js';
export * from './prompts.js';
export * from './public-error.js';
export * from './resources.js';
export * from './schemas.js';
export * from './schemas-tail.js';
export * from './server.js';
export * from './sink-schemas.js';
export * from './stdio.js';
export {
  ESSENTIAL_READS,
  hostedToolScope,
  listedForScopes,
  listedInMode,
  McpToolsEnvironment,
  parseToolListMode,
  toolList,
} from './tool-list.js';
export * from './tools.js';
