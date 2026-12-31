import type { Actor, MessagePoster, SourceKind } from '@ocmgr/core';
import { TEAMS_USER_ID } from '@ocmgr/core';

import type { TenantTx } from '@ocmgr/db';

import { and, eq, sql } from 'drizzle-orm';

import { ROUTING_TEST_COOLDOWN_SECONDS } from '../constants.js';

import {
  LocalDeliveryError,
  RequestRefusedError,
  RoutingDestinationNotTeamError,
  RoutingRuleNotFoundError,
  RoutingTestCooldownError,
  safeFailureReason,
} from '../errors.js';

import { buildRoutingMessage } from '../routing-message.js';

import { assertDmDestinationIsTeam, namesAPerson } from './destinations.js';
import { findRuleRow } from './rules.js';
import {
  auditEvents,
  dmChannels,
  type RoutingRuleView,
  routingRules,
  SLACK_USER_ID,
} from './shared.js';
import {
  type ChannelPacer,
  directMessageChannel,
  postPrepared,
  type TenantRunner,
} from './slack.js';

export interface SendRoutingTestResult {
  dryRun?: boolean;
  wouldSend?: boolean;
  preview?: { text: string; blocks: readonly unknown[] };
  idempotency_replayed?: boolean;
  replayed?: boolean;
  input_differed?: boolean;
  /** Absent for an ad-hoc test, which has no rule. */
  ruleId?: string;
  /** The conversation the message went to — a `C…`, or the `D…` of a DM. */
  channelId: string;
  /** The person, when the test was addressed to one. */
  userId?: string;
  sent: boolean;
  slackTs?: string;
  reason?: string;
}

export interface SendRoutingTestOptions {
  /** Internal outcome classification before safeFailureReason discards error metadata. */
  onFailure?: ((error: unknown) => void) | undefined;
  posterFor(connectionId: string): Promise<{ poster: MessagePoster } | { skip: string }>;
  /** A tenant transaction, for the DM cache and the team gate; see `directMessageChannel`. */
  run?: TenantRunner;
  publicUrl?: string;
  pacer?: ChannelPacer;
  now?: () => Date;
  /** Whoever asked, for the audit row an ad-hoc direct message leaves. */
  actor?: Actor;
}

/**
 * Post one message to a rule's channel, to prove the channel is reachable.
 *
 * The rule's *filter* is deliberately not consulted. The question this answers
 * is "can ocmgr post here at all" — the token, the scope, the bot's
 * membership of the channel — and a test that also had to find a matching event
 * would fail on a quiet workspace for a reason that has nothing to do with what
 * was being tested. What matches is a separate question, and the deliveries
 * list answers it.
 *
 * The card is the real card, built by the real builder against a made-up
 * subject, so what somebody sees in the channel is what routing will actually
 * look like there rather than "Hello from ocmgr".
 *
 * It takes a rule rather than a rule *reference* because posting is not a
 * database operation: the caller reads the rule in its own transaction, closes
 * it, and then talks to Slack. Every surface has a transaction handle of some
 * shape; only the worker has a whole `TenantDb`.
 */
/**
 * Take the right to send a test message for this rule, or say how long to wait.
 *
 * A conditional `UPDATE` rather than a read followed by a write: two agents
 * asking at the same moment must produce one message, and the same reasoning
 * that makes a delivery's claim a compare-and-swap applies to a button that
 * posts into a channel. It is called in the transaction that reads the rule,
 * before anything talks to Slack, so a caller that is refused has cost the
 * channel nothing.
 */
