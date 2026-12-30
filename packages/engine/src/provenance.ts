/**
 * "Where did this value come from?" in a sentence, for the Profile card on a
 * member's page.
 *
 * The golden record already records the answer: `member_profiles.why` carries,
 * per field, the rule the winner won on, the observation it came from, and
 * every candidate it beat with the criterion each of them lost on. That is a
 * complete provenance graph and it is unreadable — `{rule: "observed_at",
 * chosen_obs: "…", considered: [{source: "github:8f3a…", lost_on:
 * "observed_at"}]}` is not what somebody hovering a name wants to be told.
 *
 * So this module renders it, and the rendering is deliberately narrow. Seven
 * shapes, one per thing the `why` record can actually say:
 *
 * | What happened                                  | Sentence                          |
 * |------------------------------------------------|-----------------------------------|
 * | one source, nothing to compare it with          | `Slack`                           |
 * | another source holds the same value             | `Slack, agrees with GitHub`       |
 * | it won on recency                               | `GitHub bio, newer than Slack`    |
 * | it won on source rank, another source disagrees | `Slack · GitHub says "Bangalore"` |
 * | the source asserted the address, not just saw it| `Slack, verified`                 |
 * | a person typed it                               | `Set by hand`                     |
 * | its source explicitly cleared it, nothing else  | `Cleared in HubSpot; history kept`|
 *
 * Plus one that is not in `why` at all, because it is not an observation:
 * `Email domain`, for a company nobody stated that we derived from a corporate
 * address. It is the same derivation the Organisations screen aggregates on,
 * and saying so is the difference between a company somebody wrote down and one
 * we worked out.
 *
 * The database readers load the profile and its verification/provider evidence;
 * sentence rendering itself is pure.
 */
import {
  asciiDnsSeparators,
  companyDomainFromEmail,
  emailDomain,
  samePageKey,
  type WhyRecord,
} from '@ocmgr/core';
import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { readEmailTrust, verifiedSightingSql } from './email-trust.js';
import { UUID } from './label-helpers.js';
import { valueNorm } from './normalise.js';

const { identities, memberProfiles, observations } = schema;

/**
 * What a person calls each source. `csv` is "CSV import" rather than "Csv"
 * because the sentence is read aloud in a tooltip, and `self` is "Set by hand"
 * because that is what a `self` observation is.
 */
const SOURCE_LABEL: Record<string, string> = {
  github: 'GitHub',
  slack: 'Slack',
  discourse: 'Discourse',
  vanilla: 'Higher Logic Vanilla',
  bevy: 'Bevy',
  luma: 'Luma',
  'gainsight-cc': 'Gainsight Customer Communities',
  gradual: 'Gradual',
  bettermode: 'Bettermode',
  circle: 'Circle',
  flarum: 'Flarum',
  verint: 'Verint Community',
  csv: 'CSV import',
  generic: 'Push API',
  enrichment: 'Enrichment',
  self: 'Set by hand',
};

/**
 * Where on the source the value sits, when the connector only ever reads it
 * from one place. `bio` comes from the bio; links come from the profile. It is
 * not decoration — "GitHub" and "GitHub profile" answer different questions
 * when somebody is deciding whether to trust a value.
 */
const FIELD_NOUN: Record<string, string> = {
  bio: 'bio',
  url: 'profile',
  profile_url: 'profile',
  xref: 'profile',
};

function sourceOf(ref: string): string {
  const [kind] = ref.split(':');
  return kind ?? ref;
}

/** Just the source: "GitHub". What the second half of a sentence names. */
function label(ref: string): string {
  const kind = sourceOf(ref);
  return SOURCE_LABEL[kind] ?? kind;
}

/**
 * The source and where on it the value sits: "GitHub bio".
 *
 * Only the *head* of a sentence gets the noun. "GitHub bio, newer than Slack"
 * reads; "GitHub bio, newer than Slack bio" reads like a stutter, and the
 * comparison is between sources rather than between two bios.
 */
