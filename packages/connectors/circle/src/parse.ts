import { transientHtmlBody, transientMaybeHtmlBody } from '@ocmgr/connector-http';
import type {
  ActivityEvent,
  CommunityEvent,
  ConnectorContext,
  IdentityFragment,
  ObservationField,
  PresenceSignal,
} from '@ocmgr/core';
import { preciseIsoTimestamp, transientBody } from '@ocmgr/core';
import { z } from 'zod';
import { CircleScopeRefusal } from './client.js';
import type { CircleConfig, CircleOptionalScope } from './config.js';
export type Row = Record<string, unknown>;
type Ctx = ConnectorContext<CircleConfig>;
export function id(value: unknown): string {
  const parsed = optionalId(value);
  if (parsed === undefined) throw new Error('Circle returned a missing or invalid numeric ID');
  return parsed;
}
/**
 * The tolerant half of {@link id}.
 *
 * Circle answers `community_members?status=all` with invited accounts that have
 * no underlying user yet (`user_id: null`), and keeps the posts of members who
 * have since deleted themselves. Throwing on an unusable row would strand its
 * page *and every page after it* — the cursor only advances on a page that
 * returns. So the row parsers below return `null` and the caller counts it into
 * `stats.skipped`.
 *
 * `assertCommunity` deliberately keeps throwing: a row from another community
 * is a misconfigured token, not a stranded record, and must stop the run.
 */
export function optionalId(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : undefined;
}
export function row(value: unknown): Row {
  const parsed = optionalRow(value);
  if (parsed === undefined) throw new Error('Circle returned an invalid object');
  return parsed;
}
export function optionalRow(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : undefined;
}
export function optionalTimestamp(value: unknown): string | undefined {
  return z.iso.datetime({ offset: true }).safeParse(value).success
    ? new Date(String(value)).toISOString()
    : undefined;
}
export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
export function timestamp(value: unknown): string {
  if (!z.iso.datetime({ offset: true }).safeParse(value).success)
    throw new Error('Circle returned an invalid timestamp');
  return new Date(String(value)).toISOString();
}
export const WRONG_COMMUNITY =
  'Circle response belongs to a different community; check communityId and token.';
export function assertCommunity(ctx: Ctx, value: unknown): void {
  if (id(value) !== ctx.config.communityId) throw new Error(WRONG_COMMUNITY);
}
/** The same check where the answer decides an optional read, not the identity of an account. */
export function requireCommunity(ctx: Ctx, value: unknown, scope: CircleOptionalScope): void {
  if (optionalId(value) !== ctx.config.communityId)
    throw new CircleScopeRefusal(WRONG_COMMUNITY, scope);
}
export function identity(ctx: Ctx, userId: string): string {
  return `${ctx.config.communityId}:user:${userId}`;
}
function url(value: unknown): string | undefined {
  const text = str(value);
  if (!text) return undefined;
  try {
    const u = new URL(text);
    if (['https:', 'http:'].includes(u.protocol) && !u.username && !u.password) return u.toString();
  } catch {}
  return undefined;
}
export function profile(
  ctx: Ctx,
  userId: string,
  values: Partial<Record<ObservationField, string | undefined>>,
  observedAt = ctx.now(),
): IdentityFragment[] {
  return Object.entries(values).flatMap(([field, value]) =>
    value
      ? [
          {
            source: 'circle',
            connectionId: ctx.connectionId,
            externalId: identity(ctx, userId),
            field: field as ObservationField,
            value,
            verified: false,
            observedAt,
            ingestRunId: ctx.ingestRunId,
          },
        ]
      : [],
  );
}
/** Resolve provider ID namespaces without requiring profile metadata or creating an account. */
export function memberMapping(ctx: Ctx, r: Row): { memberId: string; userId: string } | null {
  assertCommunity(ctx, r.community_id);
  // An invited account has no user yet; a deleted one has lost it.
  const memberId = optionalId(r.id),
    userId = optionalId(r.user_id);
  return memberId === undefined || userId === undefined ? null : { memberId, userId };
}
export function member(
  ctx: Ctx,
  r: Row,
): { memberId: string; userId: string; fragments: IdentityFragment[] } | null {
  const mapping = memberMapping(ctx, r);
  if (!mapping) return null;
  const { memberId, userId } = mapping;
  const updatedAt = optionalTimestamp(r.updated_at);
  if (updatedAt === undefined) return null;
  return {
    memberId,
    userId,
    fragments: profile(
      ctx,
      userId,
      {
        name: str(r.name) ?? [str(r.first_name), str(r.last_name)].filter(Boolean).join(' '),
        email: str(r.email),
        title: str(r.headline),
        avatar_url: url(r.avatar_url),
        profile_url: url(r.profile_url),
        joined_at: optionalTimestamp(r.member_since) ?? optionalTimestamp(r.created_at),
      },
      updatedAt,
    ),
  };
}
/** Only the source's last observed visit; activity scores and profile edits are not visits. */
export function isHeadlessActor(ctx: Ctx, r: Row): boolean {
  return (
    !!ctx.credentials.headlessAuthToken &&
    !!ctx.config.headlessMemberId &&
    ctx.config.headlessMemberId === optionalId(r.id)
  );
}

