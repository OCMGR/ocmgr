import { EvaluateJudgmentInput } from '@ocmgr/engine';
import { JudgmentEvalReport } from '@ocmgr/judgment';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Judgments (ADR 0035)
// ---------------------------------------------------------------------------

/**
 * Reuse the engine's calibration report schema: its arithmetic lives in
 * `packages/judgment`, where it can be unit-tested without a database. A second
 * schema here could disagree with the report the engine returns.
 */
export const EvaluateJudgmentOutput = JudgmentEvalReport;

export const EvaluateJudgmentToolInput = EvaluateJudgmentInput;

export const ListJudgmentsInput = z.strictObject({
  pair: z
    .array(z.uuid())
    .length(2)
    .optional()
    .describe('Both identity ids of one pair, in either order.'),
  identity_id: z.uuid().optional().describe('Every judgment touching this identity.'),
  limit: z.number().int().min(1).max(200).default(25).describe('Rows, newest first.'),
});

export const ListJudgmentsOutput = z.object({
  judgments: z
    .array(
      z.object({
        id: z.string(),
        aIdentityId: z.string().describe('The lower of the two identity ids.'),
        bIdentityId: z.string(),
        provider: z.string().describe('`jev`, or `fake` for a row a test double wrote.'),
        model: z.string().describe('The versioned model that answered.'),
        requestedModel: z
          .string()
          .nullable()
          .describe(
            'The model the request named, a pin or an alias such as `jev-latest`; null on rows older than the column. Under a pin, a stored answer is reused when this matches the pin.',
          ),
        question: z.string().describe('Which question was asked, e.g. `same_person`.'),
        probability: z
          .number()
          .describe('The provider’s probability that the two accounts are one person.'),
        confidence: z
          .number()
          .nullable()
          .describe('Null for a yes/no question: the provider derives none for one.'),
        createdAt: z.string(),
        redacted: z
          .boolean()
          .describe('The pair’s evidence hash was cleared when a member was erased.'),
      }),
    )
    .describe(
      'Shadow answers, newest first. Nothing in this release acts on one: they are stored so the calibration table can be re-run and so a review card can show what a provider thought.',
    ),
});