function head(ref: string, field: string): string {
  const kind = sourceOf(ref);
  const name = label(ref);
  if (kind === 'self') return name;
  const noun = FIELD_NOUN[field];
  return noun === undefined ? name : `${name} ${noun}`;
}

function comparisonKey(field: string, value: string): string {
  // The links row combines url and profile_url, both normalized as URLs.
  if (field === 'links' || field === 'url' || field === 'profile_url')
    return samePageKey(valueNorm('url', value));
  return value.trim().toLowerCase();
}

export interface ProvenanceContext {
  /**
   * Observation ids the source asserted rather than merely saw — a Slack
   * profile email, a GitHub verified address. Only these earn ", verified".
   */
  verifiedObs?: ReadonlySet<string>;
  enrichmentObs?: ReadonlyMap<string, string>;
  sourceNames?: ReadonlyMap<string, string>;
}

/**
 * One sentence for one field of the golden record, or `null` when the record
 * says nothing (which is not the same as an empty sentence: the caller should
 * then not draw a provenance line at all).
 */
const CLEARED_SENTENCE = 'Cleared in HubSpot; history kept';

export function provenanceSentence(
  field: string,
  why: WhyRecord | undefined,
  context: ProvenanceContext = {},
): string | null {
  if (why === undefined) return null;
  if (why.rule === 'override') return 'Set by hand';
  if (why.rule === 'source_cleared') return CLEARED_SENTENCE;

  const winners = why.considered.filter((c) => c.lost_on === 'won');
  // A retracted value is no longer a source saying anything, so it neither
  // agrees nor disagrees with the winner. It is named on its own, below.
  const cleared = why.considered.some((c) => c.lost_on === 'source_cleared');
  const others = why.considered.filter(
    (c) => c.lost_on !== 'won' && c.lost_on !== 'source_cleared',
  );
  const sentence = rendered(field, why, winners, others, context);
  return sentence !== null && cleared ? `${sentence} · another source cleared it` : sentence;
}

function rendered(
  field: string,
  why: WhyRecord,
  winners: WhyRecord['considered'],
  others: WhyRecord['considered'],
  context: ProvenanceContext,
): string | null {
  const [winner] = winners;
  if (winner === undefined) return null;
  const named = (ref: string) =>
    sourceOf(ref) === 'self' ? label(ref) : (context.sourceNames?.get(ref) ?? label(ref));
  const heading = (ref: string) =>
    context.sourceNames?.has(ref) && sourceOf(ref) !== 'self' ? named(ref) : head(ref, field);
  const subject = context.enrichmentObs?.get(winner.obs) ?? heading(winner.source);

  // A union of several sources' values: the sentence names the sources, because
  // "which of these three links came from where" is the actual question.
  if (why.rule === 'union' && winners.length > 1) {
    const names = [
      ...new Set(winners.map((w) => context.enrichmentObs?.get(w.obs) ?? heading(w.source))),
    ];
    if (names.length > 1) {
      return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    }
    return names[0] ?? subject;
  }

  const verified = context.verifiedObs?.has(winner.obs) === true;
  if (verified) return `${subject}, verified`;

  const winnerValue = comparisonKey(field, winner.value);
  const agreeing = others.find(
    (o) =>
      comparisonKey(field, o.value) === winnerValue && named(o.source) !== named(winner.source),
  );
  if (agreeing !== undefined) return `${subject}, agrees with ${named(agreeing.source)}`;

  const conflicting = others.find((o) => comparisonKey(field, o.value) !== winnerValue);
  if (conflicting !== undefined) {
    const other = named(conflicting.source);
    // The overall rule compares the runner-up, who may agree with the winner.
    if (conflicting.lost_on === 'observed_at') return `${subject}, newer than ${other}`;
    return `${subject} · ${other} says “${conflicting.value}”`;
  }

  return subject;
}

