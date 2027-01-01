import { compareInstants, preciseIsoTimestamp, SourceKind } from '@ocmgr/core';
import { anyEstimateDisproved, schema, type TenantTx, withPlanRecovery } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { activityWindow } from './activity-window.js';
import { RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import { notErasedActivitySql, notErasureTombstoneSql } from './erasedGuard.js';
import { approximatePlace } from './geography.js';
import { needsBoundedMemberLookup } from './member-plan-estimate.js';
import { type ActivityView, listActivity } from './query.js';
import { getWorkspaceSettings, isOutsideCommunitySetSql } from './team-state.js';

export const StatsOptions = z.strictObject({
  pulse: z
    .boolean()
    .optional()
    .describe(
      'Include the adaptive community activity summary. Team and future events are excluded.',
    ),
  source: SourceKind.optional().describe(
    'Limit the pulse to this activity source kind; lifetime counts stay workspace-wide.',
  ),
});

export const PulseSummary = z.object({
  asOf: z.string().describe('Snapshot time, in UTC.'),
  since: z.string().describe('Beginning of the automatically selected activity window.'),
  windowMinutes: z
    .number()
    .int()
    .describe('Shortest of 30m, 2h, 6h, 24h, 7d, 28d containing at least 50 events, or 28d.'),
  activeMembers: z
    .number()
    .int()
    .describe('Distinct active community members with an event in the window, after merging.'),
  events: z.number().int().describe('Events in the same window.'),
  previousEvents: z
    .number()
    .int()
    .describe('Events in the immediately preceding equal-length window.'),
  mappedMembers: z
    .number()
    .int()
    .describe('Active members whose profile location resolves to an approximate area.'),
  countries: z.number().int().describe('Distinct countries among mapped members.'),
  histogram: z
    .array(z.number().int())
    .length(30)
    .describe('Thirty equal-duration event buckets, oldest first; empty buckets are zero.'),
  sources: z
    .array(z.object({ source: z.string(), events: z.number().int(), lastEventAt: z.string() }))
    .describe('Event counts and latest event per source in this window.'),
  locations: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        country: z.string(),
        latitude: z.number(),
        longitude: z.number(),
        precision: z.enum(['city', 'country']),
        members: z.number().int(),
      }),
    )
    .describe(
      'Aggregated profile areas only. Gazetteer coordinates are rounded to whole degrees; these are not event/device locations.',
    ),
});
export type Pulse = z.infer<typeof PulseSummary> & { recentEvents: ActivityView[] };
export const PULSE_WINDOWS = [30, 120, 360, 1440, 10080, 40320] as const;
export function pulseWindow(fiftieth: Date | undefined, now: Date): number {
  const age = fiftieth === undefined ? Infinity : (now.getTime() - fiftieth.getTime()) / 60_000;
  return PULSE_WINDOWS.find((m) => age <= m) ?? 40320;
}

// ANALYZE updates each relation independently. Members can be current while
// either side of the event/identity join still estimates this tenant as empty.
// Probe only those base relations, without source/window selectivity or LIMIT
// distortion; a near-empty estimate needs at most 80 rows to disprove it.
async function underestimatedPulseRelation(tx: TenantTx): Promise<boolean> {
  return anyEstimateDisproved(
    tx,
    [schema.identities, schema.activityEvents].map((relation) => ({
      select: sql`select id from ${relation}`,
      label: 'pulse_relation_sample',
    })),
  );
}

