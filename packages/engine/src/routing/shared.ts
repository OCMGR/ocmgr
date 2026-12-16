/**
 * Routing: rules as data, deliveries as a record, Slack as one injected poster.
 *
 * The shape follows `runBackfill`'s. The engine owns *what* gets routed and
 * *what the message says*; it is handed a `MessagePoster` and never imports a
 * connector, so the whole pipeline can be exercised against a recorded client
 * with no network and no token.
 *
 * The three properties worth stating up front, because they are what make this
 * safe to leave switched on:
 *
 * 1. **Exactly-once is a unique constraint, not a discipline.** Every delivery
 *    is `(rule_id, activity_id)`, so a webhook delivered three times, a
 *    backfill re-reading a page and two workers racing all converge on one row
 *    and one post. What is left is a *window*: `chat.postMessage` returns, and
 *    the process dies before the row is marked `sent`. The retry then posts
 *    again. That window is milliseconds wide and it is documented and measured
 *    in `https://ocmgr.com/docs/routing/rules` rather than papered over, because the alternative —
 *    marking sent *before* posting — turns a crash into a message nobody ever
 *    receives, and a duplicate is a smaller harm than a silence.
 * 2. **The Slack call is outside the transaction.** `deliver` opens a
 *    transaction to claim the delivery, closes it, posts, and opens a second to
 *    record the result. A transaction held across a network call would sit on a
 *    connection for as long as Slack felt like taking, under a 30-second
 *    statement timeout, holding a row lock the whole time.
 * 3. **A failure that retrying cannot fix does not get retried.** A missing
 *    scope, a channel that does not exist, a bot that is not in the channel and
 *    cannot join: these are `skipped`, with the reason on the row and visible
 *    on the rule, rather than six attempts over an hour ending in a dead letter
 *    that says "ratelimited".
 */
import { type SourceKind, TEAMS_CHANNEL_ID, TEAMS_DM_PREFIX, TEAMS_USER_ID } from '@ocmgr/core';

import { schema } from '@ocmgr/db';

import { sql } from 'drizzle-orm';

import { RoutingFilter } from '../routing-match.js';

export const {
  activityEvents,
  auditEvents,
  cardSends,
  connections,
  deliveries,
  dmChannels,
  identities,
  memberProfiles,
  observations,
  routingRules,
  segments,
} = schema;

/** The Slack scope a rule's destination must hold before it can be enabled. */
export const CHAT_WRITE_SCOPE = 'chat:write';

/**
 * The second scope, and only for a rule pointed at a person.
 *
 * `chat:write` posts into a conversation that exists; opening one with somebody
 * who has never spoken to the app is a different permission. Asked for
 * separately so an install that only posts into channels never has to grant it,
 * and so a rule that would need it is refused with the scope named rather than
 * failing at its first delivery.
 */
export const IM_WRITE_SCOPE = 'im:write';

/**
 * Attempts a delivery gets before it is given up on.
 *
 * The counter lives on the row rather than on the job because a `Retry-After`
 * wait is *not* a failed attempt from pg-boss's point of view — the handler
 * re-sends itself and returns successfully — and without a counter of our own a
 * rate-limited channel could keep one delivery in orbit indefinitely.
 */
export const MAX_DELIVERY_ATTEMPTS = 6;

/**
 * How long a worker's hold on a delivery lasts while it posts.
 *
 * The same number as `route.deliver`'s `expireInSeconds`, and deliberately so:
 * the moment pg-boss decides an attempt has taken too long and hands the job to
 * somebody else is the moment the lease that attempt took expires. Longer and a
 * crashed worker would strand a delivery past the retry that should rescue it;
 * shorter and the retry would arrive while the first post was still in flight,
 * which is the duplicate this exists to stop.
 */
export const DELIVERY_LEASE_SECONDS = 120;

/**
 * How far back a merge reaches when it re-labels the cards it has changed.
 *
 * A card is a message in a channel somebody has already read. Editing
 * yesterday's to say who the person turned out to be is the point of keeping
 * `slack_ts`; editing one from March is archaeology — it re-sorts nothing, it
 * notifies nobody, and it spends a Slack call per message on a scroll position
 * no one will return to. Thirty days is the window in which a channel is still
 * being read.
 */
export const RELABEL_WINDOW_DAYS = 30;

