import { UNCLASSIFIED_ACTORS_WARNING } from '@ocmgr/connector-slack';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { activityWindow } from './activity-window.js';
import { NON_CONTRIBUTION_SQL } from './analytics-contribution.js';
import { boundPage } from './bound-cursor.js';
import { carrierConnectionSql } from './carriers.js';
import { notErasedIdentitySql, notErasureTombstoneSql } from './erasedGuard.js';
import { ConnectionNotFoundError, InvalidCursorError } from './errors.js';
import { displayInstant } from './instant.js';
import {
  IMPORT_PATH_OUTSIDE_IMPORT_DIR,
  IMPORT_PATH_OUTSIDE_STORED_PATTERN,
  IMPORT_RESTART_REQUIRED,
  IMPORT_RESTART_STORED_PATTERN,
  MISSING_IMPORT_FILE,
  SAFE_IMPORT_ERROR,
  SAFE_IMPORT_ERRORS,
} from './run-error.js';
import {
  CSV_SKIPPED_LABELS_WARNING,
  NOT_ZERO_PAGE_CLOSE,
  RESERVED_TEAM_TAG_WARNING,
} from './runs.js';
import { getWorkspaceSettings, isOutsideCommunitySetSql } from './team.js';

const count = z.int().nonnegative();
export const ConnectionStatsInput = z.strictObject({ id: z.uuid() });
export const ConnectionStatsOutput = z.strictObject({
  connectionId: z.uuid(),
  since: z.iso.datetime(),
  computedAt: z.iso.datetime(),
  accounts: count,
  linked: z.strictObject({ accounts: count, share: z.number().min(0).max(1).nullable() }),
  review: z.strictObject({ open: count, created: count, workspaceOpen: count }),
  contributions30d: count.nullable(),
  historyEnabled: z.boolean().nullable(),
});
export const ConnectionRunsInput = z.strictObject({
  id: z.uuid(),
  limit: z.int().min(1).max(100).default(25),
  cursor: z.string().max(16384).optional(),
});
const OPTIONAL_SKIPS_WARNING =
  'This run left out some optional collection, such as course results or chat. Required data still imported. Verify the source to see what needs attention.';
export const ConnectionRun = z.strictObject({
  id: z.uuid(),
  kind: z.enum(['backfill', 'poll', 'webhook', 'import', 'push', 'presence']),
  status: z.enum(['running', 'succeeded', 'failed', 'deferred']),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
  error: z.enum(SAFE_IMPORT_ERRORS).optional(),
  pages: z.int().nonnegative(),
  counts: z.strictObject({
    identitiesRead: count.optional(),
    identitiesCreated: count.optional(),
    activities: count.optional(),
    people: count.optional(),
    /** Accounts Slack would not describe, summed per page; their activity was left out. */
    unclassifiedActors: count.optional(),
    /** Optional reads the run had to leave out, summed per page; the run still succeeded. */
    optionalSkips: count.optional(),
    skippedLabels: count.optional(),
    reservedTeamTags: count.optional(),
  }),
  warnings: z.array(z.string()).optional(),
});
export const ConnectionRunsOutput = z.strictObject({
  runs: z.array(ConnectionRun),
  nextCursor: z.string().optional(),
});

async function readConnection(tx: TenantTx, id: string) {
  const [row] = await tx
    .select({
      id: schema.connections.id,
      kind: schema.connections.kind,
      createdAt: displayInstant(sql`${schema.connections.createdAt}`),
      // Project only these two settings, never a whole config or credentials.
      connector: sql<string | null>`${schema.connections.config}->>'connector'`,
      history: sql<unknown>`${schema.connections.config}->'history'`,
    })
    .from(schema.connections)
    .where(eq(schema.connections.id, id));
  if (!row) throw new ConnectionNotFoundError(id);
  return row;
}

