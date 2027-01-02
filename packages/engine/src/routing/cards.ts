import { randomUUID } from 'node:crypto';
import type { Actor, SourceKind } from '@ocmgr/core';
import { MessageDeliveryError, TEAMS_USER_ID } from '@ocmgr/core';
import { lockWorkspace, type TenantTx } from '@ocmgr/db';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { carrierIdentitySql } from '../carriers.js';
import { checkTeamCard, confirmTeamCard } from '../community-actions.js';
import { ROUTING_TEST_COOLDOWN_SECONDS } from '../constants.js';
import { erasedGuard, notErasedIdentitySql } from '../erasedGuard.js';
import {
  MemberCardDestinationError,
  MemberErasedError,
  RequestRefusedError,
  RoutingDestinationNotTeamError,
  RoutingTestCooldownError,
  safeFailureReason,
} from '../errors.js';
import { idempotentPost } from '../idempotency.js';
import { latestMemberClaim, resolveMemberId } from '../member-resolution.js';
import { messageReceiptKey } from '../message-receipt.js';
import { operationsAccess } from '../operations-access.js';
import { previewTransaction } from '../preview.js';
import { activityRefUrl } from '../query.js';
import { locationOf } from '../routing-match.js';
import { buildRoutingMessage, type RoutingMessageSubject } from '../routing-message.js';
import { titleWithFactSql } from '../thread-facts.js';
import {
  assertDmDestinationIsTeam,
  connectionForRouting,
  namesAPerson,
  slackUserIdForEmail,
} from './destinations.js';
import { cardSender, memberCardOf, placeOf, titleOf } from './member-card.js';
import {
  activityEvents,
  auditEvents,
  cardSends,
  identities,
  iso,
  SLACK_USER_ID,
} from './shared.js';
import { directMessageChannel, postPrepared } from './slack.js';
import type { SendRoutingTestOptions } from './test-send.js';

export interface SendMemberCardInput {
  actionId?: string;
  dryRun?: boolean;
  idempotency_key?: string;
  event_id?: string;
  memberId: string;
  connectionId: string;
  /** A channel, as `discover` reports it. Exactly one of this, `userId` and `userEmail`. */
  channelId?: string;
  /** A person — team only, the same rule every DM in this file goes through. */
  userId?: string;
  userEmail?: string;
  /** Selected contribution, distinct from the outbound event used for idempotency. */
  activityId?: string;
  /** One short line of the sender's own, above the "sent by" attribution. */
  note?: string;
}

export interface SendMemberCardResult {
  dryRun?: boolean;
  wouldSend?: boolean;
  preview?: { text: string; blocks: readonly unknown[] };
  idempotency_replayed?: boolean;
  replayed?: boolean;
  input_differed?: boolean;
  memberId: string;
  channelId: string;
  userId?: string;
  sent: boolean;
  slackTs?: string;
  reason?: string;
}

export interface SendMemberCardOptions extends SendRoutingTestOptions {
  /** What the footer calls the sender. Use only a display name, never the audit identifier. */
  senderName?: string;
}

/** A minute held on one member's card, and what it cost to take it. */
export interface MemberCardClaim {
  /** Whose minute: the surviving member, if the id given was tombstoned. */
  memberId: string;
  /**
   * What `last_sent_at` said before the claim — `null` when this is the first
   * card about this person. {@link releaseMemberCard} puts it back.
   */
  previousSentAt: Date | null;
  /**
   * What the claim wrote, which is what proves the claim is still ours when we
   * come to give it back. The Slack call sits outside every transaction and
   * retries a 429 for as long as `Retry-After` asks, so a claim can easily
   * outlive its own minute and be replaced by a later call that really did
   * post.
   */
  claimedAt: Date;
}

