import { anyEstimateDisproved, schema, type TenantTx, withPlanRecovery } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { activityWhere } from './query.js';
import { getWorkspaceSettings } from './team-state.js';
import { titleWithFactSql } from './thread-facts.js';
import { ToneLabel, toneSureSql } from './tone-state.js';
import { trimmedTextSql } from './trim-sql.js';

export const ToneSummaryInput = z
  .strictObject({
    segment: z.string().min(1).optional(),
    organisation: z.string().min(1).optional(),
    days: z.int().min(1).max(365).default(30),
  })
  .refine((v) => Number(v.segment !== undefined) + Number(v.organisation !== undefined) === 1, {
    message: 'Choose exactly one segment or organisation.',
  });
export const ToneSummaryOutput = z.object({
  threads: z.int().nonnegative().describe('Threads with at least one judged event in the window.'),
  /**
   * Threads by their latest label. A thread whose latest label is under
   * `TONE_CONFIDENT` (0.5) is unclear and counted under no label (and is not in
   * `negative_threads`), so the four sum to `threads` minus `unclear`.
   */
  by_label: z
    .record(ToneLabel, z.int().nonnegative())
    .describe(
      'Threads by their latest label. A thread whose latest label has confidence under 0.5 is unclear and is counted under no label here (see `unclear`), so these sum to `threads` minus `unclear`.',
    ),
  unclear: z
    .int()
    .nonnegative()
    .describe(
      'Threads whose latest label has confidence under 0.5: counted in `threads`, under no label in `by_label`, and never in `negative_threads`.',
    ),
  negative_threads: z.array(
    z.object({
      thread_ref: z.string(),
      source: z.string(),
      title: z.string().nullable(),
      last_seen: z.string(),
    }),
  ),
});
export async function toneSummary(
  tx: TenantTx,
  raw: z.input<typeof ToneSummaryInput>,
  now = new Date(),
): Promise<z.infer<typeof ToneSummaryOutput>> {
  const input = ToneSummaryInput.parse(raw);
  const where = await activityWhere(
    tx,
    {
      ...(input.segment === undefined ? {} : { segment: input.segment }),
      ...(input.organisation === undefined ? {} : { organisation: input.organisation }),
      since: new Date(now.getTime() - input.days * 86400000).toISOString(),
      until: now.toISOString(),
      untilInclusive: true,
      team: false,
      activeOnly: true,
    },
    await getWorkspaceSettings(tx),
  );
  const bounded = await anyEstimateDisproved(
    tx,
    [schema.identities, schema.activityEvents, schema.activityTone].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'tone_summary_sample',
    })),
  );
  const title = trimmedTextSql(sql`(${titleWithFactSql('n', bounded)} #>> '{}')`);
  const rows = await withPlanRecovery(tx, bounded && 'joins', () =>
    tx.execute<{ report: z.infer<typeof ToneSummaryOutput> }>(sql`
    with selected as (
      select a.connection_id, a.thread_ref, i.source_kind as source,
        case when jsonb_typeof(a.payload->'title') = 'string'
          then nullif(${trimmedTextSql(sql`a.payload->>'title'`)}, '') end as title,
        a.occurred_at, a.id,
        case when ${toneSureSql('t')} then t.label end as label
      from activity_events a join identities i on i.id=a.identity_id
      join activity_tone t on t.activity_event_id=a.id
      where ${where} and a.thread_ref is not null and a.payload is not null and t.redacted_at is null
    ), threads as (
      select connection_id, thread_ref, (array_agg(source order by occurred_at desc, id))[1] as source,
        (array_agg(title order by occurred_at desc, id) filter (where title is not null))[1] as title,
        (array_agg(label order by occurred_at desc, id))[1] as label, max(occurred_at) as last_seen
      from selected group by connection_id, thread_ref
    ), negative as (
      -- Resolve inherited titles only for the displayed threads, keeping unjudged events out of counts.
      select ${tx.workspaceId}::uuid as workspace_id, connection_id, thread_ref, source, last_seen,
        jsonb_build_object('title', title) as payload
      from threads where label='negative' order by last_seen desc, connection_id, thread_ref limit 100
    ) select jsonb_build_object(
      'threads', count(*),
      'by_label', jsonb_build_object('positive', count(*) filter (where label='positive'), 'neutral', count(*) filter (where label='neutral'), 'negative', count(*) filter (where label='negative'), 'mixed', count(*) filter (where label='mixed')),
      'unclear', count(*) filter (where label is null),
      'negative_threads', (select coalesce(jsonb_agg(jsonb_build_object(
        'thread_ref', n.thread_ref, 'source', n.source, 'title', nullif(${title}, ''), 'last_seen', n.last_seen
      ) order by n.last_seen desc, n.connection_id, n.thread_ref), '[]'::jsonb) from negative n)
    ) as report from threads
  `),
  );
  return ToneSummaryOutput.parse(rows.rows[0]?.report);
}
