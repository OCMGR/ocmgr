import {
  compareInstants,
  MILESTONE_ACTIVITY,
  MILESTONE_ACTIVITY_TYPES,
  type MilestoneActivityKind,
  type SourceKind,
} from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { pieceMappings } from '@ocmgr/pieces-host';
import { type SQL, sql } from 'drizzle-orm';
import { activityWhere, type ListActivityOptions } from './query.js';
import { getWorkspaceSettings } from './team-state.js';

/**
 * Milestones and events that connected sources import, read where they are
 * already stored. An entry is counted once, follows merges and splits, and goes
 * when its member is erased.
 *
 * Most are activity. Circle's confirmed attendance and quiz results have their
 * own records, and are read from those: Circle does not say when somebody
 * attended, and only the latest attempt at a quiz is kept. The activity that
 * announces them (recorded-milestones.ts) is left out here, and out of every
 * contribution count.
 */

/** Where in time a row sits, to the microsecond, in text that sorts as time does. */
export const instantKey = (at: SQL) =>
  sql<string>`to_char(${at} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Literals, not parameters, so that the partial index matches. The values are constants. */
const typeList = (kind?: string) =>
  MILESTONE_ACTIVITY_TYPES.filter((type) => !kind || MILESTONE_ACTIVITY[type] === kind)
    .map((type) => `'${type}'`)
    .join(',');

/**
 * Which activity counts. A Circle RSVP can also be a no or a maybe, and a
 * Calendly booking is a meeting with one person, not a community event.
 */
export function milestoneActivitySql(kind?: string): SQL {
  return sql`a.type in (${sql.raw(typeList(kind))})
    and (a.type <> 'event_rsvp' or a.payload->>'rsvpStatus' = 'yes')
    and not exists (select 1 from connections mc
      where mc.id = a.connection_id and mc.config->>'connector' = 'piece:calendly')`;
}

/** What the event or course is called. Gradual keeps its own field names. */
export const milestoneTitleSql = sql<
  string | null
>`left(coalesce(a.payload->>'title', a.payload->>'eventName', a.payload->>'courseName'), 256)`;

/** Only the action list and detail fill in the name missing from a Circle RSVP. */
const actionTitleSql = sql`coalesce(${milestoneTitleSql},
  case when a.type = 'event_rsvp' and i.source_kind = 'circle' then
    (select left(ce.title, 256) from community_events ce
      where ce.connection_id = a.connection_id and ce.thread_ref = a.thread_ref limit 1)
  end)`;

/** Native connections can predate the selector. Only reviewed pieces confirm generic activity. */
let pieces: string[] | undefined;
function activityEvidenceSql() {
  pieces ??= pieceMappings().map((m) => `piece:${m.id}`);
  return sql`case
    when c.config->>'manual' = 'true' then 'reported'
    when c.kind = 'generic' and c.config->>'connector' in ${pieces} then 'confirmed'
    when c.kind not in ('generic', 'csv', 'self')
      and coalesce(c.config->>'connector', c.kind::text) = c.kind::text then 'confirmed'
    else 'reported' end`;
}

/**
 * Whether the row is dated by when Datum was told, because its source gave no
 * time: a Gainsight badge, whose payload says so, a Luma cancellation, and the
 * activity that announces Circle's live attendance.
 */
export const receivedSql = sql<boolean>`((i.source_kind = 'gainsight-cc' and a.type = 'badge_granted'
    and coalesce(a.payload->>'datedBy' = 'received', false))
  or (i.source_kind = 'luma' and a.type = 'event_registration_cancelled')
  or a.type = 'circle.event_attended')`;

/** Circle's confirmations, dated by when Datum received them. */
export const attendanceSql = sql`(select o.id, o.connection_id, o.identity_id, 'attendance' as type,
    o.observed_at as occurred_at, o.created_at, 'succeeded' as state,
    (select left(ce.title, 256) from community_events ce
      where ce.connection_id = o.connection_id
        and ce.thread_ref = 'circle:event:' || o.event_id limit 1) as title
  from attendance_observations o where o.redacted_at is null) a`;

/** The latest attempt at each quiz. Circle can leave out whether it was passed. */
export const quizSql = sql`(select q.id, q.connection_id, q.identity_id, 'quiz' as type,
    q.attempt_created_at as occurred_at, q.observed_at as created_at,
    case q.result when 'passed' then 'succeeded' when 'failed' then 'failed' else 'unknown' end as state,
    null::text as title
  from identity_quiz_results q
  where q.redacted_at is null and q.attempt_created_at is not null) a`;

export type ImportedMilestoneKind = MilestoneActivityKind | 'quiz_taken';

export interface ImportedMilestone {
  id: string;
  member: string;
  kind: ImportedMilestoneKind;
  state: 'succeeded' | 'failed' | 'unknown';
  evidence: 'reported' | 'confirmed';
  source: SourceKind;
  connection: string | null;
  title: string | null;
  /** Microseconds, in UTC. */
  at: string;
  importedAt: string;
  /** The source says that it happened, not when: `at` is when Datum was told. */
  received: boolean;
}

interface Row extends Record<string, unknown> {
  id: string;
  member_id: string;
  type: keyof typeof MILESTONE_ACTIVITY | 'attendance' | 'quiz';
  state: ImportedMilestone['state'];
  evidence: ImportedMilestone['evidence'];
  source: SourceKind;
  connection: string | null;
  title: string | null;
  at: string;
  imported_at: string;
  received: boolean;
}

const byTime = (x: { at: string; id: string }, y: { at: string; id: string }) =>
  x.at === y.at ? (x.id < y.id ? 1 : -1) : x.at < y.at ? 1 : -1;

/** Pages of rows that each came newest first, as one. */
export const newestFirst = <T extends { at: string; id: string }>(rows: T[]) => rows.sort(byTime);

/** The newest imported milestones and events, before a position when one is given. */
export async function importedMilestones(
  tx: TenantTx,
  options: Pick<
    ListActivityOptions,
    'memberId' | 'source' | 'team' | 'segment' | 'organisation' | 'actorTags' | 'since' | 'until'
  > & {
    ids?: readonly string[];
    kind?: string | undefined;
    state?: string | undefined;
    evidence?: ImportedMilestone['evidence'] | undefined;
    before?: { at: string; id: string } | undefined;
    limit: number;
  },
): Promise<ImportedMilestone[]> {
  const { kind, state, evidence, before, limit, ...filters } = options;
  if (filters.since && filters.until && compareInstants(filters.since, filters.until) >= 0)
    return [];
  const where = await activityWhere(tx, filters, await getWorkspaceSettings(tx));
  const read = async (
    from: SQL,
    stateOf: SQL,
    title: SQL,
    dated: SQL,
    only: SQL,
    evidenceOf = sql`'confirmed'::text`,
  ) =>
    (
      await tx.execute<Row>(sql`
        select a.id, i.member_id, a.type, ${stateOf} as state, i.source_kind as source, ${title} as title,
          ${evidenceOf} as evidence, left(c.name, 128) as connection,
          ${dated} as received,
          ${instantKey(sql`a.occurred_at`)} as at, ${instantKey(sql`a.created_at`)} as imported_at
        from ${from} join identities i on i.id = a.identity_id
        left join connections c on c.id = a.connection_id
        where ${where} and ${only}
          ${evidence ? sql`and ${evidenceOf} = ${evidence}` : sql.empty()}
          ${before ? sql`and (a.occurred_at, a.id) < (${before.at}::timestamptz, ${before.id}::uuid)` : sql.empty()}
        order by a.occurred_at desc, a.id desc
        limit ${limit}`)
    ).rows;
  const happened = (state ?? 'succeeded') === 'succeeded';
  const rows: Row[] = [];
  if (happened && typeList(kind))
    rows.push(
      ...(await read(
        sql`activity_events a`,
        sql`'succeeded'`,
        actionTitleSql,
        receivedSql,
        milestoneActivitySql(kind),
        activityEvidenceSql(),
      )),
    );
  if (happened && (!kind || kind === 'event_attended'))
    rows.push(...(await read(attendanceSql, sql`a.state`, sql`a.title`, sql`true`, sql`true`)));
  if (!kind || kind === 'quiz_taken')
    rows.push(
      ...(await read(
        quizSql,
        sql`a.state`,
        sql`a.title`,
        sql`false`,
        state ? sql`a.state = ${state}` : sql`true`,
      )),
    );
  return newestFirst(rows)
    .slice(0, limit)
    .map((row) => ({
      id: row.id,
      member: row.member_id,
      kind:
        row.type === 'attendance'
          ? 'event_attended'
          : row.type === 'quiz'
            ? 'quiz_taken'
            : MILESTONE_ACTIVITY[row.type],
      state: row.state,
      evidence: row.evidence,
      source: row.source,
      connection: row.connection,
      title: row.title,
      at: row.at,
      importedAt: row.imported_at,
      received: row.received,
    }));
}
