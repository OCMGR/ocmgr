import { listJudgments, RequestRefusedError } from '@ocmgr/engine';
import {
  EvaluateJudgmentOutput,
  EvaluateJudgmentToolInput,
  ListJudgmentsInput,
  ListJudgmentsOutput,
} from '../schemas-tail.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';

import { defineTool, NO_JUDGMENT_RUNTIME, READ, requireJudgmentAdmin, WRITE } from './shared.js';

export const evaluate_judgment = // Judgments (ADR 0035)
  // -------------------------------------------------------------------------

  defineTool({
    name: 'evaluate_judgment',
    privacy: TOOL_PRIVACY.evaluate_judgment,
    title: 'Is the judgment provider calibrated here?',
    description:
      'Measure the instance judgment provider against labelled pairs and report a calibration table: for each probability bucket, how many pairs landed in it and what share of them really were one person, plus AUC, Brier, and what the auto-link gate would have done at each threshold with the provider’s yes required beside it — and what the provider would have done alone, which is never shipped and is reported so the argument against it is on the page. `source: decisions` uses this workspace’s own review decisions, the only labelled set that is about this community; `source: fixture` uses the synthetic community’s ground truth, so the number exists before anybody’s real accounts are sent anywhere. **It writes nothing**: no link, no review item, no observation, and not even a judgment row — it reads the shadow rows whose evidence has not moved and asks the provider only for the rest. Admin, because it spends the instance provider allowance and because the answer is the go/no-go for ever acting on one. It writes nothing *here* and still costs money *there*: every call spends a unit of the workspace’s monthly cap, including one the provider answers with an error; a call it never answers, or answers with a 5xx, gives the unit back.',
    input: EvaluateJudgmentToolInput,
    output: EvaluateJudgmentOutput,
    // The graph is unchanged, but spending provider credits is a side effect.
    // Repeating an evaluation may spend again, so clients must not treat it as
    // an idempotent read when deciding whether to ask permission or retry.
    annotations: {
      ...WRITE('Is the judgment provider calibrated here?', false),
      openWorldHint: true,
    },
    write: false,
    adminOnly: true,
    cli: 'ocmgr judgment eval',
    route: 'GET /v1/match/judgment-eval',
    handler: async (ctx, input) => {
      requireJudgmentAdmin(ctx, 'evaluate_judgment');
      if (ctx.judgmentEval === undefined)
        throw new RequestRefusedError('CONFIG', NO_JUDGMENT_RUNTIME);
      return ctx.judgmentEval(input);
    },
  });

export const list_judgments = defineTool({
  name: 'list_judgments',
  privacy: TOOL_PRIVACY.list_judgments,
  title: 'What did the judgment provider say?',
  description:
    'The shadow answers a judgment provider gave about a pair the matcher was looking at: the probability, the model that answered and the model the request named, the day, and whether the pair’s evidence hash has since been cleared by an erasure. Filter by `pair` for one pair’s history or by `identity_id` for every judgment touching one account. Nothing in this release acts on any of it — the rows exist so the calibration table can be re-run without paying for the same question twice, and so a review card can show what a provider thought beside the evidence a person is reading.',
  input: ListJudgmentsInput,
  output: ListJudgmentsOutput,
  annotations: READ('What did the judgment provider say?'),
  write: false,
  cli: 'ocmgr judgment list',
  route: 'GET /v1/judgments',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      listJudgments(tx, {
        ...(input.pair === undefined
          ? {}
          : { pair: [input.pair[0] as string, input.pair[1] as string] as const }),
        ...(input.identity_id === undefined ? {} : { identityId: input.identity_id }),
        limit: input.limit,
      }),
    ),
});
