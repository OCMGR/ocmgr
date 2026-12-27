/** Shared analytics configuration; safe for the browser and every API surface. */
import { z } from 'zod';

export const WorkflowEvents = z
  .boolean()
  .default(false)
  .describe(
    'Workflow runs and outreach. A backfill sends outreach and the runs still kept. Runs are kept for 14 days.',
  );

export const AnalyticsSinkConfig = z.strictObject({
  user_key: z
    .union([
      z.enum(['verified_email', 'member_id']),
      z.string().regex(/^custom_field:[A-Za-z0-9_][A-Za-z0-9_.-]*$/),
    ])
    .default('verified_email'),
  missing_key: z.enum(['skip', 'member_id']).default('skip'),
  lowercase_email: z.boolean().default(true),
  include_titles: z.boolean().default(false),
  groups: z.boolean().default(false),
  group_type: z.string().min(1).max(128).default('ocmgr_organisation'),
  event_format: z
    .enum(['descriptive', 'classic'])
    .optional()
    .describe(
      'New sinks use descriptive event names and chart properties. Classic keeps the original names. Omit on update to retain the current format. Changing format splits reporting history.',
    ),
  segment_events: z.boolean().default(false),
  workflow_events: WorkflowEvents,
  outcome_tests: z
    .boolean()
    .default(false)
    .describe(
      'Send who joined which group of an Outcomes test, and their result. Run a backfill to include people who already joined. A filter that a test affects, such as its target segment, makes the results wrong.',
    ),
});
export type AnalyticsSinkConfig = z.infer<typeof AnalyticsSinkConfig>;
