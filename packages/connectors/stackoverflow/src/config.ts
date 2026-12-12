import { vendorBaseUrl } from '@ocmgr/core';
import { z } from 'zod';

export { vendorBaseUrl } from '@ocmgr/core';

export const StackoverflowConfig = z.strictObject({
  enabled: z.boolean().optional(),
  comments: z.boolean().default(true),
  baseUrl: vendorBaseUrl(['stackexchange.com'], 'https://api.stackexchange.com/2.3'),
  tags: z.array(z.string().min(1)).min(1).max(100),
  pageSize: z.number().int().min(1).max(100).default(100),
  fromdate: z.number().int().nonnegative().default(0),
});
export type StackoverflowConfig = z.infer<typeof StackoverflowConfig>;
const PostCursor = z.strictObject({
  collectComments: z.boolean().optional(),
  commentSweep: z.boolean().optional(),
  commentsSince: z.number().int().nonnegative().optional(),
  scope: z.string().optional(),
  cycleStartedAt: z.number().int().nonnegative().optional(),
  activitySince: z.number().int().nonnegative().optional(),
  stream: z.enum(['questions', 'answers']).default('questions'),
  tag: z.number().int().nonnegative().default(0),
  page: z.number().int().positive().default(1),
  fromdate: z.number().int().nonnegative().default(0),
  answerPage: z.number().int().positive().default(1),
  questions: z
    .array(z.strictObject({ id: z.number().int(), title: z.string() }))
    .max(100)
    .default([]),
  moreQuestions: z.boolean().default(false),
  /**
   * The sort value (creation or last-activity second) of the last question
   * on the most recent questions page, and the activity walk's upper bound
   * once it has been re-based on it. Stack Exchange refuses `page` above 25
   * without a key, so a deep keyless walk continues from a date, not a page.
   */
  boundary: z.number().int().nonnegative().optional(),
  activityBefore: z.number().int().nonnegative().optional(),
  /**
   * The answers walk's own lower bound (a creation second), once a keyless
   * walk of one questions page's answers has been re-based past page 25.
   * Cleared whenever the walk moves on to another questions page.
   */
  answersFrom: z.number().int().nonnegative().optional(),
});
export const StackoverflowCursor = PostCursor.extend({
  comments: z
    .strictObject({
      postIds: z.array(z.number().int().positive()).min(1).max(100),
      questionIds: z.record(z.string(), z.number().int().positive()).optional(),
      page: z.number().int().positive(),
      fromdate: z.number().int().nonnegative(),
      resume: PostCursor.nullable(),
    })
    .optional(),
});
export type StackoverflowCursor = z.infer<typeof StackoverflowCursor>;
export const StackoverflowPollState = z.object({
  // commentsSweptAt proves a sweep ran, but not that it covered comments.
  commentsSweptAt: z.number().int().nonnegative().optional(),
  commentsCoveredThrough: z.number().int().nonnegative().optional(),
  // A historical walk must yield to an activity walk, even when it takes days.
  activityCatchupPending: z.boolean().optional(),
  scope: z.string(),
  activitySince: z.number().int().nonnegative(),
});
