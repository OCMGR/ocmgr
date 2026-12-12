import { SourceHealth } from '@ocmgr/core';
import { z } from 'zod';

export const DigestInput = z.strictObject({
  period: z.enum(['week', '28d', 'quarter']).default('week'),
  sections: z
    .array(z.enum(['needs_you', 'kpis']))
    .min(1)
    .optional(),
  format: z
    .enum(['json', 'text'])
    .default('json')
    .describe(
      'text adds a copyable text field to the JSON response; REST always returns application/json, including with Accept: text/plain.',
    ),
});
const count = z.int().nonnegative();
const instant = z.iso.datetime();
const range = z.object({ start: instant, end: instant });
const kinds = ['review', 'unanswered', 'newcomers', 'routing', 'sources'] as const;
export const DigestItem = z.union([
  z.object({
    kind: z.literal('review'),
    open: z.boolean(),
    count,
    high_confidence: count,
    oldest_open_at: instant.nullable(),
  }),
  z.object({
    kind: z.literal('unanswered'),
    open: z.boolean(),
    count: count.describe('Qualifying questions counted newest first, stopping at the cap.'),
    capped: z
      .boolean()
      .describe('True when the count reaches the cap; display count minus one with +.'),
    window_days: count.describe(
      'Rolling lookback in days from as_of, independent of the digest period.',
    ),
    reply_sla_hours: count,
    by_source: z
      .record(z.string(), count)
      .describe('Source counts within the newest capped set; sums to count.'),
    oldest: z
      .object({ activity_id: z.uuid(), title: z.string().nullable(), at: instant })
      .nullable()
      .describe('Oldest qualifying question in the full lookback window, even when capped.'),
  }),
  z.object({
    kind: z.literal('newcomers'),
    open: z.boolean(),
    count,
    at_known_organisations: count,
    top_organisation: z.object({ key: z.string(), name: z.string(), count }).nullable(),
  }),
  z.object({
    kind: z.literal('routing'),
    open: z.boolean(),
    connection_id: z.uuid().nullable(),
    can_post: z.boolean().nullable(),
    can_dm: z.boolean().nullable(),
    enabled_rules: count,
    delivered: count,
    skipped: count,
  }),
  z.object({
    kind: z.literal('sources'),
    open: z.boolean(),
    total: count,
    needing_attention: count,
    oldest_success_at: instant.nullable(),
    problems: z.array(
      z.object({
        connection_id: z.uuid(),
        name: z.string(),
        kind: z.string(),
        health: SourceHealth,
        since: instant.nullable(),
      }),
    ),
  }),
  z.object({
    kind: z.enum(kinds),
    open: z.literal(false),
    error: z.object({ code: z.string(), message: z.string() }),
  }),
]);
const comparison = z.object({
  value: count,
  previous: count,
  quiet_source: z
    .object({ connection_id: z.uuid(), name: z.string(), last_event_at: instant.nullable() })
    .optional()
    .describe(
      'The source problem Home flags alongside a zero or at least 50% drop. A possible explanation, not proof of causation.',
    ),
});
export const DigestOutput = z.object({
  as_of: instant,
  period: range.extend({ kind: DigestInput.shape.period }),
  previous: range,
  team_excluded: count,
  kpis: z
    .object({
      active_members: comparison,
      new_members: comparison,
      returning_members: comparison,
      contributions: comparison,
      median_first_reply: z.object({
        seconds: count.nullable(),
        previous_seconds: count.nullable(),
        known_threads: count,
        answered_threads: count,
      }),
      last_event_at: instant.nullable(),
    })
    .optional(),
  needs_you: z.object({ open: count, items: z.array(DigestItem) }).optional(),
  text: z.string().optional(),
});
export type Digest = z.infer<typeof DigestOutput>;
export type NeedsYouItem = z.infer<typeof DigestItem>;
