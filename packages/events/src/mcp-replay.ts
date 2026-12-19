import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, getTableColumns, isNull, sql } from 'drizzle-orm';
import { decodePosition, getEvent, listEvents, positionAfter } from './log.js';
import { McpEventError } from './mcp-callback.js';
import { mcpEventEnvelope, mcpEventMatches } from './mcp-catalogue.js';
import { acceptMcpOnce, mcpOnceAllowed, usesMemberReservation } from './mcp-once.js';
import { mcpCreationState } from './mcp-settlement.js';
import { mcpSubscriptionAuthorized } from './mcp-subscriptions.js';
import { mcpAcknowledgements, mcpLiveEventId, mcpTenantId } from './mcp-tenant.js';
import { publishTracked } from './outbox-publish.js';
import type { EventsClient } from './outpost.js';
import type { TenantRunner } from './publish.js';
import { agentPseudonymous } from './settings.js';
import { reportingReference } from './workflow-dispatch.js';

export const MCP_REPLAY_LIMIT = 100;
export async function mcpHead(tx: TenantTx) {
  return (await listEvents(tx, { limit: 1 })).events[0]?.position ?? '0';
}
export function validateMcpCursor(cursor: string) {
  try {
    return decodePosition(cursor);
  } catch {
    throw new McpEventError(-32602, 'Invalid event replay cursor');
  }
}

/** Attempts cannot precede event creation. Use commit order for the watermark,
 * but the oldest creation time beyond it for Outpost's attempt-time lower bound.
 * A late-committing transaction can contain an older event than the cursor.
 */
export async function mcpAcknowledgementSince(
  run: TenantRunner,
  cursors: string[],
  now = new Date(),
) {
  const cursor = cursors.reduce((min, c) => (positionAfter(min, c) ? c : min), cursors[0] ?? '0');
  const p = decodePosition(cursor);
  /*
   * Everything after the position, split the way `listEvents` pages it
   * (log.ts): the rest of the position's own commit on
   * `outbound_events_commit_idx`, every later commit through the seq range on
   * `event_commits_workspace_seq_key`, and, only from a seq-0 position, the
   * pre-0161 rows on `outbound_events_history_idx`. One row comparison over
   * `coalesce(c.seq, 0)` was a filter on a join of the whole event log, read
   * on every MCP subscription reconcile however recent the cursor.
   */
  const after = sql`(e.occurred_at, e.id) > (${p.at}::timestamptz, ${p.id}::uuid)`;
  // A subscription that has never replayed rests at '0', before everything:
  // the oldest event of all, one step down `outbound_events_sink_walk_idx`.
  const result = await run((tx) =>
    tx.execute<{ since: string | null }>(
      cursor === '0'
        ? sql`select min(created_at)::text as since from outbound_events`
        : sql`
    select min(since)::text as since from (
      select min(e.created_at) as since from outbound_events e
      where e.commit_id = (select c.id from event_commits c where c.seq = ${p.seq}::bigint)
        and ${after}
      union all
      select min(e.created_at) from event_commits c
      join outbound_events e on e.workspace_id = c.workspace_id and e.commit_id = c.id
      where c.seq > ${p.seq}::bigint
      ${
        p.seq === '0'
          ? sql`union all
      select min(e.created_at) from outbound_events e where e.commit_id is null and ${after}`
          : sql``
      }
    ) parts`,
    ),
  );
  const oldest = result.rows[0]?.since;
  return new Date(
    Math.max(now.getTime() - 30 * 86400_000, oldest ? new Date(oldest).getTime() : now.getTime()),
  );
}

