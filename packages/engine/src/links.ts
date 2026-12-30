/**
 * Tracked links (ADR 0046): create, update, archive, read, mint
 * recipient tokens, list clicks, check a slug and render a QR code.
 *
 * Everything here refuses with CONFIG while `OCMGR_LINKS` is off, so an agent
 * can tell "switched off here" from "does not exist". Writes run in one tenant
 * transaction each; a slug is unique across the instance, which a tenant cannot
 * see, so the cross-workspace question "is this slug held?" is asked first
 * through the sweeper's column-scoped read (migration 0235) and answered for
 * good by the unique index inside the transaction: a race between two
 * workspaces ends in CONFLICT for the slower one, never a duplicate.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  type Actor,
  CheckLinkSlugInput,
  type CheckLinkSlugOutput,
  CreateTrackedLinkInput,
  checkExpected,
  customSlugProblem,
  GetTrackedLinkInput,
  GetTrackedLinkQrInput,
  LINKS_SWITCH_HINT,
  type LinkHostKind,
  type LinkSettings,
  ListLinkClicksInput,
  ListTrackedLinksInput,
  linkRedirectParts,
  linkSettingsFrom,
  MintLinkRecipientsInput,
  normaliseSlug,
  RANDOM_SLUG_ALPHABET,
  RANDOM_SLUG_LENGTH,
  setQueryValue,
  slugSuggestionCandidates,
  stripTrailingCharacters,
  TakedownTrackedLinkInput,
  TrackedLinkIdInput,
  type TrackedLinkView,
  UpdateTrackedLinkInput,
} from '@ocmgr/core';
import { lockWorkspace, schema, type TenantDb, type TenantTx, withPlanRecovery } from '@ocmgr/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { chunk } from './chunk.js';
import { csvCell } from './csv.js';
import { auditEmailReveal, type RevealSurface } from './email-reveal-audit.js';
import { notErasedIdentitySql, notErasureTombstoneSql } from './erasedGuard.js';
import { PartialRecipientMintError, RequestRefusedError } from './errors.js';
import { linkIconHost, linkIconHosts } from './link-icons.js';
import { renderQr } from './link-qr.js';
import {
  attributionPlanRecovery,
  cursorInstant,
  decodeLinkCursor,
  encodeLinkCursor,
  previousLinkClick,
} from './link-sql.js';
import { findSegmentRow } from './segment-store.js';
import { getWorkspaceSettings, isOutsideCommunitySql } from './team-state.js';

type LinkRow = typeof schema.trackedLinks.$inferSelect;

/** Who holds a slug on a host, across every workspace. */
export type LinkSlugHolders = (
  host: string,
  slugs: readonly string[],
) => Promise<Map<string, { workspaceId: string; linkId: string }>>;

export interface LinkRuntime {
  settings: LinkSettings;
  holders: LinkSlugHolders;
  now?: () => Date;
}

/** The pre-tenant read: `ocmgr_sweeper` sees hosts and slugs, nothing else. */
export function sweeperSlugHolders(db: TenantDb): LinkSlugHolders {
  return async (host, slugs) => {
    const out = new Map<string, { workspaceId: string; linkId: string }>();
    if (slugs.length === 0) return out;
    const rows = await db.sweeper((tx) =>
      tx
        .select({
          slug: schema.linkSlugs.slug,
          workspaceId: schema.linkSlugs.workspaceId,
          linkId: schema.linkSlugs.linkId,
        })
        .from(schema.linkSlugs)
        .where(and(eq(schema.linkSlugs.host, host), inArray(schema.linkSlugs.slug, [...slugs]))),
    );
    for (const row of rows) out.set(row.slug, { workspaceId: row.workspaceId, linkId: row.linkId });
    return out;
  };
}

export function linkRuntime(db: TenantDb, env: NodeJS.ProcessEnv = process.env): LinkRuntime {
  return { settings: linkSettingsFrom(env), holders: sweeperSlugHolders(db) };
}

/** Refuse every link tool while the switch is off. */
export function requireLinks(settings: LinkSettings): void {
  if (!settings.enabled)
    throw new RequestRefusedError(
      'CONFIG',
      'Tracked links are switched off on this instance (OCMGR_LINKS is not on).',
      LINKS_SWITCH_HINT,
    );
}

const notFound = (id: string) =>
  new RequestRefusedError('NOT_FOUND', `No tracked link ${id} in this workspace.`);

class LinkDryRun<T> extends Error {
  constructor(readonly result: T) {
    super('dry run: rolled back');
  }
}

/** One tenant transaction, rolled back under a dry run with its result kept. */
export async function write<T>(
  db: TenantDb,
  workspaceId: string,
  dryRun: boolean,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  try {
    return await db.tenant(workspaceId, async (tx) => {
      const result = await fn(tx);
      if (dryRun) throw new LinkDryRun(result);
      return result;
    });
  } catch (err) {
    if (err instanceof LinkDryRun) return err.result as T;
    throw err;
  }
}

export function randomSlug(): string {
  const bytes = randomBytes(RANDOM_SLUG_LENGTH * 2);
  let out = '';
  // 256 is not a multiple of 31: reject the top of the range so every
  // character is equally likely.
  const limit = 256 - (256 % RANDOM_SLUG_ALPHABET.length);
  for (const byte of bytes) {
    if (byte >= limit) continue;
    out += RANDOM_SLUG_ALPHABET[byte % RANDOM_SLUG_ALPHABET.length];
    if (out.length === RANDOM_SLUG_LENGTH) return out;
  }
  return randomSlug();
}

function hostKind(
  settings: LinkSettings,
  host: string,
  customHosts: ReadonlySet<string>,
): LinkHostKind | null {
  if (host === settings.instanceHost) return 'instance';
  if (settings.poolHosts.includes(host)) return 'pool';
  return customHosts.has(host) ? 'custom' : null;
}

async function verifiedCustomHosts(tx: TenantTx): Promise<Set<string>> {
  const rows = await tx.execute<{ host: string }>(
    sql`select host from link_hosts where verified_at is not null and disabled_at is null`,
  );
  return new Set(rows.rows.map((row) => row.host));
}

/**
 * The bar on shared link domains on a hosted instance. A pool domain is a
 * reputation other tenants share, so any write-scoped key must not be
 * able to put a redirect on it. Nor on the instance host, which is the app's own
 * sign-in origin: blocklisting that would harm every tenant, so a workspace below
 * the bar gets a refusal rather than a fallback to it:
 *
 * pool hosts, the instance host and custom slugs on either need a signed-in owner
 * with a verified email.
 *
 * A self-hosted instance's pool domains are the operator's own, so nothing here
 * applies. Target reputation checks are out of scope.
 */
export async function poolHostBar(tx: TenantTx, settings: LinkSettings): Promise<boolean> {
  if (!settings.hosted) return true;
  const owner = await tx.execute<{ met: boolean }>(sql`select link_pool_bar_met() as met`);
  return owner.rows[0]?.met === true;
}

const POOL_BAR_REFUSAL = () =>
  new RequestRefusedError(
    'FORBIDDEN',
    'Short links on this instance need a workspace owner who has signed in with a verified email.',
    'Sign in once as the workspace owner and try again, or use a verified custom host of this workspace.',
  );

