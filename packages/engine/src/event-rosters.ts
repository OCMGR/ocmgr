/**
 * What a complete event roster says that its rows alone cannot.
 *
 * An RSVP activity is immutable and keyed on the source's id, date and status, so
 * a member Circle stops listing leaves no later row, and an answer that returns
 * under a key ingestion already has is dropped as a replay. A roster the connector
 * read in full can say both, so each difference from the account's latest answer
 * becomes an append-only observation, dated by when OCMGR read it: the source gave
 * no time for the change, and none is invented. `analytics.event_rsvps` reads the
 * two together.
 *
 * Absence is evidence only while an event is still ahead. Once it has started, a
 * member who was registered stays registered for it: leaving the community later
 * is not withdrawing, and whether Circle keeps past rosters is not established.
 */
import { type EventRosterRead, postgresMicrosecondBound, preciseIsoTimestamp } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';

export async function recordEventRosters(
  tx: TenantTx,
  connectionId: string,
  ingestRunId: string,
  rosters: readonly EventRosterRead[],
) {
  let written = 0;
  for (const roster of rosters) {
    // A direct timestamptz cast can round a read just before the start up to it.
    const readAt = postgresMicrosecondBound(preciseIsoTimestamp(roster.readAt), 'floor');
    const [event] = await tx
      .select({
        upcoming: sql<boolean>`${schema.communityEvents.startsAt} > ${readAt}::timestamptz`,
      })
      .from(schema.communityEvents)
      .where(
        and(
          eq(schema.communityEvents.connectionId, connectionId),
          eq(schema.communityEvents.threadRef, roster.threadRef),
        ),
      )
      .limit(1);
    // A roster for an event this connection does not know says nothing about it.
    if (!event) continue;
    const listed = new Map<string, string | null>();
    for (const row of roster.listed)
      if (listed.get(row.externalId) !== 'yes') listed.set(row.externalId, row.status);
    const { rows: accounts } = await tx.execute<{
      identity_id: string;
      external_id: string;
      rsvp_status: string;
    }>(sql`
      select distinct on (answer.identity_id)
        answer.identity_id, i.external_id, answer.rsvp_status
      from (
        select a.identity_id, a.payload->>'rsvpStatus' as rsvp_status, a.created_at as observed_at,
          0 as precedence, a.occurred_at
        from activity_events a
        where a.connection_id = ${connectionId}::uuid and a.thread_ref = ${roster.threadRef}
          and a.type = 'event_rsvp' and a.payload->>'rsvpStatus' is not null
        union all
        select o.identity_id, o.rsvp_status, o.observed_at, 1, null
        from event_rsvp_observations o
        where o.connection_id = ${connectionId}::uuid and o.thread_ref = ${roster.threadRef}
          and o.redacted_at is null
      ) answer
      join identities i on i.id = answer.identity_id
      order by answer.identity_id, answer.observed_at desc, answer.precedence desc,
        answer.occurred_at desc nulls last, (answer.rsvp_status = 'yes') desc`);
    const rows: (typeof schema.eventRsvpObservations.$inferInsert)[] = [];
    for (const account of accounts) {
      const base = {
        connectionId,
        identityId: account.identity_id,
        ingestRunId,
        threadRef: roster.threadRef,
      };
      if (!listed.has(account.external_id)) {
        if (event.upcoming && account.rsvp_status === 'yes')
          rows.push({ ...base, rsvpStatus: 'withdrawn', basis: 'circle_roster_absent' });
        continue;
      }
      // A listed row with no answer is not an absence, and says nothing new.
      const status = listed.get(account.external_id);
      if (status && status !== account.rsvp_status)
        rows.push({ ...base, rsvpStatus: status, basis: 'circle_roster_listed' });
    }
    if (rows.length) {
      await tx
        .insert(schema.eventRsvpObservations)
        .values(rows.map((row) => ({ ...row, observedAt: sql`clock_timestamp()` })));
      written += rows.length;
    }
  }
  return written;
}
