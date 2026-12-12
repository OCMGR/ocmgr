import { describeDefinition, SEGMENT_FIELDS } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import type { SegmentListEntry } from './segment-store.js';
import {
  readSegmentUsage,
  type SegmentUsage,
  type SegmentUsageRow,
  segmentUsageSql,
} from './segment-usage.js';
import {
  getWorkspaceSettings,
  notInStaffSetsSql,
  staffSetCtes,
  type WorkspaceSettingsView,
} from './team-state.js';

export interface SegmentReadDetails {
  sentence: string;
  sizeHistory: { weekStart: string; memberCount: number }[];
  usedBy: SegmentUsage;
}

export interface SegmentDetailRow extends Record<string, unknown> {
  id: string;
  size_history: SegmentReadDetails['sizeHistory'];
  usage: SegmentUsageRow[];
}

/** Enrich the existing page statement, grouping history and usage once per page. */
export function withSegmentReadDetails(
  page: SQL,
  settings: WorkspaceSettingsView,
  splitHistory = false,
): SQL {
  // Disproved membership estimates need disjoint index ranges to prune old
  // history. Healthy pages retain the cheaper single scan (and bitmap OR).
  // Aggregate memberships before rendering weeks: joining every membership
  // to every week creates and sorts up to twelve copies of the same row.
  const counts = Array.from({ length: 12 }, (_, index) => {
    const cutoff = sql`w.cutoffs[${index + 1}]`;
    return sql`count(*) filter (where m.entered_at < ${cutoff}
      and (m.left_at is null or m.left_at >= ${cutoff}))::int`;
  });
  return sql`
    with ${staffSetCtes(settings)},
    detail_page as materialized (${page}),
    weeks as (
      select s.id, s.workspace_id, array_agg(w.at order by w.at) as week_starts,
        array_agg(least((w.at + interval '1 week') at time zone 'UTC', now()) order by w.at) as cutoffs
      from detail_page s
      cross join lateral generate_series(
        greatest(date_trunc('week', s.created_at at time zone 'UTC'),
          date_trunc('week', now() at time zone 'UTC') - interval '11 weeks'),
        date_trunc('week', now() at time zone 'UTC'), interval '1 week'
      ) w(at)
      group by s.id, s.workspace_id
    ),
    history as materialized (
      select w.id, (
        select jsonb_agg(jsonb_build_object(
          'weekStart', to_char(u.at, 'YYYY-MM-DD'), 'memberCount', c.n[u.ordinality]
        ) order by u.at)
        from unnest(w.week_starts) with ordinality u(at, ordinality)
      ) as size_history
      from weeks w cross join lateral (
        select array[${sql.join(counts, sql`, `)}] as n
        from (
          ${
            splitHistory
              ? sql`select m.member_id, m.entered_at, m.left_at from ${schema.segmentMemberships} m
          where m.workspace_id = w.workspace_id and m.segment_id = w.id and m.left_at is null
          union all
          select m.member_id, m.entered_at, m.left_at from ${schema.segmentMemberships} m
          where m.workspace_id = w.workspace_id and m.segment_id = w.id
            and m.left_at >= w.cutoffs[1]`
              : sql`select m.member_id, m.entered_at, m.left_at from ${schema.segmentMemberships} m
          where m.workspace_id = w.workspace_id and m.segment_id = w.id
            and (m.left_at is null or m.left_at >= w.cutoffs[1])`
          }
        ) m
        where ${notInStaffSetsSql(settings, sql`m.member_id`)}
      ) c
    ),
    usage_rows as (${segmentUsageSql(sql`select id, name from detail_page`)}),
    usage as (
      select id, jsonb_agg(to_jsonb(u)) as usage from usage_rows u group by id
    )
    select p.*, coalesce(h.size_history, '[]'::jsonb) as size_history,
      coalesce(u.usage, '[]'::jsonb) as usage
    from detail_page p
    left join history h on h.id = p.id
    left join usage u on u.id = p.id
    order by lower(p.name), p.id
  `;
}

export function readSegmentDetails(
  entry: Pick<SegmentListEntry, 'id' | 'memberCount' | 'definition' | 'referenceLabels'>,
  row: SegmentDetailRow,
): SegmentReadDetails {
  const sizeHistory = row.size_history;
  const last = sizeHistory.at(-1);
  if (last) last.memberCount = entry.memberCount;
  return {
    // Custom labels are the field name encoded in contact.custom.<name>;
    // fieldLabel already falls back to that name without reading the catalogue.
    sentence: describeDefinition(entry.definition, SEGMENT_FIELDS, entry.referenceLabels),
    sizeHistory,
    usedBy: readSegmentUsage([entry.id], row.usage).get(entry.id) as SegmentUsage,
  };
}

export async function segmentReadDetails(
  tx: TenantTx,
  entries: readonly Pick<
    SegmentListEntry,
    'id' | 'memberCount' | 'definition' | 'referenceLabels'
  >[],
): Promise<Map<string, SegmentReadDetails>> {
  const result = new Map<string, SegmentReadDetails>();
  if (entries.length === 0) return result;
  const settings = await getWorkspaceSettings(tx);
  const rows = (
    await tx.execute<SegmentDetailRow>(
      withSegmentReadDetails(
        sql`
    select id, workspace_id, name, created_at from ${schema.segments}
    where id = any(${sql.param(entries.map((entry) => entry.id))}::uuid[])
  `,
        settings,
        true,
      ),
    )
  ).rows;
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const entry of entries) {
    const row = byId.get(entry.id);
    if (row) result.set(entry.id, readSegmentDetails(entry, row));
  }
  return result;
}