/**
 * The hosts a new link may use, in the order a domain picker offers them: pool
 * hosts (where this workspace passes the bar), this workspace's verified custom
 * hosts, then the instance host. Empty while the switch is off, so nothing reads
 * `link_hosts` on an install that never turned links on.
 */
export async function linkHostChoices(
  tx: TenantTx,
  settings: LinkSettings,
): Promise<{ host: string; kind: LinkHostKind }[]> {
  if (!settings.enabled) return [];
  const custom = [...(await verifiedCustomHosts(tx))]
    .filter((host) => host !== settings.instanceHost && !settings.poolHosts.includes(host))
    .sort();
  const bar = await poolHostBar(tx, settings);
  if (!bar) return custom.map((host) => ({ host, kind: 'custom' as const }));
  return [
    ...settings.poolHosts.map((host) => ({ host, kind: 'pool' as const })),
    ...custom.map((host) => ({ host, kind: 'custom' as const })),
    { host: settings.instanceHost, kind: 'instance' as const },
  ];
}

export function linkBase(settings: LinkSettings, host: string, slug: string): string {
  return host === settings.instanceHost
    ? `${settings.instanceScheme}://${host}/l/${slug}`
    : `https://${host}/${slug}`;
}

/** The validated destination. Parsed with URL, never a pattern. */
function parseTarget(raw: string): { url: string; warnings: string[] } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RequestRefusedError('USAGE', 'target_url must be an absolute URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new RequestRefusedError('USAGE', 'target_url must be an https: (or http:) URL.');
  if (url.username !== '' || url.password !== '')
    throw new RequestRefusedError('USAGE', 'target_url may not carry credentials.');
  if (url.hostname === '') throw new RequestRefusedError('USAGE', 'target_url needs a host.');
  const href = url.href;
  if (href.length > 2048)
    throw new RequestRefusedError('USAGE', 'target_url is longer than 2,048 characters.');
  return {
    url: href,
    warnings:
      url.protocol === 'http:'
        ? ['The target is http:, so the visitor lands on an unencrypted page. Prefer https:.']
        : [],
  };
}

interface UtmInputs {
  channel: string;
  source: string;
  campaign: string | null;
  content: string | null;
  firstSlug: string;
  medium?: string | null;
  contentOverride?: string | null;
  term?: string | null;
}

/** `utm_content` carries the first random slug, so the tuple names one link for good. */
function utms(input: UtmInputs) {
  return {
    utmSource: input.source,
    utmMedium: input.medium ?? input.channel,
    utmCampaign: input.campaign,
    utmContent:
      input.contentOverride ??
      (input.content === null ? input.firstSlug : `${input.content}.${input.firstSlug}`),
    utmTerm: input.term ?? null,
  };
}

export function finalUrl(link: {
  targetUrl: string;
  utmPolicy: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string | null;
  utmContent: string;
  utmTerm: string | null;
}): string {
  const url = new URL(link.targetUrl);
  // A pasted destination may contain a previous visitor's token. Only the
  // redirect can add a fresh one after checking GPC and the user agent.
  if (url.searchParams.has('oc_click')) setQueryValue(url, 'oc_click', null);
  if (link.utmPolicy === 'off') return url.href;
  const pairs: [string, string | null][] = [
    ['utm_source', link.utmSource],
    ['utm_medium', link.utmMedium],
    ['utm_campaign', link.utmCampaign],
    ['utm_content', link.utmContent],
    ['utm_term', link.utmTerm],
  ];
  for (const [key, value] of pairs) {
    // Campaigns can be explicitly cleared. A term, by contrast, is optional
    // at creation and an omitted term leaves the destination's own one intact.
    if (value === null && key !== 'utm_campaign') continue;
    if (link.utmPolicy === 'override' || (value !== null && !url.searchParams.has(key)))
      setQueryValue(url, key, value);
  }
  return url.href;
}

/** The target without query, fragment or trailing slash, as event URLs are compared. */
function bareUrl(href: string): string | null {
  const url = URL.parse(href);
  if (!url || url.username || url.password || !['http:', 'https:'].includes(url.protocol))
    return null;
  return url.origin + stripTrailingCharacters(url.pathname, '/');
}

async function deriveEvent(tx: TenantTx, target: string): Promise<string | null> {
  const wanted = bareUrl(target);
  if (!wanted) return null;
  // Exclude ordinary nonmatches in SQL. Provider URLs with ports, host case,
  // Unicode or other noncanonical spellings need the same parser as the target.
  // Read newest first in bounded batches, including events imported before this code.
  await tx.execute(sql`declare event_urls no scroll cursor for
    select id, url from (
      select id, url, starts_at, rtrim(split_part(split_part(url, '?', 1), '#', 1), '/') as bare
      from community_events where url is not null
    ) e
    where bare = ${wanted} or bare collate "C" !~ '^https?://[a-z0-9.-]*[a-z](/[A-Za-z0-9_~/-]*)?$'
    order by starts_at desc, id`);
  // An error aborts the transaction, which closes the cursor. Closing it here
  // too would fail and hide that error.
  let found: string | null = null;
  for (;;) {
    const { rows } = await tx.execute<{ id: string; url: string }>(
      sql`fetch forward 256 from event_urls`,
    );
    found = rows.find((row) => bareUrl(row.url) === wanted)?.id ?? null;
    if (found !== null || rows.length < 256) break;
  }
  await tx.execute(sql`close event_urls`);
  return found;
}

async function requireEvent(tx: TenantTx, id: string): Promise<void> {
  const rows = await tx.execute(sql`select 1 from community_events where id = ${id}::uuid`);
  if (rows.rows.length === 0)
    throw new RequestRefusedError('NOT_FOUND', `No community event ${id} in this workspace.`);
}

async function checkDailyCap(tx: TenantTx, settings: LinkSettings, what: 'links' | 'slugs') {
  const query =
    what === 'links'
      ? sql`select count(*)::int as n from tracked_links where created_at > now() - interval '24 hours'`
      : sql`select count(*)::int as n from link_slugs where kind = 'custom' and created_at > now() - interval '24 hours'`;
  const [row] = (await tx.execute<{ n: number }>(query)).rows;
  if ((row?.n ?? 0) >= settings.dailyCap)
    throw new RequestRefusedError(
      'USAGE',
      what === 'links'
        ? `This workspace has created ${settings.dailyCap} links in the last 24 hours, the most allowed.`
        : `This workspace has set ${settings.dailyCap} custom slugs in the last 24 hours, the most allowed.`,
      'Wait, or ask the operator to raise OCMGR_LINK_DAILY_CAP on a self-hosted instance.',
    );
}

export async function audit(
  tx: TenantTx,
  actor: Actor,
  action: string,
  linkId: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  reason?: string,
) {
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action,
    subjects: { linkId },
    ...(before === null ? {} : { before }),
    ...(after === null ? {} : { after }),
    ...(reason === undefined ? {} : { reason }),
  });
}

const iso = (value: Date | string) => new Date(value).toISOString();

interface Counts {
  clicks: number;
  uniqueClicks: number;
  scans: number;
  conversions: number;
}

