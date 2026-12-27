import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool, only, str } from './shared.js';

export const bindingDigest = bindTool(TOOL_DEFINITIONS.get_digest, {
  method: 'GET',
  path: '/digest',
  input: (c) => {
    const sections = c.req.queries('sections')?.join(',');
    return only({
      period: str(c, 'period'),
      sections: sections ? sections.split(',') : undefined,
      format: str(c, 'format'),
    });
  },
});