/**
 * Take the right to send *this person's* card, or say how long to wait.
 *
 * The rule test's compare-and-swap once more, one table over. The thing being
 * protected here is different from either of the other two: not a rule from
 * being tested and not somebody's direct messages, but a channel from thirty
 * cards about the same person, sent by an agent that read `sent: false` and
 * tried again. So the row is per member, and it is claimed before anything
 * reaches Slack — a caller that is refused has cost the channel nothing.
 *
 * The row is created if it does not exist, because the first send about
 * somebody is also the first time we have had cause to write one down.
 *
 * `sendMemberCard` calls it; no surface needs to. It stays exported because the
 * arithmetic (how long to wait, and a tombstoned id claiming the survivor's
 * minute) is worth testing without posting anything.
 *
 * The claim carries what the row said *before* it, because a claim can be
 * given back: see {@link releaseMemberCard}.
 */
export async function claimMemberCard(
  tx: TenantTx,
  memberId: string,
  now: Date = new Date(),
  cooldownSeconds: number = ROUTING_TEST_COOLDOWN_SECONDS,
): Promise<MemberCardClaim> {
  await lockWorkspace(tx, 'exclusive', 'routing.card.claim');
  // Through `resolveMemberId`, so a tombstoned id sent from a page somebody had
  // open before a merge claims the survivor's cooldown rather than a second one.
  const resolved = await resolveMemberId(tx, memberId);
  // An erased member (ADR 0016) keeps its identities and an empty profile, so
  // without this a card about nobody would still post and leave a card_sends
  // row behind. Refused here, before any row, like every other member write.
  await erasedGuard(tx, [resolved]);
  const since = new Date(now.getTime() - cooldownSeconds * 1000);
  // The row is keyed by member id, and a merge leaves the absorbed id's row
  // behind. A card sent under any id that resolves here holds the minute too.
  const claims = await tx
    .select({ memberId: cardSends.memberId, at: cardSends.lastSentAt })
    .from(cardSends)
    .where(gt(cardSends.lastSentAt, since))
    .orderBy(desc(cardSends.lastSentAt));
  const recent = await latestMemberClaim(tx, resolved, claims);
  if (recent?.at) {
    const elapsed = Math.floor((now.getTime() - recent.at.getTime()) / 1000);
    throw new RoutingTestCooldownError(resolved, Math.max(1, cooldownSeconds - elapsed), 'member');
  }
  await tx
    .insert(cardSends)
    .values({ memberId: resolved, lastSentAt: null, createdAt: now, updatedAt: now })
    .onConflictDoNothing({ target: [cardSends.workspaceId, cardSends.memberId] });
  // What the row said before this claim took it, so a send that never reaches
  // Slack can put it back rather than leaving a minute paid for nothing.
  const [before] = await tx
    .select({ at: cardSends.lastSentAt })
    .from(cardSends)
    .where(eq(cardSends.memberId, resolved))
    .limit(1);
  const claimed = await tx
    .update(cardSends)
    .set({ lastSentAt: now, updatedAt: now })
    .where(
      and(
        eq(cardSends.memberId, resolved),
        sql`(${cardSends.lastSentAt} is null or ${cardSends.lastSentAt} <= ${since.toISOString()}::timestamptz)`,
      ),
    )
    .returning({ id: cardSends.id });
  if (claimed.length > 0)
    return { memberId: resolved, previousSentAt: before?.at ?? null, claimedAt: now };
  const [row] = await tx
    .select({ at: cardSends.lastSentAt })
    .from(cardSends)
    .where(eq(cardSends.memberId, resolved))
    .limit(1);
  const elapsed =
    row?.at === null || row?.at === undefined
      ? 0
      : Math.floor((now.getTime() - row.at.getTime()) / 1000);
  throw new RoutingTestCooldownError(resolved, Math.max(1, cooldownSeconds - elapsed), 'member');
}

/**
 * Give the minute back, because nothing was posted.
 *
 * The cooldown exists to stop thirty cards about one person arriving in a
 * channel — so a call that put no card anywhere has nothing to be sorry for,
 * and holding the minute against it only means an agent that reads
 * `sent: false`, fixes what was wrong and tries again is told to wait sixty
 * seconds by a rule about flooding. `last_sent_at` goes back to what it said
 * before the claim rather than to null: it is the record of when a card was
 * last actually *sent*, and the value it held was already outside the window.
 *
 * **It is a compare-and-swap, like the claim it undoes**. The Slack call is
 * outside every transaction and the client sleeps out a 429's
 * `Retry-After` up to three times, so a send can take minutes: by the time it
 * gives up, the window it claimed may have elapsed and a *second* call may
 * have claimed it and actually posted a card. A blind write then erases that
 * card from the record — `card_sends` is what "when was one last sent" means —
 * and hands the next caller an instant claim inside a minute in which somebody
 * did receive one. So the update only fires while the row still holds the
 * value the claim wrote; if it holds anything else the minute is not ours to
 * give back, and the caller is told nothing, because nothing is wrong.
 */
