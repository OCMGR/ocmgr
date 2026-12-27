import { ActivityWhere } from '@ocmgr/core';
import { z } from 'zod';
import { SourceFilterValidation } from './query-enums.js';

/** Shared controls for the engine, MCP/REST schemas and CLI. */
export const ActivityReadControls = z.object({
  since: z.iso.datetime().optional().describe('Only events at or after this instant (ISO 8601).'),
  until: z.iso.datetime().optional().describe('Exclusive upper bound; must be later than since.'),
  sort: z
    .enum(['newest', 'oldest'])
    .optional()
    .describe('Event order; defaults to newest. Cursors belong to one sort.'),
  tz: z
    .string()
    .refine((zone) => {
      if (!/^[A-Za-z_][A-Za-z0-9_+./-]*$/.test(zone)) return false;
      try {
        new Intl.DateTimeFormat('en', { timeZone: zone });
        return true;
      } catch {
        return false;
      }
    }, 'tz must be a known IANA time zone')
    .optional()
    .describe('IANA time zone for daily counts; default UTC.'),
  days: z
    .int()
    .min(1)
    .max(90)
    .optional()
    .describe('Daily buckets ending today in tz; 1–90, default 30.'),
});

type ActivityRange = {
  since?: string | undefined;
  until?: string | undefined;
};

export function activityRangeValid(input: ActivityRange): boolean {
  if (
    !ActivityReadControls.shape.since.safeParse(input.since).success ||
    !ActivityReadControls.shape.until.safeParse(input.until).success
  )
    return true;
  return activityRangeOrdered(input);
}

function activityRangeOrdered(input: ActivityRange): boolean {
  if (input.since === undefined || input.until === undefined) return true;
  const since = instantParts(input.since);
  const until = instantParts(input.until);
  if (since.seconds !== until.seconds) return until.seconds > since.seconds;
  const precision = Math.max(since.fraction.length, until.fraction.length);
  return until.fraction.padEnd(precision, '0') > since.fraction.padEnd(precision, '0');
}
export const ACTIVITY_RANGE_ERROR = { message: 'until must be later than since', path: ['until'] };

// Served inputs use the ISO schema above. Internal callers also pass Postgres
// timestamp text (including microseconds); accept both formats here.
export const ActivityReadValidation = ActivityReadControls.omit({ since: true, until: true })
  .extend({
    ...SourceFilterValidation.shape,
    isContribution: ActivityWhere.unwrap().shape.is_contribution,
    since: z.string().optional(),
    until: z.string().optional(),
  })
  .refine(activityRangeOrdered, ACTIVITY_RANGE_ERROR);

function instantParts(value: string): { seconds: number; fraction: string } {
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? '';
  return { seconds: Date.parse(value.replace(/\.\d+/, '')), fraction };
}
