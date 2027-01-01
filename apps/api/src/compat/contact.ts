/**
 * Finding a contact by email or social, and rendering it in the shape Common
 * Room's `GET /members` documents.
 *
 * The lookup is the interesting half. Their API has one contact per person and
 * an email is a column; ours has a member made of identities, an email is an
 * observation with a `verified` flag, and a social handle is an `xref` claim.
 * So "find the contact with this email" becomes "find every identity carrying
 * this address, verified or not, and return the members they belong to" — and
 * it can legitimately return more than one member, which is why the documented
 * response is an array. That is not a defect of the mapping; it is the review
 * queue's whole reason for existing, showing through.
 *
 * Two things the rendering says out loud:
 *
 * - `common_room_member_url` is *our* member URL. The field name is theirs and
 *   has to stay for a client that reads it, but pointing it at commonroom.io
 *   would be a lie, and pointing it nowhere would break the one link a person
 *   actually clicks.
 * - `activities_count`, `first_seen` and `last_active` are real, computed from
 *   the graph. Anything we cannot answer is absent rather than zero: a contact
 *   with no `bio` has no bio, and `""` would claim otherwise.
 */
import { normaliseEmail } from '@ocmgr/core';
import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import { memberLabels, notErasedActivitySql, RECORDED_MILESTONE_SQL } from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { canonicalXref } from './map.js';
import { contactProfileRefs } from './profile-refs.js';
import type { ContactLookupKey } from './schemas.js';

const { activityEvents, identities, memberProfiles, observations } = schema;

export interface ContactCustomField {
  name: string;
  type: string;
  value: unknown;
}

/**
 * Their contact ids are integers and ours are uuids, and a segment appears in
 * the contact shape as `{id: number, name}`. `numericId` gives the same stable
 * integer for the same uuid, which is enough for a client that groups or
 * compares them; `GET /segments` carries the uuid too.
 */

/** The documented contact object, field for field. */
export interface Contact {
  fullName?: string;
  activities_count: number;
  avatar?: string;
  bio?: string;
  organization?: string;
  title?: string;
  first_seen?: string;
  last_active?: string;
  location?: Record<string, string>;
  member_tags: string[];
  segments: { id: number; name: string }[];
  url?: string;
  twitter?: string;
  github?: string;
  linkedin?: string;
  discord?: string;
  youtube?: string;
  common_room_member_url: string;
  custom_fields: ContactCustomField[];
  /**
   * Not in their schema, and additive on purpose: their contact ids are numbers
   * and ours are uuids, so a client that wants to call the rest of *our* API
   * needs the real one. Extra properties are legal in their response.
   */
  member_id: string;
}

/**
 * Their `/user/{email}` returns `[{id: <integer>}]`, and a client may well be
 * reading `.id`. Our ids are uuids, so this derives a stable non-negative
 * integer from one — FNV-1a folded into 48 bits, comfortably inside a double,
 * and deterministic, so the same member is the same number every time. It is a
 * display id: nothing accepts it back, and `member_id` beside it is the id that
 * works.
 */
export function numericId(uuid: string): number {
  let hash = 0xcbf29ce4n;
  for (const byte of Buffer.from(uuid.replaceAll('-', ''), 'hex')) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return Number(hash % 0x1000000000000n);
}