export async function releaseMemberCard(
  tx: TenantTx,
  claim: MemberCardClaim,
  now: Date = new Date(),
): Promise<void> {
  await tx
    .update(cardSends)
    .set({ lastSentAt: claim.previousSentAt, updatedAt: now })
    .where(and(eq(cardSends.memberId, claim.memberId), eq(cardSends.lastSentAt, claim.claimedAt)));
}

/**
 * Re-point a claim at the member the card is actually about.
 *
 * The claim and the card are read in separate transactions, with credential
 * and network waits between them, so a split can commit in between and move
 * the requested account to somebody else. Called inside the transaction that
 * prepares the card, under the same graph fence, so the card, the cooldown
 * and the record all name one member and no lock is held across the post.
 * Refused with the usual cooldown error when that member's minute is taken;
 * the transaction then rolls back and the original claim is still the one to
 * give back.
 */
async function moveMemberCardClaim(
  tx: TenantTx,
  claim: MemberCardClaim,
  memberId: string,
  clock: () => Date,
): Promise<MemberCardClaim> {
  if (memberId === claim.memberId) return claim;
  // The wait for credentials or a posting slot may have taken the whole minute.
  const now = clock();
  await releaseMemberCard(tx, claim, now);
  return claimMemberCard(tx, memberId, now);
}

/**
 * The card for one member, with no delivery and no rule behind it.
 *
 * A member introduction leads with the profile. A selected contribution
 * leads with the event. The legacy join fallback still carries source metadata
 * for callers, but noActivity keeps it out of the rendered card.
 *
 * It reads the same way `loadDeliverySubject` does and for the same reason:
 * attribute by attribute, never through `getMember`'s profile group, so no
 * address can reach a channel (ADR 0007).
 */
export async function loadMemberCard(
  tx: TenantTx,
  memberId: string,
  options: { publicUrl?: string; footer?: string; activityId?: string } = {},
): Promise<RoutingMessageSubject> {
  // Credentials are loaded after the cooldown claim and can await I/O. Fence
  // this actual snapshot too: erasure may have completed since that claim.
  await lockWorkspace(tx, 'exclusive', 'routing.card.load');
  const resolved = await resolveMemberId(tx, memberId);
  await erasedGuard(tx, [resolved]);
  const [event] = (
    await tx.execute<{
      type: string;
      identity_id: string;
      source_kind: SourceKind;
      ref: string | null;
      payload: unknown;
      occurred_at: Date | string;
      fact_title: string | null;
    }>(sql`
      select a.type, a.identity_id, i.source_kind, a.ref, a.payload, a.occurred_at,
             (${titleWithFactSql('a')} #>> '{}') as fact_title
      from ${activityEvents} a
      join ${identities} i on i.id = a.identity_id
      where i.member_id = ${resolved}::uuid
        ${options.activityId === undefined ? sql`and a.occurred_at <= now()` : sql`and a.id = ${options.activityId}::uuid`}
        and ${notErasedIdentitySql(sql`i.id`)}
      order by a.occurred_at desc
      limit 1
    `)
  ).rows;

  if (options.activityId !== undefined && event === undefined) {
    throw new RequestRefusedError('USAGE', 'activity_id must belong to this member after merges');
  }
  const person = await memberCardOf(
    tx,
    resolved,
    options.activityId ? event?.identity_id : undefined,
  );
  const [fallback] = await tx
    .select({ source: identities.sourceKind, firstSeen: identities.firstSeen })
    .from(identities)
    .where(
      and(
        eq(identities.memberId, resolved),
        notErasedIdentitySql(sql`${identities.id}`),
        sql`not ${carrierIdentitySql(sql`${identities}`)}`,
      ),
    )
    .orderBy(identities.sourceKind)
    .limit(1);

  // A carrier can date a sighting without giving us an account to name as the source.
  const joinedAt = fallback ? fallback.firstSeen?.toISOString() : person.firstSeen;
  const eventUrl = activityRefUrl(event?.ref ?? null);
  const place =
    event === undefined
      ? undefined
      : placeOf(locationOf(event.source_kind, event.ref, event.payload), event.ref);
  const title =
    event === undefined ? undefined : (titleOf(event.payload) ?? event.fact_title ?? undefined);

  return {
    member: person,
    intent: options.activityId ? 'activity' : 'member',
    ...(event ? {} : { noActivity: true }),
    event:
      event === undefined
        ? {
            type: 'join',
            source: fallback?.source ?? 'self',
            occurredAt: joinedAt ?? new Date().toISOString(),
          }
        : {
            type: event.type,
            source: event.source_kind,
            ...(title !== undefined ? { title } : {}),
            ...(place !== undefined ? { place } : {}),
            occurredAt: iso(event.occurred_at),
            ...(eventUrl !== undefined ? { url: eventUrl } : {}),
          },
    ...(options.publicUrl !== undefined
      ? { memberUrl: `${options.publicUrl.replace(/\/+$/, '')}/members/${resolved}` }
      : {}),
    ...(options.footer !== undefined ? { footer: options.footer } : {}),
  };
}

