import {
  type ErasureScope,
  type ErasureWindow,
  schema,
  scopeOverlapsWhere,
  scopeWhere,
  type TenantTx,
  wholeScope,
  widenScope,
} from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { ORGANISATION_IDENTITY_KEYS, ORGANISATION_IDENTITY_TOPICS } from './catalogue.js';

const isScope = (v: ErasureScope | readonly string[]): v is ErasureScope => !Array.isArray(v);

// Envelope and member references only. A multi-member event loses its entire
// snapshot when any subject is erased; references remain for delivery evidence.
const retainedKeys = [
  'specversion',
  'event_id',
  'workspace_id',
  'occurred_at',
  'member_id',
  'merged_member_ids',
  'new_member_ids',
] as const;
export function redactedEventPayload(
  payload: Record<string, unknown>,
  at: Date,
): Record<string, unknown> {
  return {
    ...Object.fromEntries(
      retainedKeys.filter((key) => key in payload).map((key) => [key, payload[key]]),
    ),
    redacted_at: at.toISOString(),
  };
}

/**
 * Topics whose `occurred_at` is a time the source reported rather than the
 * moment the event was written: an activity's own time, which an import can
 * put years before the row. Every other topic is stamped with its writer's
 * clock, in the transaction that wrote it.
 */
const SOURCE_TIMED_TOPICS = sql.raw(`('activity.created')`);

/**
 * Called only by the erasure path, using the column-scoped redactor role.
 *
 * An event is a copy of the erased person when it names one of their accounts,
 * or names a member id at a moment the erasure's scope says that id held their
 * accounts (`erasureSubjects`). The moment is the event's
 * `created_at` — when its snapshot was taken — or its `occurred_at`, which a
 * merge or a split stamps with its own instant (as every writer stamps its
 * own events with its own clock); either one counts. Not an `activity.created`
 * event's `occurred_at`: that is when the activity happened, so
 * an event about the other person's imported activity, written after a split
 * and dated inside the wrong merge, holds only the other person's data.
 */
