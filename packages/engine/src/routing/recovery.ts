import { TEAMS_USER_ID } from '@ocmgr/core';
/**
 * The backstop for a routing card nothing will ever post.
 *
 * `route.deliver` is what posts a `pending` delivery, initially offered when
 * its row is created. Three things can strand one
 * pending for ever with no job behind it: a crash, a failed pg-boss send or a
 * database blip between the commit that created it and the enqueue that should
 * have followed; `posterFor` failing with something other than an OAuth error
 * (a vault key
 * that will not decrypt, the database gone for the whole retry window), which
 * dead-letters the job and leaves the row as it was; and a worker dying
 * mid-run. Sinks have `sync.retry` for the same shape. This is routing's.
 *
 * Each minute's per-workspace `route.segment_sweep` re-offers what is
 * stranded, and the rules for "stranded" are deliberately narrow:
 *
 * - **pending, not leased**, including a final attempt awaiting settlement, and not a card held for, or
 *   released by, a reconnect (`reconnect-hold.ts` owns those);
 * - **quiet for longer than any live job could be** — untouched for
 *   {@link ROUTING_RECOVER_QUIET_MS}, past pg-boss's one-hour backoff ceiling
 *   and the lease, and past any persisted vendor deadline — so a waiting card is not re-offered
 *   beside the job that will retry it; a re-offer touches the row, so the same
 *   card is offered at most once per quiet window;
 * - **bounded**: {@link ROUTING_RECOVER_BATCH} a minute per workspace;
 * - **age-limited**: a card created more than a day ago is skipped with the
 *   reason instead, for `reconnect-hold.ts`'s reason: a channel flooded with
 *   day-old cards is worse than the cards not arriving;
 * - **gated as a post would be**: a card whose rule is no longer live is
 *   skipped, and a direct message to somebody who is no longer on the team is
 *   skipped before it is offered (the team-only DM rule, `destinations.ts`),
 *   rather than left for `directMessageChannel` to refuse.
 */
import { anyEstimateDisproved, lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, gte, inArray, isNull, lt, lte, notInArray, or, type SQL, sql } from 'drizzle-orm';
import { erasedGuard } from '../erasedGuard.js';
import { RoutingDestinationNotTeamError } from '../errors.js';
import { resolveMemberIds } from '../member-resolution.js';
import { notLeased, routingRetryDue } from './delivery-state.js';
import { assertDmDestinationIsTeam } from './destinations.js';
import { ROUTING_STALE_AFTER_MS, skipWaiting } from './reconnect-hold.js';
import {
  MAX_DELIVERY_ATTEMPTS,
  ROUTING_DESTINATION_UNCONFIRMED,
  ROUTING_RECONNECT_ERROR,
  ROUTING_RELEASED,
} from './shared.js';

/** Untouched for this long, and past its vendor deadline, a pending card may need recovery. */
export const ROUTING_RECOVER_QUIET_MS = 75 * 60_000;
/** Stranded cards one workspace re-offers per sweep. */
export const ROUTING_RECOVER_BATCH = 100;

export const ROUTING_STRANDED_STALE =
  'not posted: nothing delivered it within a day, and a day-old card is not posted late';
export const ROUTING_STRANDED_RULE_STOPPED =
  'not posted: its rule was switched off or archived before it could be delivered';

/**
 * The recent stranded cards to offer `route.deliver` again, oldest first, after
 * skipping those no longer wanted. Old-row cleanup advances a bounded cursor.
 * The caller enqueues inside its tenant callback, but pg-boss commits on a
 * separate connection. A thrown enqueue rolls the touch back; an orphan job
 * completes without a row, and this sweep re-offers committed rows without jobs.
 */
