import { ActivityWhere } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { activityWindow } from './activity-window.js';
import { isContributionSql } from './analytics-contribution.js';
import { notErasedActivitySql } from './erasedGuard.js';
import { parseInstantBound } from './instant.js';
import { resolveMemberId } from './member-resolution.js';
import { activityFrom, underestimatedActivityRelations } from './query.js';

// The current date is the final calendar bucket, even for a partial day.
const daysBack = (days: number, granularity?: string) => (granularity === 'day' ? days - 1 : days);

export const ActivitySummaryInput = z
  .strictObject({
    is_contribution: ActivityWhere.unwrap().shape.is_contribution,
    member_id: z.uuid().describe('Member to count, following merged ids to the survivor.'),
    days: z.int().min(1).max(366).default(90).describe('Complete window in days, ending at until.'),
    granularity: z
      .enum(['week', 'day'])
      .optional()
      .describe(
        'Default week uses rolling seven-day buckets. Day counts UTC calendar dates including the date of until, starting at midnight on the first date.',
      ),
    until: z.iso
      .datetime()
      .optional()
      .describe('Inclusive window end; defaults to the server time.'),
  })
  .refine(
    ({ until, days, granularity }) =>
      until === undefined ||
      Date.parse(until) - daysBack(days, granularity) * 86_400_000 >=
        Date.parse('0001-01-01T00:00:00Z'),
    { path: ['until'], message: 'The activity window must not begin before year 0001.' },
  );
export const ActivitySummaryOutput = z.object({
  memberId: z
    .uuid()
    .describe('The surviving member counted; permits invalidating cached aliases after a merge.'),
  since: z.iso.datetime().describe('Inclusive window start.'),
  until: z.iso.datetime().describe('Inclusive window end and bucket anchor.'),
  sources: z
    .array(
      z.object({
        source: z
          .string()
          .describe('Source kind, combining this member’s accounts on that source.'),
        total: z
          .int()
          .nonnegative()
          .describe('Every matching event in the window, without a row cap.'),
        buckets: z
          .array(z.int().nonnegative())
          .describe(
            'Oldest first, zero-filled. By default ceil(days / 7) rolling weeks ending at until, oldest possibly shorter. With granularity day, one bucket per UTC date.',
          ),
      }),
    )
    .describe('Sources with activity, ordered by total descending then source.'),
});

/** Count in PostgreSQL: a busy account must not turn a chart into a page walk. */
export async function activitySummary(
  tx: TenantTx,
  raw: z.input<typeof ActivitySummaryInput>,
): Promise<z.infer<typeof ActivitySummaryOutput>> {
  const input = ActivitySummaryInput.parse(raw);
  const memberId = await resolveMemberId(tx, input.member_id);
  const until = input.until ?? new Date().toISOString();
  // Moving whole UTC days preserves the fractional second, including digits
  // finer than a PostgreSQL timestamp. Keep at least six fractional digits.
  const daily = input.granularity === 'day';
  const start = new Date(
    Date.parse(until) - daysBack(input.days, input.granularity) * 86_400_000,
  ).toISOString();
  const fraction = (/\.(\d+)Z$/.exec(until)?.[1] ?? '').padEnd(6, '0');
  const since = daily
    ? `${start.slice(0, 10)}T00:00:00.000Z`
    : `${start.slice(0, 19)}.${fraction}Z`;
  const bucketEnd = parseInstantBound('until', until);
  const count = daily ? input.days : Math.ceil(input.days / 7);
  // Both expressions count backwards from the final bucket. Keep timestamp
  // bounds in the WHERE clause indexable, even for calendar dates.
  // Subtracting instants gives elapsed days plus a sub-day remainder.
  // Nonnegative integer division preserves exact seven-day boundaries
  // without numeric epoch division for every event.
  const bucket = daily
    ? sql`${until.slice(0, 10)}::date - (a.occurred_at at time zone 'UTC')::date`
    : sql`least(${count - 1}, extract(day from (${bucketEnd}::timestamptz - a.occurred_at))::int / 7)`;
  // This is an all-source, single-member read. The survivor is resolved
  // above and no team filter needs workspace settings.
  const erased = await notErasedActivitySql(tx);
  const where = sql`i.member_id = ${memberId}::uuid
    and ${activityWindow({ since: sql`${parseInstantBound('since', since)}::timestamptz` }, sql`${bucketEnd}::timestamptz`).includes(sql`a.occurred_at`)}
    ${input.is_contribution === undefined ? sql.empty() : sql`and ${isContributionSql(sql`a.type`, input.is_contribution)}`}
    ${erased ? sql`and ${erased}` : sql``}`;
  const rows = (
    await tx.execute<{ source: string; bucket: number; count: number }>(sql`
    select i.source_kind as source,
      ${bucket} as bucket,
      count(*)::int as count
    ${activityFrom(await underestimatedActivityRelations(tx), true, where)}
    where ${where}
    group by i.source_kind, bucket
  `)
  ).rows;
  const sources = new Map<string, { source: string; total: number; buckets: number[] }>();
  for (const row of rows) {
    const source = sources.get(row.source) ?? {
      source: row.source,
      total: 0,
      buckets: Array<number>(count).fill(0),
    };
    source.buckets[count - 1 - row.bucket] = row.count;
    source.total += row.count;
    sources.set(row.source, source);
  }
  return {
    memberId,
    since,
    until,
    sources: [...sources.values()].sort(
      (a, b) => b.total - a.total || a.source.localeCompare(b.source),
    ),
  };
}
