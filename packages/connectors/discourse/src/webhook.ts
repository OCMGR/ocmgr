/**
 * The webhook side of the `discourse` connector: verify, then turn one event
 * into the same fragments and activities a backfill would have produced.
 *
 * Verification is Discourse's documented scheme, from
 * `Jobs::EmitWebHookEvent#build_webhook_headers`: when the webhook has a secret,
 * it sends `X-Discourse-Event-Signature: sha256=<hex>` where the digest is
 * `HMAC-SHA256(secret, raw body)` — the *whole* body, with no timestamp and no
 * version prefix, unlike Slack. The raw bytes are hashed exactly as received;
 * re-serialising parsed JSON changes them and every signature fails.
 *
 * Discourse signs no timestamp. The API therefore derives a connection-scoped
 * replay key from the signed body and retains a claim after transport expiry.
 * X-Discourse-Event-Id is metadata only, never proof of freshness.
 *
 * Discourse's body secret is provider-managed and can be copied between
 * webhooks. The prepared callback URL therefore also carries an independent
 * OCMGR-generated secret. Both credentials must match: the body HMAC proves
 * Discourse knowledge, while the URL secret binds those bytes to one connection.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type {
  ActivityEvent,
  ConnectorContext,
  IdentityFragment,
  WebhookRequest,
  WebhookResult,
} from '@ocmgr/core';
import {
  canonicalInstanceValue,
  stripTrailingCharacters,
  URL_SECRET_MIN_LENGTH,
} from '@ocmgr/core';
import {
  type ActivityOptions,
  associatedAccountFragments,
  badgeActivity,
  type DiscourseAdminUser,
  type DiscourseBadge,
  type DiscoursePost,
  type DiscourseProfile,
  type DiscourseTopic,
  type DiscourseUserBadge,
  externalIdFragments,
  isPerson,
  likeActivity,
  parsePost,
  profileFragments,
  ssoRef,
  ssoScope,
  topicActivity,
  topicAuthorId,
  userExternalId,
  userFieldFragments,
  userFragments,
} from './parse.js';

export const SIGNATURE_PREFIX = 'sha256=';

/** The events this connector understands. Anything else acks and does nothing. */
export const HANDLED_EVENTS = [
  'user_created',
  'user_updated',
  'topic_created',
  'post_created',
  'post_liked',
  'like_created',
  'user_badge_granted',
] as const;
export type HandledEvent = (typeof HANDLED_EVENTS)[number];

export class DiscourseWebhookError extends Error {
  constructor(
    readonly reason:
      | 'no_secret'
      | 'bad_receiver'
      | 'missing_signature'
      | 'bad_signature'
      | 'wrong_instance'
      | 'invalid_json',
    message: string,
  ) {
    super(message);
    this.name = 'DiscourseWebhookError';
  }
}

export function header(req: WebhookRequest, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(req.headers)) {
    if (k.toLowerCase() === wanted) return v;
  }
  return undefined;
}