/**
 * Post one member's card to a channel or to a colleague, on demand.
 *
 * The member page's "Send to Slack": a card about somebody, now, because
 * somebody decided it was worth a colleague's attention — not because a rule
 * matched. Five things make it the same thing routing does rather than a second
 * way to post into a customer's Slack:
 *
 * 1. **It is the real card**, built by the real builder from the graph, with a
 *    footer saying who sent it. A card that arrives because a rule fired needs
 *    no attribution — the channel knows what the rules are. One that arrives
 *    out of nowhere does.
 * 2. **A person destination must be team.** `directMessageChannel` applies
 *    `assertDmDestinationIsTeam` on every DM on every surface, and this is no
 *    exception: a message about a community member, to a community member, is
 *    outreach, and outreach is a stated non-goal.
 * 3. **It writes no delivery row.** `deliveries` is unique on (rule, activity)
 *    and is the record of what *routing* did; an ad-hoc send belongs to nobody's
 *    rule and would either need a fake one or would break the constraint that
 *    makes routing exactly-once. The record is an audit row instead.
 * 4. **The Slack call is outside any transaction**, as everywhere else here.
 * 5. **It takes the cooldown itself, and gives it back when nothing was
 *    posted for a fixable reason.** Claiming here enforces the
 *    one-card-per-person-per-minute limit for every caller, after checking the
 *    destination and before anything reaches Slack. A connection with no
 *    token or a DM refused for not being team costs no minute, so the caller
 *    can retry after fixing the cause. A retryable failure keeps the minute
 *    as backoff. Once Slack has taken the card the minute is spent, whatever
 *    fails afterwards.
 */