export async function claimRoutingTest(
  tx: TenantTx,
  rule: string,
  now: Date = new Date(),
  cooldownSeconds: number = ROUTING_TEST_COOLDOWN_SECONDS,
): Promise<void> {
  const row = await findRuleRow(tx, rule);
  if (row === undefined) throw new RoutingRuleNotFoundError(rule);
  if (row.deleted_at !== null)
    throw new RequestRefusedError('CONFLICT', 'This routing rule is archived.');
  const since = new Date(now.getTime() - cooldownSeconds * 1000);
  const claimed = await tx
    .update(routingRules)
    .set({ lastTestAt: now })
    .where(
      and(
        eq(routingRules.id, row.id),
        sql`${routingRules.deletedAt} is null`,
        sql`(${routingRules.lastTestAt} is null or ${routingRules.lastTestAt} <= ${since.toISOString()}::timestamptz)`,
      ),
    )
    .returning({ lastTestAt: routingRules.lastTestAt });
  if (claimed.length > 0) return;
  const lastTestAt = (
    await tx
      .select({ at: routingRules.lastTestAt })
      .from(routingRules)
      .where(eq(routingRules.id, row.id))
      .limit(1)
  )[0]?.at;
  const elapsed =
    lastTestAt === null || lastTestAt === undefined
      ? 0
      : Math.floor((now.getTime() - lastTestAt.getTime()) / 1000);
  throw new RoutingTestCooldownError(row.id, Math.max(1, cooldownSeconds - elapsed));
}

/**
 * The card a test sends: the real builder, an invented subject.
 *
 * Shared by the rule test and the ad-hoc one so that what somebody sees in a
 * channel and what they see in a DM are the same card — the point of a test
 * being to show what routing will look like, not to prove a string can be
 * delivered.
 */
export function testMessage(options: {
  now: Date;
  source: string;
  title: string;
  eventType?: string;
  replyHours?: number;
  firstTimeContributor?: boolean;
  place?: string;
  template?: string;
  publicUrl?: string;
}): { text: string; blocks: readonly unknown[] } {
  // The reply rule matches only after the threshold. Give the sample a
  // minute of margin so the displayed time also shows that it qualifies.
  const ageMs = options.replyHours ? options.replyHours * 3_600_000 + 60_000 : 0;
  return buildRoutingMessage({
    sample: true,
    ...(options.firstTimeContributor ? { firstTimeContributor: true } : {}),
    ...(options.replyHours ? { replyHours: options.replyHours } : {}),
    member: {
      id: 'test',
      name: 'Ada Lovelace',
      company: 'Lattice',
      firstSeen: new Date(options.now.getTime() - 400 * 24 * 3600 * 1000).toISOString(),
      identities: [
        { source: 'github', handle: 'ada-l' },
        { source: 'slack', handle: 'ada' },
      ],
    },
    event: {
      type: options.eventType ?? 'issue_opened',
      source: options.source,
      title: options.title,
      ...(options.place !== undefined ? { place: options.place } : {}),
      occurredAt: new Date(options.now.getTime() - ageMs).toISOString(),
    },
    ...(options.publicUrl !== undefined ? { memberUrl: options.publicUrl } : {}),
    ...(options.template !== undefined ? { template: options.template } : {}),
  });
}

/** Use the same sample for previews and sends. The destination is not the event's source. */
export function ruleTestMessage(rule: RoutingRuleView, now: Date, publicUrl?: string) {
  const replyHours = rule.filter.needs_reply?.after_hours;
  return testMessage({
    now,
    source: rule.source ?? (rule.segment ? 'segment' : 'Any source'),
    eventType: rule.eventTypes[0] ?? (rule.source === 'github' ? 'issue_opened' : 'contributed'),
    ...(replyHours ? { replyHours } : {}),
    ...(rule.filter.first_time_contributor ? { firstTimeContributor: true } : {}),
    title:
      rule.segment?.name ??
      (/^Notify \S+ about member [\da-f-]+$/i.test(rule.name)
        ? 'Member notifications'
        : `Test message from the routing rule "${rule.name}"`),
    ...(rule.template ? { template: rule.template } : {}),
    ...(publicUrl ? { publicUrl } : {}),
  });
}

/**
 * Take the right to send *this person* a test message, or say how long to wait.
 *
 * The rule test's compare-and-swap, one row over: `dm_channels` already holds
 * one row per (connection, person) for the conversation cache, and a cooldown
 * on a person is what an ad-hoc test needs — there is no rule to hang one on,
 * and the thing being protected is somebody's direct messages rather than a
 * channel. The row is created if it does not exist, because the first test to
 * a person is also the first time we have heard of them.
 */