// Acknowledgements belong to Outpost; commit-ordered replay belongs to OCMGR.
// Remote reads and dispatches always happen outside transactions and row locks.
export async function replayMcpEvents(
  run: TenantRunner,
  subscription: typeof schema.mcpSubscriptions.$inferSelect,
  client: EventsClient,
  requestedCursor: string,
  publicUrl: string,
  maxAgeMs?: number,
  now = new Date(),
  acknowledgements?: Awaited<ReturnType<typeof mcpAcknowledgements>>,
  dispatch: boolean | 'settled-replay' = true,
): Promise<{ cursor: string; truncated: boolean }> {
  validateMcpCursor(requestedCursor);
  const tenant = mcpTenantId(subscription.workspaceId, subscription.principal);
  const attempts =
    acknowledgements ??
    (await mcpAcknowledgements(
      client,
      tenant,
      subscription.id,
      await mcpAcknowledgementSince(run, [requestedCursor], now),
    ));
  // SEP-3415 treats 410 and 413 as abandoned for this delivery. They
  // remain failed attempts, but a refresh must neither block nor retry them.
  const forDestination = attempts.filter((a) => a.destinationId === subscription.id);
  const settled = new Set(
    forDestination
      .filter((a) => a.status === 'success' || a.code === '410' || a.code === '413')
      .map((a) => a.eventId),
  );
  const plan = await run(async (tx) => {
    const [current] = await tx
      .select()
      .from(schema.mcpSubscriptions)
      .where(eq(schema.mcpSubscriptions.id, subscription.id));
    if (!current || current.expiresAt <= now || !(await mcpSubscriptionAuthorized(tx, current.id)))
      return { cursor: requestedCursor, truncated: false, events: [], more: false };
    const cursor =
      current.replayCursor && positionAfter(current.replayCursor, requestedCursor)
        ? current.replayCursor
        : requestedCursor;
    const position = validateMcpCursor(cursor);
    let truncated = cursor !== '0' && !(await getEvent(tx, position.id));
    const head = await mcpHead(tx);
    const page = await listEvents(tx, {
      after: cursor,
      topic: current.eventName,
      limit: MCP_REPLAY_LIMIT,
    });
    let watermark = cursor;
    let pending = false;
    const events: { id: string; reserveMember: boolean }[] = [];
    for (const event of page.events) {
      const row = await getEvent(tx, event.id);
      if (!row) {
        truncated = true;
        continue;
      }
      const settlement = await mcpCreationState(tx, row.id, now);
      if (settlement === 'pending') {
        pending = true;
        continue;
      }
      const envelope = await mcpEventEnvelope(
        tx,
        row,
        publicUrl,
        watermark,
        tenant,
        current.arguments,
        await agentPseudonymous(tx),
      );
      const self =
        current.arguments.skip_self !== false &&
        !!current.clientId &&
        row.actorClient === current.clientId;
      const tooOld = maxAgeMs !== undefined && row.occurredAt.getTime() < now.getTime() - maxAgeMs;
      if (row.redactedAt) truncated = true;
      if (
        settlement === 'suppressed' ||
        !(await mcpOnceAllowed(tx, current, row)) ||
        row.redactedAt ||
        tooOld ||
        self ||
        !mcpEventMatches(current.eventName, current.arguments, envelope.data) ||
        settled.has(envelope.eventId) ||
        settled.has(mcpLiveEventId(tx.workspaceId, row.id, tenant, current.id)) ||
        settled.has(`mcp.${tx.workspaceId}.${row.id}.${current.id}`)
      ) {
        if (!pending) watermark = event.position;
      } else {
        pending = true;
        if (
          dispatch !== 'settled-replay' ||
          (row.topic === 'member.created' &&
            (
              await tx.execute(
                sql`select 1 from outbound_events where id = ${row.id} and created_at <
                    (select created_at from mcp_subscriptions where id = ${current.id})`,
              )
            ).rows.length > 0)
        )
          events.push({ id: row.id, reserveMember: usesMemberReservation(current, row) });
      }
    }
    if (!pending && !page.nextCursor) watermark = head;
    // Compare-and-set prevents two refreshes/sweeps from moving the watermark backwards.
    await tx
      .update(schema.mcpSubscriptions)
      .set({ replayCursor: watermark })
      .where(
        and(
          eq(schema.mcpSubscriptions.id, current.id),
          current.replayCursor === null
            ? isNull(schema.mcpSubscriptions.replayCursor)
            : eq(schema.mcpSubscriptions.replayCursor, current.replayCursor),
        ),
      );
    return { cursor: watermark, truncated, events, more: !!page.nextCursor };
  });
  if (plan.more && !plan.events.length && positionAfter(plan.cursor, requestedCursor)) {
    const next = await replayMcpEvents(
      run,
      subscription,
      client,
      plan.cursor,
      publicUrl,
      maxAgeMs,
      now,
      attempts,
      dispatch,
    );
    return { ...next, truncated: plan.truncated || next.truncated };
  }
  if (dispatch)
    for (const { id, reserveMember } of plan.events) {
      const sent = await publishTracked(run, client, tenant, () =>
        run(async (tx) => {
          // Once-per-member is part of the immutable subscription ID. Take its
          // graph fence before the event row, in erasure order, then commit before I/O.
          if (reserveMember) await lockWorkspace(tx, 'exclusive', 'mcp.replay');
          await tx.execute(sql`select id from outbound_events where id = ${id} for update`);
          const [current] = await tx
            .select({
              ...getTableColumns(schema.mcpSubscriptions),
              existedAtEvent: sql<boolean>`${schema.mcpSubscriptions.createdAt} <= (select created_at from outbound_events where id = ${id})`,
            })
            .from(schema.mcpSubscriptions)
            .where(eq(schema.mcpSubscriptions.id, subscription.id));
          if (
            !current ||
            current.expiresAt.getTime() <= Math.max(now.getTime(), Date.now()) ||
            !(await mcpSubscriptionAuthorized(tx, subscription.id))
          )
            return null;
          const row = await getEvent(tx, id);
          if (!row || row.redactedAt || (await mcpCreationState(tx, id, now)) !== 'ready')
            return null;
          const liveId = mcpLiveEventId(tx.workspaceId, id, tenant, subscription.id);
          const legacyId = `mcp.${tx.workspaceId}.${id}.${tenant}`;
          const liveAttempt =
            forDestination.find((a) => a.eventId === liveId) ??
            forDestination.find((a) => a.eventId === legacyId);
          const replayId = `mcp.${tx.workspaceId}.${id}.${subscription.id}`;
          const replayAttempt = forDestination.find((a) => a.eventId === replayId);
          // Pre-existing destinations use the live identity even if native publish
          // has not queued their work yet. Replay-first and live-first must agree.
          const existedAtEvent = current.existedAtEvent;
          const transportId =
            liveAttempt?.eventId ?? replayAttempt?.eventId ?? (existedAtEvent ? liveId : replayId);
          const body = await mcpEventEnvelope(
            tx,
            row,
            publicUrl,
            plan.cursor,
            subscription.id,
            subscription.arguments,
            await agentPseudonymous(tx),
          );
          if (
            !mcpEventMatches(current.eventName, current.arguments, body.data) ||
            !(await mcpOnceAllowed(tx, current, row, true))
          )
            return null;
          const reporting = await reportingReference(tx, tenant, subscription.id, id, transportId);
          return {
            id: transportId,
            workspaceId: tenant,
            topic: `mcp.${row.topic}`,
            data: {
              ...body,
              eventId: transportId,
              ...(reporting ? { data: { ...body.data, reporting } } : {}),
            },
            occurredAt: row.occurredAt,
            createdAt: row.createdAtIso,
            destinationId: subscription.id,
            replay: true,
            retryFailed: forDestination.find((a) => a.eventId === transportId)?.status === 'failed',
          };
        }),
      );
      if (sent === null) continue;
      if (subscription.arguments.once_per_member)
        await run((tx) => acceptMcpOnce(tx, subscription.id, id));
    }
  return { cursor: plan.cursor, truncated: plan.truncated };
}
