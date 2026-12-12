import {
  EvaluateToneInput,
  EvaluateToneOutput,
  RequestRefusedError,
  ToneSummaryInput,
  ToneSummaryOutput,
  toneSummary,
} from '@ocmgr/engine';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, requireJudgmentAdmin, WRITE } from './shared.js';

export const get_tone_summary = defineTool({
  name: 'get_tone_summary',
  privacy: TOOL_PRIVACY.get_tone_summary,
  title: 'Thread tone summary',
  description:
    'Latest judged tone per conversation in one segment or organisation over a window (30 days by default). Staff and erased events are excluded. No person has a tone; no message words are stored or returned. At most 100 negative threads, newest first.',
  input: ToneSummaryInput,
  output: ToneSummaryOutput,
  annotations: READ('Thread tone summary'),
  write: false,
  cli: 'ocmgr tone summary',
  route: 'GET /v1/activity/tone-summary',
  handler: (ctx, input) => ctx.run((tx) => toneSummary(tx, input)),
});

export const evaluate_tone = defineTool({
  name: 'evaluate_tone',
  privacy: TOOL_PRIVACY.evaluate_tone,
  title: 'Evaluate thread tone',
  description:
    'Admin: measure tone against event_id,label samples. Re-read only labelled events through the selected Slack, Slack export, Discourse or GitHub connection. Sends transient words to the instance provider and spends the separate tone allowance; stores only an evaluation timestamp. Dry-run reads metadata only, contacts nobody and writes nothing. No member tone or saved evaluation answers.',
  input: EvaluateToneInput,
  output: EvaluateToneOutput,
  annotations: { ...WRITE('Evaluate thread tone', false), openWorldHint: true },
  write: false,
  adminOnly: true,
  cli: 'ocmgr tone eval',
  route: 'GET /v1/activity/tone-eval',
  handler: async (ctx, input) => {
    requireJudgmentAdmin(ctx, 'evaluate_tone');
    if (!ctx.toneEval)
      throw new RequestRefusedError(
        'CONFIG',
        'Tone evaluation runtime unavailable in this process.',
      );
    return ctx.toneEval(input);
  },
});