export async function claimUserTest(
  tx: TenantTx,
  connectionId: string,
  userId: string,
  now: Date = new Date(),
  cooldownSeconds: number = ROUTING_TEST_COOLDOWN_SECONDS,
): Promise<void> {
  // Before the row is created and before the cooldown is spent: refusing after
  // either would leave a `dm_channels` row for somebody we will never message,
  // and would let a caller burn a community member's cooldown on a request
  // that was never going to be allowed.
  await assertDmDestinationIsTeam(tx, connectionId, userId);
  const since = new Date(now.getTime() - cooldownSeconds * 1000);
  await tx
    .insert(dmChannels)
    .values({ connectionId, userId, lastTestAt: null, createdAt: now, updatedAt: now })
    .onConflictDoNothing({ target: [dmChannels.connectionId, dmChannels.userId] });
  const claimed = await tx
    .update(dmChannels)
    .set({ lastTestAt: now, updatedAt: now })
    .where(
      and(
        eq(dmChannels.connectionId, connectionId),
        eq(dmChannels.userId, userId),
        sql`(${dmChannels.lastTestAt} is null or ${dmChannels.lastTestAt} <= ${since.toISOString()}::timestamptz)`,
      ),
    )
    .returning({ id: dmChannels.id });
  if (claimed.length > 0) return;
  const [row] = await tx
    .select({ at: dmChannels.lastTestAt })
    .from(dmChannels)
    .where(and(eq(dmChannels.connectionId, connectionId), eq(dmChannels.userId, userId)))
    .limit(1);
  const elapsed =
    row?.at === null || row?.at === undefined
      ? 0
      : Math.floor((now.getTime() - row.at.getTime()) / 1000);
  throw new RoutingTestCooldownError(userId, Math.max(1, cooldownSeconds - elapsed));
}

export async function sendRoutingTest(
  rule: RoutingRuleView,
  options: SendRoutingTestOptions,
): Promise<SendRoutingTestResult> {
  if (rule.deletedAt !== undefined)
    throw new RequestRefusedError('CONFLICT', 'This routing rule is archived.');
  const destination = rule.destination;
  const addressed =
    destination.kind === 'user'
      ? { userId: destination.userId, channelId: destination.channelId ?? '' }
      : { channelId: destination.channelId };
  const poster = await options.posterFor(destination.connectionId);
  if ('skip' in poster) {
    return { ruleId: rule.id, ...addressed, sent: false, reason: poster.skip };
  }
  const now = (options.now ?? (() => new Date()))();
  const message = ruleTestMessage(rule, now, options.publicUrl);
  try {
    // A legacy "channel" that is somebody's direct messages is refused exactly
    // as `deliver` skips it: a test is still a message in a person's DMs that
    // never met the team gate.
    if (destination.kind === 'channel' && namesAPerson(destination.channelId)) {
      throw new LocalDeliveryError(
        'channel_is_a_person',
        `${destination.channelId} is a person or a direct message, not a channel; point the rule at the person instead, which only reaches your own team`,
        false,
      );
    }
    // The DM is opened here rather than by the caller, so a rule pointed at a
    // person is tested exactly the way it will be delivered — including the
    // scope failure, which is the thing most worth finding out from a test.
    const channelId =
      destination.kind === 'user'
        ? (
            await directMessageChannel(
              options.run,
              destination.connectionId,
              destination.userId,
              poster.poster,
              () => now,
            )
          ).channelId
        : destination.channelId;
    await options.pacer?.pace(channelId);
    const result = await postPrepared(poster.poster, channelId, async () => {
      if (options.run)
        await options.run(async (tx) => {
          const [current] = await tx
            .select({
              deletedAt: routingRules.deletedAt,
              connectionId: routingRules.destinationConnectionId,
              kind: routingRules.destinationKind,
              userId: routingRules.destinationUserId,
              channelId: routingRules.destinationChannelId,
            })
            .from(routingRules)
            .where(eq(routingRules.id, rule.id));
          if (
            !current ||
            current.deletedAt ||
            current.connectionId !== destination.connectionId ||
            current.kind !== destination.kind ||
            (destination.kind === 'user'
              ? current.userId !== destination.userId
              : current.channelId !== destination.channelId)
          )
            throw new RequestRefusedError(
              'CONFLICT',
              'The routing destination changed before dispatch.',
            );
          if (destination.kind === 'user')
            await assertDmDestinationIsTeam(tx, destination.connectionId, destination.userId);
        });
      return message;
    });
    return { ruleId: rule.id, ...addressed, channelId, sent: true, slackTs: result.ts };
  } catch (err) {
    options.onFailure?.(err);
    // A refusal is not a delivery failure. "Slack was busy" belongs in
    // `reason` with a zero exit; "you may not message this person" is an error
    // the caller has to see as one, on every surface.
    if (err instanceof RoutingDestinationNotTeamError) throw err;
    return {
      ruleId: rule.id,
      ...addressed,
      sent: false,
      reason: safeFailureReason(err),
    };
  }
}