export interface ProvenanceRow {
  candidates?: { value: string; source: string; selected: boolean }[];
  field: string;
  /** The golden record's value, as the screen shows it. */
  value: string[];
  /** The sentence, or absent when nothing is known about where it came from. */
  sentence?: string;
  /** True when we worked the value out rather than being told it. */
  derived?: boolean;
}

/**
 * The rows the Profile card draws, in the order it draws them.
 *
 * Fixed rather than "every field in the record": the card is a summary a person
 * scans, and a profile with eleven attributes should not become an eleven-row
 * table that pushes the linked accounts off the screen. Everything else is one
 * `fields: ["profile"]` away.
 */
export const PROVENANCE_FIELDS = [
  'name',
  'handle',
  'title',
  'employees',
  'company',
  'email',
  'location',
  'links',
] as const;

/** `location_city, location_country` read as one line; `url` and `profile_url` as one row. */
const COMPOSITE: Record<string, readonly string[]> = {
  location: ['location_city', 'location_country'],
  links: ['url', 'profile_url'],
};

function values(attrs: Record<string, string | string[]>, key: string): string[] {
  const v = attrs[key];
  if (v === undefined) return [];
  return (Array.isArray(v) ? v : [v]).filter((s) => s.trim() !== '');
}

export interface MemberProvenance {
  memberId: string;
  rows: ProvenanceRow[];
}

/**
 * The member's non-redacted enrichment evidence, shared by its two read views.
 * Recover only after a relation's near-empty estimate is disproved; each
 * selected account then probes its evidence through the composite tenant key.
 * Provenance sentences may select winner IDs; member detail omits that scope
 * and still receives the complete enrichment history.
 */
export async function memberEnrichmentRows(
  tx: TenantTx,
  memberId: string,
  observationIds?: readonly string[],
) {
  if (observationIds?.length === 0) return [];
  const bounded = await anyEstimateDisproved(
    tx,
    [identities, observations].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'member_enrichment_sample',
    })),
  );
  if (bounded)
    return (
      await tx.execute<{
        id: string;
        at: Date | string;
        provenance: typeof schema.connections.$inferSelect.config;
      }>(sql`
    select o.id, o.observed_at as at, c.config as provenance
    from ${identities} i
    cross join lateral (
      select o.id, o.observed_at from ${observations} o
      where o.workspace_id = i.workspace_id and o.identity_id = i.id and o.redacted_at is null
        ${observationIds === undefined ? sql`` : sql`and o.id = any(${sql.param([...observationIds])}::uuid[])`} offset 0
    ) o
    cross join lateral (
      select c.config from ${schema.connections} c
      where c.workspace_id = i.workspace_id and c.id = i.connection_id offset 0
    ) c
    where i.member_id = ${memberId}::uuid and i.source_kind = 'enrichment'
  `)
    ).rows.map((row) => ({ ...row, at: new Date(row.at) }));
  return tx
    .select({
      id: observations.id,
      at: observations.observedAt,
      provenance: schema.connections.config,
    })
    .from(observations)
    .innerJoin(identities, eq(identities.id, observations.identityId))
    .innerJoin(schema.connections, eq(schema.connections.id, identities.connectionId))
    .where(
      and(
        eq(identities.memberId, memberId),
        eq(identities.sourceKind, 'enrichment'),
        isNull(observations.redactedAt),
        observationIds === undefined
          ? undefined
          : sql`${observations.id} = any(${sql.param([...observationIds])}::uuid[])`,
      ),
    );
}

