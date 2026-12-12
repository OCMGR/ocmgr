import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool, only, str } from './shared.js';

export const bindingDigest = bindTool(TOOL_DEFINITIONS.get_digest, {
  method: 'GET',
  path: '/digest',
  input: (c) =>
    only({
      period: str(c, 'period'),
      sections: str(c, 'sections')?.split(','),
      format: str(c, 'format'),
    }),
});
