import { looksLikeEmail } from '@ocmgr/core';

import type { TenantTx } from '@ocmgr/db';

import { and, eq, inArray, sql } from 'drizzle-orm';

import { carrierIdentitySql } from '../carriers.js';
import { idScopeWhere, notErasedIdentitySql } from '../erasedGuard.js';
import { legacyGithubCommitLoginSql } from '../github-commit-profile.js';
import { activityRefUrl } from '../query.js';

import type { locationOf } from '../routing-match.js';

import type { IdentityChip, RoutingMessageSubject } from '../routing-message.js';

import { identities, memberProfiles } from './shared.js';

export { looksLikeEmail };

const opaque = /^(?:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|(?:csv:)?row:[\da-f]+|[\da-f]{32,})$/i;

export function cardSender(displayName?: string) {
  const name = displayName?.trim();
  return name && !name.includes('@') && !opaque.test(name) ? name : 'Datum';
}

/** How many of a member's other accounts the card names before it says "+N more". */
export const MAX_IDENTITY_CHIPS = 4;

/** `payload.title` and nothing else — the ADR 0007 rule, at the read. */
export function titleOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const t = (payload as { title?: unknown }).title;
  return typeof t === 'string' && t.trim() !== '' ? t : undefined;
}

/** `#support`, `acme/widgets`, `Announcements` — whichever the source has. */
export function placeOf(
  candidate: ReturnType<typeof locationOf>,
  ref: string | null,
): string | undefined {
  const place =
    candidate.channelName !== undefined
      ? `#${candidate.channelName}`
      : (candidate.repoName ??
        candidate.categoryName ??
        (ref !== null && activityRefUrl(ref) === undefined ? ref : undefined));
  return place &&
    !looksLikeEmail(place) &&
    !opaque.test(place) &&
    !/^[CDG][A-Z0-9]{8,}$/.test(place)
    ? place
    : undefined;
}

export const attr = (attrs: Record<string, unknown>, key: string): string | undefined => {
  const v = attrs[key];
  if (typeof v === 'string' && v.trim() !== '') return v;
  if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim() !== '') return v[0];
  return undefined;
};

/**
 * The *person* half of a card: name, company, title, first seen, and every
 * other account the graph has linked to them.
 *
 * Read attribute by attribute rather than through `getMember`'s `profile` field
 * group, which returns the whole golden record including email addresses. A
 * Slack channel is the least appropriate place in the product for an address to
 * appear, and "we only put some of what we fetched on the card" is a weaker
 * guarantee than not fetching it.
 *
 * Activity cards exclude just the acting account, including a copy of it that
 * another connection read. Profile and segment cards have no actor, so every
 * account is eligible for a chip.
 */