/** The `sha256=…` value Discourse would send for this body. Exported for tests and docs. */
export function signBody(secret: string, rawBody: string): string {
  return `${SIGNATURE_PREFIX}${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

/**
 * Bind a provider-signed body to one connection using an independent URL secret.
 * Discourse signs only the body, so a reused provider secret cannot provide this
 * binding: the generated receiver value must match the target connection too.
 */
export function verifyReceiver(req: WebhookRequest, connectionId: string, secret: string): void {
  const path = new URL(req.url).pathname.split('/');
  let supplied = '';
  try {
    supplied =
      path.length === 5 &&
      path[1] === 'webhooks' &&
      path[2] === 'discourse' &&
      path[3] === connectionId
        ? decodeURIComponent(path[4] ?? '')
        : '';
  } catch {
    // A malformed percent escape is not another representation of a credential.
  }
  if (
    req.method !== 'POST' ||
    secret.length < URL_SECRET_MIN_LENGTH ||
    supplied.length === 0 ||
    !timingSafeEqual(
      createHash('sha256').update(supplied).digest(),
      createHash('sha256').update(secret).digest(),
    )
  )
    throw new DiscourseWebhookError(
      'bad_receiver',
      'discourse webhook receiver secret does not match this connection',
    );
}

/** Throw unless the request carries a correct Discourse signature. */
export function verifySignature(req: WebhookRequest, secret: string): void {
  if (secret.length === 0) {
    throw new DiscourseWebhookError(
      'no_secret',
      'no Discourse webhook secret: set DISCOURSE_WEBHOOK_SECRET to the value pasted into Admin → API → Webhooks',
    );
  }
  const signature = header(req, 'x-discourse-event-signature');
  if (signature === undefined || signature.length === 0) {
    throw new DiscourseWebhookError(
      'missing_signature',
      'missing X-Discourse-Event-Signature — the webhook was created without a secret',
    );
  }
  const expected = signBody(secret, req.rawBody);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  // `timingSafeEqual` throws on a length mismatch, which leaks nothing useful
  // (the length is fixed) but still has to be handled.
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new DiscourseWebhookError('bad_signature', 'X-Discourse-Event-Signature does not match');
  }
}

/**
 * Refuse a delivery that names a *different* forum after both credentials match.
 *
 * `X-Discourse-Instance` is the sending forum's own base URL
 * (`Jobs::EmitWebHookEvent#build_webhook_headers` sends `Discourse.base_url`),
 * and it is the only thing in a delivery that says which forum it is: the
 * payload is all ids and none of them are qualified by host.
 *
 * That matters because a Discourse identity's external id is a **numeric user
 * id**, which every forum mints from 1. A delivery from the wrong forum does
 * not fail loudly — it silently writes forum B's user 12 onto forum A's user
 * 12, merging two strangers into one identity, and observations are
 * append-only, so nothing takes it back. The body signature does not catch this
 * on its own: an operator who pastes one generated secret into two forums, or
 * who copies a connection's config to stand up a staging forum, has two senders
 * holding the same key. The receiver URL secret is the authentication boundary;
 * this header remains defense in depth.
 *
 * A missing header is allowed. The header has been sent since Discourse 2.x,
 * but it is not part of the signed material, and refusing on absence would turn
 * a proxy that strips unknown headers into a webhook Discourse deactivates
 * after four failures. A header that is *present and wrong* is the case worth
 * refusing, and it is the case an accident actually produces.
 *
 * The two are compared as the engine compares a connection's instance
 * (`canonicalInstanceValue`): scheme, a leading `www.`, a default port and
 * trailing slashes do not make another forum. Discourse builds the header from
 * `force_https`, not from how the request reached it, so a forum served over
 * TLS without that setting sends `http://…`; and `updateConnection` accepts a
 * `www.` respelling of `baseUrl` as the same forum. Compared exactly, either
 * one refused every correctly signed delivery from the right forum.
 */
export function verifyInstance(req: WebhookRequest, baseUrl: string): void {
  const sent = header(req, 'x-discourse-instance');
  if (sent === undefined || sent.trim().length === 0) return;
  if (canonicalInstanceValue(sent) === canonicalInstanceValue(baseUrl)) return;
  const normalise = (raw: string): string => stripTrailingCharacters(raw.trim(), '/').toLowerCase();
  throw new DiscourseWebhookError(
    'wrong_instance',
    `discourse webhook: X-Discourse-Instance is ${normalise(sent)} but this connection is ${normalise(baseUrl)} — a forum's user ids are only unique within it, so this delivery would write another forum's members onto this one`,
  );
}

type Ctx = Pick<ConnectorContext, 'connectionId' | 'ingestRunId'> & { now(): string };

const empty: WebhookResult = { fragments: [], activities: [] };

/** The signed envelope names personal messages and staff whispers, including the post in a like. */
export function discoursePrivateContent(
  envelope: unknown,
): 'personal_message' | 'whisper' | undefined {
  if (typeof envelope !== 'object' || envelope === null) return undefined;
  const { topic, post, like } = envelope as {
    topic?: { archetype?: unknown } | null;
    post?: { topic_archetype?: unknown; post_type?: unknown } | null;
    like?: { post?: { topic_archetype?: unknown; post_type?: unknown } | null } | null;
  };
  if (
    [topic?.archetype, post?.topic_archetype, like?.post?.topic_archetype].includes(
      'private_message',
    )
  )
    return 'personal_message';
  if (post?.post_type === 4 || like?.post?.post_type === 4) return 'whisper';
  return undefined;
}

export interface ParseEventOptions extends ActivityOptions {
  storeText: boolean;
  /** Custom user field id → label, from `discover`; used to read a bare handle. */
  userFieldLabels?: Record<string, string>;
  /** `config.idp`: the estate an `sso-v2:` ref from this forum may be compared in. */
  idp?: string;
  /** `config.includeStaged`; absent keeps nothing staged, as the backfill's default does. */
  includeStaged?: boolean;
  /** `config.includeSuspended`; absent keeps suspended accounts, as the backfill's default does. */
  includeSuspended?: boolean;
  /** `config.badges`; absent reads badge grants, as the backfill's default does. */
  badges?: boolean;
  /** Badge id → badge, for its name: the delivery carries only the id. */
  badgeNames?: ReadonlyMap<number, DiscourseBadge>;
}

/** Discourse delivers system-visible profile fields for staged email-in accounts too. */
export function discourseProfileOutsideSelection(
  envelope: unknown,
  config: { includeStaged?: unknown; includeSuspended?: unknown },
): boolean {
  if (!envelope || typeof envelope !== 'object' || !('user' in envelope)) return false;
  const user = envelope.user;
  if (!user || typeof user !== 'object') return false;
  return (
    ('staged' in user && user.staged === true && config.includeStaged !== true) ||
    ('suspended_at' in user &&
      typeof user.suspended_at === 'string' &&
      config.includeSuspended === false)
  );
}

/**
 * One verified delivery → fragments and activities.
 *
 * Anything we do not subscribe to, and any shape we do not recognise, is an
 * empty result rather than an error. Discourse retries a non-2xx four times
 * with a growing backoff and **deactivates the webhook** after four consecutive
 * 404s or 410s (`Jobs::EmitWebHookEvent#process_webhook_response`), so an
 * unrecognised event must never be allowed to look like a failure.
 */
export function parseEvent(
  req: WebhookRequest,
  ctx: Ctx,
  options: ParseEventOptions,
): WebhookResult {
  const eventName = header(req, 'x-discourse-event') ?? '';
  const eventId = header(req, 'x-discourse-event-id');
  const providerEventId =
    eventId !== undefined && eventId.length > 0 ? { providerEventId: eventId } : {};

  let body: unknown;
  try {
    body = JSON.parse(req.rawBody);
  } catch {
    // A body that is not JSON but *is* correctly signed is Discourse changing
    // shape under us; say so rather than returning a silent empty result.
    throw new DiscourseWebhookError('invalid_json', 'discourse webhook: signed body is not JSON');
  }
  if (typeof body !== 'object' || body === null || discoursePrivateContent(body))
    return { ...empty, ...providerEventId };
  // Discourse's own "Ping" button sends `{"ping": "OK"}` with the event name
  // `ping`. It is how an operator checks the endpoint, so it must succeed.
  if (eventName === 'ping' || 'ping' in (body as Record<string, unknown>)) {
    return { ...empty, ...providerEventId };
  }

  const envelope = body as Record<string, unknown>;
  const fragments: IdentityFragment[] = [];
  const activities: ActivityEvent[] = [];

  switch (eventName) {
    case 'user_created':
    case 'user_updated': {
      // `{"user": {…WebHookUserSerializer}}`. The serialiser runs as the system
      // user, who is an admin, so the payload carries `email` and the SSO
      // `external_id` that the *anonymous* `/u/{username}.json` would not.
      const user = envelope.user;
      if (typeof user !== 'object' || user === null) break;
      const row = user as DiscourseAdminUser & DiscourseProfile;
      if (!isPerson(row)) break;
      // The backfill's own filters. A staged user is an address somebody's mail
      // came from, and Discourse fires `user_created` for one exactly as for a
      // sign-up — without this the webhook made the junk identity
      // `includeStaged: false` exists to keep out, append-only for good.
      if (discourseProfileOutsideSelection(envelope, options)) break;
      fragments.push(...userFragments(ctx, row, { baseUrl: options.baseUrl }));
      fragments.push(...profileFragments(ctx, row, { baseUrl: options.baseUrl }));
      // Custom user fields again, this time *with* the id → label map, which is
      // what turns a bare `"1": "torvalds"` into `github:torvalds`.
      // `profileFragments` reads the same object without labels and can only
      // pick out the URL-shaped values, so the labelled pass is the one that
      // reads a forum's "GitHub username" question — the single most common
      // custom field on a developer community, and the reason the option is
      // plumbed here at all.
      fragments.push(
        ...userFieldFragments(
          ctx,
          userExternalId(row.id),
          row.user_fields,
          options.userFieldLabels ?? {},
        ),
      );
      const scope = ssoScope({ baseUrl: options.baseUrl, idp: options.idp });
      fragments.push(...externalIdFragments(ctx, userExternalId(row.id), row.external_ids, scope));
      fragments.push(
        ...associatedAccountFragments(ctx, userExternalId(row.id), row.associated_accounts, scope),
      );
      // `WebHookUserSerializer` adds a bare `external_id`, which is the
      // Discourse Connect record's id — the same value the backfill reads out of
      // `single_sign_on_record`, under a shorter name.
      const sso = (user as { external_id?: unknown }).external_id;
      const ssoId = typeof sso === 'number' ? String(sso) : sso;
      if (typeof ssoId === 'string' && ssoId.trim().length > 0) {
        fragments.push({
          source: 'discourse',
          connectionId: ctx.connectionId,
          externalId: userExternalId(row.id),
          field: 'xref',
          value: ssoRef('discourse_connect', ssoId, scope.idp),
          verified: false,
          observedAt: ctx.now(),
          ingestRunId: ctx.ingestRunId,
        });
      }
      break;
    }
    case 'topic_created': {
      // `{"topic": {…WebHookTopicViewSerializer}}`, whose `created_by` is the
      // author as a `BasicUserSerializer` object.
      const topic = envelope.topic;
      if (typeof topic !== 'object' || topic === null) break;
      const row = topic as DiscourseTopic & {
        created_by?: { id?: number } | null;
        archetype?: unknown;
      };
      if (typeof row.id !== 'number') break;
      const authorId =
        typeof row.created_by?.id === 'number' && row.created_by.id > 0
          ? row.created_by.id
          : topicAuthorId(row);
      if (authorId === null) break;
      activities.push(topicActivity(ctx, row, authorId, options));
      break;
    }
    case 'post_created': {
      const post = envelope.post;
      if (typeof post !== 'object' || post === null) break;
      const parsed = parsePost(ctx, post as DiscoursePost, options);
      fragments.push(...parsed.fragments);
      activities.push(...parsed.activities);
      break;
    }
    case 'post_liked':
    case 'like_created': {
      // `{"like": {"post": {…}, "user": {…}}}` — `user` is who *gave* the like,
      // `post.user_id` is who received it.
      const like = envelope.like;
      if (typeof like !== 'object' || like === null) break;
      const { post, user, created_at } = like as {
        post?: DiscoursePost;
        user?: { id?: number };
        created_at?: unknown;
      };
      const likerId = user?.id;
      if (post === undefined || typeof post.id !== 'number') break;
      if (typeof likerId !== 'number' || likerId <= 0) break;
      activities.push(
        likeActivity(ctx, post, likerId, {
          ...options,
          occurredAt: typeof created_at === 'string' ? created_at : null,
        }),
      );
      break;
    }
    case 'user_badge_granted': {
      // `{"user_badge": {id, granted_at, badge_id, user_id, …}}`: ids only.
      const grant = envelope.user_badge;
      if (options.badges === false || typeof grant !== 'object' || grant === null) break;
      const row = grant as DiscourseUserBadge;
      const badge = options.badgeNames?.get(row.badge_id ?? 0);
      // The forum's list was read and this badge is not on it: the forum hides
      // it, and the backfill would not read it either.
      if (options.badgeNames !== undefined && badge === undefined) break;
      const activity = badgeActivity(ctx, row, badge, options);
      if (activity !== null) activities.push(activity);
      break;
    }
    default:
      break;
  }

  return { fragments, activities, ...providerEventId };
}