/** How each lookup key is stored, so a query can find it. */
function lookupSql(key: ContactLookupKey, value: string) {
  if (key === 'email') {
    const normalised = normaliseEmail(value) ?? value.trim().toLowerCase();
    // Verified *and* unverified: a contact who pushed their address through
    // this very API has an unverified one, and refusing to find them would
    // make the compat layer unable to read back what it just wrote.
    return sql`o.field in ('email', 'commit_email') and o.value_norm = ${normalised}`;
  }
  // The same function the mapper wrote the value with, so the two sides cannot
  // drift: `@ada`, `ada` and `https://twitter.com/ada` all become `twitter:ada`
  // going in and coming out.
  const canonical = canonicalXref(key, value);
  if (canonical === undefined) return sql`false`;
  if (key === 'linkedin') {
    const slug = canonical.slice('linkedin:'.length).toLowerCase();
    return sql`o.field = 'xref' and lower(o.value) in (${`linkedin:${slug}`}, ${`linkedin:in/${slug}`})`;
  }
  if (key === 'github' && canonical.startsWith('github-login:')) {
    const legacy = `github:${canonical.slice('github-login:'.length)}`;
    // observationXrefKey in core: legacy Discourse claims share a spelling
    // for profile logins and stable account IDs, so they cannot prove a login.
    return sql`o.field = 'xref' and lower(o.value) in (${canonical}, ${legacy})
      and (lower(o.value) = ${canonical} or i.source_kind <> 'discourse')`;
  }
  // `xref`, not `xref_mention`: a mention is a link somebody pasted about
  // somebody else (core's types say so at length), and looking a person up by
  // one would return whoever talked about them.
  return sql`o.field = 'xref' and lower(o.value) = ${canonical.toLowerCase()}`;
}

export interface ContactLookup {
  key: ContactLookupKey;
  value: string;
}

/** Members carrying this address or claim, most recently active first. */
export async function findContactMemberIds(
  tx: TenantTx,
  lookup: ContactLookup,
  limit = 25,
): Promise<string[]> {
  // Underestimated owners can make a selective claim lookup rescan the
  // tenant's observations or members for every account. Keep ordinary joins
  // unless either owning relation supplies a disproving witness.
  const boundedOwners = await anyEstimateDisproved(
    tx,
    [identities, schema.members].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'compat_contact_owner_sample',
    })),
  );
  const owners = boundedOwners
    ? sql`join lateral (
        select i.member_id, i.last_seen, i.workspace_id, i.source_kind from ${identities} i
        where i.workspace_id = o.workspace_id and i.id = o.identity_id offset 0
      ) i on true
      join lateral (
        select m.id, m.status from ${schema.members} m
        where m.workspace_id = i.workspace_id and m.id = i.member_id offset 0
      ) m on true`
    : sql`join ${identities} i on i.id = o.identity_id
      join ${schema.members} m on m.id = i.member_id`;
  const rows = await tx.execute<{ member_id: string }>(sql`
    select i.member_id, max(i.last_seen) as last_seen
    from ${observations} o
    ${owners}
    where ${lookupSql(lookup.key, lookup.value)}
      and o.value is not null
      and m.status = 'active'
    group by i.member_id
    order by max(i.last_seen) desc nulls last, i.member_id
    limit ${limit}
  `);
  return rows.rows.map((r) => r.member_id);
}

function first(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v[0] : v;
}