/** Community counts, independent of matching and the source list's staff-inclusive counts. */
export async function getConnectionStats(
  tx: TenantTx,
  raw: z.input<typeof ConnectionStatsInput>,
  descriptor: (kind: string) => { direction: 'source' | 'sink' },
): Promise<z.infer<typeof ConnectionStatsOutput>> {
  const { id } = ConnectionStatsInput.parse(raw);
  const connection = await readConnection(tx, id);
  const settings = await getWorkspaceSettings(tx);
  const kind = connection.connector ?? connection.kind;
  const hasHistory =
    connection.kind !== 'enrichment' && kind !== 'self' && descriptor(kind).direction !== 'sink';
  const result = await tx.execute<{
    accounts: number;
    linked: number;
    open: number;
    created: number;
    workspace_open: number;
    contributions: number;
    computed_at: string;
  }>(sql`
    with carriers as materialized (
      select c.id from ${schema.connections} c where ${carrierConnectionSql(sql`c`)}
    ), community as materialized (
      select i.id, i.member_id, i.connection_id from identities i
      join members m on m.id = i.member_id
      where m.status = 'active' and not (${isOutsideCommunitySetSql(settings)})
        and ${notErasureTombstoneSql(sql`m.id`)} and ${notErasedIdentitySql(sql`i.id`)}
    ), accounts as (
      select count(*)::int total,
        count(*) filter (where exists (
          select 1 from community other
          where other.member_id = i.member_id and other.connection_id <> ${id}::uuid
            and other.connection_id <> all(array(select id from carriers))
        ))::int linked
      from community i where i.connection_id = ${id}::uuid
        and i.connection_id <> all(array(select id from carriers))
    ), reviews as (
      select r.status, r.created_at,
        (a.connection_id = ${id}::uuid or b.connection_id = ${id}::uuid) involved
      from review_items r
      join community a on a.id = r.a_identity_id
      join community b on b.id = r.b_identity_id
    )
    select accounts.total accounts, accounts.linked,
      (select count(*)::int from reviews where involved and status = 'open') open,
      (select count(*)::int from reviews where involved
        and created_at >= ${connection.createdAt}::timestamptz) created,
      (select count(*)::int from reviews where status = 'open') workspace_open,
      (select count(*)::int from activity_events a
        join community i on i.id = a.identity_id
        where ${hasHistory} and a.connection_id = ${id}::uuid
          and a.type not in ${NON_CONTRIBUTION_SQL}
          and ${activityWindow(sql`interval '30 days'`).includes(sql`a.occurred_at`)}) contributions,
      to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') computed_at from accounts
  `);
  const row = result.rows[0];
  if (!row) throw new Error('Connection counts returned no row');
  return {
    connectionId: id,
    since: connection.createdAt,
    computedAt: row.computed_at,
    accounts: row.accounts,
    linked: { accounts: row.linked, share: row.accounts ? row.linked / row.accounts : null },
    review: { open: row.open, created: row.created, workspaceOpen: row.workspace_open },
    contributions30d: hasHistory ? row.contributions : null,
    historyEnabled: kind === 'slack' ? connection.history === true : null,
  };
}

const Position = z.strictObject({ at: z.iso.datetime(), id: z.uuid() });

