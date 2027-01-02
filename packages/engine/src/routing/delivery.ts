import type { MessagePoster, SourceKind } from '@ocmgr/core';
import { MessageDeliveryError } from '@ocmgr/core';
import { lockWorkspace, type TenantDb, type TenantTx } from '@ocmgr/db';
import { and, eq, type SQL, sql } from 'drizzle-orm';
import {
  DeliveryNotFoundError,
  failureSummary,
  LocalDeliveryError,
  RoutingDestinationNotTeamError,
  safeFailureReason,
} from '../errors.js';
import { resolveMemberId } from '../member-resolution.js';
import { activityRefUrl } from '../query.js';
import { locationOf, RoutingFilter } from '../routing-match.js';
import { buildRoutingMessage, type RoutingMessageSubject } from '../routing-message.js';
import { titleWithFactSql } from '../thread-facts.js';
import {
  announceIfTerminal,
  claimDeliveryAttempt,
  deliveryDestination,
  notLeased,
  routingSubjectErased,
  skipDelivery,
  TERMINAL_RETURNING,
} from './delivery-state.js';
import { assertDmDestinationIsTeam, namesAPerson } from './destinations.js';
import { memberCardOf, placeOf, titleOf } from './member-card.js';
import { recordRoutingScopeLoss, routingScopeGeneration } from './readiness.js';
import { holdForReconnect, ROUTING_RECONNECT_ERROR } from './reconnect-hold.js';
import {
  DELIVERY_FROM,
  DELIVERY_LEASE_SECONDS,
  type DeliveryStatus,
  deliveries,
  deliveryConnectionSql,
  iso,
  MAX_DELIVERY_ATTEMPTS,
  RELABEL_WINDOW_DAYS,
  ROUTING_DESTINATION_UNCONFIRMED,
  ROUTING_RELEASED,
  sameDeliveryDestination,
  segments,
} from './shared.js';
import {
  type ChannelPacer,
  directMessageChannel,
  forgetDmChannel,
  postPrepared,
  type TenantRunner,
  updatePrepared,
} from './slack.js';

