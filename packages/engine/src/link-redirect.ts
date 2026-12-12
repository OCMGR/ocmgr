/**
 * The database half of the tracked-link redirect (ADR 0046), and the
 * 13-month compaction of anonymous clicks.
 *
 * A redirect knows a host and a slug and not yet a workspace, so it resolves
 * them through `resolve_tracked_link`, which only `ocmgr_sweeper` may run
 * (migration 0235), and writes the click inside the workspace's own
 * `db.tenant()` transaction. The HTTP half — the cache, the classification,
 * the fail-open timing — is `apps/api/src/link-redirect.ts`.
 *
 * Nothing here appends anything personal to a destination: the target is the
 * link's own fixed URL with the link's own UTMs, and a recipient token is
 * looked up by its hash and never passed on.
 */
import { createHash } from 'node:crypto';
import { type Actor, ClearLinkClickSuspectInput, type LinkUaClass } from '@ocmgr/core';
import { lockWorkspace, type TenantDb, type TenantTx, type Tx } from '@ocmgr/db';
import { defineSystemJob } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { reresolveActivities, reresolveMemberAttribution } from './attribution.js';
import { RequestRefusedError } from './errors.js';
import { audit, type LinkRuntime, type LinkWriteOptions, requireLinks, write } from './links.js';

/** What a redirect needs about a link, and nothing else (never the note). */
export interface LinkResolution {
  workspaceId: string;
  linkId: string;
  currentSlug: string;
  targetUrl: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string | null;
  utmContent: string;
  utmTerm: string | null;
  utmPolicy: string;
  passClickToken: boolean;
  archived: boolean;
  /** Taken down by an owner or the operator: answers 410 and records nothing. */
  takenDown: boolean;
  /**
   * `true` when the slug's host is a verified, enabled `link_hosts` row of the
   * link's own workspace; `false` when it is a row that is not; `null` when the
   * host has no row (the instance host or a pool host).
   */
  customHostVerified: boolean | null;
}

/** The pre-tenant lookup: current or retired slug, through the sweeper's grant. */
export async function resolveTrackedLink(
  db: TenantDb,
  host: string,
  slug: string,
): Promise<LinkResolution | null> {
  const rows = await db.sweeper((tx) =>
    tx.execute<{
      workspace_id: string;
      link_id: string;
      current_slug: string;
      target_url: string;
      utm_source: string;
      utm_medium: string;
      utm_campaign: string | null;
      utm_content: string;
      utm_term: string | null;
      utm_policy: string;
      pass_click_token: boolean;
      archived: boolean;
      custom_host_verified: boolean | null;
      taken_down: boolean;
    }>(sql`select * from resolve_tracked_link(${host.toLowerCase()}, ${slug.toLowerCase()})`),
  );
  const row = rows.rows[0];
  if (!row) return null;
  return {
    workspaceId: row.workspace_id,
    linkId: row.link_id,
    currentSlug: row.current_slug,
    targetUrl: row.target_url,
    utmSource: row.utm_source,
    utmMedium: row.utm_medium,
    utmCampaign: row.utm_campaign,
    utmContent: row.utm_content,
    utmTerm: row.utm_term,
    utmPolicy: row.utm_policy,
    passClickToken: row.pass_click_token,
    archived: row.archived,
    takenDown: row.taken_down,
    customHostVerified: row.custom_host_verified,
  };
}

/** A workspace's own link domain, as the redirect sees it before a tenant is known. */
export interface LinkHostRow {
  workspaceId: string;
  verified: boolean;
  disabled: boolean;
}

/** Is this `Host` somebody's custom link domain? Verified or not, it then serves only links. */
export async function lookupLinkHost(db: TenantDb, host: string): Promise<LinkHostRow | null> {
  const rows = await db.sweeper((tx) =>
    tx.execute<{ workspace_id: string; verified: boolean; disabled: boolean }>(sql`
      select workspace_id, verified_at is not null as verified, disabled_at is not null as disabled
      from link_hosts where host = ${host.toLowerCase()}`),
  );
  const row = rows.rows[0];
  return row
    ? { workspaceId: row.workspace_id, verified: row.verified, disabled: row.disabled }
    : null;
}

/** A recipient token is stored as SHA-256; the plaintext is only ever in the URL. */
export function recipientTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export { RECIPIENT_TOKEN } from '@ocmgr/core';

/**
 * What a `/healthz` on a link host says about which instance it is. Not a
 * secret: the hash of the public origin, so `doctor`'s `link_host` check can
 * tell "this domain points at *this* instance" from "something answers".
 */