export async function strandedDeliveries(
  tx: TenantTx,
  now: Date,
  limit = ROUTING_RECOVER_BATCH,
): Promise<string[]> {
  await lockWorkspace(tx, 'exclusive', 'routing.recover');
  const d = schema.deliveries;
  const stranded = and(
    eq(d.status, 'pending'),
    or(isNull(d.error), notInArray(d.error, [ROUTING_RECONNECT_ERROR, ROUTING_RELEASED])),
    notLeased(now),
    routingRetryDue(now),
    lte(d.attempts, MAX_DELIVERY_ATTEMPTS),
    lt(d.updatedAt, new Date(now.getTime() - ROUTING_RECOVER_QUIET_MS)),
  );
  // The age range can use deliveries_rule_created_idx; historical terminal
  // rows must not be heap-scanned every minute just to find recent pending work.
  const cutoff = new Date(now.getTime() - ROUTING_STALE_AFTER_MS);
  const boundedOwner = await anyEstimateDisproved(
    tx,
    [schema.activityEvents, schema.identities].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'held_owner_sample',
    })),
  );
  const ownerJoins = boundedOwner
    ? sql`left join lateral (
        select a.workspace_id, a.identity_id from activity_events a
        where a.workspace_id = deliveries.workspace_id and a.id = deliveries.activity_id offset 0
      ) a on true
      left join lateral (
        select i.member_id from identities i
        where i.workspace_id = a.workspace_id and i.id = a.identity_id offset 0
      ) i on true`
    : sql`left join activity_events a on a.id = deliveries.activity_id
        left join identities i on i.id = a.identity_id`;
  const select = async (where: SQL | undefined, budget: number) =>
    (
      await tx.execute<{
        id: string;
        connection_id: string | null;
        destination_user_id: string | null;
        member_id: string | null;
        created_at: Date;
        rule_live: boolean;
      }>(sql`
      select deliveries.id, case when deliveries.destination_connection_id = r.destination_connection_id then deliveries.destination_connection_id end as connection_id,
             deliveries.destination_user_id, deliveries.created_at,
             (r.enabled and r.deleted_at is null) as rule_live,
             coalesce(deliveries.member_id, i.member_id) as member_id
        from deliveries join routing_rules r on r.id = deliveries.rule_id
        ${ownerJoins}
       where ${where}
       order by deliveries.created_at, deliveries.id
       limit ${budget}
         for update of deliveries skip locked
    `)
    ).rows;
  const rows = await select(and(stranded, gte(d.createdAt, cutoff)), limit);
  if (rows.length < limit) {
    // No pending/age index exists for old deliveries, so cleanup walks a
    // bounded primary-index page, THEN filters it.
    // Terminal history spends scan budget too; a persisted cursor prevents
    // the same first page from starving everything behind it.
    const [anchor] = await tx
      .select({ id: schema.connections.id })
      .from(schema.connections)
      .where(
        or(
          eq(schema.connections.kind, 'slack'),
          sql`${schema.connections.config}->>'connector'='teams'`,
        ),
      )
      .orderBy(schema.connections.id)
      .limit(1);
    if (anchor) {
      const key = 'ocmgr:routing-stale-cursor';
      const [saved] = await tx
        .select()
        .from(schema.pieceStore)
        .where(and(eq(schema.pieceStore.connectionId, anchor.id), eq(schema.pieceStore.key, key)));
      const cursor = typeof saved?.value === 'string' ? saved.value : null;
      const budget = limit - rows.length;
      const page = (
        await tx.execute<{ id: string }>(sql`
        select id from deliveries
        where workspace_id = ${tx.workspaceId}::uuid
          ${cursor ? sql`and id > ${cursor}::uuid` : sql``}
        order by id limit ${budget}
      `)
      ).rows;
      const value = page.length === budget ? (page.at(-1)?.id ?? null) : null;
      await tx
        .insert(schema.pieceStore)
        .values({ connectionId: anchor.id, key, value })
        .onConflictDoUpdate({
          target: [
            schema.pieceStore.workspaceId,
            schema.pieceStore.connectionId,
            schema.pieceStore.key,
          ],
          set: { value },
        });
      if (page.length)
        rows.push(
          ...(await select(
            and(
              stranded,
              lt(d.createdAt, cutoff),
              inArray(
                d.id,
                page.map((r) => r.id),
              ),
            ),
            budget,
          )),
        );
    }
  }
  const members = [...new Set(rows.flatMap((r) => (r.member_id === null ? [] : [r.member_id])))];
  const survivors = await resolveMemberIds(tx, members);
  const erased = await erasedGuard(tx, [...members, ...survivors.values()], 'drop');
  const offered: string[] = [];
  const terminal: { id: string; reason: string }[] = [];
  const flushTerminal = async () => {
    if (terminal.length === 0) return;
    const ids = terminal.map((row) => row.id);
    const reason = sql`case ${d.id} ${sql.join(
      terminal.map((row) => sql`when ${row.id}::uuid then ${row.reason}`),
      sql` `,
    )} end`;
    await skipWaiting(tx, inArray(d.id, ids), reason, now, ids);
    terminal.length = 0;
  };
  for (const row of rows) {
    const skip = (reason: string) => {
      terminal.push({ id: row.id, reason });
    };
    if (
      row.member_id === null ||
      erased.has(row.member_id) ||
      erased.has(survivors.get(row.member_id) ?? row.member_id)
    ) {
      skip('not posted: the member was erased before this could be delivered');
      continue;
    }
    if (new Date(row.created_at).getTime() < now.getTime() - ROUTING_STALE_AFTER_MS) {
      skip(ROUTING_STRANDED_STALE);
      continue;
    }
    if (!row.rule_live) {
      skip(ROUTING_STRANDED_RULE_STOPPED);
      continue;
    }
    if (row.connection_id === null) {
      skip(ROUTING_DESTINATION_UNCONFIRMED);
      continue;
    }
    if (row.destination_user_id !== null) {
      // Keep preceding terminal events visible before each fresh team check.
      // Team/trust reads remain per destination and are never cached here.
      await flushTerminal();
      try {
        await assertDmDestinationIsTeam(tx, row.connection_id, row.destination_user_id);
      } catch (error) {
        if (!(error instanceof RoutingDestinationNotTeamError)) throw error;
        skip(
          `not posted: ${TEAMS_USER_ID.test(row.destination_user_id) ? 'Teams' : 'Slack'} user ${row.destination_user_id} is no longer on your team, and a rule only direct-messages your team`,
        );
        continue;
      }
    }
    offered.push(row.id);
  }
  await flushTerminal();
  if (offered.length > 0)
    await tx
      .update(d)
      .set({ updatedAt: now })
      .where(
        sql`${d.id} in (${sql.join(
          offered.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`,
      );
  return offered;
}
