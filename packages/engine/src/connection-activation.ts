import { teamsPermissions } from '@ocmgr/core';
/**
 * What a stopped connection holds back, and the one function that lets it go.
 *
 * A connection is stopped when it is paused, disconnected or needs
 * reauthorisation. Work that would reach the source or the far side through it
 * waits, without spending an attempt and without being looked at again on a
 * clock: polling held rows would fill bounded recovery batches with work
 * that cannot run, ahead of everybody else's. A held row's `next_attempt_at`
 * is {@link HELD_UNTIL_ACTIVE}, which no recovery read reaches, and
 * {@link connectionActivated} clears it.
 *
 * Every path that sets a connection's status to `active` calls
 * {@link connectionActivated} in the same transaction, after the status write;
 * `test/connection-activation.test.ts` fails on one that does not. A holder
 * locks the connection row (`for share`) and reads its status in the same
 * transaction before it holds anything, so an activation either commits first
 * (the holder sees `active` and holds nothing) or waits for the holder (and
 * its release, a later statement, sees what was held).
 */
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { STOPPED_DELIVERY } from './constants.js';
import { releaseEnrichmentHolds } from './enrichment-holds.js';
import { wakeFailingPresence } from './presence-wake.js';
import { scopeLosses, verifyScopes } from './routing/readiness.js';
import { releaseHeldRoutes } from './routing/reconnect-hold.js';
import {
  SINK_APP_CREDENTIALS_ERROR,
  SINK_RECONNECT_ERROR,
  SINK_REFUSED_ERASURE_CREDENTIALS_ERROR,
} from './sinks/shared.js';

export {
  HELD_UNTIL_ACTIVE,
  lockedConnectionStatus,
  STOPPED_STATUSES,
} from './connection-status.js';

/** Record the interrupted status with the failure, under the connection row lock.
 * Connection bookkeeping survives decisions archives, which omit audit history.
 * The audit row remains a record; no secret or provider response is recorded.
 */
export async function connectionNeedsReauth(tx: TenantTx, connectionId: string): Promise<void> {
  const [row] = await tx
    .select({ status: schema.connections.status, config: schema.connections.config })
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId))
    .for('no key update');
  if (!row || row.status === 'needs_reauth') return;
  await tx.insert(schema.auditEvents).values({
    actorType: 'system',
    action: 'connection.reauth_required',
    subjects: { connectionId, priorStatus: row.status },
  });
  await tx
    .update(schema.connections)
    .set({
      status: 'needs_reauth',
      config: { ...row.config, _reauthPriorStatus: row.status },
      updatedAt: new Date(),
    })
    .where(eq(schema.connections.id, connectionId));
}

/** An OAuth callback saves a grant even if an operator paused the connection during consent. */
export const statusAfterAuthorization = sql`case when ${schema.connections.status} = 'paused'
  then ${schema.connections.status} else 'active' end`;

/**
 * Release held work when the connection is active. OAuth callbacks also record
 * the scopes actually granted while the connection is paused.
 */