export function linkHostFingerprint(publicUrl: string): string {
  let origin: string;
  try {
    origin = new URL(publicUrl).origin;
  } catch {
    origin = publicUrl;
  }
  return createHash('sha256').update(`ocmgr-link-host:${origin}`).digest('hex').slice(0, 16);
}

export interface LinkClickInput {
  linkId: string;
  via: 'link' | 'qr';
  /** SHA-256 of the presented token; ignored (the click is anonymous) under GPC. */
  tokenHash: string | null;
  clickToken: string | null;
  referrerHost: string | null;
  uaClass: LinkUaClass;
  visitorDayHash: string | null;
  /** The client's network under the day's salt, with no browser in it. */
  networkDayHash?: string | null;
  /**
   * Decide `suspect` once the recipient is known: the heuristics need to know
   * whose token this was and which batch it came in.
   */
  suspect?: (recipient: { identityId: string; batchId: string } | null) => string | null;
}

/** Distinct networks, in one UTC day, that make a recipient token no longer one person's. */
export const SHARED_TOKEN_NETWORKS = 3;
const SHARED_TOKEN = 'shared_token';

// Readers of one token must see the previous network arrival (or the owner's
// override) before counting. This lock precedes the graph fence and row locks.
const RECIPIENT_CLICK_LOCK_CLASS = 20261114;
async function lockClickRecipient(tx: TenantTx, id: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(${RECIPIENT_CLICK_LOCK_CLASS}, hashtext(${id}))`,
  );
}

const TODAY = sql`date_trunc('day', now(), 'UTC')`;

/**
 * A recipient token is a URL, and a URL gets forwarded. Once it has been opened
 * from {@link SHARED_TOKEN_NETWORKS} networks in one UTC day, that day's clicks on
 * it are no evidence about the member it was minted for: they are marked suspect,
 * so none counts as theirs or credits a conversion to them, and answers that cited
 * one are re-resolved here. The mark covers that day only: earlier clicks stand, and
 * tomorrow the token starts again. An owner or the operator can clear it
 * ({@link clearLinkClickSuspect}), which also exempts the rest of that day.
 *
 * A network is the client's bucket (its /64 on IPv6) under a daily salt shared
 * through the database, with no user agent in it, so rotating user agents, a
 * restart or a second Machine is one network. Only `browser` clicks count: a
 * scanner, a preview or an empty user agent says nothing about a person.
 *
 * What it still gets wrong. One person on a phone's carrier, at home and at work in
 * a day reads as three networks and loses that day's personal credit until somebody
 * clears it. Whoever holds a token and three networks can void that day on purpose.
 * A forward opened inside one office, or by one stranger a day, is not caught, so a
 * stranger's click can still be recorded as the member's. Carrier NAT can hide a
 * forward, and rotate one person. It cannot be better from an address alone.
 */
async function sharedTokenSuspect(
  tx: TenantTx,
  recipientId: string,
  input: LinkClickInput,
  alreadySuspect: boolean,
): Promise<boolean> {
  const rows = await tx.execute<{
    shared: boolean | null;
    others: number;
    cleared: boolean | null;
  }>(sql`
    select bool_or(c.suspect = ${SHARED_TOKEN} and c.clicked_at >= ${TODAY}) as shared,
      (count(distinct c.network_day_hash) filter (
        where c.clicked_at >= ${TODAY} and c.ua_class = 'browser' and c.suspect is null
          and c.network_day_hash is distinct from ${input.networkDayHash}))::int as others,
      (select r.shared_cleared_on = (now() at time zone 'UTC')::date
        from link_recipients r where r.id = ${recipientId}::uuid) as cleared
    from link_clicks c where c.recipient_id = ${recipientId}::uuid`);
  const row = rows.rows[0];
  if (row?.cleared === true) return false;
  if (row?.shared === true) return true;
  if (input.uaClass !== 'browser' || alreadySuspect || !input.networkDayHash) return false;
  return (row?.others ?? 0) + 1 >= SHARED_TOKEN_NETWORKS;
}

/** Mark the day's other clicks on the token, then settle any answer that cited one. */
async function markTokenShared(tx: TenantTx, recipientId: string): Promise<void> {
  const cited = await tx.execute<{ id: string }>(sql`
    with marked as (
      update link_clicks set suspect = ${SHARED_TOKEN}
      where recipient_id = ${recipientId}::uuid and suspect is null and clicked_at >= ${TODAY}
      returning id
    )
    select ca.activity_event_id as id from conversion_attributions ca
    join marked m on m.id = ca.click_id`);
  await reresolveActivities(
    tx,
    cited.rows.map((row) => row.id),
  );
}

/**
 * Undo a shared-token mark: that UTC day's marked clicks on the token count as the
 * member's again, the rest of that day is exempt if it is today, and their
 * conversions are resolved afresh. Other heuristics' marks are not this tool's. The
 * gate is the caller's: an admin session or key, or a terminal.
 */
export async function clearLinkClickSuspect(
  db: TenantDb,
  workspaceId: string,
  raw: ClearLinkClickSuspectInput,
  actor: Actor,
  runtime: Pick<LinkRuntime, 'settings'>,
  options: LinkWriteOptions = {},
): Promise<{ linkId: string; clickId: string; day: string; cleared: number }> {
  requireLinks(runtime.settings);
  const input = ClearLinkClickSuspectInput.parse(raw);
  return write(db, workspaceId, options.dryRun === true, async (tx) => {
    const recipient = await tx.execute<{ recipient_id: string | null }>(sql`
      select recipient_id from link_clicks where id = ${input.click_id}::uuid and link_id = ${input.id}::uuid`);
    if (recipient.rows[0]?.recipient_id)
      await lockClickRecipient(tx, recipient.rows[0].recipient_id);
    await lockWorkspace(tx, 'exclusive', 'links.suspect');
    const found = await tx.execute<{
      recipient_id: string | null;
      suspect: string | null;
      day: string;
      member_id: string | null;
    }>(sql`
      select c.recipient_id, c.suspect, to_char(c.clicked_at at time zone 'UTC', 'YYYY-MM-DD') as day,
        i.member_id
      from link_clicks c left join identities i on i.id = c.identity_id
      where c.id = ${input.click_id}::uuid and c.link_id = ${input.id}::uuid`);
    const click = found.rows[0];
    if (!click)
      throw new RequestRefusedError('NOT_FOUND', `No click ${input.click_id} on this link.`);
    if (click.suspect !== SHARED_TOKEN || click.recipient_id === null)
      throw new RequestRefusedError(
        'CONFLICT',
        'This click is not marked as a shared token, so there is nothing to clear.',
      );
    const result = await tx.execute<{ cleared: number; activities: string[] }>(sql`
      with restored as (update link_clicks set suspect = null
      where recipient_id = ${click.recipient_id}::uuid and suspect = ${SHARED_TOKEN}
        and clicked_at >= (${click.day}::date::timestamp at time zone 'UTC')
        and clicked_at < ((${click.day}::date + 1)::timestamp at time zone 'UTC')
      returning click_token)
      select (select count(*)::int from restored) as cleared, array(
        select aa.activity_event_id from activity_attributions aa
        join restored r on r.click_token = aa.click_token
        where aa.redacted_at is null
      ) as activities`);
    const [{ cleared, activities }] = result.rows as [{ cleared: number; activities: string[] }];
    await tx.execute(sql`
      update link_recipients set shared_cleared_on = ${click.day}::date
      where id = ${click.recipient_id}::uuid and ${click.day}::date = (now() at time zone 'UTC')::date`);
    await audit(
      tx,
      actor,
      'tracked_link.shared_token_cleared',
      input.id,
      null,
      { clickId: input.click_id, day: click.day, cleared },
      input.reason,
    );
    if (click.member_id !== null) await reresolveMemberAttribution(tx, [click.member_id]);
    // A form can report the exact click even when the account that submitted
    // it belongs to a different member from the recipient.
    await reresolveActivities(tx, activities);
    return {
      linkId: input.id,
      clickId: input.click_id,
      day: click.day,
      cleared,
    };
  });
}

/**
 * The day's salt, from the one table that holds it. Every process and Machine gets
 * the same one, so a hash means the same thing on all of them for the day.
 */
export async function linkDaySalt(db: Pick<TenantDb, 'sweeper'>): Promise<Buffer> {
  const rows = await db.sweeper((tx) =>
    tx.execute<{ salt: Buffer }>(sql`select ops.link_day_salt() as salt`),
  );
  const salt = rows.rows[0]?.salt;
  if (!salt) throw new Error('link day salt returned nothing');
  return salt;
}

/**
 * Insert one click in the workspace's transaction. A token minted for this
 * link and a live identity makes it personal; an erased recipient, a token
 * for another link or an unknown token record an anonymous click, which is
 * ADR 0016's tombstone rule applied to a URL still sitting in an inbox. A token
 * opened from too many networks stops being evidence ({@link sharedTokenSuspect}).
 *
 * The insert comes before the marking: the guard trigger's share lock on the
 * recipient is what orders a click against an erasure, and a click must hold it
 * before it locks other clicks, or the two could wait on each other.
 */
export async function recordLinkClick(
  tx: TenantTx,
  input: LinkClickInput,
): Promise<{ id: string; personal: boolean }> {
  let recipient: { id: string; identityId: string; batchId: string } | null = null;
  if (input.tokenHash !== null) {
    const rows = await tx.execute<{ id: string; identity_id: string | null; batch_id: string }>(sql`
      select id, identity_id, batch_id from link_recipients
      where token_hash = ${input.tokenHash} and link_id = ${input.linkId}::uuid`);
    const row = rows.rows[0];
    if (row && row.identity_id !== null)
      recipient = { id: row.id, identityId: row.identity_id, batchId: row.batch_id };
  }
  if (recipient !== null) await lockClickRecipient(tx, recipient.id);
  const heuristic =
    input.suspect?.(
      recipient === null ? null : { identityId: recipient.identityId, batchId: recipient.batchId },
    ) ?? null;
  const shared =
    recipient !== null && (await sharedTokenSuspect(tx, recipient.id, input, heuristic !== null));
  // Marking can change stored conversions. Take the same graph fence as the
  // resolver before the insert obtains a row lock on the recipient.
  if (shared) await lockWorkspace(tx, 'exclusive', 'links.click');
  const suspect = heuristic ?? (shared ? SHARED_TOKEN : null);
  const inserted = await tx.execute<{ id: string; personal: boolean }>(sql`
    insert into link_clicks (link_id, via, recipient_id, identity_id, click_token, referrer_host,
      ua_class, suspect, visitor_day_hash, network_day_hash)
    values (${input.linkId}::uuid, ${input.via}, ${recipient?.id ?? null}::uuid,
      ${recipient?.identityId ?? null}::uuid, ${input.clickToken}, ${input.referrerHost},
      ${input.uaClass}, ${suspect}, ${input.visitorDayHash}, ${input.networkDayHash ?? null})
    returning id, identity_id is not null and suspect is null as personal`);
  const row = inserted.rows[0];
  if (row === undefined) throw new Error('link click insert returned no row');
  if (shared && recipient !== null) await markTokenShared(tx, recipient.id);
  return row;
}

// ---------------------------------------------------------------------------
// Retention: anonymous clicks past 13 months become daily totals.
// ---------------------------------------------------------------------------

export const LINK_COMPACT_QUEUE = 'links.compact';
/** Hourly, at minute 41: away from `oauth.sweep` (23) and the analytics refresh. */
export const LINK_COMPACT_CRON = '41 * * * *';
/** Links per statement within one UTC day. */
export const LINK_COMPACT_GROUPS = 200;
export const LINK_COMPACT_MAX_BATCHES = 20;

/** The oldest day past the cutoff with anonymous clicks, after `after` when it is given. */
export async function oldestCompactableDay(tx: Tx, after?: string): Promise<string | null> {
  const result = await tx.execute<{ day: string | null }>(sql`
    select to_char(min(c.clicked_at) at time zone 'UTC', 'YYYY-MM-DD') as day
    from link_clicks c
    where c.recipient_id is null
      and c.clicked_at < (date_trunc('day', (now() at time zone 'UTC') - interval '13 months')
        at time zone 'UTC')
      ${after === undefined ? sql`` : sql`and c.clicked_at >= ((${after}::date + 1)::timestamp at time zone 'UTC')`}`);
  return result.rows[0]?.day ?? null;
}

/**
 * One batch, as `ocmgr_sweeper`: a UTC day that closed more than 13 months ago
 * (the oldest, unless the job names one), up to {@link LINK_COMPACT_GROUPS} of its
 * links, every anonymous click of those links on that day deleted and folded into
 * one `link_click_days` row each, in one statement. A day is whole or untouched
 * per link, so a link's numbers are never summed across halves.
 *
 * The totals are the live counts' own: `clicks`, `scans` and bots as the link page
 * reads them, and `unique_visitors` under the same rule, one per hash per 30
 * minutes, which cannot straddle two days because the hash's salt does not. So a
 * link's numbers do not move when a day is folded. An answer citing a deleted click
 * keeps its link and loses the click (`ON DELETE SET NULL`, migration 0235).
 *
 * Personal clicks are not touched: they live as long as the member and go with
 * them. The policies and the trigger in migration 0236 hold the same boundary
 * whatever this query says.
 */
export async function compactLinkClicks(
  tx: Tx,
  day?: string,
): Promise<{ groups: number; clicks: number }> {
  const target = day ?? (await oldestCompactableDay(tx));
  if (target === null) return { groups: 0, clicks: 0 };
  const result = await tx.execute<{ groups: number; clicks: number }>(sql`
    with bounds as (
      select ${target}::date as day, (${target}::date::timestamp at time zone 'UTC') as starts,
        ((${target}::date + 1)::timestamp at time zone 'UTC') as ends
    ),
    groups as (
      select distinct c.workspace_id, c.link_id
      from link_clicks c, bounds b
      where c.recipient_id is null and c.clicked_at >= b.starts and c.clicked_at < b.ends
      order by c.workspace_id, c.link_id
      limit ${LINK_COMPACT_GROUPS}
    ),
    gone as (
      delete from link_clicks c
      using groups g, bounds b
      where c.workspace_id = g.workspace_id and c.link_id = g.link_id
        and c.recipient_id is null and c.clicked_at >= b.starts and c.clicked_at < b.ends
      returning c.workspace_id, c.link_id, b.day, c.via, c.clicked_at,
        (c.ua_class in ('browser', 'unknown') and c.suspect is null) as human,
        c.visitor_day_hash
    ),
    paced as (
      select g.*, lag(g.clicked_at) over (
        partition by g.workspace_id, g.link_id, g.human, g.visitor_day_hash order by g.clicked_at
      ) as prev
      from gone g
    ),
    totals as (
      insert into link_click_days (workspace_id, link_id, day, clicks, unique_visitors, bots, scans)
      select workspace_id, link_id, day,
        count(*) filter (where human)::int,
        count(*) filter (where human and (visitor_day_hash is null or prev is null
          or clicked_at - prev > interval '30 minutes'))::int,
        count(*) filter (where not human)::int,
        count(*) filter (where human and via = 'qr')::int
      from paced group by workspace_id, link_id, day
    )
    -- Counted from what was deleted, not from the totals: the sweeper may
    -- insert a total and may not read one back. A data-modifying CTE runs to
    -- completion whether or not the outer query reads it.
    select (select count(*) from (select distinct workspace_id, link_id from gone) g)::int as groups,
      (select count(*) from gone)::int as clicks`);
  const row = result.rows[0];
  return { groups: row?.groups ?? 0, clicks: row?.clicks ?? 0 };
}

/**
 * `links.compact`: hourly, on the core partition, through the restricted
 * sweeper. It runs whatever `OCMGR_LINKS` says, because retention is owed to
 * the rows already stored, and an install that switched links off keeps them;
 * with no clicks it is one indexed read.
 *
 * Oldest day first, and one bad day does not hold up the rest: a batch that fails
 * rolls back, is logged, and the walk moves past that day for this run, so the
 * next hour tries it again after everything else has been compacted. The run is
 * then marked failed, the way `analytics.refresh` treats a workspace that failed.
 */
export function linkCompactJob() {
  return defineSystemJob({
    name: LINK_COMPACT_QUEUE,
    schema: z.strictObject({}),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 300 },
    work: { localConcurrency: 1 },
    run: async (_p, ctx) => {
      // Yesterday's hash salt goes on the hour, whether or not anybody clicks today.
      await linkDaySalt(ctx.db);
      let groups = 0;
      let clicks = 0;
      let batches = 0;
      let after: string | undefined;
      const failedDays: string[] = [];
      while (batches < LINK_COMPACT_MAX_BATCHES) {
        const day = await ctx.db.sweeper((tx) => oldestCompactableDay(tx, after));
        if (day === null) break;
        batches++;
        try {
          const batch = await ctx.db.sweeper((tx) => compactLinkClicks(tx, day));
          groups += batch.groups;
          clicks += batch.clicks;
          if (batch.groups === 0) after = day;
        } catch (err) {
          failedDays.push(day);
          after = day;
          ctx.log('Link click retention compaction: day failed', {
            day,
            error: err instanceof Error ? err.name : 'unknown',
          });
        }
      }
      ctx.log('Link click retention compaction', { groups, clicks, batches, failedDays });
      if (failedDays.length > 0)
        throw new Error(`Link click compaction failed for ${failedDays.join(', ')}`);
    },
  });
}
