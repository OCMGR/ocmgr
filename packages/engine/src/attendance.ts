import {
  AttendanceObservation,
  ListAttendanceInput,
  type ListAttendanceOutput,
  postgresMicrosecondBound,
  preciseIsoTimestamp,
} from '@ocmgr/core';
import { requireGraphFence, schema, type TenantTx } from '@ocmgr/db';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { PgInsertValue } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { chunk } from './chunk.js';
import { erasedGuard, erasedSourceIdentities, notErasureTombstoneSql } from './erasedGuard.js';
import { ConnectionNotFoundError, RequestRefusedError } from './errors.js';
import { resolveMemberId } from './member-resolution.js';

/** Safe recovery guidance; no provider response or identifier is included. */
export class AttendanceIdentityMissingError extends Error {
  constructor() {
    super('Attendance account is not imported. Import Circle members, then replay this delivery.');
    this.name = 'AttendanceIdentityMissingError';
  }
}

/** First report wins. No profile, matcher, contribution or routing side effects. */
export async function recordAttendance(
  tx: TenantTx,
  connectionId: string,
  ingestRunId: string,
  input: readonly AttendanceObservation[],
) {
  const records = z.array(AttendanceObservation).max(1000).parse(input);
  if (records.some((record) => Date.parse(record.observedAt) > Date.now()))
    throw new Error('Attendance observations cannot be in the future.');
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockVault(tx, 'shared');
  await requireGraphFence(tx, 'attendance.record');
  const [connection] = await tx
    .select()
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId));
  if (connection?.kind !== 'circle')
    throw new Error('Observed attendance requires a Circle connection.');
  const totals = { written: 0, erased: 0, identityIds: [] as string[] };
  const t = schema.attendanceObservations;
  for (const batch of chunk(records)) {
    const accounts = await tx
      .select()
      .from(schema.identities)
      .where(
        and(
          eq(schema.identities.connectionId, connectionId),
          inArray(
            schema.identities.externalId,
            batch.map((r) => r.externalId),
          ),
        ),
      );
    const known = new Map(accounts.map((account) => [account.externalId, account]));
    const erased = await erasedGuard(
      tx,
      accounts.map((account) => account.memberId),
      'drop',
    );
    const tombstones = await erasedSourceIdentities(
      tx,
      connectionId,
      batch.map((r) => r.externalId),
    );
    const rows = new Map<string, PgInsertValue<typeof t>>();
    for (const record of batch) {
      const account = known.get(record.externalId);
      if (account) totals.identityIds.push(account.id); // Includes duplicate/erased receipts for transport erasure.
      if (tombstones.has(record.externalId) || (account && erased.has(account.memberId))) {
        totals.erased++;
        continue;
      }
      if (!account) throw new AttendanceIdentityMissingError();
      const key = JSON.stringify([record.eventId, account.id]);
      if (!rows.has(key))
        rows.set(key, {
          connectionId,
          identityId: account.id,
          ingestRunId,
          eventId: record.eventId,
          spaceId: record.spaceId,
          observedAt: sql`${postgresMicrosecondBound(preciseIsoTimestamp(record.observedAt), 'floor')}::timestamptz`,
          occurredAt: null,
          basis: record.basis,
        });
    }
    if (rows.size) {
      const written = await tx
        .insert(t)
        .values([...rows.values()])
        .onConflictDoNothing()
        .returning({ id: t.id });
      totals.written += written.length;
    }
  }
  totals.identityIds = [...new Set(totals.identityIds)];
  return totals;
}