/**
 * Counts per link, over its whole life: that is what the number on a link means,
 * so this is bounded by the page of link ids rather than by a time window, and
 * anonymous rows older than 13 months are already daily totals. Bots, previews,
 * scanners and suspect rows are kept and never counted; personal clicks and
 * conversions by people outside the community (the team, and classified
 * non-persons) are left out unless `team` (ADR 0036). Repeats from one browser
 * hash within 30 minutes are one unique click per recipient-token or anonymous cohort. Compacted anonymous days add their
 * totals, which were counted the same way.
 */
async function linkCounts(
  tx: TenantTx,
  ids: readonly string[],
  team: boolean,
): Promise<Map<string, Counts>> {
  const out = new Map<string, Counts>();
  for (const id of ids) out.set(id, { clicks: 0, uniqueClicks: 0, scans: 0, conversions: 0 });
  if (ids.length === 0) return out;
  const settings = await getWorkspaceSettings(tx);
  const inCommunity = (memberId: ReturnType<typeof sql>) =>
    team ? sql`true` : sql`not ${isOutsideCommunitySql(settings, memberId)}`;
  const recovery = await attributionPlanRecovery(tx);
  await withPlanRecovery(tx, recovery && 'joins', async () => {
    const clicks = await tx.execute<{
      link_id: string;
      clicks: number;
      scans: number;
      unique_clicks: number;
    }>(sql`
    select c.link_id, count(*)::int as clicks,
      count(*) filter (where c.via = 'qr')::int as scans,
      count(*) filter (where c.visitor_day_hash is null or c.prev is null
        or c.clicked_at - c.prev > interval '30 minutes')::int as unique_clicks
    from (
      select c.link_id, c.via, c.visitor_day_hash, c.clicked_at,
        ${previousLinkClick} as prev
      from link_clicks c
      left join identities i on i.id = c.identity_id
      where c.link_id = any(${sql.param([...ids])}::uuid[])
        and c.ua_class in ('browser', 'unknown') and c.suspect is null
        and (c.identity_id is null or ${inCommunity(sql`i.member_id`)})
    ) c group by c.link_id
    union all
    select link_id, sum(clicks)::int, sum(scans)::int, sum(unique_visitors)::int
    from link_click_days where link_id = any(${sql.param([...ids])}::uuid[]) group by link_id`);
    for (const row of clicks.rows) {
      const counts = out.get(row.link_id);
      if (!counts) continue;
      counts.clicks += row.clicks;
      counts.scans += row.scans;
      counts.uniqueClicks += row.unique_clicks;
    }
    const conversions = await tx.execute<{ link_id: string; n: number }>(sql`
    select ca.link_id, count(*)::int as n from conversion_attributions ca
    join activity_events a on a.id = ca.activity_event_id
    join identities i on i.id = a.identity_id
    where ca.link_id = any(${sql.param([...ids])}::uuid[]) and ${inCommunity(sql`i.member_id`)}
      and ${notErasedIdentitySql(sql`a.identity_id`)}
    group by ca.link_id`);
    for (const row of conversions.rows) {
      const counts = out.get(row.link_id);
      if (counts) counts.conversions = row.n;
    }
  });
  return out;
}

const NO_COUNTS: Counts = { clicks: 0, uniqueClicks: 0, scans: 0, conversions: 0 };

async function views(
  tx: TenantTx,
  settings: LinkSettings,
  rows: LinkRow[],
  team: boolean,
  options: { counts?: boolean } = {},
): Promise<TrackedLinkView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const slugs = await tx
    .select()
    .from(schema.linkSlugs)
    .where(inArray(schema.linkSlugs.linkId, ids))
    .orderBy(schema.linkSlugs.createdAt);
  const counts =
    options.counts === false ? new Map<string, Counts>() : await linkCounts(tx, ids, team);
  const custom = await verifiedCustomHosts(tx);
  const icons = await linkIconHosts(
    tx,
    rows.flatMap((row) => linkIconHost(row.targetUrl) ?? []),
  );
  return rows.map((row) => {
    const base = linkBase(settings, row.host, row.slug);
    const iconHost = linkIconHost(row.targetUrl);
    return {
      id: row.id,
      host: row.host,
      hostKind: hostKind(settings, row.host, custom) ?? 'custom',
      slug: row.slug,
      url: base,
      qrUrl: `${base}/q`,
      targetUrl: row.targetUrl,
      hasIcon: iconHost !== null && icons.has(iconHost),
      finalUrl: finalUrl(row),
      channel: row.channel,
      source: row.source,
      campaign: row.campaign,
      content: row.content,
      utm: {
        source: row.utmSource,
        medium: row.utmMedium,
        campaign: row.utmCampaign,
        content: row.utmContent,
        term: row.utmTerm,
      },
      utmPolicy: row.utmPolicy,
      passClickToken: row.passClickToken,
      communityEventId: row.communityEventId,
      note: row.note,
      slugs: slugs
        .filter((slug) => slug.linkId === row.id)
        .map((slug) => ({
          slug: slug.slug,
          kind: slug.kind,
          current: slug.slug === row.slug,
          createdAt: iso(slug.createdAt),
        })),
      counts: counts.get(row.id) ?? NO_COUNTS,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
      archivedAt: row.archivedAt === null ? null : iso(row.archivedAt),
      takenDownAt: row.takenDownAt === null ? null : iso(row.takenDownAt),
      takenDownReason: row.takenDownReason,
    };
  });
}

async function loadLink(tx: TenantTx, id: string): Promise<LinkRow> {
  const [row] = await tx.select().from(schema.trackedLinks).where(eq(schema.trackedLinks.id, id));
  if (!row) throw notFound(id);
  return row;
}

async function viewOf(
  tx: TenantTx,
  settings: LinkSettings,
  id: string,
  team = false,
): Promise<TrackedLinkView> {
  const [view] = await views(tx, settings, [await loadLink(tx, id)], team);
  if (!view) throw notFound(id);
  return view;
}

function slugRefusal(problem: 'invalid' | 'reserved', slug: string): RequestRefusedError {
  return problem === 'invalid'
    ? new RequestRefusedError(
        'USAGE',
        `"${slug}" is not a valid slug: use 4 to 48 letters, digits and single hyphens.`,
      )
    : new RequestRefusedError(
        'USAGE',
        `"${slug}" is reserved: it names an account, payment or brand page, the shape a phishing link wants.`,
        'Choose another slug; check_link_slug offers suggestions.',
      );
}

/** Insert a slug row; the unique index across the instance is the final word. */
async function claimSlug(
  tx: TenantTx,
  actor: Actor,
  values: { host: string; slug: string; linkId: string; kind: 'random' | 'custom' },
  retired: boolean,
): Promise<boolean> {
  const rows = await tx
    .insert(schema.linkSlugs)
    .values({
      ...values,
      createdByType: actor.type,
      createdById: actor.id ?? null,
      retiredAt: retired ? sql`clock_timestamp()` : null,
    })
    .onConflictDoNothing()
    .returning({ id: schema.linkSlugs.id });
  return rows.length > 0;
}

export interface LinkWriteOptions {
  dryRun?: boolean;
}

/**
 * Commit the write, then count the link's clicks in a transaction of its own. Counts
 * aggregate the link's whole click history, and a write holds the graph lock that
 * ingest and merges wait on, so the two must not overlap. What the write made is read
 * before it commits, without the counts, so a count that fails or times out afterwards
 * is reported as a warning on a link that exists, never as a failure a caller would
 * retry into a second link. A dry run has nothing to count after its rollback, so it
 * counts inside and takes no graph lock at all.
 */
