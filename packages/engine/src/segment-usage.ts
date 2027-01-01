/** The Used by counters and their destination lists share these predicates. */
import { schema } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { trimmedTextSql } from './trim-sql.js';

type SegmentRef = { id: SQL; name: SQL };

/** Exact values, never substring matches against serialized JSON or SQL text. */
export function segmentTreeReference(filter: SQL, segment: SegmentRef): SQL {
  // Legacy filters resolve both IDs and names after String.trim() and lowercasing.
  const needle = trimmedTextSql(sql`ref.value #>> '{}'`);
  return sql`exists (
    select 1 from jsonb_path_query(
      coalesce(${filter}, '{}'::jsonb),
      'strict $.** ? (@.field == "contact.segments").value[*]'
    ) ref(value)
    where jsonb_typeof(ref.value) = 'string'
      and lower(${needle}) in (${segment.id}::text, lower(${segment.name}))
  )`;
}

export function routingSegmentReference(segment: SegmentRef): SQL {
  return sql`(r.segment_id = ${segment.id}::uuid or ${segmentTreeReference(sql`r.filter`, segment)})`;
}

export function sinkSegmentReference(filter: SQL, segment: SegmentRef): SQL {
  // UUID validation accepts mixed case and existing JSON retains it.
  return sql`(lower(${filter}->>'segmentId') = ${segment.id}::text
    or ${segmentTreeReference(filter, segment)})`;
}

export function reportSegmentReference(params: SQL, segment: SegmentRef): SQL {
  return sql`exists (
    select 1 from jsonb_path_query(coalesce(${params}, '[]'::jsonb), 'strict $.**') ref(value)
    where jsonb_typeof(ref.value) = 'string'
      and lower(ref.value #>> '{}') = ${segment.id}::text
  )`;
}

export interface SegmentUsage {
  routingRules: number;
  sinks: { count: number; kind: string; label: string }[];
  reports: number;
}

export interface SegmentUsageRow {
  id: string;
  category: string;
  kind: string | null;
  n: number;
}

/** Can be embedded in the page statement, sharing its picked segment set. */
export function segmentUsageSql(picked: SQL): SQL {
  const segment = { id: sql`s.id`, name: sql`s.name` };
  return sql`
      with usage_segments as materialized (
        ${picked}
      )
      select s.id, 'routing' as category, null::text as kind, count(*)::int as n
      from usage_segments s join ${schema.routingRules} r on ${routingSegmentReference(segment)}
      where r.deleted_at is null group by s.id
      union all
      select s.id, 'sink', coalesce(c.config->>'connector', c.kind::text), count(*)::int
      from usage_segments s join ${schema.sinks} sk on ${sinkSegmentReference(sql`sk.filter`, segment)}
      join ${schema.connections} c on c.id = sk.connection_id
      where sk.deleted_at is null group by s.id, coalesce(c.config->>'connector', c.kind::text)
      union all
      select s.id, 'report', null::text, count(*)::int
      from usage_segments s join ${schema.reports} rp on ${reportSegmentReference(sql`rp.params`, segment)}
      where rp.deleted_at is null group by s.id
    `;
}

export function readSegmentUsage(
  ids: readonly string[],
  rows: readonly SegmentUsageRow[],
): Map<string, SegmentUsage> {
  const result = new Map<string, SegmentUsage>();
  for (const id of ids) result.set(id, { routingRules: 0, sinks: [], reports: 0 });
  for (const row of rows) {
    const usage = result.get(row.id);
    if (!usage) continue;
    if (row.category === 'routing') usage.routingRules = row.n;
    else if (row.category === 'report') usage.reports = row.n;
    else if (row.kind) {
      usage.sinks.push({
        count: row.n,
        kind: row.kind,
        label:
          (
            {
              'piece:hubspot': 'HubSpot',
              'piece:salesforce': 'Salesforce',
              'piece:snowflake': 'Snowflake',
              'piece:postgres': 'Postgres',
              'piece:s3': 'Amazon S3',
              'piece:google-sheets': 'Google Sheets',
            } as Record<string, string>
          )[row.kind] ?? row.kind,
      });
    }
  }
  for (const usage of result.values()) usage.sinks.sort((a, b) => a.kind.localeCompare(b.kind));
  return result;
}
