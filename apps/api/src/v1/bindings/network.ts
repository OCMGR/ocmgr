import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import type { Context } from 'hono';
import type { ApiEnv } from '../../principal.js';
import { bindTool, bool, int, list, only, str } from './shared.js';

const networkInput = (c: Context<ApiEnv>) =>
  only({
    since: str(c, 'since'),
    until: str(c, 'until'),
    connectionIds: list(c, 'connectionIds'),
    kinds: list(c, 'kinds'),
    includeTeam: bool(c, 'includeTeam'),
    rankBy: str(c, 'rankBy'),
    limit: int(c, 'limit'),
  });
export const networkBindings = [
  bindTool(TOOL_DEFINITIONS.get_community_network, {
    method: 'GET',
    path: '/network',
    input: networkInput,
  }),
  bindTool(TOOL_DEFINITIONS.list_network_evidence, {
    method: 'GET',
    path: '/network/evidence',
    input: (c) => ({
      ...networkInput(c),
      ...only({ memberId: str(c, 'memberId'), peerId: str(c, 'peerId'), cursor: str(c, 'cursor') }),
    }),
  }),
];