/**
 * The two marks a card waiting on a Slack reconnect carries in `error`
 * (routing/reconnect-hold.ts): held, then released by the reconnect. They live
 * here rather than there so `claimDeliveryAttempt` can clear them without the
 * two modules importing each other.
 */
export const ROUTING_RECONNECT_ERROR =
  'The Slack connection needs reconnecting (Settings → Sources); this card posts when it is reconnected.';
/** Held, then released by a reconnect: the next sweep enqueues it. */
export const ROUTING_RELEASED = 'Released by the reconnect; posting on the next sweep.';

/**
 * How far *before* its anchors an event may have occurred and still be routed.
 *
 * `occurred_at` is the source's clock; a rule's `created_at` and a connection's
 * are ours. Two clocks that disagree by a minute would otherwise silently drop
 * the first minute of every new rule — the minute somebody is watching the
 * channel to see whether it worked — and the failure would look exactly like a
 * filter that does not match. Five minutes is wider than any skew worth
 * tolerating and narrow enough that the worst case is a handful of cards.
 *
 * It is also what lets a webhook delayed by an outage through: an event that
 * happened moments before the rule was saved and arrived an hour later still
 * routes, because the question is when it *happened*, and this is the fuzz on
 * that comparison.
 */
export const ROUTING_ANCHOR_GRACE_SECONDS = 300;

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/**
 * Where a rule posts: a room, or one person's DM.
 *
 * A discriminated union rather than "a channel id that might start with a D",
 * because the two are refused for different reasons (`chat:write` against
 * `im:write`), addressed differently (a `C…` is a destination; a `U…` has to be
 * turned into one), and read differently on a screen — `#support` against
 * `@ada`.
 */
export type RoutingDestination =
  | {
      kind: 'channel';
      connectionId: string;
      connectionName?: string;
      channelId: string;
      channelName?: string;
    }
  | {
      kind: 'user';
      connectionId: string;
      connectionName?: string;
      /** Slack's `U…`/`W…` id. */
      userId: string;
      /** Their handle, for the screen. Cosmetic, as a channel's name is. */
      userName?: string;
      /** The `D…` conversation, once one has been opened. */
      channelId?: string;
    };

/**
 * The event types a segment rule watches (ADR 0036, decision 9), and the
 * outbound topic each one reads. Destinations and sinks consume the same
 * topics.
 */
export const SEGMENT_EVENT_TYPES = ['segment.entered', 'segment.left'] as const;
export type SegmentEventType = (typeof SEGMENT_EVENT_TYPES)[number];
export const SEGMENT_TOPIC: Record<SegmentEventType, string> = {
  'segment.entered': 'segment.member_entered',
  'segment.left': 'segment.member_left',
};

/**
 * How far back a segment rule's sweep looks for transitions it has not posted.
 * A card about somebody who entered a segment yesterday is news; one about last
 * month is not, and a worker that was down for a week should not flood a
 * channel with a week of arrivals when it comes back.
 */
export const SEGMENT_ROUTE_WINDOW_HOURS = 24;

/** The most transitions one sweep turns into deliveries, per rule. */
export const SEGMENT_ROUTE_BATCH = 500;

export interface RoutingRuleView {
  warnings?: string[];
  state?: 'active' | 'paused' | 'draft' | 'disabled' | 'archived';
  referenceLabels?: Record<string, string>;
  id: string;
  name: string;
  /** The source whose activity it watches; absent on a segment rule. */
  source?: SourceKind;
  /** The segment it watches, on a segment rule (ADR 0036, decision 9). */
  segment?: { id: string; name: string };
  member?: { id: string; name?: string };
  eventTypes: string[];
  filter: RoutingFilter;
  destination: RoutingDestination;
  template?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
  /** Deliveries this rule has produced, by status. */
  deliveries: { sent: number; pending: number; failed: number; skipped: number };
  /** The most recent failure or skip, so a broken rule says why on its own row. */
  lastFailure?: { at: string; reason: string };
}

export interface RuleRow {
  member_name: string | null;
  [column: string]: unknown;
  id: string;
  name: string;
  source_kind: SourceKind | null;
  segment_id: string | null;
  segment_name: string | null;
  event_types: string[];
  filter: unknown;
  destination_connection_id: string;
  connection_name: string | null;
  destination_kind: string;
  destination_channel_id: string | null;
  destination_channel_name: string | null;
  destination_user_id: string | null;
  destination_user_name: string | null;
  template: string | null;
  enabled: boolean;
  reply_enabled_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  deleted_at: Date | string | null;
  sent: number;
  pending: number;
  failed: number;
  skipped: number;
  last_failure_at: Date | string | null;
  last_failure_reason: string | null;
}