/** Page indexed durable group heads, then aggregate only their complete runs. */
export async function listConnectionRuns(
  tx: TenantTx,
  raw: z.input<typeof ConnectionRunsInput>,
): Promise<z.infer<typeof ConnectionRunsOutput>> {
  const parsed = ConnectionRunsInput.parse(raw);
  const input = {
    id: parsed.id,
    limit: parsed.limit,
    ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }),
  };
  await readConnection(tx, input.id);
  return boundPage(tx.workspaceId, 'list_connection_runs', input, async ({ id, limit, cursor }) => {
    let position: z.infer<typeof Position> | undefined;
    if (cursor !== undefined) {
      try {
        position = Position.parse(JSON.parse(cursor));
      } catch {
        throw new InvalidCursorError(cursor, 'Invalid run cursor; restart pagination');
      }
    }
    const result = await tx.execute<{ run: z.infer<typeof ConnectionRun> }>(sql`
      with heads as materialized (
        select id, kind::text kind, started_at from ingest_run_groups
        where workspace_id = ${tx.workspaceId}::uuid and connection_id = ${id}::uuid
          ${position ? sql`and (started_at, id) < (${position.at}::timestamptz, ${position.id}::uuid)` : sql``}
        order by started_at desc, id desc limit ${limit + 1}
      ), selected as materialized (
        select * from heads
        union all
        select connection_id, 'presence', last_success_at from presence_sources
        where connection_id = ${id}::uuid and last_success_at is not null
          ${position ? sql`and (last_success_at, connection_id) < (${position.at}::timestamptz, ${position.id}::uuid)` : sql``}
        order by started_at desc, id desc limit ${limit + 1}
      ), entries as (
        select h.id, h.kind, h.started_at, r.status, r.finished_at,
          case when r.status <> 'failed' then null
            when r.failure like '%(ENOENT)' or r.failure like 'The server import file or folder is missing.%'
              or r.failure like 'No file or folder at % on the Datum server%' then ${MISSING_IMPORT_FILE}
            when r.failure = ${IMPORT_PATH_OUTSIDE_IMPORT_DIR} or r.failure like ${IMPORT_PATH_OUTSIDE_STORED_PATTERN}
              then ${IMPORT_PATH_OUTSIDE_IMPORT_DIR}
            when r.failure ~ ${IMPORT_RESTART_STORED_PATTERN} then ${IMPORT_RESTART_REQUIRED}
            when r.failure is not null then ${SAFE_IMPORT_ERROR} end error, r.pages, r.counts
        from selected h cross join lateral (
          select
            case when bool_or(status = 'running') then 'running'
              -- A webhook group is a UTC day of unrelated deliveries, so its later
              -- success recovers nothing. In a walk, a page that fails and is then
              -- retried under the same job has recovered; a zero-page close read nothing.
              when bool_or(status = 'failed') and (h.kind = 'webhook' or
                coalesce(max(finished_at) filter (where status = 'failed'), 'infinity'::timestamptz) >=
                coalesce(max(finished_at) filter (where status = 'succeeded' and ${NOT_ZERO_PAGE_CLOSE}), '-infinity'::timestamptz))
                then 'failed'
              when max(finished_at) filter (where status = 'deferred') >=
                coalesce(max(finished_at) filter (where status = 'succeeded'), '-infinity'::timestamptz)
                then 'deferred'
              else 'succeeded' end status,
            case when bool_or(status = 'running') then null else max(finished_at) end finished_at,
            -- A recovered failure must not override the current restart instructions.
            (array_agg(error order by finished_at desc nulls last, r.started_at desc, r.id desc)
              filter (where status = 'failed'))[1] failure,
            -- Synchronous runs can read several pages. Deliveries and older rows
            -- without a page count each represent one attempt.
            sum(case when status = 'deferred' then 0 else coalesce((counts->>'pages')::bigint, 1) end) pages,
            jsonb_strip_nulls(jsonb_build_object(
              'identitiesRead', case when count(counts->>'identitiesRead') = count(*)
                then sum((counts->>'identitiesRead')::bigint) end,
              'identitiesCreated', case when count(counts->>'identitiesCreated') = count(*)
                then sum((counts->>'identitiesCreated')::bigint) end,
              'activities', case when count(counts->>'activities') = count(*)
                then sum((counts->>'activities')::bigint) end,
              'unclassifiedActors', sum((counts->>'unclassifiedActors')::bigint),
              'skippedLabels', sum((counts->>'skippedLabels')::bigint),
              'reservedTeamTags', sum((counts->>'reservedTeamTags')::bigint),
              'optionalSkips', sum((counts->>'optionalSkips')::bigint)
            )) counts
          from ingest_runs r where r.workspace_id = ${tx.workspaceId}::uuid
            and r.connection_id = ${id}::uuid and r.history_group_id = h.id
          having count(*) > 0
        ) r where h.kind <> 'presence'
        union all
        select id, kind, started_at, 'succeeded', null::timestamptz, null::text, 1, '{}'::jsonb
        from selected where kind = 'presence'
      )
      select jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'kind', kind, 'status', status,
        'startedAt', to_char(started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'finishedAt', to_char(finished_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'error', error, 'pages', pages, 'counts', counts
      )) run from entries
      ${position ? sql`where (started_at, id) < (${position.at}::timestamptz, ${position.id}::uuid)` : sql``}
      order by started_at desc, id desc limit ${limit + 1}
    `);
    const runs = result.rows.slice(0, limit).map(({ run }) => {
      const warnings = [
        ...(run.counts.unclassifiedActors ? [UNCLASSIFIED_ACTORS_WARNING] : []),
        ...(run.counts.skippedLabels ? [CSV_SKIPPED_LABELS_WARNING] : []),
        ...(run.counts.reservedTeamTags ? [RESERVED_TEAM_TAG_WARNING] : []),
        ...(run.counts.optionalSkips ? [OPTIONAL_SKIPS_WARNING] : []),
      ];
      return warnings.length ? { ...run, warnings } : run;
    });
    const last = runs.at(-1);
    return {
      runs,
      ...(result.rows.length > limit && last
        ? { nextCursor: JSON.stringify({ at: last.startedAt, id: last.id }) }
        : {}),
    };
  });
}