export interface SendUserTestInput {
  connectionId: string;
  /** Slack's `U…`/`W…` id. */
  userId: string;
  /** What the card says it is about; defaults to the source. */
  source?: SourceKind;
}

/**
 * Post one card to a person, with no rule.
 *
 * The question it answers is the one somebody asks before they write a rule at
 * all: *can this instance reach me in Slack?* Requiring a rule first would mean
 * creating one, testing it and deleting it — three writes and a row in the
 * audit trail to answer a question about a token.
 *
 * It is the same card, the same cooldown and the same `admin` scope as the rule
 * test. The cooldown is per (connection, person) rather than per rule, which is
 * the granularity that actually protects somebody's direct messages: two agents
 * with two keys are still two messages arriving in one inbox.
 */
export async function sendUserTest(
  input: SendUserTestInput,
  options: SendRoutingTestOptions,
): Promise<SendRoutingTestResult> {
  const userId = input.userId.trim();
  if (!SLACK_USER_ID.test(userId) && !TEAMS_USER_ID.test(userId)) {
    throw new RequestRefusedError(
      'USAGE',
      `"${userId}" is not a Slack user id or Microsoft Entra object ID. Choose a colleague with \`connection discover\`.`,
    );
  }
  const poster = await options.posterFor(input.connectionId);
  if ('skip' in poster) {
    return { channelId: '', userId, sent: false, reason: poster.skip };
  }
  const now = (options.now ?? (() => new Date()))();
  const message = testMessage({
    now,
    source: input.source ?? 'github',
    title: 'Test message from Datum',
    place: 'a direct message',
    ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
  });
  try {
    const { channelId } = await directMessageChannel(
      options.run,
      input.connectionId,
      userId,
      poster.poster,
      () => now,
    );
    await options.pacer?.pace(channelId);
    const result = await postPrepared(poster.poster, channelId, async () => {
      await options.run?.((tx) => assertDmDestinationIsTeam(tx, input.connectionId, userId));
      return message;
    });
    /*
     * The only send in ocmgr with nothing else to record it.
     *
     * A rule's delivery leaves a `deliveries` row; a rule test names a rule
     * somebody created. This names neither, so without an audit row "who
     * direct-messaged whom, and when" has no answer at all — and it is an
     * `admin`-scope capability that puts a message in a person's inbox. The
     * row goes in after the send, not before: an audit trail of messages that
     * were never sent is worse than none.
     */
    if (options.run !== undefined) {
      const actor: Actor = options.actor ?? { type: 'user' };
      await options.run((tx) =>
        tx.insert(auditEvents).values({
          actorType: actor.type,
          actorId: actor.id ?? null,
          action: 'routing.test_sent',
          subjects: { connectionId: input.connectionId, slackUserId: userId, channelId },
          after: { slackTs: result.ts },
          createdAt: now,
        }),
      );
    }
    return { channelId, userId, sent: true, slackTs: result.ts };
  } catch (err) {
    options.onFailure?.(err);
    if (err instanceof RoutingDestinationNotTeamError) throw err;
    return {
      channelId: '',
      userId,
      sent: false,
      reason: safeFailureReason(err),
    };
  }
}