/** The Profile card's values and sentences, including trust and enrichment evidence. */
export async function memberProvenance(tx: TenantTx, memberId: string): Promise<MemberProvenance> {
  const [profile] = await tx
    .select({ attrs: memberProfiles.attrs, why: memberProfiles.why })
    .from(memberProfiles)
    .where(eq(memberProfiles.memberId, memberId))
    .limit(1);
  const attrs = profile?.attrs ?? {};
  const why = (profile?.why ?? {}) as Record<string, WhyRecord | undefined>;

  // Sentences consult trust and provider metadata only for winning facts.
  // Alternatives already carry their source/value in `why`; union sentences
  // can consume every winner, so retain all of them rather than chosen_obs.
  // Why also permits synthetic refs (for example override:member:field); they
  // do not match observation IDs, and must not be cast to UUIDs here.
  const winnerIds = [
    ...new Set(
      Object.values(why).flatMap((record) =>
        record === undefined || record.rule === 'override'
          ? []
          : record.considered
              .filter((candidate) => candidate.lost_on === 'won' && UUID.test(candidate.obs))
              .map((candidate) => candidate.obs),
      ),
    ),
  ];
  const verifiedObs = new Set<string>();
  if (winnerIds.length > 0) {
    const trust = await readEmailTrust(tx);
    const identityRows = await tx
      .select({ id: identities.id })
      .from(identities)
      .where(eq(identities.memberId, memberId));
    for (const slice of chunk(identityRows.map((i) => i.id))) {
      if (slice.length === 0) continue;
      const rows = await tx
        .select({ id: observations.id })
        .from(observations)
        .where(
          and(
            inArray(observations.identityId, slice),
            sql`${observations.id} = any(${sql.param(winnerIds)}::uuid[])`,
            verifiedSightingSql(
              trust,
              sql`${observations}`,
              // Only rendered winners need trust, while newer-sighting checks
              // inside verifiedSightingSql still see the complete history.
              sql`(select pi.connection_id from ${identities} pi where pi.id = ${observations.identityId})`,
              eq(observations.verified, true) as SQL,
            ),
            isNull(observations.redactedAt),
          ),
        );
      for (const r of rows) verifiedObs.add(r.id);
    }
  }
  const enriched = await memberEnrichmentRows(tx, memberId, winnerIds);
  const enrichmentObs = new Map(
    enriched.map((row) => {
      const source = String(row.provenance.provenance ?? 'enrichment').replace(/^enrichment:/, '');
      const name = source === 'pdl' ? 'People Data Labs' : source === 'apollo' ? 'Apollo' : source;
      return [row.id, `${name} · ${row.at.toISOString().slice(0, 10)}`];
    }),
  );
  const sourceRefs = new Set(
    Object.values(why).flatMap((record) =>
      record && record.rule !== 'override'
        ? record.considered.map((candidate) => candidate.source)
        : [],
    ),
  );
  const identityIds = [
    ...new Set(
      [...sourceRefs].map((ref) => ref.slice(ref.indexOf(':') + 1)).filter((id) => UUID.test(id)),
    ),
  ];
  const sourceNames = new Map<string, string>();
  for (const slice of chunk(identityIds)) {
    const connections = await tx
      .select({ id: identities.id, name: schema.connections.name })
      .from(identities)
      .innerJoin(schema.connections, eq(schema.connections.id, identities.connectionId))
      .where(inArray(identities.id, slice));
    for (const connection of connections)
      for (const ref of sourceRefs)
        if (ref.endsWith(`:${connection.id}`)) sourceNames.set(ref, connection.name);
  }
  const context: ProvenanceContext = { verifiedObs, enrichmentObs, sourceNames };

  const rows: ProvenanceRow[] = [];
  for (const field of PROVENANCE_FIELDS) {
    const keys = COMPOSITE[field] ?? [field];
    const value = keys.flatMap((k) => values(attrs, k));
    // The one row that can be true without an observation behind it.
    if (field === 'company' && value.length === 0) {
      const observedDomains = new Set(
        ['email', 'commit_email'].flatMap((key) =>
          (why[key]?.considered ?? [])
            .filter(
              (claim) =>
                !claim.source.startsWith('enrichment:') && claim.lost_on !== 'source_cleared',
            )
            .map((claim) => profileEmailDomain(claim.value))
            .filter((domain): domain is string => domain !== null),
        ),
      );
      const derived = derivedCompany(attrs, observedDomains);
      if (derived !== null) {
        rows.push({ field, value: [derived.name], sentence: 'Email domain', derived: true });
        continue;
      }
    }
    if (value.length === 0) {
      // Nothing current because its source said so: the one empty row drawn,
      // since a field that vanished without a word reads as lost data.
      if (keys.some((k) => why[k]?.rule === 'source_cleared'))
        rows.push({ field, value: [], sentence: CLEARED_SENTENCE });
      continue;
    }
    // A composite row's sentence comes from whichever half has one; the city is
    // the half a person recognises, so it goes first. A half its source cleared
    // has nothing in this row to describe.
    const sentence =
      keys
        .filter((k) => why[k]?.rule !== 'source_cleared')
        .map((k) => provenanceSentence(field, why[k], context))
        .find((s) => s !== null) ?? undefined;
    rows.push({
      field,
      value,
      ...(sentence === undefined ? {} : { sentence }),
      ...(field === 'handle'
        ? {
            candidates: (why.handle?.considered ?? []).map((c) => ({
              value: c.value,
              source: sourceNames.get(c.source) ?? c.source,
              selected: c.lost_on === 'won',
            })),
          }
        : {}),
    });
  }
  return { memberId, rows };
}

