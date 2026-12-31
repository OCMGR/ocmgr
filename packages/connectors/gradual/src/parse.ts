import { createHash } from 'node:crypto';
import type {
  ActivityEvent,
  ConnectorContext,
  IdentityFragment,
  ObservationField,
} from '@ocmgr/core';
import {
  gradualQueryEventKey,
  preciseIsoTimestamp,
  providerMilliseconds,
  providerText,
  transientBody,
  urlKey,
} from '@ocmgr/core';
import type { GradualConfig } from './config.js';

export type Row = Record<string, unknown>;
export function string(row: Row, key: string): string | undefined {
  return providerText(row[key]);
}
/**
 * One timestamp field, or `undefined` when Gradual did not write a usable one.
 *
 * The cursor only advances on a page that returns, so throwing on a malformed
 * date would pin the checkpoint and block subsequent feeds. Callers treat a
 * missing or unusable time as "invent no activity"; the envelope check in the
 * backfill loop decides whether the row survives.
 */
export function time(row: Row, key: string) {
  const raw = string(row, key);
  if (!raw || !/^\d{4}-\d\d-\d\dT/.test(raw)) return;
  const keyTime = providerMilliseconds(raw, 'zoned');
  if (!keyTime) return;
  // Derive both spellings from the original text. Trimming trailing zeros
  // before the legacy Date conversion can change its millisecond reading.
  return { keyTime, occurredAt: preciseIsoTimestamp(raw, keyTime) };
}
export function accountId(ctx: ConnectorContext<GradualConfig>, id: string): string {
  return `${new URL(ctx.config.baseUrl).host}:${id}`;
}
/** Event and course records use role-specific names for the same user. */
export function resourceDisplayName(row: Row): string | undefined {
  return (
    string(row, 'displayName') ??
    string(row, 'attendeeDisplayName') ??
    string(row, 'enrolleeDisplayName') ??
    string(row, 'recipientName')
  );
}
export function profile(ctx: ConnectorContext<GradualConfig>, row: Row): IdentityFragment[] {
  const id = string(row, 'userId');
  if (!id) return [];
  const observedAt = time(row, 'updatedAt')?.occurredAt ?? ctx.now();
  const values: Partial<Record<ObservationField, string | undefined>> = {
    name:
      string(row, 'displayName') ??
      [string(row, 'userFirstName'), string(row, 'userLastName')].filter(Boolean).join(' '),
    email: string(row, 'userEmail'),
    company: string(row, 'userCompany'),
    title: string(row, 'userTitle'),
    // Validate here because `core/src/normalise/url.ts` drops a non-http value
    // from the matching *key* only; the golden record and UI carry the raw value.
    avatar_url: safeUrl(string(row, 'userAvatarUrl')),
    url: safeUrl(string(row, 'userLinkedIn')),
    joined_at: time(row, 'signUpAt')?.keyTime,
  };
  // Email visibility, approval and onboarding are not proof of email ownership.
  return Object.entries(values).flatMap(([field, value]) =>
    value
      ? [
          {
            source: 'gradual',
            connectionId: ctx.connectionId,
            externalId: accountId(ctx, id),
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
const SAFE_FIELDS = [
  'eventId',
  'eventName',
  'eventUrl',
  'courseId',
  'courseName',
  'courseUrl',
  'forumPostId',
  'forumPostUrl',
  'forumCommentId',
  'clubId',
  'clubName',
  'spaceId',
  'spaceName',
  'referringUserId',
  'registrationSource',
  'attendeeType',
  'ticketType',
  'certificateId',
  'certificateStatus',
  'activeStatus',
  'progressStatus',
  'approvalStatus',
  'memberType',
  'archived',
] as const;
export function metadata(row: Row): Row {
  return Object.fromEntries(
    SAFE_FIELDS.flatMap((key) =>
      typeof row[key] === 'string' || typeof row[key] === 'boolean' ? [[key, row[key]]] : [],
    ),
  );
}
/**
 * A resource identifier reduced to something two sightings of it agree on.
 *
 * Most resources are opaque ids and pass straight through. An *event* is a
 * URL, and the whole `events/{id}` hydration round-trip in `backfill` exists to
 * obtain one so that a poll and a webhook produce the same `externalId` for one
 * registration. A raw-string hash would differ when the two sides disagree
 * about a trailing slash or a `?utm_source=` tail.
 * Keep existing path keys and opaque IDs. An event named in the query
 * needs its selector as well as the path.
 */
export function resourceKey(resource: string, event = false): string {
  if (!/^https?:\/\//i.test(resource)) return resource;
  return (event ? gradualQueryEventKey(resource) : null) ?? urlKey(resource) ?? resource;
}

/** A URL observation is stored only when it is one: `javascript:…` is not. */
export function safeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

export function activity(
  ctx: ConnectorContext<GradualConfig>,
  type: string,
  userId: string,
  { occurredAt, keyTime }: { occurredAt: string; keyTime: string },
  resource: string,
  row: Row,
): ActivityEvent {
  // Same resource + actor + occurrence has the same key in polls, retries and webhooks.
  const key = resourceKey(resource, type.startsWith('event_'));
  const externalId = createHash('sha256')
    .update(JSON.stringify([type, accountId(ctx, userId), key, keyTime]))
    .digest('hex');
  const ref = ['eventUrl', 'courseUrl', 'forumPostUrl']
    .map((key) => safeUrl(string(row, key)))
    .find(Boolean);
  return {
    ...transientBody(row.body ?? row.content ?? row.forumPostContent ?? row.forumCommentContent),
    source: 'gradual',
    connectionId: ctx.connectionId,
    externalId,
    identityExternalId: accountId(ctx, userId),
    type: `gradual.${type}`,
    occurredAt,
    ...(ref ? { ref } : {}),
    payload: metadata(row),
    ingestRunId: ctx.ingestRunId,
  };
}