export interface DeliverOptions {
  poster: MessagePoster;
  /** Captured before the job loads credentials for its poster. */
  scopeGeneration?: number;
  /** Connection used to load this poster’s credentials. */
  connectionId: string;
  /**
   * A tenant transaction, for the DM cache and the team gate. `deliver` falls
   * back to `db.tenant` when it is absent, so a direct message always has one.
   */
  run?: TenantRunner;
  /**
   * This instance's public URL, for the "…in ocmgr" link. Absent on a
   * deployment that has none, and then the card simply has no member link —
   * a link to `localhost` in somebody's Slack is worse than no link.
   */
  publicUrl?: string;
  pacer?: ChannelPacer;
  now?: () => Date;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

export type DeliverOutcome =
  | {
      status: 'sent';
      deliveryId: string;
      slackTs: string;
      attempts: number;
      /**
       * Whose card this is, when what it says changed while it was being
       * posted. The merge that changed it looked for posted cards before this
       * one was on record, so nothing else will edit it.
       */
      outdated?: string;
    }
  | { status: 'skipped'; deliveryId: string; reason: string; attempts: number }
  | { status: 'failed'; deliveryId: string; reason: string; attempts: number }
  /** Slack said to come back later; the caller re-enqueues with this delay. */
  | { status: 'retry_after'; deliveryId: string; seconds: number; attempts: number }
  /** Nothing to do: it has already been sent, or given up on. */
  | { status: 'noop'; deliveryId: string; reason: string; attempts: number };

export interface SubjectRow {
  [column: string]: unknown;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: Date | string | null;
  leased_until: Date | string | null;
  channel_id: string | null;
  /** The person, when this delivery is a DM rather than a channel post. */
  destination_user_id: string | null;
  /** The authorised pending destination or the connection on the posting receipt. */
  destination_connection_id: string | null;
  rule_template: string | null;
  rule_filter: unknown;
  /** Whether the rule that made this delivery is still live; see `deliver`. */
  rule_live: boolean;
  member_id: string;
  activity_id: string | null;
  identity_id: string | null;
  source_kind: SourceKind | null;
  type: string | null;
  ref: string | null;
  payload: unknown;
  occurred_at: Date | string;
  /** A thread root's title from its thread fact, when the root carries none. */
  fact_title: string | null;
  connection_id: string | null;
  /** On a segment delivery: the segment's name and which way the person moved. */
  segment_name: string | null;
  segment_id: string | null;
  transition: string | null;
}

async function loadDeliveryRow(tx: TenantTx, deliveryId: string): Promise<SubjectRow> {
  const [row] = (
    await tx.execute<SubjectRow>(sql`
      select d.status, d.attempts, d.leased_until, d.next_attempt_at, d.channel_id, d.destination_user_id, d.activity_id,
             ${deliveryConnectionSql} as destination_connection_id,
             case when ${sameDeliveryDestination} then r.template end as rule_template,
             case when ${sameDeliveryDestination} then r.filter end as rule_filter,
             (r.enabled and r.deleted_at is null) as rule_live,
             coalesce(d.member_id, i.member_id) as member_id, a.identity_id, i.source_kind, i.connection_id,
             a.type, a.ref, a.payload, coalesce(a.occurred_at, d.created_at) as occurred_at,
             (${titleWithFactSql('a')} #>> '{}') as fact_title,
             seg.name as segment_name, d.segment_id, d.transition
      ${DELIVERY_FROM}
      left join ${segments} seg on seg.id = d.segment_id
      where d.id = ${deliveryId}::uuid
      limit 1
    `)
  ).rows;
  if (row === undefined) throw new DeliveryNotFoundError(deliveryId);
  return row;
}

/**
 * Everything the card shows, for one delivery.
 *
 * The profile is read attribute by attribute — name, company, title — rather
 * than through `getMember`'s `profile` field group, which returns the whole
 * golden record including email addresses. A Slack channel is the least
 * appropriate place in the product for an address to appear, and "we only put
 * some of what we fetched on the card" is a weaker guarantee than not fetching
 * it.
 */
export async function loadDeliverySubject(
  tx: TenantTx,
  deliveryId: string,
  options: { publicUrl?: string } = {},
): Promise<{ subject: RoutingMessageSubject; row: SubjectRow }> {
  const row = await loadDeliveryRow(tx, deliveryId);

  if (row.source_kind === null || row.type === null) {
    /*
     * A segment rule's card (ADR 0036, decision 9): the member card — the
     * same person half every card has, name, company, title, first seen and
     * every other account — under a headline that says which segment they
     * moved in or out of. The segment's name is the one piece of text here a
     * person typed, and it is escaped like everything else. Never message
     * text: there is no activity on this card at all.
     *
     * The delivery stores the member it was made for, and a merge does not
     * rewrite it: an activity card follows the merge through its identity,
     * but this one has none, so it follows the tombstone to the survivor
     * here. Drawn from the tombstone, a card posted or relabelled after the
     * merge would show no accounts and link to a member nobody can open.
     */
    const memberId = await resolveMemberId(tx, row.member_id);
    const person = await memberCardOf(tx, memberId, undefined);
    const subject: RoutingMessageSubject = {
      member: person,
      event: {
        type: row.transition === 'left' ? 'segment.left' : 'segment.entered',
        source: 'segment',
        ...(options.publicUrl && row.segment_id
          ? {
              url: `${options.publicUrl.replace(/\/+$/, '')}/segments?open=${encodeURIComponent(row.segment_id)}`,
            }
          : {}),
        ...(row.segment_name !== null ? { title: row.segment_name } : {}),
        occurredAt: iso(row.occurred_at),
      },
      ...(options.publicUrl !== undefined
        ? { memberUrl: `${options.publicUrl.replace(/\/+$/, '')}/members/${memberId}` }
        : {}),
      ...(row.rule_template !== null ? { template: row.rule_template } : {}),
    };
    return { subject, row };
  }

  const person = await memberCardOf(tx, row.member_id, row.identity_id ?? undefined);

  const location = locationOf(row.source_kind, row.ref, row.payload);
  const filter = RoutingFilter.parse(row.rule_filter ?? {});
  const eventUrl = activityRefUrl(row.ref);
  const place = placeOf(location, row.ref);
  const title = titleOf(row.payload) ?? row.fact_title ?? undefined;

  const subject: RoutingMessageSubject = {
    member: person,
    event: {
      type: row.type,
      source: row.source_kind,
      ...(title !== undefined ? { title } : {}),
      ...(place !== undefined ? { place } : {}),
      occurredAt: iso(row.occurred_at),
      ...(eventUrl !== undefined ? { url: eventUrl } : {}),
    },
    ...(options.publicUrl !== undefined
      ? { memberUrl: `${options.publicUrl.replace(/\/+$/, '')}/members/${row.member_id}` }
      : {}),
    ...(filter.needs_reply ? { replyHours: filter.needs_reply.after_hours } : {}),
    ...(filter.first_time_contributor ? { firstTimeContributor: true } : {}),
    ...(row.rule_template !== null ? { template: row.rule_template } : {}),
  };
  return { subject, row };
}

/**
 * Post one delivery.
 *
 * Three steps, with the post outside the claim and record transactions:
 *
 * 1. claim — read the delivery, bump `attempts`, and stop if it is already
 *    `sent` or out of attempts;
 * 2. post — outside any transaction, paced per channel;
 * 3. record — `sent` with the message's `ts`, or the failure with its reason.
 *
 * The exactly-once window is between 2 and 3.
 */
export async function deliver(
  db: TenantDb,
  workspaceId: string,
  deliveryId: string,
  options: DeliverOptions,
): Promise<DeliverOutcome> {
  const now = options.now ?? (() => new Date());
  const claim = await db.tenant(workspaceId, async (tx) => {
    // The claim admits the delivery; its card is rendered at dispatch.
    await lockWorkspace(tx, 'exclusive', 'routing.deliver.claim');
    const row = await loadDeliveryRow(tx, deliveryId);
    if (row.status === 'sent') {
      return { done: { status: 'noop', reason: 'already sent' } as const, attempts: row.attempts };
    }
    if (row.status === 'failed')
      return {
        done: { status: 'noop', reason: 'failed, and failure is final' } as const,
        attempts: row.attempts,
      };
    if (row.status === 'skipped') {
      return {
        done: { status: 'noop', reason: 'skipped, and skipping is final' } as const,
        attempts: row.attempts,
      };
    }
    /*
     * Erased since the delivery was made (ADR 0016). The card would still
     * carry the person's other accounts by their external ids and a link to
     * the thing they did; somebody who asked to be removed is not announced.
     * Final, like the rule being off: no retry un-erases anybody. Asked
     * before the rule is, so an erased person's card is skipped silently
     * even when its rule has been switched off too: the rule-off skip is
     * announced, and that event would name them.
     */
    if (await routingSubjectErased(tx, row.member_id, row.activity_id)) {
      await tx
        .update(deliveries)
        .set({
          status: 'skipped',
          nextAttemptAt: null,
          error: 'the member was erased before this could be delivered',
          updatedAt: now(),
        })
        // A post already in flight must retain its eventual receipt. Erasure
        // suppresses its announcement; a duplicate cannot finish the row for it.
        .where(
          and(eq(deliveries.id, deliveryId), eq(deliveries.status, 'pending'), notLeased(now())),
        );
      return {
        done: { status: 'noop', reason: 'the member was erased' } as const,
        attempts: row.attempts,
      };
    }
    /*
     * The rule may have been switched off or archived since this delivery was
     * created — a queue that is a minute deep, a rate limit that pushed the
     * job an hour out, a worker that was down. Somebody who turns a rule off
     * means "stop posting", and a card arriving after that is the product
     * ignoring an instruction it was given. The row records why rather than
     * being retried, because no number of retries makes a disabled rule live.
     */
    if (!row.rule_live) {
      const at = now();
      const [updated] = await tx
        .update(deliveries)
        .set({
          status: 'skipped',
          nextAttemptAt: null,
          error: 'the rule was switched off or archived before this could be delivered',
          updatedAt: at,
        })
        // Only from `pending`: a row already `failed` was finished, and
        // announced, by the write that failed it; a job retrying that failure
        // after the rule was switched off must not finish it a second time.
        // And not while another worker holds the lease: that card is being
        // posted, and its poster records how it went.
        .where(and(eq(deliveries.id, deliveryId), eq(deliveries.status, 'pending'), notLeased(at)))
        .returning(TERMINAL_RETURNING);
      await announceIfTerminal(tx, deliveryId, row.member_id, updated, at);
      return {
        done: { status: 'noop', reason: 'the rule is no longer live' } as const,
        attempts: row.attempts,
      };
    }
    if (row.destination_connection_id === null) {
      await skipDelivery(tx, deliveryId, ROUTING_DESTINATION_UNCONFIRMED, now());
      return {
        done: { status: 'noop', reason: ROUTING_DESTINATION_UNCONFIRMED } as const,
        attempts: row.attempts,
      };
    }
    if (options.connectionId !== row.destination_connection_id)
      return { wait: 1, attempts: row.attempts };
    if (await holdForReconnect(tx, deliveryId, row.destination_connection_id, now())) {
      return {
        done: { status: 'noop', reason: ROUTING_RECONNECT_ERROR } as const,
        attempts: row.attempts,
      };
    }
    if (row.next_attempt_at !== null) {
      const remaining = new Date(row.next_attempt_at).getTime() - now().getTime();
      if (remaining > 0) return { wait: Math.ceil(remaining / 1000), attempts: row.attempts };
    }
    const attempts = row.attempts + 1;
    if (attempts > MAX_DELIVERY_ATTEMPTS) {
      const at = now();
      const [updated] = await tx
        .update(deliveries)
        .set({
          status: 'failed',
          nextAttemptAt: null,
          error: `gave up after ${row.attempts} attempts`,
          updatedAt: at,
        })
        // Once: a row already marked `failed` was announced by the write that did it.
        .where(
          and(
            eq(deliveries.id, deliveryId),
            eq(deliveries.status, 'pending'),
            eq(deliveries.attempts, row.attempts),
            notLeased(at),
          ),
        )
        .returning(TERMINAL_RETURNING);
      await announceIfTerminal(tx, deliveryId, row.member_id, updated, at);
      return {
        done: { status: 'noop', reason: 'out of attempts' } as const,
        attempts: row.attempts,
      };
    }
    const claimedAt = now();
    if (!(await claimDeliveryAttempt(tx, deliveryId, row.attempts, claimedAt))) {
      return {
        done: { status: 'noop', reason: 'another worker has claimed it' } as const,
        attempts: row.attempts,
      };
    }
    return {
      memberId: row.member_id,
      channelId: row.channel_id,
      userId: row.destination_user_id,
      connectionId: row.destination_connection_id,
      scopeGeneration:
        options.scopeGeneration ??
        (await routingScopeGeneration(tx, row.destination_connection_id)),
      attempts,
      leasedUntil: new Date(claimedAt.getTime() + DELIVERY_LEASE_SECONDS * 1000),
    };
  });
  if ('wait' in claim)
    return { status: 'retry_after', deliveryId, seconds: claim.wait, attempts: claim.attempts };
  if ('done' in claim) {
    return { status: 'noop', deliveryId, reason: claim.done.reason, attempts: claim.attempts };
  }

  // Whatever we learn about where this went, so the row records it even when
  // the post afterwards fails: a conversation opened is a fact about this
  // delivery, and the next attempt should not open it again.
  let channelId = claim.channelId ?? undefined;
  /** Whether `channelId` came out of the DM cache, and so may be stale. */
  let fromCache = false;
  let memberId = claim.memberId;
  /** The card as it was sent, and whose it is if it already says something else. */
  let said = '';
  let outdated: string | undefined;
  const run: TenantRunner = options.run ?? ((fn) => db.tenant(workspaceId, fn));

  /*
   * Every path out of the post releases the lease. A `Retry-After` especially:
   * the job re-sends itself for a minute's time, and a lease still standing
   * then would refuse the very claim we just arranged.
   */
  const superseded = (): DeliverOutcome => ({
    status: 'noop',
    deliveryId,
    reason: 'another attempt superseded this claim',
    attempts: claim.attempts,
  });
  let scopeRefreshed = false;
  const record = async (
    patch: Omit<Partial<typeof deliveries.$inferInsert>, 'postedAt'> & { postedAt?: SQL },
    lostScope?: 'chatWrite' | 'imWrite',
  ): Promise<boolean> => {
    return db.tenant(workspaceId, async (tx) => {
      // Finalization and its erasure check/event are one graph change. Taking
      // this after UPDATE would reverse the graph -> delivery row lock order.
      await lockWorkspace(tx, 'exclusive', 'routing.deliver.record');
      const at = now();
      if (lostScope) {
        // A stale poster must not overwrite the permissions learned by a
        // newer attempt. All delivery claims share this workspace fence.
        const [owned] = await tx
          .select({ id: deliveries.id })
          .from(deliveries)
          .where(
            and(
              eq(deliveries.id, deliveryId),
              eq(deliveries.status, 'pending'),
              eq(deliveries.attempts, claim.attempts),
              eq(deliveries.leasedUntil, claim.leasedUntil),
            ),
          );
        if (!owned) return false;
        if (
          !(await recordRoutingScopeLoss(
            tx,
            claim.connectionId,
            lostScope,
            at,
            claim.scopeGeneration,
          ))
        ) {
          // The request used an older grant. Release its lease without consuming
          // an attempt; the retry loads fresh credentials. The released marker
          // also lets the sweep recover it if the immediate enqueue is lost.
          scopeRefreshed = true;
          patch = { status: 'pending', error: ROUTING_RELEASED, attempts: claim.attempts - 1 };
        }
      }
      const [updated] = await tx
        .update(deliveries)
        .set({
          leasedUntil: null,
          nextAttemptAt: null,
          ...(channelId !== undefined ? { channelId } : {}),
          ...patch,
          updatedAt: at,
        })
        // An expired post may finish after another worker claimed or released
        // this row. Only the attempt that still owns the lease may settle it.
        .where(
          and(
            eq(deliveries.id, deliveryId),
            eq(deliveries.status, 'pending'),
            eq(deliveries.attempts, claim.attempts),
            eq(deliveries.leasedUntil, claim.leasedUntil),
          ),
        )
        .returning(TERMINAL_RETURNING);
      // Only a terminal write is announced (`announceIfTerminal`): `record`
      // is called for every outcome, including the ones tried again.
      await announceIfTerminal(tx, deliveryId, memberId, updated, at);
      // Under the same fence as the row: any later merge finds this card, and
      // only an earlier one did not. A look that fails must not undo the row,
      // or the card would be posted again: it asks for an edit instead.
      if (updated !== undefined && patch.status === 'sent')
        outdated = await tx
          .transaction((savepoint) =>
            outdatedCard(
              Object.assign(savepoint, { workspaceId }) as TenantTx,
              deliveryId,
              said,
              options,
            ),
          )
          .catch(async () => (await deliveryDestination(tx, deliveryId)).memberId);
      return updated !== undefined;
    });
  };

  let scopeBeingUsed: 'chatWrite' | 'imWrite' = 'imWrite';
  try {
    /*
     * A DM's channel is not known until Slack has been asked. It is asked here,
     * inside the same `try` as the post, so `cannot_dm_bot` and
     * `user_not_found` land as skips with the vendor's own reason rather than
     * as an exception from a different shape of failure — and so the retry
     * classification is written once.
     */
    /*
     * A DM goes through `directMessageChannel` every time, with the team gate
     * it applies, even when the row already carries a `D…` from an earlier
     * attempt: a card held behind a reconnect, then released, may be posting
     * to somebody who has left the team meanwhile.
     */
    if (channelId === undefined || claim.userId !== null) {
      if (claim.userId === null) {
        if (
          !(await record({
            status: 'skipped',
            error: 'this rule has neither a channel nor a person to post to',
          }))
        )
          return superseded();
        return {
          status: 'skipped',
          deliveryId,
          reason: 'the rule has no destination',
          attempts: claim.attempts,
        };
      }
      const opened = await directMessageChannel(
        run,
        claim.connectionId,
        claim.userId,
        options.poster,
        now,
      );
      channelId = opened.channelId;
      fromCache = opened.cached;
    } else if (namesAPerson(channelId)) {
      // A legacy "channel" that is somebody's direct messages never met the
      // team gate, so it is skipped as a rule that cannot work as configured.
      throw new LocalDeliveryError(
        'channel_is_a_person',
        `${channelId} is a person or a direct message, not a channel; point the rule at the person instead, which only reaches your own team`,
        false,
      );
    }
    scopeBeingUsed = 'chatWrite';
    const prepare = () =>
      db.tenant(workspaceId, async (tx) => {
        await lockWorkspace(tx, 'exclusive', 'routing.deliver.prepare');
        const { subject, row } = await loadDeliverySubject(
          tx,
          deliveryId,
          options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl },
        );
        if (
          row.status !== 'pending' ||
          row.attempts !== claim.attempts ||
          row.leased_until === null ||
          new Date(row.leased_until).getTime() !== claim.leasedUntil.getTime()
        )
          throw new LocalDeliveryError(
            'superseded',
            'Another attempt superseded this delivery.',
            false,
          );
        if (!row.rule_live || row.destination_connection_id !== claim.connectionId)
          throw new LocalDeliveryError(
            'rule_changed',
            'The routing rule changed before dispatch.',
            false,
          );
        if (await routingSubjectErased(tx, row.member_id, row.activity_id))
          throw new LocalDeliveryError(
            'member_erased',
            'The member was erased before dispatch.',
            false,
          );
        if (claim.userId !== null)
          await assertDmDestinationIsTeam(tx, claim.connectionId, claim.userId);
        memberId = subject.member.id;
        const message = buildRoutingMessage(subject);
        said = JSON.stringify(message);
        return message;
      });
    await options.pacer?.pace(channelId);
    let result: Awaited<ReturnType<MessagePoster['post']>>;
    try {
      result = await postPrepared(options.poster, channelId, prepare);
    } catch (err) {
      /*
       * A cached conversation that Slack no longer recognises.
       *
       * `channel_not_found` is a permanent code, and for a channel it should
       * be: the id is wrong and no amount of retrying invents the room. For a
       * DM it can also mean the cache is stale — the app was reinstalled
       * against a different team, a workspace was migrated, a row was edited —
       * and treating that as permanent is worse than it sounds, because the
       * bad row survives the skip and poisons *every* later delivery to that
       * person. So: forget it, open a fresh one, post once more. Only from the
       * cache, and only once, so a genuinely unreachable person still ends up
       * skipped after two calls rather than looping.
       */
      if (
        !fromCache ||
        claim.userId === null ||
        !(err instanceof MessageDeliveryError) ||
        (err.code !== 'channel_not_found' && err.code !== 'teams_not_found')
      ) {
        throw err;
      }
      await run((tx) => forgetDmChannel(tx, claim.connectionId, claim.userId as string));
      scopeBeingUsed = 'imWrite';
      const reopened = await directMessageChannel(
        run,
        claim.connectionId,
        claim.userId,
        options.poster,
        now,
        { reopen: true },
      );
      channelId = reopened.channelId;
      await options.pacer?.pace(channelId);
      scopeBeingUsed = 'chatWrite';
      result = await postPrepared(options.poster, channelId, prepare);
    }
    // The window: the message exists in Slack from here, and this row does not
    // say so until the next statement commits.
    if (
      !(await record({
        status: 'sent',
        postedConnectionId: claim.connectionId,
        channelId: result.channelId,
        slackTs: result.ts,
        error: null,
        // An Outcome compares it with memberships, which use the database's clock.
        postedAt: sql`clock_timestamp()`,
      }))
    )
      return superseded();
    const sent = {
      status: 'sent' as const,
      deliveryId,
      slackTs: result.ts,
      attempts: claim.attempts,
    };
    return outdated === undefined ? sent : { ...sent, outdated };
  } catch (err) {
    /*
     * The destination is no longer somebody this rule may message.
     *
     * `skipped`, in the same class as a missing scope: the rule cannot work as
     * configured, and six attempts over an hour will not change who is on the
     * team. It lands on the row and on the rule in Settings, so the answer to
     * "why did my DM rule go quiet" is one `routing deliveries --status
     * skipped` away rather than a silence.
     */
    if (err instanceof RoutingDestinationNotTeamError) {
      if (!(await record({ status: 'skipped', error: err.message }))) return superseded();
      options.log?.('routing: delivery skipped', {
        delivery_id: deliveryId,
        code: 'destination_not_team',
      });
      return {
        status: 'skipped',
        deliveryId,
        reason: err.message,
        attempts: claim.attempts,
      };
    }
    if (err instanceof MessageDeliveryError) {
      if (err.code === 'missing_scope' || err.code === 'teams_reconnect') {
        // post() can also join a channel. Losing that permission says nothing
        // about posting to channels the bot already belongs to.
        const required =
          err.requiredScope ??
          (err.method === 'chat.postMessage'
            ? 'chat:write'
            : err.method === 'conversations.open'
              ? 'im:write'
              : undefined);
        const lost =
          err.code === 'teams_reconnect'
            ? 'chatWrite'
            : required === 'chat:write'
              ? 'chatWrite'
              : required === 'im:write'
                ? 'imWrite'
                : err.method === undefined && required === undefined
                  ? scopeBeingUsed
                  : undefined;
        if (lost) {
          const reason = lost === 'chatWrite' ? ROUTING_RECONNECT_ERROR : safeFailureReason(err);
          if (
            !(await record(
              lost === 'chatWrite'
                ? { error: reason, attempts: claim.attempts - 1 }
                : { status: 'skipped', error: reason },
              lost,
            ))
          )
            return superseded();
          if (scopeRefreshed)
            return {
              status: 'retry_after',
              deliveryId,
              seconds: 1,
              attempts: claim.attempts - 1,
            };
          return lost === 'chatWrite'
            ? { status: 'noop', deliveryId, reason, attempts: claim.attempts - 1 }
            : { status: 'skipped', deliveryId, reason, attempts: claim.attempts };
        }
      }
      if (err.retryAfterSeconds !== undefined) {
        if (
          !(await record({
            error: `rate limited: retrying in ${err.retryAfterSeconds}s`,
            nextAttemptAt: new Date(now().getTime() + err.retryAfterSeconds * 1000),
          }))
        )
          return superseded();
        return {
          status: 'retry_after',
          deliveryId,
          seconds: err.retryAfterSeconds,
          attempts: claim.attempts,
        };
      }
      if (!err.retryable) {
        // Not a failure to retry: a scope that was never granted, a channel
        // that does not exist. `skipped` says "this rule cannot work as
        // configured", which is a different sentence from "Slack was down".
        const reason = safeFailureReason(err);
        if (!(await record({ status: 'skipped', error: reason }))) return superseded();
        options.log?.('routing: delivery skipped', {
          delivery_id: deliveryId,
          code: err.code,
        });
        return {
          status: 'skipped',
          deliveryId,
          reason,
          attempts: claim.attempts,
        };
      }
    }
    // Stored on the row and shown on the rule: a provider's code and status,
    // never its words.
    const reason = safeFailureReason(err);
    const exhausted = claim.attempts >= MAX_DELIVERY_ATTEMPTS;
    if (!(await record({ ...(exhausted ? { status: 'failed' as const } : {}), error: reason })))
      return superseded();
    return { status: 'failed', deliveryId, reason, attempts: claim.attempts };
  }
}

