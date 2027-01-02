import {
  type ErasureScope,
  erasureSubjects,
  readFactWindows,
  type StoredFactWindow,
  schema,
  type TenantTx,
  widenScope,
} from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { sinkFilterBroken, sinkSelects } from './configuration.js';
import type { EnqueuedSinkDelivery, insertSinkDeliveries } from './queue.js';
import { memberWasErased } from './sent-history.js';
import { deterministicId, SinkFilter, type SinkRow } from './shared.js';

const { members } = schema;

/**
 * Every member id under which a sink may hold a copy of the erased person, and
 * when: the erased member, each tombstone that died holding their accounts,
 * and each id that held their accounts for a while — the survivor of a merge
 * that was later undone, which keeps its id and its record over there.
 *
 * A merge preserves the old record key, so a person merged away has a record
 * over there under their old id too. Which ids are *theirs*, and over which
 * spans, is the rule `redactMember` itself erases by (`erasureSubjects`),
 * not `merged_into`: a split leaves the loser pointing at the other person,
 * and following it would redact that person's
 * copy and miss the erased one's. A windowed id's record is redacted when a
 * delivery reached it inside a window (`sinkHasCopy`); the record is one
 * record, so the other person's copy under that id is blanked with it, and
 * an upsert ordered after the redact writes it again (`rewriteOtherCopy`). `accounts` is the event's
 * `identity_ids`, the accounts the erasure was about, because the sweep may
 * run after a later merge has changed what the erased id holds.
 *
 * `own` is that. `all` adds the members that only ever carried a fact somebody
 * typed about the person, which the erasure emptied, or a tag or a segment that
 * it took: their record quotes the person, and nothing else over there is about
 * them. `facts` leaves out the ones with no more than such a tag or segment.
 */
export interface MemberCopies {
  own: ErasureScope;
  facts: ErasureScope;
  all: ErasureScope;
}

export async function memberCopyIds(
  tx: TenantTx,
  ids: readonly string[],
  accounts?: readonly string[],
  eventId?: string,
): Promise<MemberCopies> {
  const own = await erasureSubjects(tx, ids, accounts === undefined ? {} : { accounts });
  // The record of a member a fact of theirs was split off with is a copy too.
  // The erasure's audit row says which members and when. It is read rather than
  // worked out again: the graph can have moved since, and an earlier erasure's
  // facts are nothing to do with this one: once that one was announced, the
  // copies it named were cleared, and what is there now is the holder's own.
  const erasures = await tx.execute<{ labels: boolean; windows: StoredFactWindow[] }>(sql`
    select w.labels, w.windows from ${schema.auditEvents} e
    cross join lateral (values (false, e.after->'factWindows'), (true, e.after->'labelWindows')) w(labels, windows)
    where e.action = 'member.redacted' and jsonb_typeof(w.windows) = 'array'
      and e.subjects->>'memberId' in (select jsonb_array_elements_text(${JSON.stringify([...ids])}::jsonb))
      and not exists (
        select 1 from outbound_events this join outbound_events earlier
          on earlier.topic = 'member.redacted' and earlier.created_at < this.created_at
            and earlier.payload->>'member_id' = e.subjects->>'memberId'
        where this.id = ${eventId ?? null}::uuid and earlier.created_at >= e.created_at)
  `);
  const windows = (labels: boolean) =>
    erasures.rows
      .filter((row) => row.labels === labels)
      .flatMap((row) => readFactWindows(row.windows));
  const facts = widenScope(own, windows(false));
  return { own, facts, all: widenScope(facts, windows(true)) };
}

/** The event id of the upsert that rewrites a windowed id's record after a redact. */
export function rewriteEventId(eventId: string, memberId: string): string {
  return deterministicId('erasure-rewrite', eventId, memberId);
}

/**
 * After a redaction blanks the record under an id that held the erased
 * person's accounts only for a while, write that id's own record back.
 *
 * The record is one record, so redacting it for the erased person blanks the
 * copy of the other person who holds that id now (ADR 0031). Waiting for their
 * next change would leave it blank until then — for somebody inactive, for
 * good. So an upsert delivery for the same member follows the redact: inserted
 * after it, it has the later `sequence`, and `deliverSink` delivers a
 * member's rows in sequence order, so the far side ends with the record as it
 * is now, which holds none of the erased person's data (their accounts are
 * all on the erased member, or are twins on a live member whose values the
 * erasure nulled where they sit). Keyed on the event and the member, so a replayed
 * event writes nothing new. Never for an erased member, a whole tombstone or
 * any id that is not active, and only to a live sink whose filter selects the
 * member now: a re-send is an ordinary write in every other respect, and a
 * sink switched off means "stop writing to my CRM".
 */
export async function rewriteOtherCopy(
  tx: TenantTx,
  sink: SinkRow,
  eventId: string,
  memberId: string,
  scope: Pick<ErasureScope, 'erased' | 'whole'>,
  insert: typeof insertSinkDeliveries,
): Promise<EnqueuedSinkDelivery[]> {
  if (scope.erased.includes(memberId) || scope.whole.includes(memberId)) return [];
  if (!sink.enabled || sink.deletedAt !== null) return [];
  const [member] = await tx
    .select({ status: members.status })
    .from(members)
    .where(eq(members.id, memberId));
  if (member?.status !== 'active' || (await memberWasErased(tx, memberId))) return [];
  // The erasure is read once, so with a filter that no longer compiles the
  // write is queued all the same: the claim asks the filter again, and it waits
  // there until somebody mends it.
  if (
    !(await sinkFilterBroken(tx, sink)) &&
    !(await sinkSelects(tx, SinkFilter.parse(sink.filter ?? {}), memberId))
  )
    return [];
  return insert(tx, [
    {
      sinkId: sink.id,
      eventId: rewriteEventId(eventId, memberId),
      subjectKind: 'member',
      subjectId: memberId,
      memberId,
      action: 'upsert',
    },
  ]);
}
