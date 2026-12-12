import { postgresMicrosecondBound } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { resolveMemberId } from './member-resolution.js';
import { activityFrom, activityWhere, underestimatedActivityRelations } from './query.js';
import { getWorkspaceSettings } from './team-state.js';

export const ActivitySummaryInput = z
  .strictObject({
    member_id: z.uuid().describe('Member to count, following merged ids to the survivor.'),
    days: z.int().min(1).max(366).default(90).describe('Complete window in days, ending at until.'),
    until: z.iso
      .datetime()
      .optional()
      .describe('Inclusive window end; defaults to the server time.'),
  })
  .refine(
    ({ until, days }) =>
      until === undefined ||
      Date.parse(until) - days * 86_400_000 >= Date.parse('0001-01-01T00:00:00Z'),
    { path: ['until'], message: 'The activity window must not begin before year 0001.' },
  );
export const ActivitySummaryOutput = z.object({
  memberId: z
    .uuid()
    .describe('The surviving member counted; permits invalidating cached aliases after a merge.'),
  since: z.iso.datetime().describe('Inclusive window start.'),
  until: z.iso.datetime().describe('Inclusive window end and anchor for seven-day buckets.'),
  sources: z
    .array(
      z.object({
        source: z
          .string()
          .describe('Source kind, combining this member’s accounts on that source.'),
        total: z.int().nonnegative().describe('Every event in the window, without a row cap.'),
        buckets: z
          .array(z.int().nonnegative())
          .describe(
            'Oldest first, ceil(days / 7) buckets. Each spans seven days back from until; the oldest may be shorter. Empty weeks are zero.',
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
  const start = new Date(Date.parse(until) - input.days * 86_400_000).toISOString();
  const fraction = (/\.(\d+)Z$/.exec(until)?.[1] ?? '').padEnd(6, '0');
  const since = `${start.slice(0, 19)}.${fraction}Z`;
  const bucketEnd = postgresMicrosecondBound(until, 'floor');
  const count = Math.ceil(input.days / 7);
  const where = await activityWhere(
    tx,
    { memberId, since, until, untilInclusive: true },
    await getWorkspaceSettings(tx),
  );
  const rows = (
    await tx.execute<{ source: string; bucket: number; count: number }>(sql`
    select i.source_kind as source,
      least(${count - 1}, floor(extract(epoch from (${bucketEnd}::timestamptz - a.occurred_at)) / 604800)::int) as bucket,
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