// The organisation key uses observations.value_norm. Profile attributes and
// their provenance retain the original spelling, including display names.
function profileEmailDomain(address: string): string | null {
  return companyDomainFromEmail(valueNorm('email', address));
}

/**
 * The employer a corporate address implies, when nobody stated one.
 *
 * The same derivation `organisations` aggregates on, so a member whose Profile
 * card says "Acme — Email domain" is a member the Acme row counts. Freemail is
 * excluded by `companyDomainFromEmail`, which is why a gmail address produces
 * nothing rather than an organisation called "Gmail".
 */
export function derivedCompany(
  attrs: Record<string, string | string[]>,
  observedDomains?: ReadonlySet<string>,
): { name: string; domain: string } | null {
  for (const key of ['email', 'commit_email']) {
    for (const address of values(attrs, key)) {
      const domain = profileEmailDomain(address);
      if (domain !== null && (observedDomains === undefined || observedDomains.has(domain)))
        return { name: organisationNameFromDomain(domain), domain };
    }
  }
  return null;
}

/**
 * `acme.io` → "Acme"; `mail.acme-labs.co.uk` → "Acme Labs".
 *
 * No public-suffix list: the registrable label is taken as the last label
 * before a known two-part suffix, and `mail.` and `www.` are dropped. It is a
 * display name, not a key — the key stays the domain — so a name that reads
 * slightly wrong for an unusual TLD costs a person nothing, while a wrong key
 * would split one company into two rows.
 *
 * The live demo's fictional companies are subdomains of ours, so they take
 * their names from the subdomain: `acme-labs-demo.ocmgr.com` → "Acme Labs".
 */
export function organisationNameFromDomain(domain: string): string {
  const host = asciiDnsSeparators(domain).toLowerCase();
  const parts = host.split('.').filter((p) => p !== '');
  const two = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac']);
  let index = parts.length - 2;
  if (parts.length >= 3 && two.has(parts[parts.length - 2] ?? '')) index = parts.length - 3;
  const demo = /^([-_]*[a-z0-9][a-z0-9_-]*)-demo\.ocmgr\.com\.?$/.exec(host)?.[1];
  const label = demo ?? parts[Math.max(0, index)] ?? domain;
  return label
    .split(/[-_]/)
    .filter((w) => w !== '')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** The `email` of an address, for the organisation key. Re-exported for the rollup. */
export { companyDomainFromEmail, emailDomain };