async function writeThenView(
  db: TenantDb,
  workspaceId: string,
  settings: LinkSettings,
  dryRun: boolean,
  fn: (tx: TenantTx) => Promise<string>,
): Promise<TrackedLinkView> {
  const written = await write(db, workspaceId, dryRun, async (tx) => {
    const id = await fn(tx);
    const [view] = await views(tx, settings, [await loadLink(tx, id)], false, {
      counts: dryRun,
    });
    if (!view) throw notFound(id);
    return view;
  });
  if (dryRun) return written;
  try {
    const counts = await db.tenant(workspaceId, (tx) => linkCounts(tx, [written.id], false));
    return { ...written, counts: counts.get(written.id) ?? NO_COUNTS };
  } catch {
    return {
      ...written,
      warnings: [
        ...(written.warnings ?? []),
        'The change was saved, but the link’s counts could not be read just now; they show as zero here.',
      ],
    };
  }
}

export async function createTrackedLink(
  db: TenantDb,
  workspaceId: string,
  raw: z.input<typeof CreateTrackedLinkInput>,
  actor: Actor,
  runtime: LinkRuntime,
  options: LinkWriteOptions = {},
): Promise<TrackedLinkView> {
  const { settings } = runtime;
  requireLinks(settings);
  const input = CreateTrackedLinkInput.parse(raw);
  const target = parseTarget(input.target_url);
  const dryRun = options.dryRun === true;
  const bar = settings.hosted
    ? await db.tenant(workspaceId, (tx) => poolHostBar(tx, settings))
    : true;
  const host = input.host ?? settings.poolHosts[0] ?? settings.instanceHost;
  const custom = input.slug === undefined ? undefined : normaliseSlug(input.slug);
  const shared = settings.poolHosts.includes(host) || host === settings.instanceHost;
  if (shared && !bar) throw POOL_BAR_REFUSAL();
  if (custom !== undefined) {
    if (host === settings.instanceHost)
      throw new RequestRefusedError(
        'USAGE',
        'Custom slugs live on pool and custom hosts only; the instance host keeps random slugs.',
        settings.poolHosts.length
          ? `Pass host, e.g. ${settings.poolHosts[0]}.`
          : 'Ask the operator to list pool domains in OCMGR_LINK_POOL_HOSTS, or verify a custom host.',
      );
    const problem = customSlugProblem(custom);
    if (problem) throw slugRefusal(problem, custom);
  }
  const candidates = Array.from({ length: 6 }, randomSlug);
  const held = await runtime.holders(host, [...candidates, ...(custom ? [custom] : [])]);
  if (custom && held.has(custom))
    throw new RequestRefusedError(
      'CONFLICT',
      `The slug "${custom}" is taken on ${host}.`,
      'check_link_slug offers available alternatives.',
    );
  const free = candidates.filter((slug) => !held.has(slug));
  const view = await writeThenView(db, workspaceId, settings, dryRun, async (tx) => {
    const kind = hostKind(settings, host, await verifiedCustomHosts(tx));
    if (kind === null)
      throw new RequestRefusedError(
        'USAGE',
        `${host} is not a link host here.`,
        `Use ${[settings.instanceHost, ...settings.poolHosts].join(', ')} or a verified custom host of this workspace.`,
      );
    if (input.event_id) await requireEvent(tx, input.event_id);
    const communityEventId = input.event_id ?? (await deriveEvent(tx, target.url));
    // The graph lock serialises the cap with this workspace's other link writes,
    // and from here on the work is a handful of inserts.
    if (!dryRun) await lockWorkspace(tx, 'exclusive', 'links.create');
    await checkDailyCap(tx, settings, 'links');
    if (custom) await checkDailyCap(tx, settings, 'slugs');
    const source = input.source ?? input.channel;
    const campaign = input.campaign ?? null;
    const content = input.content ?? null;
    for (const first of free) {
      await tx.execute(sql`savepoint link_slug`);
      const [row] = await tx
        .insert(schema.trackedLinks)
        .values({
          host,
          slug: custom ?? first,
          targetUrl: target.url,
          channel: input.channel,
          note: input.note ?? null,
          source,
          campaign,
          content,
          ...utms({
            channel: input.channel,
            source,
            campaign,
            content,
            firstSlug: first,
            medium: input.utm_medium ?? null,
            contentOverride: input.utm_content ?? null,
            term: input.utm_term ?? null,
          }),
          utmMediumOverridden: input.utm_medium !== undefined,
          utmContentOverridden: input.utm_content !== undefined,
          utmPolicy: input.utm_policy ?? 'append',
          passClickToken: input.pass_click_token ?? false,
          communityEventId,
          communityEventExplicit: input.event_id !== undefined,
          createdByType: actor.type,
          createdById: actor.id ?? null,
        })
        .returning();
      if (!row) throw new Error('Tracked link insert returned no row');
      if (
        !(await claimSlug(
          tx,
          actor,
          { host, slug: first, linkId: row.id, kind: 'random' },
          custom !== undefined,
        ))
      ) {
        // A rare collision since the holders read: undo this link row and try
        // the next random candidate.
        await tx.execute(sql`rollback to savepoint link_slug`);
        continue;
      }
      if (
        custom &&
        !(await claimSlug(tx, actor, { host, slug: custom, linkId: row.id, kind: 'custom' }, false))
      )
        throw new RequestRefusedError(
          'CONFLICT',
          `The slug "${custom}" was taken on ${host} a moment ago.`,
          'check_link_slug offers available alternatives.',
        );
      await audit(tx, actor, 'tracked_link.created', row.id, null, {
        host,
        slug: row.slug,
        channel: row.channel,
        note: row.note,
      });
      return row.id;
    }
    throw new RequestRefusedError(
      'CONFLICT',
      'Could not find a free random slug; try again.',
      'This is very unlikely and a retry will almost always succeed.',
    );
  });
  return target.warnings.length
    ? { ...view, warnings: [...target.warnings, ...(view.warnings ?? [])] }
    : view;
}

