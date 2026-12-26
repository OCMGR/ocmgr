import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { badRequest } from '../../errors.js';
import { bindTool, bool, int, only, str } from './shared.js';

export const bindingToneSummary = bindTool(TOOL_DEFINITIONS.get_tone_summary, {
  method: 'GET',
  path: '/activity/tone-summary',
  input: (c) =>
    only({
      segment: str(c, 'segment'),
      organisation: str(c, 'organisation'),
      days: int(c, 'days'),
    }),
});
export const bindingToneEval = bindTool(TOOL_DEFINITIONS.evaluate_tone, {
  method: 'GET',
  path: '/activity/tone-eval',
  scope: 'admin',
  externalSideEffects: 'tone provider evaluation',
  input: (c) => {
    let labels: unknown;
    try {
      const values = c.req.queries('labels') ?? [];
      labels =
        values.length === 0
          ? undefined
          : values.flatMap((value) => {
              const parsed: unknown = JSON.parse(value);
              return Array.isArray(parsed) ? parsed : [parsed];
            });
    } catch {
      throw badRequest('labels must be a JSON array of event_id,label objects');
    }
    return only({
      connection: str(c, 'connection'),
      labels,
      dryRun: bool(c, 'dryRun'),
      provider: str(c, 'provider'),
      maxCalls: int(c, 'maxCalls'),
    });
  },
});