function all(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

/** `github:octocat` → `octocat`, for the flat social fields their shape has. */
function handleOf(xrefs: string[], platform: string): string | undefined {
  const prefix = `${platform}:`;
  return xrefs.find((x) => x.toLowerCase().startsWith(prefix))?.slice(prefix.length);
}

export interface RenderOptions {
  /** The base URL a member link is built from, e.g. `https://ocmgr.example`. */
  publicUrl: string;
}

/** Render the members as the documented contact array. One query per shape, not per member. */
export async function renderContacts(
  tx: TenantTx,
  memberIds: readonly string[],
  options: RenderOptions,
): Promise<Contact[]> {
  if (memberIds.length === 0) return [];
  const ids = sql.join(
    memberIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

  const profiles = new Map<string, Record<string, string | string[]>>();
  for (const row of (
    await tx
      .select({ memberId: memberProfiles.memberId, attrs: memberProfiles.attrs })
      .from(memberProfiles)
      .where(sql`${memberProfiles.memberId} in (${ids})`)
  ).values()) {
    profiles.set(row.memberId, row.attrs);
  }

  const profileRefs = await contactProfileRefs(
    tx,
    new Map([...profiles].map(([id, attrs]) => [id, all(attrs.xref)])),
  );

  // Read each selected account's activity once for both aggregates. The scalar
  // aggregate retains zero-event accounts for the first/last-seen fallback.
  // An erased person's second account can now belong to somebody else.
  const erased = await notErasedActivitySql(tx);
  const seen = new Map<string, { first?: string; last?: string; activities: number }>();
  for (const row of (
    await tx.execute<{
      member_id: string;
      first_seen: Date | null;
      last_seen: Date | null;
      last_activity: Date | null;
      activities: number;
    }>(sql`
      select i.member_id,
             min(i.first_seen) as first_seen,
             max(i.last_seen) as last_seen,
             max(a.last_activity) as last_activity,
             sum(a.activities)::int as activities
      from ${identities} i
      cross join lateral (
        select max(a.occurred_at) as last_activity, count(*)::int as activities
        from ${activityEvents} a
        where a.workspace_id = i.workspace_id and a.identity_id = i.id and a.type not in ${RECORDED_MILESTONE_SQL}
          ${erased ? sql`and ${erased}` : sql``}
      ) a
      where i.member_id in (${ids})
      group by i.member_id
    `)
  ).rows) {
    // `last_active` is their word and it means activity, not "last time we
    // heard about this person". A profile push updates `last_seen`, so using
    // that would report a contact as active on the day their record was
    // re-synced. The last activity is the answer; `last_seen` is the fallback
    // for a contact who has been pushed but has never done anything.
    const last = row.last_activity ?? row.last_seen;
    seen.set(row.member_id, {
      ...(row.first_seen !== null ? { first: new Date(row.first_seen).toISOString() } : {}),
      ...(last !== null ? { last: new Date(last).toISOString() } : {}),
      activities: row.activities,
    });
  }

  // Tags, segments and custom values are member-level (ADR 0023), and this is
  // the shape their contact object already documents for all three.
  const labels = await memberLabels(tx, memberIds);

  return memberIds.map((memberId) => {
    const attrs = profiles.get(memberId) ?? {};
    const window = seen.get(memberId) ?? { activities: 0 };
    const xrefs = profileRefs.get(memberId) ?? [];
    const location: Record<string, string> = {};
    const city = first(attrs.location_city);
    const country = first(attrs.location_country);
    if (city !== undefined) location.city = city;
    if (country !== undefined) location.country = country;

    const mine = labels.get(memberId);
    const contact: Contact = {
      activities_count: window.activities,
      member_tags: (mine?.tags ?? []).map((t) => t.name),
      // Explicit segment membership, which is the half a client can act on:
      // evaluating every segment's saved filter for every contact on a lookup
      // would be a scan of the whole community per segment.
      segments: (mine?.segments ?? []).map((s) => ({ id: numericId(s.id), name: s.name })),
      common_room_member_url: `${options.publicUrl.replace(/\/+$/, '')}/members/${memberId}`,
      custom_fields: (mine?.customFields ?? []).map((f) => ({
        name: f.name,
        type: f.valueType,
        value: f.value,
      })),
      member_id: memberId,
    };
    const set = <K extends keyof Contact>(k: K, v: Contact[K] | undefined) => {
      if (v !== undefined) contact[k] = v;
    };
    set('fullName', first(attrs.name));
    set('avatar', first(attrs.avatar_url));
    set('bio', first(attrs.bio));
    set('organization', first(attrs.company));
    set('title', first(attrs.title));
    set('first_seen', window.first);
    set('last_active', window.last);
    if (Object.keys(location).length > 0) contact.location = location;
    set('url', first(attrs.profile_url) ?? first(attrs.url));
    set('twitter', handleOf(xrefs, 'twitter'));
    set('github', handleOf(xrefs, 'github'));
    set('linkedin', handleOf(xrefs, 'linkedin'));
    set('discord', handleOf(xrefs, 'discord'));
    set('youtube', handleOf(xrefs, 'youtube'));
    return contact;
  });
}
