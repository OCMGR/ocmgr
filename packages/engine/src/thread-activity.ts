import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { activityTaggedWithSql } from './activity-tag-predicate.js';
import { initiatedByMemberSql, QUESTION_EVENT_TYPES } from './activity-types.js';
import { threadScope } from './thread-scope.js';

const { activityEvents } = schema;

/** Discord exposes a thread twice: its metadata and its opening message.
 * Neither is a response, regardless of their timestamps or import order. */
export function threadReplyContributionSql(
  source: SQL,
  type: SQL,
  externalId: SQL,
  threadRef: SQL,
): SQL {
  return sql`${initiatedByMemberSql(type)} and not (${source} = 'discord' and (
    ${type} = 'thread_created' or (${type} = 'message'
      and ${threadRef} like 'discord:thread:%'
      and ${externalId} = 'message:' || substr(${threadRef}, 16))
  ))`;
}

/** One canonical non-passive opening, with no later reply, over activity alias a.
 * Source aliases differ between feed (i) and saved-filter (ai) queries. */
export async function unansweredThreadSql(
  tx: TenantTx,
  replySlaHours: number,
  source: SQL,
  bounded = false,
  now?: Date,
): Promise<SQL> {
  const clock = now === undefined ? sql`now()` : sql`${now.toISOString()}::timestamptz`;
  const sameScope = await threadScope(tx);
  const questions = sql.join(
    [...QUESTION_EVENT_TYPES].sort().map((t) => sql`${t}`),
    sql`, `,
  );
  return sql`(
    a.thread_ref is not null
    and a.ref is not null
    and not ${activityTaggedWithSql(sql`select id from tags where lower(name) = 'handled' and deleted_at is null`)}
    and a.type in (${questions})
    and a.occurred_at < ${clock} - make_interval(hours => ${replySlaHours}::int)
    and not exists (select 1 from ${activityEvents} nra
                     where nra.thread_ref = a.thread_ref and ${sameScope(sql`nra.connection_id`, sql`a.connection_id`)} and (nra.occurred_at, nra.id) > (a.occurred_at, a.id)
                       and ${threadReplyContributionSql(source, sql`nra.type`, sql`nra.external_id`, sql`nra.thread_ref`)}
                       ${bounded ? sql`and nra.workspace_id = a.workspace_id offset 0` : sql``})
    and not exists (select 1 from ${activityEvents} nrq
                     where nrq.thread_ref = a.thread_ref and ${sameScope(sql`nrq.connection_id`, sql`a.connection_id`)} and (nrq.occurred_at, nrq.id) < (a.occurred_at, a.id)
                       and ${initiatedByMemberSql(sql`nrq.type`)}
                       ${bounded ? sql`and nrq.workspace_id = a.workspace_id offset 0` : sql``})
  )`;
}