export async function memberCardOf(
  tx: TenantTx,
  memberId: string,
  actorIdentityId: string | undefined,
): Promise<RoutingMessageSubject['member']> {
  // Callers hold the graph fence. A live holder can retain erased source twins;
  // their storage identifiers and dates are not card facts about that holder.
  const [profile] = await tx
    .select({ attrs: memberProfiles.attrs })
    .from(memberProfiles)
    .where(eq(memberProfiles.memberId, memberId))
    .limit(1);
  const attrs = (profile?.attrs ?? {}) as Record<string, unknown>;

  const identityRows = await tx
    .select({
      id: identities.id,
      connectionId: identities.connectionId,
      source: identities.sourceKind,
      externalId: identities.externalId,
      firstSeen: identities.firstSeen,
      lastSeen: identities.lastSeen,
      carrier: carrierIdentitySql(sql`${identities}`),
    })
    .from(identities)
    .where(and(eq(identities.memberId, memberId), notErasedIdentitySql(sql`${identities.id}`)))
    .orderBy(identities.sourceKind, identities.externalId);

  // A manual activity can be the first sighting, but its actor is not an account.
  const accounts = identityRows.filter((i) => !i.carrier);
  // One account read by two connections (a Slack export beside the Slack API) is
  // still the account that acted, not another one to list.
  const actor = accounts.find((i) => i.id === actorIdentityId);
  const acting = new Set(actor && [actor.id]);
  const copies = accounts.filter((i) => i.externalId === actor?.externalId && i.id !== actor.id);
  if (actor && copies.length > 0) {
    const sameAccount = await tx
      .select({ id: identities.id })
      .from(identities)
      .where(
        and(
          inArray(
            identities.id,
            copies.map((i) => i.id),
          ),
          await idScopeWhere(tx, actor.connectionId),
        ),
      );
    for (const i of sameAccount) acting.add(i.id);
  }

  // Per account, not per source: a member with two GitHub accounts has two
  // handles, and keying them by source would label both chips with whichever
  // was observed last, linking each to the same profile.
  // Let Postgres order the latest observations at their stored precision.
  // The first usable handle is the profile fallback (alphabetical source, newest account).
  const handles = await tx.execute<{
    identity_id: string;
    value: string;
    field: string;
  }>(sql`
    select identity_id, value, field from (
      select distinct on (i.id, o.field) i.id as identity_id, i.source_kind, o.value, o.field,
             o.observed_at
      from observations o
      join ${identities} i on i.id = o.identity_id
      where i.member_id = ${memberId}::uuid
        and ${notErasedIdentitySql(sql`i.id`)}
        and o.field in ('handle', 'profile_url')
        and o.value is not null
        and not ${legacyGithubCommitLoginSql(sql`i`, sql`o`)}
      order by i.id, o.field, o.observed_at desc, o.id desc
    ) latest
    order by source_kind::text collate "C", observed_at desc, identity_id
  `);
  /*
   * ADR 0007, at the places on a card where a value nobody here chose ends up.
   *
   * A `handle` observation is whatever the source called the account, and the
   * CSV catalogue's `handle` transform accepts any non-empty cell — so a
   * "username" column that actually holds addresses (a Common Room export
   * often does) puts one here. It reaches a channel as a chip, and as the
   * card's *name* the moment the golden record has none, which is exactly the
   * member an ad-hoc card is most likely to be about.
   */
  const notAnAddress = (value: string | undefined): string | undefined =>
    value === undefined || looksLikeEmail(value) || opaque.test(value) ? undefined : value;

  const urlByIdentity = new Map<string, string>();
  const handleByIdentity = new Map<string, string>();
  for (const h of handles.rows) {
    if (h.field === 'profile_url') urlByIdentity.set(h.identity_id, h.value);
    else handleByIdentity.set(h.identity_id, h.value);
  }
  /*
   * A chip whose only label is an address is left off the card entirely.
   *
   * Both halves of the label are strings a source chose: a `handle`
   * observation, and failing that the account's own external id. The CSV
   * catalogue's `handle` transform accepts any non-empty cell and a CSV's
   * external id is whatever the export keyed rows by, so either can be an
   * address. ADR 0007's answer is not to print it, and the account is counted
   * into `moreIdentities` rather than silently disappearing.
   */
  const shown = accounts.filter((i) => !acting.has(i.id));
  const chips: IdentityChip[] = [];
  for (const i of shown) {
    const handle =
      notAnAddress(handleByIdentity.get(i.id)) ??
      (i.source === 'csv' || (i.source === 'slack' && /^[UW][A-Z0-9]+$/.test(i.externalId))
        ? undefined
        : notAnAddress(i.externalId));
    if (handle === undefined) continue;
    const url = urlByIdentity.get(i.id);
    chips.push({ source: i.source, handle, ...(url !== undefined ? { url } : {}) });
  }
  const withheld = shown.length - chips.length;

  const firstSeenTimes = identityRows
    .flatMap((i) => [i.firstSeen, i.lastSeen])
    .filter((d): d is Date => d !== null)
    .map((d) => d.getTime());
  // `'Somebody'` is the honest answer when every candidate is an address.
  const name =
    notAnAddress(attr(attrs, 'name')) ??
    [...handleByIdentity]
      .filter(([id]) => actorIdentityId === undefined || acting.has(id))
      .map(([, handle]) => notAnAddress(handle))
      .find((handle) => handle !== undefined) ??
    'Somebody';
  // Company and job title are golden-record strings a source chose too, so an
  // address in either is left off rather than printed (ADR 0007).
  const company = notAnAddress(attr(attrs, 'company'));
  const memberTitle = notAnAddress(attr(attrs, 'title'));

  return {
    id: memberId,
    name,
    ...(company !== undefined ? { company } : {}),
    ...(memberTitle !== undefined ? { title: memberTitle } : {}),
    ...(firstSeenTimes.length > 0
      ? { firstSeen: new Date(Math.min(...firstSeenTimes)).toISOString() }
      : {}),
    identities: chips.slice(0, MAX_IDENTITY_CHIPS),
    ...(withheld + Math.max(0, chips.length - MAX_IDENTITY_CHIPS) > 0
      ? { moreIdentities: withheld + Math.max(0, chips.length - MAX_IDENTITY_CHIPS) }
      : {}),
  };
}
