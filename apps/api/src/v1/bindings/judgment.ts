import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, int, list, only, str } from './shared.js';

export const binding76 = bindTool(TOOL_DEFINITIONS.evaluate_judgment, {
  /*
   * Admin, and a GET that costs money: it spends the workspace's own
   * instance judgment-provider allowance (ADR 0035). The tool refuses without the
   * scope as well, so the two surfaces cannot disagree about who may run it.
   */

  method: 'GET',
  path: '/match/judgment-eval',
  scope: 'admin',
  externalSideEffects: 'judgment provider evaluation',
  input: (c) =>
    only({
      source: str(c, 'source'),
      limit: int(c, 'limit'),
      humans: int(c, 'humans'),
      seed: str(c, 'seed'),
      noise: str(c, 'noise'),
      provider: str(c, 'provider'),
      refresh: bool(c, 'refresh'),
      maxCalls: int(c, 'maxCalls'),
    }),
});

export const binding77 = bindTool(TOOL_DEFINITIONS.list_judgments, {
  method: 'GET',
  path: '/judgments',
  input: (c) =>
    only({
      pair: list(c, 'pair'),
      identity_id: str(c, 'identity_id'),
      limit: int(c, 'limit'),
    }),
});