/** Fields needed to decide a route, without its accumulated delivery history. */
export type RuleConfigurationRow = Pick<
  RuleRow,
  | 'id'
  | 'name'
  | 'source_kind'
  | 'segment_id'
  | 'segment_name'
  | 'event_types'
  | 'filter'
  | 'destination_connection_id'
  | 'connection_name'
  | 'destination_kind'
  | 'destination_channel_id'
  | 'destination_channel_name'
  | 'destination_user_id'
  | 'destination_user_name'
  | 'template'
  | 'enabled'
  | 'created_at'
  | 'updated_at'
  | 'deleted_at'
  | 'reply_enabled_at'
>;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A Slack member id. `U…` for a member, `W…` on an Enterprise Grid org.
 *
 * Checked here because the alternative is discovering at delivery time that
 * somebody pasted a *channel* id, an email address or a display name into the
 * field — three mistakes that all produce `user_not_found` an hour later, in a
 * log, about a card that will never arrive.
 */
export const SLACK_USER_ID = /^[UW][A-Z0-9]{2,}$/;

export function iso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

/**
 * The destination, assembled from the flat columns.
 *
 * `destination_kind` is trusted over the presence of a `U…`, and a `user` row
 * with no user id falls back to the channel arm rather than throwing: this is
 * a *read*, and a row somebody has hand-edited into an impossible state should
 * still be listable so it can be seen and fixed.
 */
export function destinationOf(row: RuleConfigurationRow): RoutingDestination {
  const shared = {
    connectionId: row.destination_connection_id,
    ...(row.connection_name !== null ? { connectionName: row.connection_name } : {}),
  };
  if (row.destination_kind === 'user' && row.destination_user_id !== null) {
    return {
      kind: 'user',
      ...shared,
      userId: row.destination_user_id,
      ...(row.destination_user_name !== null ? { userName: row.destination_user_name } : {}),
      ...(row.destination_channel_id !== null ? { channelId: row.destination_channel_id } : {}),
    };
  }
  return {
    kind: 'channel',
    ...shared,
    channelId: row.destination_channel_id ?? '',
    ...(row.destination_channel_name !== null ? { channelName: row.destination_channel_name } : {}),
  };
}

export function ruleConfigurationView(
  row: RuleConfigurationRow,
): Omit<RoutingRuleView, 'member' | 'deliveries' | 'lastFailure'> {
  // Parsed, not cast: the row is jsonb, and a stored filter missing a clause
  // must come back with the current defaults on it (`not_team`).
  const filter = RoutingFilter.parse(row.filter ?? {});
  return {
    id: row.id,
    name: row.name,
    ...(row.source_kind !== null ? { source: row.source_kind } : {}),
    ...(row.segment_id !== null
      ? { segment: { id: row.segment_id, name: row.segment_name ?? '' } }
      : {}),
    eventTypes: row.event_types,
    // The segment is the column's, and it is said back in the filter the rule
    // was written with, so a rule reads back the shape it was created from.
    filter: row.segment_id !== null ? { ...filter, segment: row.segment_id } : filter,
    destination: destinationOf(row),
    ...(row.template !== null ? { template: row.template } : {}),
    enabled: row.enabled,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(row.deleted_at !== null ? { deletedAt: iso(row.deleted_at) } : {}),
  };
}

export function ruleView(row: RuleRow): RoutingRuleView {
  const configuration = ruleConfigurationView(row);
  const filter = configuration.filter;
  return {
    ...configuration,
    ...(filter.member === undefined
      ? {}
      : {
          member: {
            id: filter.member,
            ...(row.member_name === null ? {} : { name: row.member_name }),
          },
        }),
    deliveries: {
      sent: row.sent,
      pending: row.pending,
      failed: row.failed,
      skipped: row.skipped,
    },
    ...(row.last_failure_at !== null && row.last_failure_reason !== null
      ? { lastFailure: { at: iso(row.last_failure_at), reason: row.last_failure_reason } }
      : {}),
  };
}

