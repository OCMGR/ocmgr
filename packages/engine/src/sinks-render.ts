/**
 * What a sink is given to map: one member, rendered (ADR 0031).
 *
 * The subject is deliberately the `member.*` event payload plus the handful of
 * derived things a CRM row wants and an event body has no business carrying.
 * Two properties hold, and both are the reason this is a file of its own:
 *
 * **The personal-data gate is applied here, once.** `eventProfile` — the same
 * function every `member.*` event body goes through — decides which attributes
 * survive, so "what may leave this instance" has one answer rather than two that
 * drift. A field the gate withholds is *absent* from the subject, so a mapping
 * naming it maps nothing at all; there is no second place where an address could
 * reappear.
 *
 * **Everything is read in bulk or not at all.** A backfill page is five hundred
 * members, and a renderer that read a profile, a tag list and an activity count
 * per member would make fifteen hundred round trips to describe them. Every read
 * here takes the whole page.
 *
 * What is not here is as deliberate: no message text (ADR 0007 — it is not
 * stored), no review state, no scores, and no `employees` (a headcount comes
 * from a BYO enrichment provider or from nowhere, and a field called `employees`
 * holding our *member* count would be worse than no field).
 */
import { normaliseEmail } from '@ocmgr/core';
import { displayInstant, schema, type TenantTx } from '@ocmgr/db';
import { eventProfile, eventsIncludePersonalData } from '@ocmgr/events';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { activityWindow } from './activity-window.js';
import { RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import { accountSourcesSql } from './carriers.js';
import { chunk } from './chunk.js';
import { readEmailTrust, verifiedSightingSql } from './email-trust.js';
import { notErasedActivitySql } from './erasedGuard.js';
import { communityOrganisationsRelation, organisationReadySql } from './organisation-community.js';
import { communityAtMostAmong } from './organisation-send.js';
import { getWorkspaceSettings } from './team-state.js';

const {
  activityEvents,
  identities,
  memberProfiles,
  memberTags,
  observations,
  organisationMembers,
  organisationTags,
  organisations,
  segmentMemberships,
  segments,
  tags,
} = schema;

/**
 * One member, as a sink mapping sees them.
 *
 * The keys are exactly `SINK_SUBJECT_FIELDS` in
 * `packages/connectors/catalogue/src/sinks.ts`, which is what a mapping's
 * `from` pointers are checked against at load — so a mapping cannot name a key
 * this type does not have, and adding one here without adding it there makes it
 * unreachable rather than silently absent.
 */
export interface SinkSubject extends Record<string, unknown> {
  member_id: string;
  name?: string;
  handle?: string;
  company?: string;
  title?: string;
  location?: string;
  location_city?: string;
  location_country?: string;
  primary_email?: string;
  email_verified?: boolean;
  profile_url?: string;
  avatar_url?: string;
  tags: string[];
  segments: string[];
  sources: string[];
  first_seen?: string;
  last_seen?: string;
  activity_90d: number;
  organisation_name?: string;
  organisation_domain?: string;
  organisation_github?: string;
}

export const SINK_ACTIVITY_WINDOW_DAYS = 90;
export const sinkActivityInterval = sql`${`${SINK_ACTIVITY_WINDOW_DAYS} days`}::interval`;
export const sinkActivityWindow = activityWindow(sinkActivityInterval);

/** Shared by the delivery renderer and the bounded activity refresh comparison. */
export async function memberActivityFields(
  tx: TenantTx,
  slice: readonly string[],
  activityErasure: SQL | undefined,
) {
  const out = new Map<string, Pick<SinkSubject, 'first_seen' | 'last_seen' | 'activity_90d'>>();
  for (const id of slice) out.set(id, { activity_90d: 0 });
  if (!slice.length) return out;
  /*
   * First seen, last seen and the ninety-day count in one pass over the
   * member's activity. `now()` rather than a parameter for the window, because
   * the row this feeds is written in the same transaction and a clock skew
   * between the two would show up as a count that disagrees with the dates
   * beside it.
   */
  const activity = await tx.execute<{
    member_id: string;
    first_at: string | null;
    last_at: string | null;
    recent: number;
  }>(sql`
      select i.member_id,
             ${displayInstant(sql`min(a.occurred_at)`)} as first_at,
             ${displayInstant(sql`max(a.occurred_at)`)} as last_at,
             count(*) filter (
               where ${sinkActivityWindow.includes(sql`a.occurred_at`)}
             )::int as recent
      from ${activityEvents} a
      join ${identities} i on i.id = a.identity_id
      where i.member_id in (${sql.join(
        slice.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}) and a.type not in ${RECORDED_MILESTONE_SQL} and ${activityErasure ?? sql`true`}
      group by i.member_id
    `);
  for (const row of activity.rows) {
    const subject = out.get(row.member_id);
    if (subject === undefined) continue;
    if (row.first_at !== null) subject.first_seen = row.first_at;
    if (row.last_at !== null) subject.last_seen = row.last_at;
    subject.activity_90d = row.recent;
  }

  return out;
}

const first = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

export interface RenderSinkSubjectsOptions {
  /** The workspace's `events_include_personal_data`, read once by the caller. */
  includePersonalData?: boolean;
  now?: Date;
}

/**
 * A page of members, rendered.
 *
 * A member with no profile row yet still gets a subject — ids, and whatever the
 * labels say. That is the honest answer: somebody created a millisecond ago has
 * not been through `recomputeProfiles`, and a sink that waited for one would
 * skip the person it was created to send.
 */
export async function renderSinkSubjects(
  tx: TenantTx,
  memberIds: readonly string[],
  options: RenderSinkSubjectsOptions = {},
): Promise<Map<string, SinkSubject>> {
  const out = new Map<string, SinkSubject>();
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return out;
  const includePersonalData = options.includePersonalData ?? (await eventsIncludePersonalData(tx));
  const activityErasure = await notErasedActivitySql(tx);
  for (const id of ids) {
    out.set(id, { member_id: id, tags: [], segments: [], sources: [], activity_90d: 0 });
  }

  for (const slice of chunk(ids)) {
    const profiles = await tx
      .select({ memberId: memberProfiles.memberId, attrs: memberProfiles.attrs })
      .from(memberProfiles)
      .where(inArray(memberProfiles.memberId, slice));
    for (const row of profiles) {
      const subject = out.get(row.memberId);
      if (subject === undefined) continue;
      // The gate, and the only place it is applied. Location is personal data
      // in event bodies too, so the city and country come out of it as well.
      const gated = eventProfile(row.attrs, includePersonalData) ?? {};
      const city = first(gated.location_city);
      const country = first(gated.location_country);
      assign(subject, 'name', first(gated.name));
      assign(subject, 'handle', first(gated.handle));
      assign(subject, 'company', first(gated.company));
      assign(subject, 'title', first(gated.title));
      assign(subject, 'location_city', city);
      assign(subject, 'location_country', country);
      const combined = [city, country].filter((v) => v !== undefined && v !== '');
      assign(subject, 'location', first(gated.location));
      if (!subject.location && combined.length > 0) subject.location = combined.join(', ');
      const email = first(gated.email);
      if (email) subject.primary_email = normaliseEmail(email, { preserveCase: true }) ?? email;
      assign(subject, 'profile_url', first(gated.profile_url));
      assign(subject, 'avatar_url', first(gated.avatar_url));
    }

    const labels = await tx
      .select({ memberId: memberTags.memberId, name: tags.name })
      .from(memberTags)
      .innerJoin(tags, sql`${tags.id} = ${memberTags.tagId}`)
      .where(and(inArray(memberTags.memberId, slice), isNull(tags.deletedAt)));
    for (const row of labels) out.get(row.memberId)?.tags.push(row.name);

    const inSegments = await tx
      .select({ memberId: segmentMemberships.memberId, name: segments.name })
      .from(segmentMemberships)
      .innerJoin(segments, sql`${segments.id} = ${segmentMemberships.segmentId}`)
      .where(
        and(
          inArray(segmentMemberships.memberId, slice),
          isNull(segmentMemberships.leftAt),
          isNull(segments.deletedAt),
        ),
      );
    for (const row of inSegments) out.get(row.memberId)?.segments.push(row.name);

    const sourceRows = await tx
      .select({ memberId: identities.memberId, sources: accountSourcesSql(sql`${identities}`) })
      .from(identities)
      .where(inArray(identities.memberId, slice))
      .groupBy(identities.memberId);
    for (const row of sourceRows) out.get(row.memberId)?.sources.push(...row.sources);

    const activity = await memberActivityFields(tx, slice, activityErasure);
    for (const [id, values] of activity) {
      const subject = out.get(id);
      if (subject) Object.assign(subject, values);
    }

    const orgs = await tx
      .select({
        memberId: organisationMembers.memberId,
        name: organisations.name,
        domain: organisations.domain,
        githubLogin: organisations.githubLogin,
      })
      .from(organisationMembers)
      .innerJoin(organisations, sql`${organisations.id} = ${organisationMembers.organisationId}`)
      .where(
        and(
          inArray(organisationMembers.memberId, slice),
          eq(organisationMembers.erasurePending, false),
        ),
      )
      // The first row per member is the one kept, so it is the product's own
      // pick (`members-list.ts`): an email domain before a GitHub org, then
      // the larger, then by name. Without ordering, a member at both `acme.io`
      // and `github:acme-oss` would send whichever heap order returns first,
      // making the CRM's company change as memberships are recomputed.
      .orderBy(
        organisationMembers.memberId,
        sql`(${organisations.kind} = 'email_domain') desc`,
        sql`${organisations.memberCount} desc`,
        organisations.name,
      );
    for (const row of orgs) {
      const subject = out.get(row.memberId);
      if (subject === undefined || subject.organisation_name !== undefined) continue;
      subject.organisation_name = row.name;
      assign(subject, 'organisation_domain', row.domain ?? undefined);
      assign(subject, 'organisation_github', row.githubLogin ?? undefined);
    }

    /*
     * Whether anybody *proved* the address the golden record settled on.
     *
     * Only asked when there is an address to ask about, which on a workspace
     * with the gate off is never. A mapping may write this into a CRM property,
     * and a CRM told "verified" about an address a forum user typed is a CRM
     * that will send mail on our word — so the claim is read from the
     * observation that carries it rather than inferred from the profile.
     */
    const withEmail = slice.filter((id) => out.get(id)?.primary_email !== undefined);
    if (withEmail.length > 0) {
      const trust = await readEmailTrust(tx);
      const verified = await tx
        .selectDistinct({ memberId: identities.memberId, value: observations.valueNorm })
        .from(observations)
        .innerJoin(identities, sql`${identities.id} = ${observations.identityId}`)
        .where(
          and(
            inArray(identities.memberId, withEmail),
            inArray(observations.field, ['email', 'commit_email']),
            verifiedSightingSql(
              trust,
              sql`${observations}`,
              sql`${identities.connectionId}`,
              sql`${observations.verified}`,
            ),
            isNull(observations.redactedAt),
          ),
        );
      const proved = new Map<string, Set<string>>();
      for (const row of verified) {
        if (row.value === null) continue;
        const set = proved.get(row.memberId) ?? new Set<string>();
        set.add(row.value);
        proved.set(row.memberId, set);
      }
      for (const id of withEmail) {
        const subject = out.get(id);
        if (subject?.primary_email === undefined) continue;
        subject.email_verified = proved.get(id)?.has(subject.primary_email.toLowerCase()) === true;
      }
    }
  }

  for (const subject of out.values()) {
    subject.tags.sort();
    subject.segments.sort();
    subject.sources.sort();
  }
  return out;
}

/** Group IDs attached to a live activity at delivery, in destination order. */
export async function activityOrganisationIds(tx: TenantTx, memberId: string, limit?: number) {
  const rows = await tx.execute<{ id: string }>(sql`
    select organisation_id as id from organisation_members
    where member_id = ${memberId}::uuid and not erasure_pending
    order by organisation_id ${limit === undefined ? sql`` : sql`limit ${limit}`}`);
  return rows.rows.map((row) => row.id);
}

/** One member. The delivery path's read; `renderSinkSubjects` is the page's. */
export async function renderSinkSubject(
  tx: TenantTx,
  memberId: string,
  options: RenderSinkSubjectsOptions = {},
): Promise<SinkSubject | undefined> {
  return (await renderSinkSubjects(tx, [memberId], options)).get(memberId);
}

function assign(subject: SinkSubject, key: string, value: string | undefined): void {
  if (value !== undefined && value !== '') subject[key] = value;
}

// ---------------------------------------------------------------------------
// The other subject: a derived organisation (ADR 0031's organisation amendment)
// ---------------------------------------------------------------------------

/**
 * One organisation, as a sink mapping sees it.
 *
 * The keys are exactly `SINK_ORGANISATION_SUBJECT_FIELDS` in
 * `packages/connectors/catalogue/src/sinks.ts`, for the member subject's
 * reason: a mapping cannot name a key this type does not have.
 *
 * An organisation is a corporate domain or a GitHub org this graph worked out,
 * and every number on it is something it counted, so no *field* is gated and
 * the mapping's samples produce the same properties with the flag either way.
 * What is gated is the whole subject: an organisation with at most
 * `ORGANISATION_NAME_PERSONAL_AT_MOST` people in the community does not render
 * while the workspace's `events_include_personal_data` is off (ADR 0031's
 * amendment). Its name can be a person's (a vanity domain), and a record
 * without one is a blank Company keyed on our id, so the choice is
 * between the name and nothing; and `dissolve` clears only the key, so a name
 * written to a CRM would outlive the erasure of the one person it named.
 *
 * Two numbers are deliberately not the same number. `members` is how many of
 * *this community* work there. `employees` is a headcount, comes from a BYO
 * enrichment provider or from nowhere, and is **absent** rather than zero when
 * nobody has told us — a CRM's standard headcount field filled in with our
 * member count would be wrong for every company whose community is not its
 * payroll.
 */
export interface SinkOrganisationSubject extends Record<string, unknown> {
  organisation_id: string;
  key: string;
  kind: string;
  name: string;
  domain?: string;
  github_login?: string;
  employees?: number;
  members: number;
  activity_90d: number;
  first_seen?: string;
  last_seen?: string;
  tags: string[];
}

/**
 * A page of organisations, rendered.
 *
 * One grouped read for the rows and one for the labels, however many
 * organisations the page holds — a backfill page is five hundred of them, and a
 * renderer that read a tag list per company would make five hundred round trips
 * to describe them.
 */
export async function renderOrganisationSubjects(
  tx: TenantTx,
  organisationIds: readonly string[],
  options: {
    /** Filled with the ids left out because they are one-person organisations. */
    withheld?: Set<string>;
  } = {},
): Promise<Map<string, SinkOrganisationSubject>> {
  const out = new Map<string, SinkOrganisationSubject>();
  const ids = [...new Set(organisationIds)];
  if (ids.length === 0) return out;
  const settings = await getWorkspaceSettings(tx);

  for (const slice of chunk(ids)) {
    // The community's view of each one (ADR 0036):
    // staff are left out of every count, and a company only staff work at
    // does not render, so nothing upserts it.
    const rows = await tx.execute<{
      id: string;
      key: string;
      kind: string;
      name: string;
      domain: string | null;
      github_login: string | null;
      employees: number | null;
      member_count: number;
      activity_90d: number;
      first_seen: string | null;
      last_seen: string | null;
    }>(sql`
      select o.id, o.key, o.kind, o.name, o.domain, o.github_login, o.employees,
             o.member_count, o.activity_90d,
             ${displayInstant(sql`o.first_seen`)} as first_seen,
             ${displayInstant(sql`o.last_seen`)} as last_seen
      from ${await communityOrganisationsRelation(tx, settings, slice)} o
      where ${organisationReadySql(sql`o.id`)} and not exists (select 1 from organisation_aliases a where a.alias_key = o.key and a.removed_at is null) and o.id in (${sql.join(
        slice.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
    `);
    for (const row of rows.rows) {
      const subject: SinkOrganisationSubject = {
        organisation_id: row.id,
        key: row.key,
        kind: row.kind,
        name: row.name,
        members: row.member_count,
        activity_90d: row.activity_90d,
        tags: [],
      };
      if (row.domain !== null) subject.domain = row.domain;
      if (row.github_login !== null) subject.github_login = row.github_login;
      if (row.employees !== null) subject.employees = row.employees;
      if (row.first_seen !== null) subject.first_seen = row.first_seen;
      if (row.last_seen !== null) subject.last_seen = row.last_seen;
      out.set(row.id, subject);
    }
    if (!settings.eventsIncludePersonalData) {
      for (const id of await communityAtMostAmong(tx, [...rows.rows.map((r) => r.id)], settings)) {
        out.delete(id);
        options.withheld?.add(id);
      }
    }

    const labels = await tx
      .select({ organisationId: organisationTags.organisationId, name: tags.name })
      .from(organisationTags)
      .innerJoin(tags, sql`${tags.id} = ${organisationTags.tagId}`)
      .where(and(inArray(organisationTags.organisationId, slice), isNull(tags.deletedAt)));
    for (const row of labels) out.get(row.organisationId)?.tags.push(row.name);
  }

  for (const slice of chunk(ids)) {
    const values = await tx.execute<{ organisation_id: string; key: string; value: string | null }>(
      sql`select v.organisation_id, f.key, v.value from organisation_custom_values v join custom_fields f on f.id = v.field_id where f.subject in ('organisation', 'both') and v.organisation_id in (${sql.join(
        slice.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`,
    );
    for (const row of values.rows) {
      const subject = out.get(row.organisation_id);
      if (subject) subject[`custom.${row.key}`] = row.value;
    }
  }
  for (const subject of out.values()) subject.tags.sort();
  return out;
}