export function memberPresence(ctx: Ctx, r: Row): PresenceSignal | null {
  if (!ctx.config.presenceEnabled) return null;
  assertCommunity(ctx, r.community_id);
  // Member-authenticated reads may change that actor's last-seen timestamp.
  // Do not count our automation as human presence, even before side effects
  // have been established for a particular Headless endpoint.
  if (isHeadlessActor(ctx, r)) return null;
  const userId = optionalId(r.user_id);
  const seen = optionalTimestamp(r.last_seen_at);
  if (!userId || !seen || Date.parse(seen) > Date.parse(ctx.now())) return null;
  return {
    externalId: identity(ctx, userId),
    day: seen.slice(0, 10),
    basis: 'last_seen',
    firstAt: seen,
    lastAt: seen,
  };
}

/** Current non-personal metadata survives an organiser leaving the community. */
export function communityEvent(ctx: Ctx, r: Row): CommunityEvent | null {
  const space = optionalRow(r.space);
  if (!space) return null;
  assertCommunity(ctx, space.community_id);
  const eventId = optionalId(r.id);
  const startsAt = optionalTimestamp(r.starts_at);
  const title = str(r.name);
  if (!eventId || !startsAt || !title) return null;
  const location = str(r.location_type);
  return {
    externalId: eventId,
    threadRef: `circle:event:${eventId}`,
    title,
    startsAt,
    endsAt: optionalTimestamp(r.ends_at) ?? null,
    timezone: null, // Admin v2 supplies instants, not an IANA event timezone.
    venue:
      location === 'in_person'
        ? 'in_person'
        : ['virtual', 'live_stream', 'live_room'].includes(location ?? '')
          ? 'online'
          : 'unknown',
    platform: location ?? null,
    url: url(r.url) ?? null,
    // Published listings report neither cancellation nor deletion tombstones.
    status: 'scheduled',
    cancellationKnown: false,
  };
}
function activity(
  ctx: Ctx,
  key: string,
  userId: string,
  type: string,
  time: unknown,
  ref: unknown,
  payload: Record<string, unknown>,
): ActivityEvent {
  const link = url(ref);
  return {
    source: 'circle',
    connectionId: ctx.connectionId,
    externalId: `${ctx.config.communityId}:${key}`,
    identityExternalId: identity(ctx, userId),
    type,
    occurredAt: timestamp(time),
    ...(link ? { ref: link } : {}),
    payload,
  };
}
export function content(
  ctx: Ctx,
  r: Row,
  kind: 'posts' | 'comments' | 'events',
): { fragments: IdentityFragment[]; activities: ActivityEvent[] } | null {
  // Comments and events both carry the space as an embedded object; only a post
  // names it by `space_id`.
  const space = kind === 'posts' ? undefined : optionalRow(r.space);
  if (kind !== 'posts' && space === undefined) return null;
  assertCommunity(ctx, kind === 'events' ? space?.community_id : r.community_id);
  if (
    (kind === 'comments' && r.author_type === 'CommunityAiAgent') ||
    (kind === 'posts' && r.status !== 'published') ||
    (kind !== 'events' && r.flagged_for_approval_at != null)
  )
    return { fragments: [], activities: [] };
  // A member who deleted their account leaves posts behind with no author.
  const author = kind === 'comments' ? optionalRow(r.user) : r;
  if (author === undefined) return null;
  const userId = optionalId(kind === 'comments' ? author.id : r.user_id);
  const recordId = optionalId(r.id);
  if (userId === undefined || recordId === undefined) return null;
  // The record's own time, not the wall clock: a denormalised author snapshot on
  // a 2024 post must not outrank today's members page in survivorship.
  const occurredAt = optionalTimestamp(kind === 'posts' ? r.published_at : r.created_at);
  if (occurredAt === undefined) return null;
  const prefix = kind === 'events' ? 'member_' : kind === 'posts' ? 'user_' : '';
  const fragments = profile(
    ctx,
    userId,
    {
      name: str(author[`${prefix}name`]),
      email: str(author[`${prefix}email`]),
      avatar_url: url(author[`${prefix}avatar_url`]),
    },
    occurredAt,
  );
  const payload: Record<string, unknown> = {};
  const spaceId = optionalId(kind === 'posts' ? r.space_id : space?.id);
  if (spaceId === undefined) return null;
  payload.spaceId = spaceId;
  if (kind === 'comments') {
    const postId = optionalId(optionalRow(r.post)?.id);
    if (postId === undefined) return null;
    payload.postId = postId;
    if (r.parent_comment_id != null) {
      const parentId = optionalId(r.parent_comment_id);
      if (parentId === undefined) return null;
      payload.parentCommentId = parentId;
    }
  }
  for (const field of ['likes_count', 'comments_count', 'replies_count'])
    if (typeof r[field] === 'number' && Number.isSafeInteger(r[field]) && Number(r[field]) >= 0)
      payload[field] = r[field];
  if (kind === 'events') {
    const startsAt = optionalTimestamp(r.starts_at);
    if (startsAt === undefined) return null;
    payload.startsAt = startsAt;
    const endsAt = r.ends_at ? optionalTimestamp(r.ends_at) : undefined;
    if (endsAt) payload.endsAt = endsAt;
  }
  const type =
    kind === 'posts' ? 'post_created' : kind === 'comments' ? 'comment_created' : 'event_created';
  return {
    fragments,
    activities: [
      {
        ...activity(ctx, `${type}:${recordId}`, userId, type, occurredAt, r.url, payload),
        ...(typeof r.body_plain_text === 'string'
          ? transientBody(r.body_plain_text)
          : typeof optionalRow(r.body)?.html === 'string'
            ? transientHtmlBody(optionalRow(r.body)?.html)
            : // A bare body, `body.body` and `description` come as HTML or
              // as plain text: only what looks like markup is parsed.
              transientMaybeHtmlBody(
                typeof r.body === 'string' ? r.body : (optionalRow(r.body)?.body ?? r.description),
              )),
      },
    ],
  };
}
export function rsvp(
  ctx: Ctx,
  r: Row,
  userId: string,
  eventId: string,
): { fragments: IdentityFragment[]; activities: ActivityEvent[] } | null {
  // A row for another event is a provider fault, not a stranded record.
  if (id(r.event_id) !== eventId) throw new Error('Circle returned an RSVP for a different event');
  // An invited-but-never-answered attendee carries neither status nor date.
  const status = str(r.rsvp_status);
  const time = optionalTimestamp(r.rsvp_date);
  const rsvpId = optionalId(r.id);
  if (!status || time === undefined || rsvpId === undefined) return null;
  // Preserve the historical millisecond key for replays, but order answers at source precision.
  const answer = activity(
    ctx,
    `rsvp:${rsvpId}:${time}:${status}`,
    userId,
    'event_rsvp',
    time,
    undefined,
    {
      eventId,
      rsvpStatus: status,
    },
  );
  answer.occurredAt = preciseIsoTimestamp(String(r.rsvp_date), time);
  return {
    fragments: profile(
      ctx,
      userId,
      {
        name: str(r.member_name),
        email: str(r.member_email),
        avatar_url: url(r.member_avatar_url),
        // `member_`-prefixed, like every other attendee attribute on this
        // record. Bare `headline` on an `event_attendees` row is the *event's*,
        // and writing an organiser's event title into every attendee's `title`
        // is content text becoming an identity attribute (ADR 0007).
        title: str(r.member_headline),
      },
      // The RSVP's own time: a 2024 snapshot must not outrank the members page.
      time,
    ),
    activities: [answer],
  };
}