/**
 * Evaluation needs configuration only. Counting a rule's complete delivery
 * history on every incoming activity makes ingestion slower as that history
 * grows, even though none of those counts affect matching.
 */
export const RULE_CONFIGURATION_SELECT = sql`
  select r.id, r.name, r.source_kind, r.segment_id, seg.name as segment_name,
         r.event_types, r.filter,
         r.destination_connection_id, c.name as connection_name,
         r.destination_kind, r.destination_channel_id, r.destination_channel_name,
         r.destination_user_id, r.destination_user_name,
         r.template, r.enabled, r.created_at, r.updated_at, r.deleted_at, r.reply_enabled_at::text as reply_enabled_at
  from ${routingRules} r
  left join ${connections} c on c.id = r.destination_connection_id
  left join ${segments} seg on seg.id = r.segment_id
`;

/** Detailed rule reads include labels, delivery counts and the latest failure. */
export const RULE_SELECT = sql`
  select r.id, r.name, r.source_kind, r.segment_id, seg.name as segment_name,
         r.event_types, r.filter,
         -- The cast is on the rule's side so the profile's primary key is
         -- used: this select runs for every candidate rule on every event.
         -- The name is the *surviving* member's: the rule keeps
         -- the id it was made about, and after a merge that id is a tombstone
         -- whose profile is gone or stale, so the chain is followed first —
         -- the walk the evaluator already makes. A rule with no member stops
         -- at the non-recursive term's empty result.
         (with recursive chain(id, next, hops) as (
            select m.id, m.merged_into, 0 from ${schema.members} m
             where m.workspace_id = r.workspace_id and m.id = (r.filter->>'member')::uuid
            union all
            select m.id, m.merged_into, chain.hops + 1 from ${schema.members} m
              join chain on m.id = chain.next
             where m.workspace_id = r.workspace_id and chain.hops < 32
          )
          select mp.attrs->>'name' from chain
            join ${schema.memberProfiles} mp
              on mp.workspace_id = r.workspace_id and mp.member_id = chain.id
           where chain.next is null
           limit 1) as member_name,
         r.destination_connection_id, c.name as connection_name, c.status as connection_status,
         r.destination_kind, r.destination_channel_id, r.destination_channel_name,
         r.destination_user_id, r.destination_user_name,
         r.template, r.enabled, r.created_at, r.updated_at, r.deleted_at, r.reply_enabled_at,
         (select count(*)::int from ${deliveries} d
            where d.rule_id = r.id and d.status = 'sent') as sent,
         (select count(*)::int from ${deliveries} d
            where d.rule_id = r.id and d.status = 'pending') as pending,
         (select count(*)::int from ${deliveries} d
            where d.rule_id = r.id and d.status = 'failed') as failed,
         (select count(*)::int from ${deliveries} d
            where d.rule_id = r.id and d.status = 'skipped') as skipped,
         f.updated_at as last_failure_at, f.error as last_failure_reason
  from ${routingRules} r
  left join ${connections} c on c.id = r.destination_connection_id
  left join ${segments} seg on seg.id = r.segment_id
  left join lateral (
    select d.updated_at, d.error from ${deliveries} d
    where d.rule_id = r.id and d.status in ('failed', 'skipped') and d.error is not null
    order by d.updated_at desc limit 1
  ) f on true
`;

// ---------------------------------------------------------------------------
// Deliveries
// ---------------------------------------------------------------------------

export type DeliveryStatus = 'pending' | 'sent' | 'failed' | 'skipped';

