/**
 * The Events API side of the `slack` connector: verify, then turn one event
 * into the same fragments and activities a backfill would have produced.
 *
 * Verification is Slack's documented scheme — `v0=HMAC-SHA256(signing secret,
 * "v0:{timestamp}:{raw body}")` in `X-Slack-Signature`, compared in constant
 * time, with `X-Slack-Request-Timestamp` inside a five-minute window so a
 * captured request cannot be replayed later. The raw body is hashed exactly as
 * received; re-serialising parsed JSON changes the bytes and every signature
 * fails.
 *
 * `providerEventId` carries Slack's `event_id` for durable intake deduplication
 * in `inbound_events` (ADR 0021). Activities also carry the same `externalId`
 * as their backfill counterparts (`msg:<channel>:<ts>`, `reaction:…`), so
 * ingest can deduplicate them on `(connection_id, external_id)`. Observations
 * are append-only and keyed on their value. The five-minute signature window
 * bounds which deliveries reach intake.
 *
 * Events carry channel **ids**, never names, so the `channel` key and the `ref`
 * are the id here. That matches the backfill, which also keys on the id
 * (a channel can be renamed; its id cannot).
 */
import type { ActivityEvent, ConnectorContext, IdentityFragment, WebhookResult } from '@ocmgr/core';
import { apiUserFragments } from './api-parse.js';
import {
  deactivationActivity,
  isPerson,
  parseMessages,
  type SlackMessage,
  type SlackUser,
  slackActivityTime,
} from './parse.js';

import { SlackWebhookError } from './signature.js';

export {
  SIGNATURE_MAX_AGE_S,
  SIGNATURE_VERSION,
  SlackWebhookError,
  signRequest,
  verifySignature,
} from './signature.js';

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

interface UrlVerification {
  type: 'url_verification';
  challenge?: string;
}

interface SlackEvent {
  type?: string;
  subtype?: string;
  user?: string | SlackUser;
  bot_id?: string;
  channel?: string;
  channel_type?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  event_ts?: string;
  reaction?: string;
  item?: { type?: string; channel?: string; ts?: string };
  inviter?: string;
}

interface EventCallback {
  type: 'event_callback';
  event_id?: string;
  team_id?: string;
  event?: SlackEvent;
}

/** Slack names private channel types on messages and joins; reaction items carry only an ID. */
export function slackDeliveryVisibility(
  body: unknown,
  channels?: unknown,
  includeDeleted?: unknown,
  requireArchiveCheck = false,
): 'private' | 'unconfirmed' | 'unselected' | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const { type, event } = body as EventCallback;
  if (type !== 'event_callback' || !event || typeof event !== 'object') return undefined;
  if (
    ['im', 'mpim', 'group', 'G', 'D'].includes(event.channel_type ?? '') ||
    (typeof event.channel === 'string' && event.channel.startsWith('D')) ||
    (typeof event.item?.channel === 'string' && event.item.channel.startsWith('D'))
  )
    return 'private';
  if (event.type === 'team_join' || event.type === 'user_change') {
    if (includeDeleted === false && typeof event.user === 'object' && event.user?.deleted === true)
      return 'unselected';
    return undefined;
  }
  if (Array.isArray(channels)) {
    if (!channels.length) return 'unselected';
    const id = event.channel ?? event.item?.channel;
    // A signed event contains an ID, never the current channel name. The worker
    // resolves names via conversations.info before mapping or discarding the body.
    if (
      typeof id !== 'string' ||
      !channels.some(
        (entry) =>
          typeof entry === 'string' && entry.replace(/^#/, '').toLowerCase() === id.toLowerCase(),
      )
    )
      return 'unconfirmed';
  }
  if (
    (event.type === 'message' && event.channel_type === 'channel') ||
    (event.type === 'member_joined_channel' && event.channel_type === 'C')
  ) {
    // A signed public-channel marker says nothing about whether it is archived.
    return requireArchiveCheck ? 'unconfirmed' : undefined;
  }
  // Reactions name only a channel ID, which cannot establish public visibility.
  // Unknown callback shapes have no reviewed visibility marker either.
  return 'unconfirmed';
}

export function isPrivateSlackDelivery(body: unknown): boolean {
  return slackDeliveryVisibility(body) === 'private';
}

type Ctx = Pick<ConnectorContext, 'connectionId' | 'ingestRunId'> & { now(): string };

const empty: WebhookResult = { fragments: [], activities: [] };

/**
 * One verified event → fragments and activities. Anything we do not subscribe
 * to, or a shape we do not recognise, is an empty result rather than an error:
 * Slack retries a non-2xx three times and then disables the subscription, so an
 * unknown event must never be allowed to look like a failure.
 */