export async function connectionActivated(
  tx: TenantTx,
  connectionId: string,
  options: { grantedScopes?: string[] } = {},
): Promise<{
  inbound: number;
  sinks: number;
  routes: { released: number; skipped: number };
}> {
  // Entry transactions take this before writing the connection. Direct callers
  // must likewise fence before any row locks that precede activation.
  await lockWorkspace(tx, 'exclusive', 'connection.activate');
  // Resolve a pending failure before releasing work. Repeated failures do not replace its
  // original status. A receipt names the exact audit event it resolves, so
  // transaction timestamp ties cannot resurrect an old pause on a later resume.
  const [connection] = await tx
    .select({
      id: schema.connections.id,
      kind: schema.connections.kind,
      config: schema.connections.config,
      status: schema.connections.status,
      detail: schema.connections.lastVerifyDetail,
      losses: schema.connections.scopeLostAt,
    })
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId))
    .for('update');
  // A paused Slack connection can receive new scopes without releasing its deliveries.
  if (
    connection &&
    (connection.kind === 'slack' || connection.config.connector === 'teams') &&
    options.grantedScopes
  ) {
    const detail = {
      ...(typeof connection.detail === 'object' && connection.detail !== null
        ? connection.detail
        : {}),
      details: {
        ...verifyScopes(connection.detail),
        scopes: options.grantedScopes,
        ...(connection.config.connector === 'teams'
          ? teamsPermissions(options.grantedScopes)
          : {
              chatWrite: options.grantedScopes.includes('chat:write'),
              imWrite: options.grantedScopes.includes('im:write'),
            }),
      },
    };
    await tx
      .update(schema.connections)
      .set({
        lastVerifyDetail: detail,
        routingScopeGeneration: sql`${schema.connections.routingScopeGeneration} + 1`,
        scopeLostAt: scopeLosses(connection.detail, detail, connection.losses, new Date()),
      })
      .where(eq(schema.connections.id, connectionId));
  }
  if (connection?.status !== 'active') {
    return { inbound: 0, sinks: 0, routes: { released: 0, skipped: 0 } };
  }
  const pending = (
    await tx.execute<{ id: string; prior_status: string }>(sql`
    select failure.id, failure.subjects->>'priorStatus' as prior_status
    from ${schema.auditEvents} failure
    where failure.action = 'connection.reauth_required'
      and failure.subjects->>'connectionId' = ${connectionId}
      and not exists (select 1 from ${schema.auditEvents} resolved
        where resolved.action = 'connection.reauth_resolved'
          and resolved.subjects->>'failureId' = failure.id::text)
  `)
  ).rows;
  for (const failure of pending) {
    await tx.insert(schema.auditEvents).values({
      actorType: 'system',
      action: 'connection.reauth_resolved',
      subjects: { connectionId, failureId: failure.id, priorStatus: failure.prior_status },
    });
  }
  const priorStatus = connection?.config._reauthPriorStatus;
  if (connection && priorStatus !== undefined) {
    const config = { ...connection.config };
    delete config._reauthPriorStatus;
    await tx
      .update(schema.connections)
      .set({ config })
      .where(eq(schema.connections.id, connectionId));
  }
  if (
    priorStatus === 'paused' ||
    (priorStatus === undefined && pending.some((failure) => failure.prior_status === 'paused'))
  ) {
    await tx
      .update(schema.connections)
      .set({ status: 'paused', updatedAt: new Date() })
      .where(eq(schema.connections.id, connectionId));
    return { inbound: 0, sinks: 0, routes: { released: 0, skipped: 0 } };
  }
  // The sweep parks stopped sources. An OAuth grant or a recovered refresh
  // makes the source ready even when there was no configuration edit.
  await tx
    .update(schema.pieceStates)
    .set({
      nextPollAt: new Date(),
      ...(String(connection.config.connector).startsWith('piece:') ? { lastError: null } : {}),
    })
    .where(eq(schema.pieceStates.connectionId, connectionId));
  // Likewise a presence source backing off after repeated failures.
  await wakeFailingPresence(tx, connectionId);
  const inbound = await tx
    .update(schema.inboundEvents)
    .set({ nextAttemptAt: null })
    .where(
      and(
        eq(schema.inboundEvents.connectionId, connectionId),
        isNull(schema.inboundEvents.dispatchedAt),
        eq(schema.inboundEvents.status, 'received'),
        eq(schema.inboundEvents.error, STOPPED_DELIVERY),
      ),
    )
    .returning({ id: schema.inboundEvents.id });
  const sinks = await tx
    .update(schema.sinkDeliveries)
    .set({ nextAttemptAt: null, lastError: null, updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(schema.sinkDeliveries.status, 'pending'),
        inArray(schema.sinkDeliveries.lastError, [
          SINK_RECONNECT_ERROR,
          SINK_APP_CREDENTIALS_ERROR,
          SINK_REFUSED_ERASURE_CREDENTIALS_ERROR,
        ]),
        inArray(
          schema.sinkDeliveries.sinkId,
          tx
            .select({ id: schema.sinks.id })
            .from(schema.sinks)
            .where(eq(schema.sinks.connectionId, connectionId)),
        ),
      ),
    )
    .returning({ id: schema.sinkDeliveries.id });
  const routes = await releaseHeldRoutes(tx, connectionId, new Date());
  if (connection.kind === 'enrichment') {
    // Enrichment requests belong to the workspace's provider waterfall, not
    // one connection. A resumed or newly added provider can satisfy any hold.
    // Wake in-flight automatic intents too: changing their scheduling lease
    // prevents a pre-activation attempt from parking them after this commit.
    await releaseEnrichmentHolds(tx);
  }
  return { inbound: inbound.length, sinks: sinks.length, routes };
}