export interface DeliveryView {
  id: string;
  ruleId: string;
  ruleName: string;
  /** The activity it is about; absent on a segment rule's delivery. */
  activityId?: string;
  /** On a segment rule's delivery: who moved, where, and which way (ADR 0036). */
  segment?: { id: string; memberId: string; transition: 'entered' | 'left'; eventId: string };
  status: DeliveryStatus;
  attempts: number;
  /** Empty until a DM's conversation has been opened; a channel rule always has one. */
  channelId: string;
  channelName?: string;
  destinationName?: string;
  /** The person it is addressed to, when the rule names one rather than a channel. */
  userId?: string;
  /** The connection that obtained Slack’s receipt. Older receipts can lack this field. */
  postedConnectionId?: string;
  /** Slack's message timestamp, once it has posted. */
  slackTs?: string;
  /** A permalink-ish reference for the UI; Slack's own archive URL needs the team id. */
  error?: string;
  postedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryRow {
  [column: string]: unknown;
  id: string;
  rule_id: string;
  rule_name: string;
  activity_id: string | null;
  event_id: string | null;
  d_member_id: string | null;
  segment_id: string | null;
  transition: string | null;
  status: DeliveryStatus;
  attempts: number;
  channel_id: string | null;
  channel_name: string | null;
  destination_name: string | null;
  destination_user_id: string | null;
  posted_connection_id: string | null;
  slack_ts: string | null;
  error: string | null;
  posted_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

/*
 * Left joins to the activity, because a segment rule's delivery has none
 * (ADR 0036): who it is about is `d.member_id` there and the activity's
 * account everywhere else, and `coalesce(d.member_id, i.member_id)` is the one
 * spelling every reader below uses for it.
 */
export const DELIVERY_FROM = sql`
  from ${deliveries} d
  join ${routingRules} r on r.id = d.rule_id
  left join ${activityEvents} a on a.id = d.activity_id
  left join ${identities} i on i.id = a.identity_id
`;

/** Historical edits require a posting receipt. Pending sends require the captured
 * connection to still be authorised; a held retarget replaces the whole address. */
export const deliveryConnectionSql = sql`case when d.status = 'sent' then d.posted_connection_id
  when d.destination_connection_id = r.destination_connection_id then d.destination_connection_id end`;

export const ROUTING_DESTINATION_UNCONFIRMED =
  'not posted: the original messaging connection is unknown or the rule moved to another connection';

// A current label or template belongs only to the matching delivery address.
export const sameDeliveryDestination = sql`${deliveryConnectionSql} = r.destination_connection_id
  and d.destination_user_id is not distinct from r.destination_user_id
  and (d.destination_user_id is not null or d.channel_id = r.destination_channel_id)`;

export const DELIVERY_SELECT = sql`
  select d.id, d.rule_id, r.name as rule_name, d.activity_id, d.event_id,
         d.member_id as d_member_id, d.segment_id, d.transition, d.status, d.attempts,
         d.channel_id, case when ${sameDeliveryDestination} then coalesce(r.destination_channel_name, r.destination_user_name) end as channel_name,
         d.destination_user_id,
         case when ${sameDeliveryDestination} and d.destination_user_id is not null then r.destination_user_name
           when ${sameDeliveryDestination} and r.destination_channel_name is not null then '#' || ltrim(r.destination_channel_name, '#') end as destination_name,
         d.posted_connection_id, d.slack_ts, d.error, d.posted_at, d.created_at, d.updated_at
  ${DELIVERY_FROM}
`;

export function deliveryView(row: DeliveryRow): DeliveryView {
  return {
    id: row.id,
    ruleId: row.rule_id,
    ruleName: row.rule_name,
    ...(row.activity_id !== null ? { activityId: row.activity_id } : {}),
    ...(row.event_id !== null && row.segment_id !== null && row.d_member_id !== null
      ? {
          segment: {
            id: row.segment_id,
            memberId: row.d_member_id,
            transition: row.transition === 'left' ? ('left' as const) : ('entered' as const),
            eventId: row.event_id,
          },
        }
      : {}),
    status: row.status,
    attempts: row.attempts,
    channelId: row.channel_id ?? '',
    ...(row.destination_name != null ? { destinationName: row.destination_name } : {}),
    ...(row.channel_name !== null ? { channelName: row.channel_name } : {}),
    ...(row.destination_user_id !== null ? { userId: row.destination_user_id } : {}),
    ...(row.posted_connection_id != null ? { postedConnectionId: row.posted_connection_id } : {}),
    ...(row.slack_ts !== null ? { slackTs: row.slack_ts } : {}),
    ...(row.error !== null
      ? {
          error:
            row.error === ROUTING_RECONNECT_ERROR &&
            (TEAMS_USER_ID.test(row.destination_user_id ?? '') ||
              TEAMS_CHANNEL_ID.test(row.channel_id ?? '') ||
              row.channel_id?.startsWith(TEAMS_DM_PREFIX))
              ? 'Reconnect Microsoft Teams in Settings → Sources to release this card.'
              : row.error,
        }
      : {}),
    ...(row.posted_at !== null ? { postedAt: iso(row.posted_at) } : {}),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}