export async function updateTrackedLink(
  db: TenantDb,
  workspaceId: string,
  raw: z.input<typeof UpdateTrackedLinkInput>,
  actor: Actor,
  runtime: LinkRuntime,
  options: LinkWriteOptions = {},
): Promise<TrackedLinkView> {
  const { settings } = runtime;
  requireLinks(settings);
  const input = UpdateTrackedLinkInput.parse(raw);
  const wanted = input.slug === undefined ? undefined : normaliseSlug(input.slug);
  // The link's host is needed for the holders read; a tenant read first.
  const before = await db.tenant(workspaceId, (tx) => loadLink(tx, input.id));
  const held = wanted === undefined ? new Map() : await runtime.holders(before.host, [wanted]);
  const dryRun = options.dryRun === true;
  return writeThenView(db, workspaceId, settings, dryRun, async (tx) => {
    if (!dryRun) await lockWorkspace(tx, 'exclusive', 'links.update');
    const link = await loadLink(tx, input.id);
    checkExpected(
      input.expected,
      {
        ...link,
        utm_policy: link.utmPolicy,
        pass_click_token: link.passClickToken,
        event_id: link.communityEventId,
      },
      [],
      (key, v) => (key === 'slug' && typeof v === 'string' ? normaliseSlug(v) : v),
    );
    if (link.takenDownAt !== null)
      throw new RequestRefusedError(
        'CONFLICT',
        'This link has been taken down and cannot be changed.',
        'Only the instance operator can restore it.',
      );
    const patch: Partial<typeof schema.trackedLinks.$inferInsert> = {};
    if (wanted !== undefined && wanted !== link.slug) {
      if (link.archivedAt !== null)
        throw new RequestRefusedError('CONFLICT', 'An archived link keeps the slugs it has.');
      const own = await tx
        .select()
        .from(schema.linkSlugs)
        .where(and(eq(schema.linkSlugs.linkId, link.id), eq(schema.linkSlugs.slug, wanted)));
      if (own.length === 0) {
        if (link.host === settings.instanceHost)
          throw new RequestRefusedError(
            'USAGE',
            'Custom slugs live on pool and custom hosts only; the instance host keeps random slugs.',
          );
        if (settings.poolHosts.includes(link.host) && !(await poolHostBar(tx, settings)))
          throw POOL_BAR_REFUSAL();
        const problem = customSlugProblem(wanted);
        if (problem) throw slugRefusal(problem, wanted);
        if (held.has(wanted))
          throw new RequestRefusedError(
            'CONFLICT',
            `The slug "${wanted}" is taken on ${link.host}.`,
            'check_link_slug offers available alternatives.',
          );
        await checkDailyCap(tx, settings, 'slugs');
        if (
          !(await claimSlug(
            tx,
            actor,
            { host: link.host, slug: wanted, linkId: link.id, kind: 'custom' },
            false,
          ))
        )
          throw new RequestRefusedError(
            'CONFLICT',
            `The slug "${wanted}" was taken on ${link.host} a moment ago.`,
            'check_link_slug offers available alternatives.',
          );
      } else {
        await tx
          .update(schema.linkSlugs)
          .set({ retiredAt: null })
          .where(and(eq(schema.linkSlugs.linkId, link.id), eq(schema.linkSlugs.slug, wanted)));
      }
      // The old slug keeps redirecting; it is no longer the one shown.
      await tx
        .update(schema.linkSlugs)
        .set({ retiredAt: sql`clock_timestamp()` })
        .where(and(eq(schema.linkSlugs.linkId, link.id), eq(schema.linkSlugs.slug, link.slug)));
      patch.slug = wanted;
    }
    if (input.note !== undefined) patch.note = input.note;
    if (input.utm_policy !== undefined) patch.utmPolicy = input.utm_policy;
    if (input.pass_click_token !== undefined) patch.passClickToken = input.pass_click_token;
    const channel = input.channel ?? link.channel;
    const source =
      input.source ??
      (input.channel !== undefined && link.source === link.channel ? channel : link.source);
    const campaign = input.campaign === undefined ? link.campaign : input.campaign;
    const content = input.content === undefined ? link.content : input.content;
    if (
      input.channel !== undefined ||
      input.source !== undefined ||
      input.campaign !== undefined ||
      input.content !== undefined
    ) {
      const [first] = await tx
        .select({ slug: schema.linkSlugs.slug })
        .from(schema.linkSlugs)
        .where(and(eq(schema.linkSlugs.linkId, link.id), eq(schema.linkSlugs.kind, 'random')))
        .orderBy(schema.linkSlugs.createdAt)
        .limit(1);
      Object.assign(patch, {
        channel,
        source,
        campaign,
        content,
        ...utms({
          channel,
          source,
          campaign,
          content,
          firstSlug: first?.slug ?? link.slug,
          medium: link.utmMediumOverridden ? link.utmMedium : null,
          contentOverride: link.utmContentOverridden ? link.utmContent : null,
          term: link.utmTerm,
        }),
      });
    }
    if (input.event_id !== undefined) {
      if (input.event_id === null) {
        patch.communityEventId = await deriveEvent(tx, link.targetUrl);
        patch.communityEventExplicit = false;
      } else {
        await requireEvent(tx, input.event_id);
        patch.communityEventId = input.event_id;
        patch.communityEventExplicit = true;
      }
    }
    if (Object.keys(patch).length > 0) {
      await tx
        .update(schema.trackedLinks)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(schema.trackedLinks.id, link.id));
      const pick = (row: Record<string, unknown>) =>
        Object.fromEntries(Object.keys(patch).map((key) => [key, row[key] ?? null]));
      await audit(
        tx,
        actor,
        'tracked_link.updated',
        link.id,
        pick(link as unknown as Record<string, unknown>),
        pick(patch as Record<string, unknown>),
      );
    }
    return link.id;
  });
}

export async function archiveTrackedLink(
  db: TenantDb,
  workspaceId: string,
  raw: z.input<typeof TrackedLinkIdInput>,
  actor: Actor,
  runtime: LinkRuntime,
  options: LinkWriteOptions = {},
): Promise<TrackedLinkView> {
  requireLinks(runtime.settings);
  const { id } = TrackedLinkIdInput.parse(raw);
  const dryRun = options.dryRun === true;
  return writeThenView(db, workspaceId, runtime.settings, dryRun, async (tx) => {
    if (!dryRun) await lockWorkspace(tx, 'exclusive', 'links.archive');
    const link = await loadLink(tx, id);
    if (link.archivedAt === null) {
      await tx
        .update(schema.trackedLinks)
        .set({ archivedAt: new Date(), updatedAt: new Date() })
        .where(eq(schema.trackedLinks.id, id));
      await audit(tx, actor, 'tracked_link.archived', id, null, { slug: link.slug });
    }
    return id;
  });
}

/**
 * Take one link down: it answers 410 at once (within the redirect's minute of
 * cache), records nothing and never names its target again, and nothing else on
 * the host is touched, so other tenants' links keep working. It is archived as
 * well, and its slugs stay held, so nothing can take its place at that address.
 * The row, its clicks and its audit trail remain (ground rule 2).
 *
 * Gating is the caller's: the workspace's owner over REST and MCP (the admin scope),
 * the operator at a terminal. Restoring is the operator's alone
 * (`options.operator`), because a takedown its target's owner could reverse would
 * not be one; on a self-hosted instance the owner is the operator.
 */
