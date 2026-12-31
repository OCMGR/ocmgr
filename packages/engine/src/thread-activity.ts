import { MILESTONE_ACTIVITY_TYPES } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { activityTaggedWithSql } from './activity-tag-predicate.js';
import {
  initiatedByMemberSql,
  PASSIVE_EVENT_TYPES,
  QUESTION_EVENT_TYPES,
} from './activity-types.js';
import { threadScope } from './thread-scope.js';

const { activityEvents } = schema;

/**
 * Types that carry their event's or form's thread reference without saying
 * anything in it. A registration, an attendance or a form response is not a
 * post: counted as one, a popular event is the busiest conversation in the
 * workspace, and a signup answers the question asked before it. Kept apart from
 * `MILESTONE_ACTIVITY_TYPES`, which backs a partial index and the milestone
 * lists.
 */
const NON_CONVERSATION_TYPES = [
  ...MILESTONE_ACTIVITY_TYPES,
  'session_attended',
  'registered_for_event',
  'attended_event',
  'form_submitted',
];

// The analytics rollup migration carries a matching copy, checked by tests.
export const NON_POST_TYPES = [
  ...new Set([...PASSIVE_EVENT_TYPES, ...NON_CONVERSATION_TYPES]),
].sort();

/** Whether an event of this type says something in its thread. */
export function conversationTypeSql(type: SQL): SQL {
  // One array parameter: a filter can repeat this many times in one statement.
  return sql`${type} <> all(${sql.param(NON_CONVERSATION_TYPES)}::text[])`;
}

/** Discord metadata and starter messages can describe the same opening.
 * A GitHub issue, pull request or discussion can also arrive under two repo spellings,
 * with different external IDs. None of these copies is a reply. */
export function threadReplyContributionSql(
  source: SQL,
  type: SQL,
  externalId: SQL,
  threadRef: SQL,
): SQL {
  return sql`${initiatedByMemberSql(type)} and ${conversationTypeSql(type)}
  and not (${source} = 'github' and ${threadRef} like 'github:%/%#%' and ${type} in ('issue','pr','discussion'))
  and not (${source} = 'discord' and (
    ${type} = 'thread_created' or (${type} = 'message'
      and ${threadRef} like 'discord:thread:%'
      and ${externalId} = 'message:' || substr(${threadRef}, 16))
  ))`;
}

// Keep stored references and public links intact. Only GitHub's owner/repo
// keys fold case. The second lookup matches activity_events_github_thread_idx.
export function threadKeySql(ref: SQL): SQL {
  return sql`case when ${ref} like 'github:%/%#%' then lower(${ref} collate "C") collate "default" else ${ref} end`;
}

/** The same GitHub thread under any spelling of its repository. */
function threadSpellingSql(candidate: SQL, ref: SQL): SQL {
  // PostgreSQL folds the constant comparison away on ICU builds. Keep
  // equality directly on the indexed column so tenant reads can use it.
  return sql`(${ref} like 'github:%/%#%' and ${candidate} like 'github:%/%#%'
    and (${candidate} collate public.ocmgr_github_thread = ${ref}
      or ('A' collate public.ocmgr_github_thread <> 'a'
          and lower(${candidate} collate "C") = lower(${ref} collate "C"))))`;
}

export function threadMatchesSql(candidate: SQL, ref: SQL): SQL {
  return sql`(${candidate} = ${ref} or ${threadSpellingSql(candidate, ref)})`;
}

// Digest and routing clocks bound event time. Busy Threads also pins import
// time, including backfilled replies with an old occurred_at.
export type ReplyClock = Date | { asOf: string };

/** One canonical non-passive opening, with no later reply, over activity alias a.
 * Source aliases differ between feed (i) and saved-filter (ai) queries. */
export async function unansweredThreadSql(
  tx: TenantTx,
  replySlaHours: number,
  source: SQL,
  bounded = false,
  now?: ReplyClock,
): Promise<SQL> {
  const snapshot = now && !(now instanceof Date) ? sql`${now.asOf}::timestamptz` : undefined;
  const clock =
    now instanceof Date ? sql`${now.toISOString()}::timestamptz` : (snapshot ?? sql`now()`);
  const sameScope = await threadScope(tx);
  const questions = sql.join(
    [...QUESTION_EVENT_TYPES].sort().map((t) => sql`${t}`),
    sql`, `,
  );
  // One lookup per spelling. A single one joined by OR rules out the hash join
  // a whole-workspace filter needs.
  const noneInThread = (alias: string, order: '<' | '>', what: SQL) => {
    const e = sql.raw(alias);
    const none = (match: SQL) => sql`not exists (select 1 from ${activityEvents} ${e}
      where ${match}
        ${snapshot ? sql`and ${e}.created_at <= ${snapshot}` : sql``}
        and ${sameScope(sql`${e}.connection_id`, sql`a.connection_id`)}
        and (${e}.occurred_at, ${e}.id) ${sql.raw(order)} (a.occurred_at, a.id)
        and ${what}
        ${bounded ? sql`and ${e}.workspace_id = a.workspace_id offset 0` : sql``})`;
    return sql`${none(sql`${e}.thread_ref = a.thread_ref`)}
      and ${none(threadSpellingSql(sql`${e}.thread_ref`, sql`a.thread_ref`))}`;
  };
  // A second connection may have imported the opening itself: not a reply.
  const replied = sql`nra.occurred_at <= ${clock}
    and (nra.type, nra.external_id) <> (a.type, a.external_id)
    and ${threadReplyContributionSql(source, sql`nra.type`, sql`nra.external_id`, sql`nra.thread_ref`)}`;
  const opened = sql`${initiatedByMemberSql(sql`nrq.type`)} and ${conversationTypeSql(sql`nrq.type`)}`;
  return sql`(
    a.thread_ref is not null
    and a.ref is not null
    and not ${activityTaggedWithSql(sql`select id from tags where lower(name) = 'handled' and deleted_at is null`)}
    and a.type in (${questions})
    -- A reply can be the first message imported when history is incomplete.
    and not (a.type = 'message' and (
      (${source} = 'slack' and a.thread_ref like 'slack:%:%' and a.external_id like 'msg:%'
        and a.external_id <> 'msg:' || substr(a.thread_ref, 7))
      or (${source} = 'discord' and a.payload->>'message_type' is not distinct from '19')
    ))
    and a.occurred_at < ${clock} - make_interval(hours => ${replySlaHours}::int)
    and ${noneInThread('nra', '>', replied)}
    and ${noneInThread('nrq', '<', opened)}
  )`;
}
