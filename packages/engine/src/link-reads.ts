/**
 * Attribution where people already look (ADR 0046): the
 * member's first conversion and own clicks, an organisation's links, and the
 * link a feed row's conversion is credited to.
 *
 * Read-time projections only. Each joins `link_clicks` and
 * `conversion_attributions` through `identities`, so a merge or a split moves
 * them with the accounts, and nothing here is cached anywhere erasure would
 * have to find it. The two that ride on reads existing without links (the
 * feed and an organisation) answer nothing while the switch is off rather than
 * refusing; the member's clicks, a read of its own, refuse as every link tool
 * does.
 *
 * Clicks are a person's browser only — bots, previews, scanners and suspect
 * rows are never read — and only personal ones (through a recipient token),
 * because an anonymous click has no member. Clicks are not contributions, so
 * none of this ever enters the activity feed (the ADR 0044 rule).
 */
import {
  type AttributionBasis,
  type FirstCameVia,
  type LinkSettings,
  type LinkVia,
  ListMemberLinkClicksInput,
  type ListMemberLinkClicksOutput,
  ORGANISATION_LINKS_LIMIT,
  type OrganisationLinkRow,
  type ReportedSource,
} from '@ocmgr/core';
import { type TenantTx, withPlanRecovery } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { conversionSql } from './attribution.js';
import { notErasedIdentitySql } from './erasedGuard.js';
import {
  attributionPlanRecovery,
  conversionSource,
  cursorInstant,
  decodeLinkCursor,
  encodeLinkCursor,
  type ReportedColumns,
  reportedColumns,
  reportedKnown,
  reportedOf,
} from './link-sql.js';
import { linkBase } from './link-url.js';
import { requireLinks } from './links.js';
import { resolveMemberId } from './member-resolution.js';
import { getWorkspaceSettings, isOutsideCommunitySql } from './team-state.js';

/** A personal click by a person's browser, by an identity erasure has not cleared. */
const memberClick = (c: SQL): SQL =>
  sql`${c}.identity_id is not null and ${c}.redacted_at is null
    and ${c}.ua_class in ('browser', 'unknown') and ${c}.suspect is null`;

const iso = (value: Date | string) => new Date(value).toISOString();

type ViaRow = {
  link_id: string;
  host: string;
  slug: string;
  channel: string;
  source: string;
  campaign: string | null;
  content: string | null;
  basis: AttributionBasis;
};

function viaOf(settings: LinkSettings, r: ViaRow): LinkVia {
  return {
    linkId: r.link_id,
    url: linkBase(settings, r.host, r.slug),
    channel: r.channel,
    source: r.source,
    campaign: r.campaign,
    content: r.content,
    basis: r.basis,
    exact: r.basis !== 'member_time',
  };
}

/** The stored answer for each of these activities that has one, by activity id. */
export async function activityLinkVia(
  tx: TenantTx,
  activityIds: readonly string[],
  settings: LinkSettings,
): Promise<Map<string, LinkVia>> {
  if (!settings.enabled || activityIds.length === 0) return new Map();
  const rows = await tx.execute<ViaRow & { activity_id: string }>(sql`
    select ca.activity_event_id as activity_id, ca.link_id, l.host, l.slug, l.channel,
      l.source, l.campaign, l.content, ca.basis
    from conversion_attributions ca
    join tracked_links l on l.id = ca.link_id
    where ca.activity_event_id = any(${sql.param([...activityIds])}::uuid[])`);
  return new Map(rows.rows.map((r) => [r.activity_id, viaOf(settings, r)]));
}

/** Where the source said each of these conversions came from, by activity id. */
export async function activityReportedSources(
  tx: TenantTx,
  activityIds: readonly string[],
  settings: LinkSettings,
): Promise<Map<string, ReportedSource>> {
  if (!settings.enabled || activityIds.length === 0) return new Map();
  const rows = await tx.execute<ReportedColumns & { activity_id: string }>(sql`
    select aa.activity_event_id as activity_id, ${reportedColumns}
    from activity_attributions aa
    join activity_events a on a.id = aa.activity_event_id
    join identities i on i.id = a.identity_id
    where aa.activity_event_id = any(${sql.param([...activityIds])}::uuid[])
      and ${reportedKnown} and ${conversionSql()}`);
  return new Map(
    rows.rows.flatMap((r) => {
      const reported = reportedOf(r);
      return reported ? [[r.activity_id, reported] as const] : [];
    }),
  );
}

/**
 * The member's oldest conversion with a known source, across every current
 * account: the tracked link credited with it, or what its source reported.
 */
export async function memberFirstCameVia(
  tx: TenantTx,
  memberId: string,
  settings: LinkSettings,
): Promise<FirstCameVia | undefined> {
  if (!settings.enabled) return undefined;
  const rows = await tx.execute<
    ReportedColumns & { occurred_at: string; on_source: string } & (
        | ViaRow
        | { [K in keyof ViaRow]: null }
      )
  >(sql`
    select ${cursorInstant(sql`a.occurred_at`)} as occurred_at, ${conversionSource} as on_source,
      ${reportedColumns}, ca.link_id, l.host, l.slug, l.channel, l.source, l.campaign, l.content, ca.basis
    from identities i
    join activity_events a on a.identity_id = i.id
    left join conversion_attributions ca on ca.activity_event_id = a.id
    left join tracked_links l on l.id = ca.link_id
    left join activity_attributions aa on aa.activity_event_id = a.id
    where i.member_id = ${memberId}::uuid and ${conversionSql()}
      and ${notErasedIdentitySql(sql`a.identity_id`)}
      and (ca.link_id is not null or ${reportedKnown})
    order by a.occurred_at, a.id
    limit 1`);
  const row = rows.rows[0];
  if (!row) return undefined;
  const reported = row.link_id === null ? reportedOf(row) : undefined;
  return {
    occurredAt: row.occurred_at.replace(/000Z$/, 'Z'),
    source: row.on_source,
    ...(row.link_id === null ? {} : { link: viaOf(settings, row) }),
    ...(reported ? { reported } : {}),
  };
}

