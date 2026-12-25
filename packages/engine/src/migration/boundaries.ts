import {
  type ActivityEvent,
  compareInstants,
  instantMillis,
  subMillisecondDigits,
} from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { chunk } from '../chunk.js';

export const MigrationCutoverPlan = z
  .strictObject({
    sources: z
      .array(
        z.strictObject({
          connectionId: z.uuid().toLowerCase(),
          service: z.string().min(1).max(200),
          sourceContainer: z.string().min(1).max(500).optional(),
          liveAfter: z.iso.datetime(),
          /** Only a confirmed vendor-ID mapping; never a Common Room activity ID. */
          nativeIdPrefix: z.string().max(100).default(''),
        }),
      )
      .min(1)
      .max(100),
    workflows: z
      .array(
        z.strictObject({
          name: z.string().min(1).max(200),
          sourceConnectionId: z.uuid().toLowerCase(),
          ruleId: z.uuid().toLowerCase(),
          eventType: z.string().min(1).max(200),
          categoryId: z.string().min(1).max(200).optional(),
          destinationChannelId: z.string().min(1).max(200),
        }),
      )
      .max(100),
    noRoutingRequiredReason: z.string().min(10).max(2000).optional(),
  })
  .superRefine((plan, ctx) => {
    if (new Set(plan.sources.map((s) => s.connectionId)).size !== plan.sources.length)
      ctx.addIssue({ code: 'custom', message: 'Each live connection needs exactly one boundary.' });
    if (!plan.workflows.length && !plan.noRoutingRequiredReason)
      ctx.addIssue({
        code: 'custom',
        message: 'Specify required workflows or explain why routing is not required.',
      });
    if (
      plan.workflows.some((w) => !plan.sources.some((s) => s.connectionId === w.sourceConnectionId))
    )
      ctx.addIssue({ code: 'custom', message: 'Every workflow must name a source in this plan.' });
  });
export type MigrationCutoverPlan = z.infer<typeof MigrationCutoverPlan>;
export const MigrationGapAcceptance = z.strictObject({
  gap: z.string().min(1).max(2000),
  reason: z.string().min(10).max(2000),
});
export const MigrationCutoverState = z.object({
  plan: MigrationCutoverPlan,
  preparedAt: z.iso.datetime(),
  acceptedGaps: z.array(MigrationGapAcceptance).default([]),
  completedAt: z.iso.datetime().optional(),
});
/** UUIDs in legacy JSON plans may predate canonical input spelling. */
export function migrationBoundaryForConnection(connectionId: string) {
  return sql`exists (
    select 1 from jsonb_array_elements(
      coalesce(${schema.migrationRuns.cutover}->'plan'->'sources', '[]'::jsonb)
    ) boundary(source)
    where lower(boundary.source->>'connectionId') = ${connectionId.toLowerCase()}
  )`;
}
/**
 * The first native event can share a millisecond with the last historical one,
 * so a boundary with finer digits is compared exactly. A boundary written to the
 * millisecond covers all of it: the migration status reports `newestAt` that way,
 * and an exact comparison would import that newest event a second time.
 */
export function isAfterMigrationBoundary(occurredAt: string, liveAfter: string): boolean {
  return subMillisecondDigits(liveAfter)
    ? compareInstants(occurredAt, liveAfter) > 0
    : instantMillis(occurredAt) > instantMillis(liveAfter);
}
/** Called only for native ingest. Both historical imports and their provenance stay intact. */
export async function filterMigrationOverlap(
  tx: TenantTx,
  connectionId: string,
  events: ActivityEvent[],
) {
  if (!events.length) return events;
  connectionId = connectionId.toLowerCase();
  const runs = await tx
    .select({ id: schema.migrationRuns.id, cutover: schema.migrationRuns.cutover })
    .from(schema.migrationRuns)
    .where(migrationBoundaryForConnection(connectionId));
  let remaining = events;
  for (const run of runs) {
    const parsed = MigrationCutoverState.safeParse(run.cutover);
    if (!parsed.success) throw new Error('Stored migration boundary is invalid.');
    const source = parsed.data.plan.sources.find((s) => s.connectionId === connectionId);
    if (!source) continue;
    const after = remaining.filter((e) => isAfterMigrationBoundary(e.occurredAt, source.liveAfter));
    const before = remaining.length - after.length;
    // Confirm an upstream identifier AND the exact upstream URL. Similar times or attributes
    // and Common Room's own a_* IDs never establish an event crosswalk.
    const confirmed = new Set<string>();
    for (const batch of chunk(
      after.filter((e) => e.ref),
      500,
    )) {
      const candidates = batch.filter((e) => e.externalId.startsWith(source.nativeIdPrefix));
      if (!candidates.length) continue;
      const found = await tx.execute<{ external_id: string; url: string }>(sql`
        select data->>'sourceEventId' external_id,data->>'url' url from migration_records
        where run_id=${run.id} and dataset='activities' and redacted_at is null
          and status in ('imported', 'duplicate')
          and exists (select 1 from activity_events e
            where e.connection_id=migration_records.connection_id
              and e.external_id='activity:' || encode(digest(migration_records.external_id, 'sha256'), 'hex'))
          and data->>'provider'=${source.service}
          ${source.sourceContainer ? sql`and data->>'sourceContainer'=${source.sourceContainer}` : sql``}
          and data->>'sourceEventId' in (${sql.join(
            candidates.map((e) => sql`${e.externalId.slice(source.nativeIdPrefix.length)}`),
            sql`,`,
          )})`);
      for (const r of found.rows)
        if (r.url) confirmed.add(JSON.stringify([source.nativeIdPrefix + r.external_id, r.url]));
    }
    remaining = after.filter((e) => !confirmed.has(JSON.stringify([e.externalId, e.ref])));
    const identifiers = after.length - remaining.length;
    if (before || identifiers)
      await tx
        .update(schema.migrationRuns)
        .set({
          cutover: sql`jsonb_set(${schema.migrationRuns.cutover},'{overlap}',
        jsonb_build_object(
          'boundarySkipped',coalesce((${schema.migrationRuns.cutover}->'overlap'->>'boundarySkipped')::bigint,0)+${before},
          'identifierDuplicates',coalesce((${schema.migrationRuns.cutover}->'overlap'->>'identifierDuplicates')::bigint,0)+${identifiers}))`,
        })
        .where(eq(schema.migrationRuns.id, run.id));
  }
  return remaining;
}