export async function redactOutboundEvents(
  tx: TenantTx,
  /** The erasure's scope; a plain list is every row on those ids. */
  subjectsOrScope: ErasureScope | readonly string[],
  identityIds: readonly string[],
  now: Date,
  /**
   * Spans in which a live member's golden record held a fact this erasure
   * emptied (`emptiedFactWindows`). Only an event carrying that record is a
   * copy of it; the member's activity in the same span is its own.
   */
  factWindows: readonly ErasureWindow[] = [],
): Promise<void> {
  const scope = isScope(subjectsOrScope) ? subjectsOrScope : wholeScope(subjectsOrScope);
  const records = widenScope(scope, factWindows);
  const events = schema.outboundEvents;
  // Keep these events routable: a dissolution is still owed to every sink
  // holding a copy. Only its four identifying fields are personal. For rows
  // with no private subject, remaining memberships can establish ownership
  // when every holder is being erased.
  const keys = sql`${sql.param([...ORGANISATION_IDENTITY_KEYS])}::text[]`;
  const topics = sql`${sql.param([...ORGANISATION_IDENTITY_TOPICS])}::text[]`;
  await tx.execute(sql`
    update outbound_events e set payload = e.payload - ${keys}, organisation_subject_member_id = null
    where e.organisation_subject_member_id = any(${sql.param(records.memberIds)}::uuid[])
      and (${scopeWhere(records, sql`e.organisation_subject_member_id`, sql`e.created_at`)}
        or ${scopeWhere(records, sql`e.organisation_subject_member_id`, sql`e.occurred_at`)})
  `);
  const erased = sql`${sql.param(scope.erased)}::uuid[]`;
  const legacy = await tx.execute<{ id: string }>(sql`
    select distinct om.organisation_id as id from organisation_members om
    where om.member_id = any(${erased})
      and not exists (select from organisation_members other
        where other.organisation_id = om.organisation_id and other.member_id <> all(${erased}))
  `);
  if (legacy.rows.length) {
    await tx.execute(sql`
      update outbound_events set payload = payload - ${keys}
      where topic = any(${topics}) and organisation_subject_member_id is null and payload ?| ${keys}
        and payload->>'organisation_id' = any(${sql.param(legacy.rows.map((row) => row.id))}::text[])
    `);
  }
  // Arrays travel as JSON: drizzle's `sql` expands a JS array into a
  // `($1, $2)` tuple, which Postgres will not cast to `text[]`.
  const subjects = sql`array(select jsonb_array_elements_text(${JSON.stringify([...scope.memberIds])}::jsonb))`;
  const identities = sql`array(select jsonb_array_elements_text(${JSON.stringify([...identityIds])}::jsonb))`;
  const retained = sql`array(select jsonb_array_elements_text(${JSON.stringify([...retainedKeys])}::jsonb))`;
  const list = (key: string) =>
    sql`jsonb_array_elements_text(case when jsonb_typeof(${events.payload}->${key}) = 'array' then ${events.payload}->${key} else '[]'::jsonb end)`;
  // Either time counts here too: a merge that takes a while writes the loser's
  // last event after the moment its audit row says the fact left.
  const factCopy = (at: SQL) =>
    scopeOverlapsWhere({ windows: [...factWindows] }, sql`${events.payload}->>'member_id'`, at, at);
  // An activity on somebody else's account, recorded while the erased person
  // held that account: every field but the member id is about whoever holds it
  // now. A sink or an outcome that has not read it yet would otherwise never
  // hear of that activity, since the event is the only word it gets.
  const holder = sql`(case when ${events.topic} = 'activity.created' then (
    select i.member_id from identities i join members m on m.id = i.member_id
    where i.id = (${events.payload}->>'identity_id')::uuid and m.status = 'active'
      and i.id::text <> all(${identities}) and i.member_id <> all(${erased})) end)`;
  const changed = await tx
    .update(events)
    .set({
      payload: sql`case when ${holder} is not null then ${events.payload} || jsonb_build_object('member_id', ${holder})
        else coalesce((select jsonb_object_agg(key, value) from jsonb_each(${events.payload}) where key = any(${retained})), '{}'::jsonb) || jsonb_build_object('redacted_at', ${now.toISOString()}::text) end`,
      redactedAt: sql`case when ${holder} is null then ${now.toISOString()}::timestamptz end`,
    })
    // Never an erasure notice. `member.redacted` is ids by construction, and
    // its `identity_ids` are what every subscriber and sink deletes by: a
    // later erasure of a live member holding one of those accounts as a twin
    // would otherwise strip the list from an undelivered notice, preventing
    // the first erasure from reaching downstream.
    .where(sql`${events.redactedAt} is null and ${events.topic} <> 'member.redacted' and (
    ((${events.payload}->>'member_id' = any(${subjects})
      or ${events.payload}->'merged_member_ids' ?| ${subjects}
      or ${events.payload}->'new_member_ids' ?| ${subjects})
     and exists (
       select 1 from (
         select ${events.payload}->>'member_id' as id
         union all select ${list('merged_member_ids')}
         union all select ${list('new_member_ids')}
       ) named
       where named.id is not null
         and (${scopeWhere(scope, sql`named.id`, sql`${events.createdAt}`)}
           or (${events.topic} not in ${SOURCE_TIMED_TOPICS}
               and ${scopeWhere(scope, sql`named.id`, sql`${events.occurredAt}`)}))
     ))
    -- An earlier erasure can have given it a member newer than the event.
    or (${events.topic} = 'activity.created' and ${events.payload}->>'member_id' = any(${erased}::text[]))
    or (${events.payload} ? 'profile' and (${factCopy(sql`${events.createdAt}`)}
      or (${events.topic} not in ${SOURCE_TIMED_TOPICS} and ${factCopy(sql`${events.occurredAt}`)})))
    or ${events.payload}->>'identity_id' = any(${identities})
    or ${events.payload}->'identity_ids' ?| ${identities}
    or ${events.payload}->>'a_identity_id' = any(${identities})
    or ${events.payload}->>'b_identity_id' = any(${identities})
  )`)
    .returning({ id: events.id, redactedAt: events.redactedAt });
  // What a workflow did with such an event was about the erased person. A
  // cleared event takes its history with it by trigger; a kept one does not.
  const kept = changed.filter((row) => row.redactedAt === null).map((row) => row.id);
  for (let from = 0; from < kept.length; from += 1000)
    await tx.execute(sql`select erase_workflow_dispatches(${tx.workspaceId}::uuid,
      array(select key || suffix
        from jsonb_array_elements_text(${JSON.stringify(kept.slice(from, from + 1000))}::jsonb) key,
          (values (''), ('.commonroom')) spelling(suffix)))`);
}
