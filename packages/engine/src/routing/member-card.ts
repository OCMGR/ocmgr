import { looksLikeEmail, type SourceKind } from '@ocmgr/core';

import type { TenantTx } from '@ocmgr/db';

import { and, eq, sql } from 'drizzle-orm';

import { notErasedIdentitySql } from '../erasedGuard.js';
import { legacyGithubCommitLoginSql } from '../github-commit-profile.js';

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
        (ref !== null && !/^https?:\/\//.test(ref) ? ref : undefined));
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
 * `headline` is the source the card's headline is about — the account that did
 * the thing — and is excluded from the chips, because *that* account is not
 * "another account". An ad-hoc card about a member has no such account and
 * passes `undefined`, so every account is a chip and the name falls back to any
 * handle the graph has rather than one source's.
 */
export async function memberCardOf(
  tx: TenantTx,
  memberId: string,
  headline: SourceKind | undefined,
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
      source: identities.sourceKind,
      externalId: identities.externalId,
      firstSeen: identities.firstSeen,
    })
    .from(identities)
    .where(and(eq(identities.memberId, memberId), notErasedIdentitySql(sql`${identities.id}`)))
    .orderBy(identities.sourceKind, identities.externalId);

  // Per account, not per source: a member with two GitHub accounts has two
  // handles, and keying them by source would label both chips with whichever
  // was observed last, linking each to the same profile.
  const handles = await tx.execute<{
    identity_id: string;
    source_kind: SourceKind;
    value: string;
    field: string;
    observed_at: Date | string;
  }>(sql`
    select distinct on (i.id, o.field) i.id as identity_id, i.source_kind, o.value, o.field,
           o.observed_at
    from observations o
    join ${identities} i on i.id = o.identity_id
    where i.member_id = ${memberId}::uuid
      and ${notErasedIdentitySql(sql`i.id`)}
      and o.field in ('handle', 'profile_url')
      and o.value is not null
      and not ${legacyGithubCommitLoginSql(sql`i`, sql`o`)}
    order by i.id, o.field, o.observed_at desc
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
  // A source's handle, for the name fallback: the one observed last across its
  // accounts, sources in the order the chips are listed.
  const newest = new Map<string, { value: string; at: number }>();
  for (const h of handles.rows) {
    if (h.field !== 'handle') continue;
    const at = new Date(h.observed_at).getTime();
    const seen = newest.get(h.source_kind);
    if (seen === undefined || at > seen.at) newest.set(h.source_kind, { value: h.value, at });
  }
  const handleBySource = new Map(
    [...newest.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([source, h]) => [source, h.value]),
  );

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
  const shown = identityRows.filter((i) => i.source !== headline);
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
    .map((i) => i.firstSeen)
    .filter((d): d is Date => d !== null)
    .map((d) => d.getTime());
  // `'Somebody'` is the honest answer when every candidate is an address.
  const name =
    notAnAddress(attr(attrs, 'name')) ??
    notAnAddress(headline === undefined ? undefined : handleBySource.get(headline)) ??
    notAnAddress([...handleBySource.values()][0]) ??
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
