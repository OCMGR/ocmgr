import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool, int, object, only, str } from './shared.js';

export const bindingSubmitFeedback = bindTool(TOOL_DEFINITIONS.submit_feedback, {
  method: 'POST',
  path: '/feedback',
  status: 201,
  input: (_c, body) => object(body, 'the feedback'),
});

export const bindingListFeedback = bindTool(TOOL_DEFINITIONS.list_feedback, {
  method: 'GET',
  path: '/feedback',
  input: (c) => only({ limit: int(c, 'limit'), cursor: str(c, 'cursor') }),
});