export async function takedownTrackedLink(
  db: TenantDb,
  workspaceId: string,
  raw: TakedownTrackedLinkInput,
  actor: Actor,
  runtime: LinkRuntime,
  options: LinkWriteOptions & { operator?: boolean } = {},
): Promise<TrackedLinkView> {
  requireLinks(runtime.settings);
  const input = TakedownTrackedLinkInput.parse(raw);
  if (input.restore === true && options.operator !== true)
    throw new RequestRefusedError(
      'FORBIDDEN',
      'Only the instance operator can restore a link that was taken down.',
      'At a terminal: ocmgr links takedown <id> --restore --reason "…"',
    );
  return writeThenView(db, workspaceId, runtime.settings, options.dryRun === true, async (tx) => {
    if (!options.dryRun) await lockWorkspace(tx, 'exclusive', 'links.takedown');
    const link = await loadLink(tx, input.id);
    if (input.restore === true) {
      if (link.takenDownAt === null) return link.id;
      const archivedByTakedown =
        link.archivedAt !== null && link.archivedAt.getTime() === link.takenDownAt.getTime();
      await tx
        .update(schema.trackedLinks)
        .set({
          takenDownAt: null,
          takenDownReason: null,
          // An explicit archive can share the takedown's millisecond. Its
          // permanent audit row distinguishes it from a takedown alone.
          ...(archivedByTakedown
            ? {
                archivedAt: sql`case when exists (select 1 from audit_events
                where action = 'tracked_link.archived' and subjects->>'linkId' = ${link.id})
                then archived_at else null end`,
              }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(schema.trackedLinks.id, link.id));
      await audit(
        tx,
        actor,
        'tracked_link.restored',
        link.id,
        { reason: link.takenDownReason },
        { operator: true },
        input.reason,
      );
      return link.id;
    }
    if (link.takenDownAt !== null) return link.id;
    const now = new Date();
    await tx
      .update(schema.trackedLinks)
      .set({
        takenDownAt: now,
        takenDownReason: input.reason,
        archivedAt: link.archivedAt ?? now,
        updatedAt: now,
      })
      .where(eq(schema.trackedLinks.id, link.id));
    await audit(
      tx,
      actor,
      'tracked_link.taken_down',
      link.id,
      null,
      { host: link.host, slug: link.slug, operator: options.operator === true },
      input.reason,
    );
    return link.id;
  });
}

/** Which link a short URL names, across every workspace: what the operator holds. */
export async function trackedLinkByAddress(
  db: TenantDb,
  settings: LinkSettings,
  address: string,
): Promise<{ workspaceId: string; linkId: string } | null> {
  let url: URL;
  let parts: string[];
  try {
    const raw = address.trim();
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    parts = decodeURI(url.pathname).split('/').slice(1);
  } catch {
    throw new RequestRefusedError('USAGE', 'Enter a valid short link address.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new RequestRefusedError(
      'USAGE',
      'Enter an HTTP or HTTPS short link address without credentials.',
    );
  const host = url.host.toLowerCase();
  if (url.pathname === '/' || (host === settings.instanceHost && /^\/l\/?$/.test(url.pathname)))
    throw new RequestRefusedError('USAGE', 'The short link address names no slug.');
  if (host === settings.instanceHost) {
    if (parts.shift() !== 'l') return null;
  } else {
    // Dedicated link domains accept a trailing slash and serve their own health check.
    if (parts.at(-1) === '') parts.pop();
    if (parts.length === 1 && parts[0] === 'healthz') return null;
  }
  const [first, tail, ...rest] = parts;
  if (first === undefined || rest.length) return null;
  const redirect = linkRedirectParts(first, tail);
  if (redirect === null) return null;
  const rows = await db.sweeper((tx) =>
    tx
      .select({ workspaceId: schema.linkSlugs.workspaceId, linkId: schema.linkSlugs.linkId })
      .from(schema.linkSlugs)
      .where(and(eq(schema.linkSlugs.host, host), eq(schema.linkSlugs.slug, redirect.slug))),
  );
  return rows[0] ?? null;
}

export async function getTrackedLink(
  tx: TenantTx,
  raw: z.input<typeof GetTrackedLinkInput>,
  runtime: Pick<LinkRuntime, 'settings'>,
): Promise<TrackedLinkView> {
  requireLinks(runtime.settings);
  const input = GetTrackedLinkInput.parse(raw);
  return viewOf(tx, runtime.settings, input.id, input.team === true);
}

export async function listTrackedLinks(
  tx: TenantTx,
  raw: z.input<typeof ListTrackedLinksInput>,
  runtime: Pick<LinkRuntime, 'settings'>,
): Promise<{ links: TrackedLinkView[]; nextCursor: string | null }> {
  requireLinks(runtime.settings);
  const input = ListTrackedLinksInput.parse(raw);
  const limit = input.limit ?? 50;
  const like = input.query ? `%${input.query.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : undefined;
  const cursor = input.cursor ? decodeLinkCursor(input.cursor) : undefined;
  const page = await tx.execute<{ id: string; at: string }>(sql`
    select l.id, ${cursorInstant(sql`l.created_at`)} as at from tracked_links l
    where true
      ${input.include_archived ? sql`` : sql`and l.archived_at is null`}
      ${input.channel ? sql`and l.channel = ${input.channel}` : sql``}
      ${input.campaign ? sql`and l.campaign = ${input.campaign}` : sql``}
      ${input.event_id ? sql`and l.community_event_id = ${input.event_id}::uuid` : sql``}
      ${
        like
          ? sql`and (l.note ilike ${like} or l.source ilike ${like} or l.campaign ilike ${like}
            or l.content ilike ${like} or l.target_url ilike ${like}
            or exists (select 1 from link_slugs s where s.link_id = l.id and s.slug ilike ${like}))`
          : sql``
      }
      ${cursor ? sql`and (l.created_at, l.id) < (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)` : sql``}
    order by l.created_at desc, l.id desc
    limit ${limit + 1}`);
  const ids = page.rows.slice(0, limit).map((row) => row.id);
  const rows = ids.length
    ? await tx.select().from(schema.trackedLinks).where(inArray(schema.trackedLinks.id, ids))
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered = ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
  const last = page.rows[limit - 1];
  return {
    links: await views(tx, runtime.settings, ordered, input.team === true),
    nextCursor: page.rows.length > limit && last ? encodeLinkCursor(last.at, last.id) : null,
  };
}

export async function listLinkClicks(
  tx: TenantTx,
  raw: z.input<typeof ListLinkClicksInput>,
  runtime: Pick<LinkRuntime, 'settings'>,
) {
  requireLinks(runtime.settings);
  const input = ListLinkClicksInput.parse(raw);
  await loadLink(tx, input.id);
  const limit = input.limit ?? 50;
  const cursor = input.cursor ? decodeLinkCursor(input.cursor) : undefined;
  const settings = await getWorkspaceSettings(tx);
  const rows = await tx.execute<{
    id: string;
    at: string;
    via: 'link' | 'qr';
    ua_class: 'browser' | 'bot' | 'preview' | 'scanner' | 'unknown';
    suspect: string | null;
    referrer_host: string | null;
    personal: boolean;
    member_id: string | null;
    name: string | null;
  }>(sql`
    select c.id, ${cursorInstant(sql`c.clicked_at`)} as at, c.via, c.ua_class, c.suspect, c.referrer_host,
      c.recipient_id is not null as personal, i.member_id, p.attrs->>'name' as name
    from link_clicks c
    left join identities i on i.id = c.identity_id
      and ${notErasureTombstoneSql(sql`i.member_id`)}
    left join member_profiles p on p.member_id = i.member_id
    where c.link_id = ${input.id}::uuid
      ${input.include_bots ? sql`` : sql`and c.ua_class in ('browser', 'unknown') and c.suspect is null`}
      ${input.via ? sql`and c.via = ${input.via}` : sql``}
      ${input.team ? sql`` : sql`and (c.identity_id is null or not ${isOutsideCommunitySql(settings, sql`i.member_id`)})`}
      ${cursor ? sql`and (c.clicked_at, c.id) < (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)` : sql``}
    order by c.clicked_at desc, c.id desc
    limit ${limit + 1}`);
  const page = rows.rows.slice(0, limit);
  const last = page.at(-1);
  return {
    clicks: page.map((row) => ({
      id: row.id,
      clickedAt: iso(row.at),
      via: row.via,
      uaClass: row.ua_class,
      suspect: row.suspect,
      referrerHost: row.referrer_host,
      personal: row.personal,
      member:
        row.member_id === null
          ? null
          : { memberId: row.member_id, ...(row.name ? { name: row.name } : {}) },
    })),
    nextCursor: rows.rows.length > limit && last ? encodeLinkCursor(last.at, last.id) : null,
  };
}

/** Per-workspace, per-process: 60 availability checks a minute, so slugs cannot be enumerated. */
const CHECKS_PER_MINUTE = 60;
const checks = new Map<string, number[]>();
function rateLimitCheck(workspaceId: string, now: number): void {
  const recent = (checks.get(workspaceId) ?? []).filter((at) => now - at < 60_000);
  if (recent.length >= CHECKS_PER_MINUTE)
    throw new RequestRefusedError(
      'USAGE',
      `Slug checks are limited to ${CHECKS_PER_MINUTE} a minute per workspace.`,
      'Wait a minute, then check again.',
    );
  recent.push(now);
  checks.set(workspaceId, recent);
  if (checks.size > 10_000) checks.clear();
}

export async function checkLinkSlug(
  db: TenantDb,
  workspaceId: string,
  raw: z.input<typeof CheckLinkSlugInput>,
  runtime: LinkRuntime,
): Promise<CheckLinkSlugOutput> {
  const { settings } = runtime;
  requireLinks(settings);
  const input = CheckLinkSlugInput.parse(raw);
  const now = runtime.now?.() ?? new Date();
  rateLimitCheck(workspaceId.toLowerCase(), now.getTime());
  const host = input.host;
  const slug = normaliseSlug(input.slug);
  const answer = (
    value: CheckLinkSlugOutput['answer'],
    reason?: string,
    suggestions: string[] = [],
  ): CheckLinkSlugOutput => ({
    host,
    slug,
    answer: value,
    ...(reason === undefined ? {} : { reason }),
    suggestions: suggestions.slice(0, 3),
  });
  const custom = await db.tenant(workspaceId, verifiedCustomHosts);
  const kind = hostKind(settings, host, custom);
  if (kind === null) return answer('invalid', `${host} is not a link host here.`);
  if (kind === 'instance')
    return answer(
      'invalid',
      'The instance host keeps random slugs; custom slugs need a pool or custom host.',
    );
  const problem = customSlugProblem(slug);
  if (problem === 'invalid')
    return answer('invalid', 'Use 4 to 48 letters, digits and single hyphens.');
  const candidates = slugSuggestionCandidates(slug, now);
  const held = await runtime.holders(host, problem === null ? [slug, ...candidates] : candidates);
  const suggestions = candidates.filter((candidate) => !held.has(candidate));
  if (problem === 'reserved')
    return answer('reserved', 'Reserved: it names an account, payment or brand page.', suggestions);
  const holder = held.get(slug);
  if (!holder) return answer('available');
  if (
    holder.workspaceId === workspaceId.toLowerCase() &&
    holder.linkId === input.link_id?.toLowerCase()
  )
    return answer('yours', 'Already one of this link’s slugs; setting it makes it current again.');
  return answer('taken', 'Held by another link on this host, current or retired.', suggestions);
}

const MINT_CAP_HINT =
  'Wait, mint for a narrower segment, or ask the operator to raise OCMGR_LINK_DAILY_MINT_CAP on a self-hosted instance.';

/** Recipient rows per transaction: small enough that the graph lock is held only briefly. */
const MINT_CHUNK = 1_000;

async function loadMintableLink(tx: TenantTx, id: string) {
  const link = await loadLink(tx, id);
  if (link.archivedAt !== null)
    throw new RequestRefusedError('CONFLICT', 'This link is archived; mint tokens for a live one.');
  return link;
}

/**
 * CSV merge fields for the team's own email tool. Tokens are shown once and stored
 * hashed. The segment is read with no lock, and the rows go in chunks of
 * {@link MINT_CHUNK}, each in its own short transaction under the graph lock, so
 * ingest and merges wait milliseconds rather than for a 20,000-row insert. Each
 * chunk checks the daily cap and its identities again under that lock: the lock is
 * what orders mints against each other and a mint against an erasure, so concurrent
 * mints share one cap and a token is never minted for somebody erased since the
 * segment was read. The audit row comes first, so a mint that stops part way has
 * said so. A file-backed mint saves each chunk before committing it, allowing
 * the operator to recover already-minted links if a later chunk fails.
 */
export async function mintLinkRecipients(
  db: TenantDb,
  workspaceId: string,
  raw: z.input<typeof MintLinkRecipientsInput>,
  actor: Actor,
  runtime: LinkRuntime,
  options: LinkWriteOptions & {
    /** The terminal durably writes each CSV chunk before its token hashes commit. */
    writeCsv?: (csv: string) => Promise<void>;
    surface?: RevealSurface;
  } = {},
) {
  const { settings } = runtime;
  requireLinks(settings);
  const input = MintLinkRecipientsInput.parse(raw);
  const limit = input.limit ?? 20_000;
  const { link, segment, recipients } = await db.tenant(workspaceId, async (tx) => {
    const link = await loadMintableLink(tx, input.id);
    const segment = await findSegmentRow(tx, input.segment);
    if (!segment)
      throw new RequestRefusedError('NOT_FOUND', `No segment ${input.segment} in this workspace.`);
    const members = await tx.execute<{
      member_id: string;
      identity_id: string | null;
      file_email: boolean;
    }>(sql`
      select m.id as member_id,
        ${input.include_emails && options.writeCsv && !options.dryRun ? sql`(p.attrs->'email'->>0) is not null` : sql`false`} as file_email,
        coalesce(
          (select a.id from identities a where a.id = m.anchor_identity_id and a.member_id = m.id),
          (select i.id from identities i where i.member_id = m.id order by i.created_at, i.id limit 1)
        ) as identity_id
      from (select distinct sm.member_id from segment_memberships sm
            where sm.segment_id = ${segment.id}::uuid and sm.left_at is null) s
      join members m on m.id = s.member_id and m.status = 'active'
      left join member_profiles p on p.member_id = m.id
      where ${notErasureTombstoneSql(sql`m.id`)}
      order by m.id`);
    const recipients = members.rows.filter((row) => row.identity_id !== null);
    if (recipients.length > limit)
      throw new RequestRefusedError(
        'USAGE',
        `The segment holds ${recipients.length} members, more than the limit of ${limit}.`,
        'Raise limit (at most 20,000), or mint for a narrower segment.',
      );
    const minted = await tx.execute<{ n: number }>(sql`select count(*)::int as n
      from link_recipients where minted_at > now() - interval '24 hours'`);
    const today = minted.rows[0]?.n ?? 0;
    if (today + recipients.length > settings.dailyMintCap)
      throw new RequestRefusedError(
        'USAGE',
        `This workspace has minted ${today} recipient tokens in the last 24 hours; ${recipients.length} more would pass the ${settings.dailyMintCap} allowed.`,
        MINT_CAP_HINT,
      );
    return { link, segment, recipients };
  });
  const batchId = randomUUID();
  const base = linkBase(settings, link.host, link.slug);
  const columns = ['member_id', 'name', ...(input.include_emails ? ['email'] : []), 'url'];
  const header = columns.join(',');
  // Under a dry run nothing is stored, so no token in the file would work.
  if (options.dryRun === true)
    return {
      linkId: link.id,
      batchId,
      segmentId: segment.id,
      recipients: recipients.length,
      columns,
      csv: `${header}\n`,
    };
  const lines = [header];
  let stored = 0;
  let awaitingCommit = 0;
  const auditContext = {
    actorType: actor.type,
    actorId: actor.id ?? null,
    subjects: { linkId: link.id, segmentId: segment.id, batchId },
  };
  const auditRow = (action: string, after: Record<string, unknown>) =>
    db.tenant(workspaceId, (tx) =>
      tx.insert(schema.auditEvents).values({ ...auditContext, action, after }),
    );
  const auditAddresses = (ids: string[]) =>
    db.tenant(workspaceId, (tx) => auditEmailReveal(tx, ids, actor, options.surface ?? 'cli'));
  const returnedEmailIds: string[] = [];
  // File writes can survive a lost commit reply. Commit their audit before
  // handing any bytes to the writer. Buffered responses can wait until success.
  if (input.include_emails && options.writeCsv)
    await auditAddresses(recipients.filter((row) => row.file_email).map((row) => row.member_id));
  // First, so a mint that stops part way has still said so.
  await auditRow('tracked_link.recipients_minted', {
    count: recipients.length,
    includeEmails: input.include_emails === true,
  });
  try {
    for (const slice of chunk(recipients, MINT_CHUNK)) {
      const tokens = slice.map(() => randomBytes(16).toString('base64url'));
      const added = await db.tenant(workspaceId, async (tx) => {
        await lockWorkspace(tx, 'exclusive', 'links.mint.check');
        await loadMintableLink(tx, input.id);
        // Under the lock, per chunk: mints running together each saw room for themselves.
        const minted = await tx.execute<{ n: number }>(sql`select count(*)::int as n
        from link_recipients where minted_at > now() - interval '24 hours'`);
        const today = minted.rows[0]?.n ?? 0;
        if (today + slice.length > settings.dailyMintCap)
          throw new RequestRefusedError(
            'USAGE',
            `This workspace has minted ${today} recipient tokens in the last 24 hours; ${slice.length} more would pass the ${settings.dailyMintCap} allowed.`,
            MINT_CAP_HINT,
          );
        const rows = await tx.execute<{
          identity_id: string;
          name: string | null;
          email: string | null;
        }>(sql`
        with minted as (insert into link_recipients (link_id, token_hash, identity_id, batch_id)
        select ${link.id}::uuid, x.token_hash, x.identity_id, ${batchId}::uuid
        from unnest(
          ${sql.param(tokens.map((token) => createHash('sha256').update(token).digest('hex')))}::text[],
          ${sql.param(slice.map((row) => row.identity_id as string))}::uuid[],
          ${sql.param(slice.map((row) => row.member_id))}::uuid[]
        ) as x(token_hash, identity_id, member_id)
        join identities i on i.id = x.identity_id and i.member_id = x.member_id
        where ${notErasedIdentitySql(sql`x.identity_id`)}
        returning identity_id)
        select minted.identity_id, p.attrs->>'name' as name,
          ${input.include_emails ? sql`p.attrs->'email'->>0` : sql`null::text`} as email
        from minted join identities i on i.id = minted.identity_id
        left join member_profiles p on p.member_id = i.member_id`);
        const kept = new Map(rows.rows.map((row) => [row.identity_id, row]));
        const chunkLines: string[] = [];
        slice.forEach((row, index) => {
          const current = kept.get(row.identity_id as string);
          if (current) {
            // File exports may include only members covered by the pre-write audit.
            const email = options.writeCsv && !row.file_email ? null : current.email;
            if (!options.writeCsv && email !== null) returnedEmailIds.push(row.member_id);
            chunkLines.push(
              [
                row.member_id,
                current.name ?? '',
                ...(input.include_emails ? [email ?? ''] : []),
                `${base}/${tokens[index]}`,
              ]
                .map(csvCell)
                .join(','),
            );
          }
        });
        if (chunkLines.length) {
          // This receipt survives exactly when the token hashes do, including
          // a lost COMMIT reply followed by a prolonged database outage.
          await tx.insert(schema.auditEvents).values({
            ...auditContext,
            action: 'tracked_link.recipients_committed',
            after: { confirmed: stored + chunkLines.length },
          });
          await options.writeCsv?.(
            `${stored === 0 ? `${header}\n` : ''}${chunkLines.join('\n')}\n`,
          );
        }
        awaitingCommit = chunkLines.length;
        return chunkLines;
      });
      stored += added.length;
      awaitingCommit = 0;
      lines.push(...added);
    }
    if (stored === 0) await options.writeCsv?.(`${header}\n`);
    if (stored !== recipients.length)
      await auditRow('tracked_link.recipients_mint_short', { count: recipients.length, stored });
    if (returnedEmailIds.length) await auditAddresses(returnedEmailIds);
  } catch (err) {
    // The callback finished, but the COMMIT reply may have been lost. Wait
    // for its graph lock before reading the committed rows for this batch.
    const lostReply = awaitingCommit > 0;
    if (lostReply) {
      try {
        stored = await db.tenant(workspaceId, async (tx) => {
          await lockWorkspace(tx, 'exclusive', 'links.mint.commit');
          const rows = await tx.execute<{ count: number }>(sql`select count(*)::int as count
            from link_recipients where link_id = ${link.id}::uuid and batch_id = ${batchId}::uuid`);
          return rows.rows[0]?.count ?? stored;
        });
        awaitingCommit = 0;
      } catch {
        // The database is still unavailable. Only acknowledged chunks count as confirmed.
      }
    }
    await auditRow('tracked_link.recipients_mint_stopped', {
      count: recipients.length,
      stored,
      ...(awaitingCommit > 0 && { unconfirmed: awaitingCommit }),
    }).catch(() => undefined);
    if (stored > 0 || lostReply)
      throw new PartialRecipientMintError(err, batchId, stored, recipients.length, awaitingCommit);
    throw err;
  }
  return {
    linkId: link.id,
    batchId,
    segmentId: segment.id,
    recipients: stored,
    columns,
    csv: `${lines.join('\n')}\n`,
  };
}

export async function getTrackedLinkQr(
  tx: TenantTx,
  raw: z.input<typeof GetTrackedLinkQrInput>,
  runtime: Pick<LinkRuntime, 'settings'>,
) {
  requireLinks(runtime.settings);
  const input = GetTrackedLinkQrInput.parse(raw);
  const link = await loadLink(tx, input.id);
  const encodes = `${linkBase(runtime.settings, link.host, link.slug)}/q`;
  const rendering = await renderQr(encodes, {
    ...(input.format === undefined ? {} : { format: input.format }),
    ...(input.size === undefined ? {} : { size: input.size }),
    ...(input.color === undefined ? {} : { color: input.color }),
  });
  return { id: link.id, encodes, ...rendering };
}