/** The published comment schema can include nested replies; retain neither reply bodies nor trees. */
export function comments(
  ctx: Ctx,
  records: Row[],
): { fragments: IdentityFragment[]; activities: ActivityEvent[]; skipped: number } {
  const fragments: IdentityFragment[] = [],
    activities: ActivityEvent[] = [];
  let skipped = 0;
  const queue = records.map((record) => ({
    record,
    depth: 0,
    parent: undefined as string | undefined,
  }));
  const nodes = new Map<string, Row>();
  const children = new Map<string, Set<string>>();
  // Keep every edge for moderation, but publish one parent. The reply's own
  // `parent_comment_id` names it, from whichever copy carries one; nesting only
  // names an enclosing comment, so it fills in when no copy has the field.
  // `null` is a parent the copies disagree about.
  const statedParents = new Map<string, string | null>();
  const nestedParents = new Map<string, string | null>();
  const hidden = new Set<string>();
  // Build visibility relationships before emitting anything: a hidden parent can
  // appear after its reply in a global page, or the reply can also be top-level.
  for (let index = 0; index < queue.length; index++) {
    if (queue.length > 1000)
      throw new Error('Circle comment tree exceeded 1000 nodes; reduce pageSize.');
    const entry = queue[index];
    if (!entry) break;
    assertCommunity(ctx, entry.record.community_id);
    const key = optionalId(entry.record.id);
    if (key === undefined) {
      skipped++;
      continue;
    }
    if (!nodes.has(key)) nodes.set(key, entry.record);
    if (entry.record.flagged_for_approval_at != null) hidden.add(key);
    const stated =
      entry.record.parent_comment_id == null
        ? undefined
        : optionalId(entry.record.parent_comment_id);
    for (const [parent, known] of [
      [entry.parent, nestedParents],
      [stated, statedParents],
    ] as const)
      if (parent) {
        const previous = known.get(key);
        known.set(key, previous === undefined || previous === parent ? parent : null);
        const descendants = children.get(parent) ?? new Set<string>();
        descendants.add(key);
        children.set(parent, descendants);
      }
    if (entry.record.replies !== undefined) {
      if (!Array.isArray(entry.record.replies))
        throw new Error('Circle returned invalid comment replies');
      if (entry.depth >= 20 && entry.record.replies.length)
        throw new Error('Circle comment nesting exceeded safety limit');
      for (const reply of entry.record.replies) {
        const record = optionalRow(reply);
        if (record === undefined) {
          skipped++;
          continue;
        }
        queue.push({ record, depth: entry.depth + 1, parent: key });
      }
    }
  }
  const blocked = [...hidden];
  for (let index = 0; index < blocked.length; index++) {
    const key = blocked[index];
    for (const child of (key ? children.get(key) : undefined) ?? [])
      if (!hidden.has(child)) {
        hidden.add(child);
        blocked.push(child);
      }
  }
  for (const [key, record] of nodes) {
    if (hidden.has(key)) continue;
    const parent = statedParents.has(key) ? statedParents.get(key) : nestedParents.get(key);
    const parsed = content(ctx, record, 'comments');
    if (parsed === null) {
      skipped++;
      continue;
    }
    for (const activity of parsed.activities) {
      if (parent === null) delete activity.payload.parentCommentId;
      else if (parent) activity.payload.parentCommentId = parent;
    }
    fragments.push(...parsed.fragments);
    activities.push(...parsed.activities);
  }
  return { fragments, activities, skipped };
}