/** The member a card is about, when it would no longer say what was just sent. */
async function outdatedCard(
  tx: TenantTx,
  deliveryId: string,
  said: string,
  options: { publicUrl?: string },
): Promise<string | undefined> {
  const { subject, row } = await loadDeliverySubject(
    tx,
    deliveryId,
    options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl },
  );
  return JSON.stringify(buildRoutingMessage(subject)) === said ? undefined : row.member_id;
}

/** Edits of one card in a pass, when the member keeps changing under it. */
const RELABEL_TRIES = 3;

/**
 * Re-render every message already posted about a member, and edit it in place.
 *
 * The case this exists for: a card said "ada-l" an hour ago and the graph has
 * since learned that ada-l is Ada Lovelace of Lattice. Leaving the card alone
 * would keep the product's stale answer on display in the customer's channel.
 *
 * Only messages that were actually sent are touched, and a failure to edit is
 * logged and counted rather than thrown, so one card cannot stop the rest.
 * `stale` names the members whose cards another pass could put right: until one
 * does, a card names whoever it named before. That is this member, or whoever
 * the card's activity moved to meanwhile.
 */
export async function refreshDeliveriesForMember(
  db: TenantDb,
  workspaceId: string,
  memberId: string,
  options: DeliverOptions & { limit?: number; since?: Date },
): Promise<{ edited: number; failed: number; stale?: string[] }> {
  const since =
    options.since ??
    new Date((options.now ?? (() => new Date()))().getTime() - RELABEL_WINDOW_DAYS * 86_400_000);
  const rows = await db.tenant(
    workspaceId,
    async (tx) =>
      (
        await tx.execute<{
          id: string;
          slack_ts: string;
          channel_id: string;
          destination_user_id: string | null;
          destination_connection_id: string;
        }>(sql`
        select d.id, d.slack_ts, d.channel_id, d.destination_user_id, d.posted_connection_id as destination_connection_id
        ${DELIVERY_FROM}
        where d.status = 'sent' and d.posted_connection_id is not null and d.slack_ts is not null and d.channel_id is not null
          and coalesce(d.member_id, i.member_id) = ${memberId}::uuid
          and d.posted_at >= ${since.toISOString()}::timestamptz
        and d.posted_connection_id = ${options.connectionId}::uuid
        order by d.posted_at desc
        limit ${options.limit ?? 50}
      `)
      ).rows,
  );
  let edited = 0;
  let failed = 0;
  const stale = new Set<string>();
  for (const row of rows) {
    /** Whose card this is, as last read. */
    let owner = memberId;
    try {
      const ref = { channelId: row.channel_id, ts: row.slack_ts };
      let said = '';
      const prepare = () =>
        db.tenant(workspaceId, async (tx) => {
          await lockWorkspace(tx, 'exclusive', 'routing.relabel');
          /*
           * A card in somebody's direct messages is re-rendered only while they
           * are still on the team. An edit carries what the graph has learned
           * since — a name, a company, the other accounts — so editing a card in
           * the DMs of somebody who has left is delivering to them, which the
           * team gate exists to stop (`deliver` asks it on every attempt). The
           * card they already have stays as it was.
           *
           * A legacy *channel* row whose channel is a person (`D…`, `U…`)
           * names nobody the gate could be asked about, so it is not edited
           * at all: `deliver` skips such a rule as `channel_is_a_person`.
           */
          if (row.destination_user_id !== null) {
            await assertDmDestinationIsTeam(
              tx,
              row.destination_connection_id,
              row.destination_user_id,
            );
          } else if (namesAPerson(row.channel_id)) {
            throw new LocalDeliveryError(
              'relabel_withheld',
              'The stored channel names a person.',
              false,
            );
          }
          const loaded = await loadDeliverySubject(tx, row.id, {
            ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
          });
          if (
            loaded.row.status !== 'sent' ||
            loaded.row.destination_connection_id !== row.destination_connection_id ||
            (await routingSubjectErased(tx, loaded.row.member_id, loaded.row.activity_id))
          )
            throw new LocalDeliveryError(
              'relabel_withheld',
              'This delivery can no longer be relabelled.',
              false,
            );
          owner = loaded.row.member_id ?? owner;
          const message = buildRoutingMessage(loaded.subject);
          said = JSON.stringify(message);
          return message;
        });
      // A merge while Slack was answering has a pass of its own, and that one
      // may have edited this card first. Whoever writes last checks last.
      for (let tries = 1; ; tries += 1) {
        await options.pacer?.pace(row.channel_id);
        await updatePrepared(options.poster, ref, prepare);
        const outdated = await db.tenant(workspaceId, (tx) =>
          outdatedCard(tx, row.id, said, options),
        );
        if (outdated === undefined) break;
        owner = outdated;
        if (tries === RELABEL_TRIES) {
          stale.add(owner);
          break;
        }
      }
      edited += 1;
    } catch (err) {
      if (
        err instanceof RoutingDestinationNotTeamError ||
        (err instanceof LocalDeliveryError && err.code === 'relabel_withheld')
      )
        continue;
      failed += 1;
      if (!(err instanceof MessageDeliveryError) || err.retryable) stale.add(owner);
      options.log?.('routing: could not edit a posted message', {
        delivery_id: row.id,
        failure: failureSummary(err),
      });
    }
  }
  return { edited, failed, ...(stale.size > 0 ? { stale: [...stale] } : {}) };
}