/**
 * The member's own clicks across every current account, newest first:
 * personal (through a recipient token) and by a person's browser only. Merges
 * are followed to the survivor.
 */
export async function listMemberLinkClicks(
  tx: TenantTx,
  raw: z.input<typeof ListMemberLinkClicksInput>,
  settings: LinkSettings,
): Promise<ListMemberLinkClicksOutput> {
  requireLinks(settings);
  const input = ListMemberLinkClicksInput.parse(raw);
  const memberId = await resolveMemberId(tx, input.id);
  const limit = input.limit ?? 50;
  const cursor = input.cursor === undefined ? null : decodeLinkCursor(input.cursor);
  const rows = await tx.execute<{
    id: string;
    clicked_at: string | Date;
    clicked_cursor: string;
    via: 'link' | 'qr';
    referrer_host: string | null;
    link_id: string;
    host: string;
    slug: string;
    channel: string;
    source: string;
    campaign: string | null;
    content: string | null;
  }>(sql`
    select c.id, c.clicked_at, ${cursorInstant(sql`c.clicked_at`)} as clicked_cursor, c.via,
      c.referrer_host, c.link_id, l.host, l.slug, l.channel,
      l.source, l.campaign, l.content
    from identities i
    join link_clicks c on c.identity_id = i.id
    join tracked_links l on l.id = c.link_id
    where i.member_id = ${memberId}::uuid and ${memberClick(sql`c`)}
      and ${notErasedIdentitySql(sql`c.identity_id`)}
      ${cursor ? sql`and (c.clicked_at, c.id) < (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)` : sql``}
    order by c.clicked_at desc, c.id desc
    limit ${limit + 1}`);
  const page = rows.rows.slice(0, limit);
  const last = page.at(-1);
  return {
    clicks: page.map((r) => ({
      id: r.id,
      clickedAt: iso(r.clicked_at),
      via: r.via,
      referrerHost: r.referrer_host,
      linkId: r.link_id,
      url: linkBase(settings, r.host, r.slug),
      channel: r.channel,
      source: r.source,
      campaign: r.campaign,
      content: r.content,
    })),
    nextCursor:
      rows.rows.length > limit && last ? encodeLinkCursor(last.clicked_cursor, last.id) : null,
  };
}

/**
 * The links that brought this organisation's people in: per link, how many of
 * them clicked it personally and how many of their conversions it is credited
 * with. Your team is left out unless `team` (ADR 0036). At most ten links,
 * most conversions first. `getOrganisation` asks once, on the first page of people.
 */
export async function organisationLinks(
  tx: TenantTx,
  organisationId: string,
  settings: LinkSettings,
  options: { team?: boolean } = {},
): Promise<OrganisationLinkRow[] | null> {
  if (!settings.enabled) return null;
  const ws = await getWorkspaceSettings(tx);
  const community =
    options.team === true ? sql`true` : sql`not ${isOutsideCommunitySql(ws, sql`om.member_id`)}`;
  const rows = await withPlanRecovery(tx, (await attributionPlanRecovery(tx)) && 'joins', () =>
    tx.execute<{
      link_id: string;
      host: string;
      slug: string;
      channel: string;
      source: string;
      campaign: string | null;
      content: string | null;
      people: number;
      conversions: number;
    }>(sql`
    with people as (
      select om.member_id from organisation_members om
      where om.organisation_id = ${organisationId}::uuid and not om.erasure_pending and ${community}
    ),
    clicked as (
      select c.link_id, count(distinct i.member_id)::int as people
      from people p
      join identities i on i.member_id = p.member_id
      join link_clicks c on c.identity_id = i.id
      where ${memberClick(sql`c`)} and ${notErasedIdentitySql(sql`c.identity_id`)}
      group by c.link_id
    ),
    converted as (
      select ca.link_id, count(*)::int as conversions
      from people p
      join identities i on i.member_id = p.member_id
      join activity_events a on a.identity_id = i.id
      join conversion_attributions ca on ca.activity_event_id = a.id
      where ${notErasedIdentitySql(sql`a.identity_id`)}
      group by ca.link_id
    )
    select l.id as link_id, l.host, l.slug, l.channel, l.source, l.campaign, l.content,
      coalesce(k.people, 0) as people, coalesce(v.conversions, 0) as conversions
    from tracked_links l
    left join clicked k on k.link_id = l.id
    left join converted v on v.link_id = l.id
    where k.link_id is not null or v.link_id is not null
    order by coalesce(v.conversions, 0) desc, coalesce(k.people, 0) desc, l.created_at desc, l.id
    limit ${ORGANISATION_LINKS_LIMIT}`),
  );
  return rows.rows.map((r) => ({
    linkId: r.link_id,
    url: linkBase(settings, r.host, r.slug),
    channel: r.channel,
    source: r.source,
    campaign: r.campaign,
    content: r.content,
    people: r.people,
    conversions: r.conversions,
  }));
}