/** Bounded member history or event roster; current identities follow merges and splits. */
export async function listAttendance(
  tx: TenantTx,
  input: ListAttendanceInput,
): Promise<ListAttendanceOutput> {
  const options = ListAttendanceInput.parse(input);
  if (options.connection) {
    const [connection] = await tx
      .select({ id: schema.connections.id, kind: schema.connections.kind })
      .from(schema.connections)
      .where(eq(schema.connections.id, options.connection));
    if (!connection) throw new ConnectionNotFoundError(options.connection);
    // An empty roster with Circle's coverage text would read as nobody attending.
    if (connection.kind !== 'circle')
      throw new RequestRefusedError(
        'USAGE',
        'Attendance confirmations are collected only from Circle connections.',
      );
  }
  if (options.member_id) options.member_id = await resolveMemberId(tx, options.member_id);
  const rows = options.member_id
    ? (
        await tx.execute<Awaited<ReturnType<typeof attendanceReadQuery>>[number]>(
          memberAttendanceReadQuery(tx, options),
        )
      ).rows
    : await attendanceReadQuery(tx, options);
  const page = rows.slice(0, options.limit);
  return {
    records: page.map((r) => ({
      id: r.id,
      memberId: r.memberId,
      identityId: r.identityId,
      connectionId: r.connectionId,
      name: r.name,
      eventId: r.eventId as string,
      spaceId: r.spaceId as string,
      observedAt: preciseIsoTimestamp(r.observedAt),
      occurredAt: null,
      basis: 'circle_attended_live_event_workflow',
    })),
    nextCursor: rows.length > options.limit ? (page.at(-1)?.id ?? null) : null,
    coverage: 'Configured Circle live-event workflows only; occurrence time unavailable.',
  };
}

/** Exposed so query-plan checks exercise the production query. */
export function attendanceReadQuery(tx: TenantTx, options: ListAttendanceInput) {
  const t = schema.attendanceObservations,
    i = schema.identities,
    p = schema.memberProfiles;
  return tx
    .select({
      id: t.id,
      memberId: i.memberId,
      identityId: i.id,
      connectionId: t.connectionId,
      eventId: t.eventId,
      spaceId: t.spaceId,
      observedAt: sql<string>`${t.observedAt}::text`,
      name: sql<string | null>`${p.attrs}->>'name'`,
    })
    .from(t)
    .innerJoin(i, and(eq(i.workspaceId, t.workspaceId), eq(i.id, t.identityId)))
    .leftJoin(p, and(eq(p.workspaceId, i.workspaceId), eq(p.memberId, i.memberId)))
    .where(
      and(
        options.connection ? eq(t.connectionId, options.connection) : undefined,
        options.event_id ? eq(t.eventId, options.event_id) : undefined,
        isNull(t.redactedAt),
        notErasureTombstoneSql(sql`${i.memberId}`),
        options.cursor ? gt(t.id, options.cursor) : undefined,
      ),
    )
    .orderBy(t.id)
    .limit(options.limit + 1);
}

/** Bound each current account to one page before combining its event history.
 * The member/identity lookup and identity/id index avoid walking other members'
 * attendance or rescanning an account's full history on every export page.
 */
export function memberAttendanceReadQuery(tx: TenantTx, options: ListAttendanceInput) {
  return sql`
    select a.id, i.member_id as "memberId", i.id as "identityId",
      a.connection_id as "connectionId", a.event_id as "eventId",
      a.space_id as "spaceId", a.observed_at::text as "observedAt", p.attrs->>'name' as name
    from identities i
    cross join lateral (
      select a.id, a.connection_id, a.event_id, a.space_id, a.observed_at
      from attendance_observations a
      where a.workspace_id = i.workspace_id and a.identity_id = i.id
        and a.redacted_at is null
        ${options.connection ? sql`and a.connection_id = ${options.connection}::uuid` : sql``}
        ${options.event_id ? sql`and a.event_id = ${options.event_id}` : sql``}
        ${options.cursor ? sql`and a.id > ${options.cursor}::uuid` : sql``}
      order by a.id limit ${options.limit + 1}
    ) a
    left join member_profiles p on p.workspace_id = i.workspace_id and p.member_id = i.member_id
    where i.workspace_id = ${tx.workspaceId}::uuid and i.member_id = ${options.member_id}::uuid
      ${options.connection ? sql`and i.connection_id = ${options.connection}::uuid` : sql``}
      and ${notErasureTombstoneSql(sql`i.member_id`)}
    order by a.id limit ${options.limit + 1}
  `;
}