export async function sendMemberCard(
  input: SendMemberCardInput,
  options: SendMemberCardOptions,
): Promise<SendMemberCardResult> {
  if (!options.run)
    throw new TypeError('sendMemberCard needs a tenant transaction runner to read the member');
  const normalized = {
    ...input,
    note: input.note?.trim() || '',
    ...(input.channelId === undefined ? {} : { channelId: input.channelId.trim() }),
    ...(input.userId === undefined ? {} : { userId: input.userId.trim() }),
    ...(input.userEmail === undefined ? {} : { userEmail: input.userEmail.trim().toLowerCase() }),
  };
  if (input.dryRun) return sendMemberCardOnce(normalized, options, () => {});
  let retryable = false;
  return idempotentPost(
    options.run,
    {
      tool: 'send_member_card',
      key:
        input.idempotency_key ??
        (input.actionId && !input.event_id ? `team-card-${input.actionId}` : undefined),
      eventId: input.event_id,
      actor: options.actor ?? { type: 'system' },
      input: normalized,
    },
    () =>
      sendMemberCardOnce(normalized, options, (error) => {
        retryable = !(error instanceof MessageDeliveryError) || error.retryable;
      }),
    { outcome: (result) => (!result.sent && retryable ? 'retry' : 'complete') },
  );
}
async function sendMemberCardOnce(
  input: SendMemberCardInput,
  options: SendMemberCardOptions,
  onFailure: (error: unknown) => void,
): Promise<SendMemberCardResult> {
  const channelId = input.channelId?.trim();
  let userId = input.userId?.trim();
  const userEmail = input.userEmail?.trim();
  if (
    [channelId, userId, userEmail].filter((value) => value !== undefined).length !== 1 ||
    [channelId, userId, userEmail].some((value) => value === '')
  ) {
    throw new MemberCardDestinationError(
      'send a member card to exactly one destination: channel_id, user_id or user_email',
    );
  }
  // A `U…` or a `D…` passed as the *channel* is still somebody's direct
  // messages — `chat.postMessage` delivers there — and it would arrive without
  // the team gate a person destination goes through.
  if (channelId !== undefined && channelId !== '' && namesAPerson(channelId)) {
    throw new MemberCardDestinationError(
      `"${channelId}" is a person or a direct message, not a channel; send to a person with user_id, which only reaches your own team`,
    );
  }
  if (
    userId !== undefined &&
    userId !== '' &&
    !SLACK_USER_ID.test(userId) &&
    !TEAMS_USER_ID.test(userId)
  ) {
    throw new MemberCardDestinationError(
      `"${userId}" is not a Slack user id or Microsoft Entra object ID. Choose a colleague with \`connection discover\`.`,
    );
  }
  if (options.run === undefined) {
    throw new TypeError('sendMemberCard needs a tenant transaction runner to read the member');
  }
  const run = options.run;
  const binding = input.actionId
    ? {
        id: input.actionId,
        access: operationsAccess(options.actor ?? { type: 'system' }, false, false),
      }
    : null;
  const provider = binding
    ? await run(async (tx) => {
        const conn = await connectionForRouting(tx, input.connectionId);
        if (conn?.kind === 'slack') return 'slack_receipt' as const;
        if (conn?.kind === 'generic' && conn.config.connector === 'teams')
          return 'teams_receipt' as const;
        throw new RequestRefusedError(
          'USAGE',
          'Choose a Slack or Teams connection for a team card.',
        );
      })
    : null;
  if (userEmail !== undefined) {
    userId = await run((tx) => slackUserIdForEmail(tx, input.connectionId, userEmail));
    if (userId === undefined) {
      throw new MemberCardDestinationError(
        'No one on your team has that address on this connection. Sync the roster and check that your sign-in email matches a staff account.',
      );
    }
  }
  const clock = options.now ?? (() => new Date());
  const now = clock();
  if (input.dryRun) {
    const preview = await previewTransaction(run, async (tx) => {
      const claimed = await claimMemberCard(tx, input.memberId, now);
      if (binding) await checkTeamCard(tx, binding.access, binding.id, claimed.memberId);
      if (userId !== undefined) await assertDmDestinationIsTeam(tx, input.connectionId, userId);
      const sender = cardSender(options.senderName);
      const footer = input.note ? `${input.note} — sent by ${sender}` : `Sent by ${sender}`;
      const subject = await loadMemberCard(tx, input.memberId, {
        footer,
        ...(input.activityId === undefined ? {} : { activityId: input.activityId }),
        ...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
      });
      return { id: subject.member.id, message: buildRoutingMessage(subject) };
    });
    const destination = await options.posterFor(input.connectionId);
    return {
      memberId: preview.id,
      channelId: channelId ?? '',
      ...(userId === undefined ? {} : { userId }),
      sent: false,
      dryRun: true,
      wouldSend: !('skip' in destination),
      preview: preview.message,
      ...('skip' in destination ? { reason: destination.skip } : {}),
    };
  }
  // The cooldown, in its own short transaction: a bad destination is refused
  // above without spending anybody's minute.
  let claim = await run(async (tx) => {
    const claim = await claimMemberCard(tx, input.memberId, now);
    if (binding) await checkTeamCard(tx, binding.access, binding.id, claim.memberId);
    if (input.activityId !== undefined) {
      // Validate before credentials or Slack I/O, rolling the claim back on
      // refusal. The subject load checks again after any credential await.
      const [activity] = await tx
        .select({ id: activityEvents.id })
        .from(activityEvents)
        .innerJoin(identities, eq(identities.id, activityEvents.identityId))
        .where(
          and(
            eq(activityEvents.id, input.activityId),
            eq(identities.memberId, claim.memberId),
            notErasedIdentitySql(sql`${identities.id}`),
          ),
        )
        .limit(1);
      if (activity === undefined) {
        throw new RequestRefusedError(
          'USAGE',
          'activity_id must belong to this member after merges',
        );
      }
    }
    return claim;
  });
  /*
   * …and everything below either posts, or hands the minute back.
   *
   * The cooldown is there to stop thirty cards about one person reaching a
   * channel. A connection with no token, a permanent Slack code and a DM
   * refused for not being team all put a card exactly nowhere *and name
   * something the caller can fix*, so charging them the minute means an agent
   * that reads `sent: false`, fixes the cause and tries again is refused by a
   * rule about flooding. `posted` is one of the two lines: once Slack has the
   * card the minute is spent, and a failure after that — the audit row, say —
   * must not give it back.
   *
   * **A retryable failure keeps the minute**. `ratelimited` and `transport_error`
   * name nothing anybody can fix, so "fix the cause and try
   * again" is just "try again" — and this cooldown is the only rate limit
   * there is on `send_member_card`: `ChannelPacer` is built by the worker and
   * by `routing-jobs`, and neither the MCP tool nor the CLI passes one, so
   * `options.pacer?.pace()` is a no-op on every surface a person or an agent
   * calls. Handing the minute back on a 429 turns a loop that reads
   * `sent: false` into an unbounded stream of `chat.postMessage`, which is
   * what extends a Slack rate limit rather than clearing it. The minute is the
   * backoff.
   */
  let posted = false;
  /**
   * Whether this failure is one the caller can do something about. A retryable
   * one is not: it keeps the minute, which is the only backoff on this path.
   */
  const worthRetryingAtOnce = (err: unknown): boolean =>
    !(err instanceof MessageDeliveryError) || !err.retryable;
  const possibleClaims = new Set([claim]);
  const giveBack = async (): Promise<void> => {
    if (posted) return;
    try {
      await run(async (tx) => {
        for (const held of possibleClaims) await releaseMemberCard(tx, held, held.claimedAt);
      });
    } catch {
      // A cooldown that outlives its send is a minute's wait, not a fault
      // worth replacing the caller's own error with.
    }
  };
  // Building the poster reads the credential, and a connection that needs
  // reconnecting throws there rather than returning a skip: still nothing
  // posted, so the minute goes back before the caller hears why.
  let poster: Awaited<ReturnType<SendMemberCardOptions['posterFor']>>;
  try {
    poster = await options.posterFor(input.connectionId);
  } catch (err) {
    await giveBack();
    throw err;
  }
  if ('skip' in poster) {
    await giveBack();
    return {
      memberId: input.memberId,
      channelId: channelId ?? '',
      sent: false,
      reason: poster.skip,
    };
  }
  const actor: Actor = options.actor ?? { type: 'user' };
  const sender = cardSender(options.senderName);
  const note = input.note;
  const footer =
    note === undefined || note === '' ? `Sent by ${sender}` : `${note} — sent by ${sender}`;

  try {
    const conversation =
      userId !== undefined && userId !== ''
        ? (await directMessageChannel(run, input.connectionId, userId, poster.poster, () => now))
            .channelId
        : (channelId as string);
    await options.pacer?.pace(conversation);
    const result = await postPrepared(poster.poster, conversation, async () => {
      const prepared = await run(async (tx) => {
        const subject = await loadMemberCard(tx, input.memberId, {
          footer,
          ...(input.activityId !== undefined ? { activityId: input.activityId } : {}),
          ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
        });
        if (userId !== undefined) await assertDmDestinationIsTeam(tx, input.connectionId, userId);
        if (binding) await checkTeamCard(tx, binding.access, binding.id, subject.member.id);
        // A split since the claim may have moved the account: charge the
        // minute to the member this card is about, under this fence.
        const moved = await moveMemberCardClaim(tx, claim, subject.member.id, clock);
        // A commit can lose its acknowledgement. Remember the claim now so
        // giveBack can release it even if run throws. A rollback leaves no match.
        possibleClaims.add(moved);
        return { message: buildRoutingMessage(subject), claim: moved };
      });
      claim = prepared.claim;
      return prepared.message;
    });
    const sentMemberId = claim.memberId;
    // Slack has it. Whatever happens below, the minute has been spent on a
    // card somebody can see.
    posted = true;
    /*
     * The only record this send leaves, and the reason it has to be written.
     *
     * No rule named it and no delivery row holds it, so without this "who put
     * this person's card in a channel, and when" has no answer at all — and it
     * is an `admin`-scope capability that puts somebody's name in front of a
     * customer's colleagues. After the send rather than before: an audit trail
     * of messages that were never sent is worse than none.
     */
    let auditFailed = false;
    // Retry only this write, in a fresh transaction. The stable id also covers
    // a commit whose acknowledgement was lost, without duplicating the audit.
    // Neither the Slack post nor the cooldown claim belongs inside this loop.
    const audit = {
      id: randomUUID(),
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'routing.card_sent',
      subjects: {
        memberId: sentMemberId,
        ...(input.activityId !== undefined ? { activityId: input.activityId } : {}),
        connectionId: input.connectionId,
        channelId: conversation,
        ...(userId !== undefined && userId !== '' ? { slackUserId: userId } : {}),
      },
      after: { slackTs: result.ts },
      createdAt: now,
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await run((tx) =>
          tx.insert(auditEvents).values(audit).onConflictDoNothing({ target: auditEvents.id }),
        );
        auditFailed = false;
        break;
      } catch {
        auditFailed = true;
        // Database errors can contain the whole rejected row. Log only the
        // operational event and retry status, never the error or card data.
        process.stderr.write(
          `${JSON.stringify({ event: 'routing.card_sent.audit_failed', attempt, willRetry: attempt < 2 })}\n`,
        );
      }
    }
    // A failed local evidence write cannot make an already-posted card retryable.
    let verified = false;
    if (
      binding &&
      provider &&
      result.channelId === conversation &&
      (provider === 'teams_receipt' ? /^\d+$/ : /^\d+\.\d+$/).test(result.ts)
    ) {
      // The address and raw message ID stay in the existing operational records.
      const receipt = messageReceiptKey(input.connectionId, conversation, result.ts);
      for (let n = 0; n < 2 && !verified; n++) {
        verified = await run((tx) =>
          confirmTeamCard(tx, binding.access, binding.id, sentMemberId, provider, receipt),
        ).catch(() => false);
      }
    }
    return {
      ...(binding && !verified
        ? { reason: 'The card was posted but the result could not be linked. Do not resend.' }
        : {}),
      memberId: sentMemberId,
      channelId: conversation,
      ...(userId !== undefined && userId !== '' ? { userId } : {}),
      sent: true,
      slackTs: result.ts,
      ...(auditFailed
        ? {
            reason:
              'The destination accepted the card, but its audit record could not be written. Do not resend.',
          }
        : {}),
    };
  } catch (err) {
    onFailure(err);
    if (worthRetryingAtOnce(err)) await giveBack();
    // A refusal is not a delivery failure: "you may not message this person"
    // has to reach the caller as an error on every surface, while "Slack was
    // busy" is a reason and a zero exit.
    if (
      err instanceof RoutingDestinationNotTeamError ||
      err instanceof MemberErasedError ||
      err instanceof RequestRefusedError ||
      // The account moved to somebody whose card went out within the minute.
      err instanceof RoutingTestCooldownError
    )
      throw err;
    return {
      memberId: input.memberId,
      channelId: channelId ?? '',
      ...(userId !== undefined && userId !== '' ? { userId } : {}),
      sent: false,
      reason: safeFailureReason(err),
    };
  }
}