export function parseEvent(
  ctx: Ctx,
  body: unknown,
  options: {
    storeMessageText: boolean;
    teamId?: string | undefined;
    includeDeleted?: boolean;
    /** See `ParseMessageOptions.keepAppPostsByUsers`; only with classification after. */
    keepAppPostsByUsers?: boolean;
  },
): WebhookResult {
  if (typeof body !== 'object' || body === null) return empty;
  const envelope = body as UrlVerification | EventCallback;

  if (envelope.type === 'url_verification') {
    const challenge = (envelope as UrlVerification).challenge;
    return {
      ...empty,
      response: {
        status: 200,
        body: typeof challenge === 'string' ? challenge : '',
        contentType: 'text/plain',
      },
    };
  }
  if (envelope.type !== 'event_callback') return empty;
  const callback = envelope as EventCallback;
  // A signing secret belongs to the Slack *app*, not to a workspace. An app
  // installed into two workspaces signs both with the same key, so a correct
  // signature says "this came from our app" and not "this came from our
  // workspace" — and without this check, workspace B's members would be
  // ingested as workspace A's people, past RLS, because the connection decides
  // the tenant. The body's own `team_id` is never allowed to name the
  // connection; it is only ever compared against what the connection already
  // says it is for.
  const expectedTeam = options.teamId;
  if (!expectedTeam || !callback.team_id || callback.team_id !== expectedTeam) {
    throw new SlackWebhookError(
      'wrong_workspace',
      'Slack data events require a verified workspace matching this connection; connect or verify and set teamId first',
    );
  }
  const event = callback.event;
  const providerEventId =
    typeof callback.event_id === 'string' && callback.event_id.length > 0
      ? { providerEventId: callback.event_id }
      : {};
  if (!event || typeof event !== 'object' || isPrivateSlackDelivery(body))
    return { ...empty, ...providerEventId };

  const fragments: IdentityFragment[] = [];
  const activities: ActivityEvent[] = [];

  switch (event.type) {
    case 'team_join':
    case 'user_change': {
      // Both carry the whole member object, in the `users.list` shape.
      const user = event.user;
      if (
        typeof user === 'object' &&
        user !== null &&
        isPerson(user) &&
        (options.includeDeleted !== false || user.deleted !== true)
      ) {
        fragments.push(
          ...apiUserFragments(
            ctx,
            user,
            options.teamId === undefined ? {} : { teamId: options.teamId },
          ),
        );
        const deactivated = deactivationActivity(ctx, user);
        if (deactivated !== null) activities.push(deactivated);
        if (event.type === 'team_join') {
          activities.push({
            source: 'slack',
            connectionId: ctx.connectionId,
            externalId: `team_join:${user.id}`,
            identityExternalId: user.id,
            type: 'join',
            occurredAt: slackActivityTime(event.event_ts) ?? ctx.now(),
            payload: {},
            ingestRunId: ctx.ingestRunId,
          });
        }
      }
      break;
    }
    case 'member_joined_channel': {
      const user = typeof event.user === 'string' ? event.user : null;
      const channel = event.channel;
      if (user !== null && typeof channel === 'string') {
        activities.push({
          source: 'slack',
          connectionId: ctx.connectionId,
          externalId: `join:${channel}:${event.event_ts ?? user}`,
          identityExternalId: user,
          type: 'join',
          // Unlike the membership *list*, this event is dated, so it is a real join.
          occurredAt: slackActivityTime(event.event_ts) ?? ctx.now(),
          ref: channel,
          payload: {
            channel,
            ...(typeof event.inviter === 'string' ? { inviter: event.inviter } : {}),
          },
          ingestRunId: ctx.ingestRunId,
        });
      }
      break;
    }
    case 'message': {
      const channel = event.channel;
      if (typeof channel !== 'string' || typeof event.ts !== 'string') break;
      // `message.channels` only; a DM or private group is not community activity.
      if (event.channel_type !== undefined && event.channel_type !== 'channel') break;
      const message: SlackMessage = {
        type: 'message',
        ts: event.ts,
        ...(typeof event.user === 'string' ? { user: event.user } : {}),
        // Carried so parseMessages' bot filter applies here exactly as it does
        // to history.
        ...(event.bot_id !== undefined ? { bot_id: event.bot_id } : {}),
        ...(event.subtype !== undefined ? { subtype: event.subtype } : {}),
        ...(typeof event.text === 'string' ? { text: event.text } : {}),
        ...(typeof event.thread_ts === 'string' ? { thread_ts: event.thread_ts } : {}),
      };
      const parsed = parseMessages(ctx, channel, [message], {
        networkPublic: event.channel_type === 'channel',
        storeMessageText: options.storeMessageText,
        ref: channel,
        ...(options.keepAppPostsByUsers ? { keepAppPostsByUsers: true } : {}),
      });
      fragments.push(...parsed.fragments);
      activities.push(...parsed.activities);
      break;
    }
    case 'reaction_added': {
      const user = typeof event.user === 'string' ? event.user : null;
      const channel = event.item?.channel;
      const messageTs = event.item?.ts;
      if (
        user !== null &&
        typeof channel === 'string' &&
        typeof messageTs === 'string' &&
        typeof event.reaction === 'string'
      ) {
        activities.push({
          source: 'slack',
          connectionId: ctx.connectionId,
          // Identical to what `conversations.history` would emit for the same
          // reaction, so backfill and stream never double-count it.
          externalId: `reaction:${channel}:${messageTs}:${event.reaction}:${user}`,
          identityExternalId: user,
          type: 'reaction',
          occurredAt:
            slackActivityTime(event.event_ts) ?? slackActivityTime(messageTs) ?? ctx.now(),
          ref: channel,
          payload: { channel, name: event.reaction, message_ts: messageTs },
          ingestRunId: ctx.ingestRunId,
        });
      }
      break;
    }
    default:
      break;
  }
  return { fragments, activities, ...providerEventId };
}