/** Bounded in time, aggregated in Postgres, and only requested by a reader that needs it. */
export async function communityPulse(tx: TenantTx, source?: string): Promise<Pulse> {
  StatsOptions.parse({ source });
  const settings = await getWorkspaceSettings(tx);
  const nowRow = (await tx.execute<{ now: Date | string }>(sql`select now() as now`)).rows[0];
  const now = new Date(nowRow?.now ?? Date.now());
  const asOf = now.toISOString();
  const clock = sql`${asOf}::timestamptz`;
  // The community, as `workspace_stats.members.community` counts it: not the
  // team, and not a holder an erasure tombstoned with the person.
  // Nor an account an erasure redacted as a twin on a live member: the feed
  // leaves its rows out, so counting them here would make `events` disagree
  // with `recentEvents` and credit the erased person's activity to the holder
  // as an active member.
  const erased = await notErasedActivitySql(tx);
  const scope = sql`m.status = 'active' and ${notErasureTombstoneSql(sql`m.id`)} and not ${isOutsideCommunitySetSql(settings)}
    ${erased === undefined ? sql`` : sql`and ${erased}`}
    and a.type not in ${RECORDED_MILESTONE_SQL}
    ${source === undefined ? sql`` : sql`and i.source_kind = ${source}`}`;
  const joins = sql`from ${schema.activityEvents} a join ${schema.identities} i on i.id = a.identity_id
    join ${schema.members} m on m.id = i.member_id`;
  // The adaptive window and its aggregate both join the graph. A disproven
  // near-empty estimate otherwise permits repeated whole-tenant nested scans.
  const recovery = (await needsBoundedMemberLookup(tx)) || (await underestimatedPulseRelation(tx));
  // Restore before unrelated event hydration.
  const {
    row: snapshot,
    windowMinutes,
    since,
  } = await withPlanRecovery(tx, recovery && 'joins', async () => {
    const oldest = (
      await tx.execute<{ occurred_at: Date | string }>(sql`
      select a.occurred_at ${joins} where ${scope}
      and ${activityWindow(sql`interval '28 days'`, clock).includes(sql`a.occurred_at`)}
      order by a.occurred_at desc nulls last limit 1 offset 49
    `)
    ).rows[0];
    const windowMinutes = pulseWindow(
      oldest === undefined ? undefined : new Date(oldest.occurred_at),
      now,
    );
    const since = new Date(now.getTime() - windowMinutes * 60_000).toISOString();
    const previousSince = new Date(now.getTime() - windowMinutes * 120_000).toISOString();
    // One statement snapshot: an ingest arriving mid-refresh cannot make the
    // headline, histogram, source totals and map coverage count different rows.
    const [row] = (
      await tx.execute<{
        active: number;
        events: number;
        previous: number;
        grouped: { bucket: number; source: string; events: number; latest: string }[];
        places: { city: string | null; country: string | null; members: number }[];
        event_ids: string[];
      }>(sql`
      with recent as materialized (
        select a.id, m.id as member_id, i.source_kind as source, a.occurred_at
        ${joins} where ${scope} and ${activityWindow({ since: sql`${previousSince}::timestamptz` }, clock).includes(sql`a.occurred_at`)}
      ), current_events as materialized (
        select * from recent where occurred_at >= ${since}::timestamptz
      ), bucket_counts as (
        select least(29, floor(extract(epoch from (occurred_at - ${since}::timestamptz)) / ${windowMinutes * 2}))::int as bucket,
          source, count(*)::int as events, max(occurred_at) as latest
        from current_events group by 1, 2
      ), place_counts as (
        select case jsonb_typeof(p.attrs->'location_city') when 'array' then p.attrs->'location_city'->>0 else p.attrs->>'location_city' end as city,
          case jsonb_typeof(p.attrs->'location_country') when 'array' then p.attrs->'location_country'->>0 else p.attrs->>'location_country' end as country,
          count(*)::int as members
        from (select distinct member_id from current_events) m
        left join ${schema.memberProfiles} p on p.member_id = m.member_id group by 1, 2
      )
      select (select count(distinct member_id)::int from current_events) as active,
        (select count(*)::int from current_events) as events,
        (select count(*)::int from recent where occurred_at < ${since}::timestamptz) as previous,
        coalesce((select jsonb_agg(b) from bucket_counts b), '[]'::jsonb) as grouped,
        coalesce((select jsonb_agg(p) from place_counts p), '[]'::jsonb) as places,
        array(select id from current_events order by occurred_at desc, id limit 6) as event_ids
    `)
    ).rows;
    return { row, windowMinutes, since };
  });
  const counts = snapshot;
  const grouped = snapshot?.grouped ?? [];
  const places = snapshot?.places ?? [];
  const histogram = Array<number>(30).fill(0);
  const sources = new Map<string, Pulse['sources'][number]>();
  for (const row of grouped) {
    histogram[row.bucket] = (histogram[row.bucket] ?? 0) + row.events;
    const previous = sources.get(row.source);
    const latest = preciseIsoTimestamp(row.latest);
    sources.set(row.source, {
      source: row.source,
      events: (previous?.events ?? 0) + row.events,
      lastEventAt:
        previous && compareInstants(previous.lastEventAt, latest) > 0
          ? previous.lastEventAt
          : latest,
    });
  }
  const locations = new Map<string, Pulse['locations'][number]>();
  for (const row of places) {
    const place = approximatePlace(row.city, row.country);
    if (place)
      locations.set(place.key, {
        ...place,
        members: (locations.get(place.key)?.members ?? 0) + row.members,
      });
  }
  const page = await listActivity(tx, {
    since,
    until: asOf,
    untilInclusive: true,
    activeOnly: true,
    ids: snapshot?.event_ids ?? [],
    team: false,
    limit: 6,
    include: ['actor'],
    ...(source === undefined ? {} : { source: source as ActivityView['source'] }),
  });
  const mapped = [...locations.values()].sort(
    (a, b) => b.members - a.members || a.key.localeCompare(b.key),
  );
  return {
    asOf,
    since,
    windowMinutes,
    activeMembers: counts?.active ?? 0,
    events: counts?.events ?? 0,
    previousEvents: counts?.previous ?? 0,
    mappedMembers: mapped.reduce((n, p) => n + p.members, 0),
    countries: new Set(mapped.map((p) => p.country)).size,
    histogram,
    sources: [...sources.values()].sort(
      (a, b) => b.events - a.events || a.source.localeCompare(b.source),
    ),
    locations: mapped,
    recentEvents: page.events,
  };
}
