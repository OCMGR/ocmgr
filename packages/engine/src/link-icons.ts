/**
 * Tracked-link favicons (ADR 0046): the target site's own icon, beside a link
 * in the Links screen, without telling a third party where the link goes.
 *
 * A browser-side favicon service (Google's s2, DuckDuckGo's icons) would be
 * sent every link target as the page renders, so the icon is fetched here,
 * server-side, by the same own-site discovery organisation logos use
 * (`fetchSiteIcon`: home-page raster icons, then `/favicon.ico`, pinned
 * egress, no SVG, no aggregators, private destinations refused under
 * `OCMGR_EGRESS_PRIVATE=deny`), stored as a private 96px WebP in
 * `entity_images` keyed by the target *host*, and served from
 * `GET /v1/tracked-links/{id}/icon`. Many links share a host; it is fetched
 * once per host per workspace.
 *
 * `images.link_icons` does the fetching: a workspace's job is sent when a
 * link is created (the create call never waits on it) and the hourly sweep
 * catches every host due again. The caps are the logo sweep's: at most 200
 * attempts and five minutes per workspace per run, thirty seconds per host,
 * and a thirty-day cache that includes failed attempts. Scheduled only while
 * `OCMGR_LINKS=on`, and inert while it is off.
 */
import { linkSettingsFrom } from '@ocmgr/core';
import type { TenantDb, TenantTx } from '@ocmgr/db';
import { defineSystemJob, type JobContext } from '@ocmgr/jobs';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { avatarUrlDigest } from './avatar-image.js';
import type { StoredImage } from './entity-images.js';
import { thumbnailDigest } from './image-thumbnail.js';
import {
  fetchSiteIcon,
  IMAGE_REFRESH_MS,
  IMAGE_WORKSPACE_LIMIT,
  type LogoOptions,
  logoPacer,
} from './organisation-images.js';

/** Hourly, forty-seven minutes past: ten minutes after the logo sweep. */
export const LINK_ICONS_CRON = '47 * * * *';
/** Workspaces one discovery pass enqueues before it continues from the last. */
const DISCOVERY_BATCH = 200;

/**
 * The host of a stored `target_url`. The column holds `URL.href` (credentials
 * refused), so the host is everything between `//` and the first `/`, `:`,
 * `?` or `#`, already lower-case ASCII. An IPv6 literal has no icon.
 */
const HOST_PATTERN = '^https?://([^]/:?#[]+)';
export function linkHostSql(link: SQL): SQL {
  return sql`substring(${link}.target_url from ${HOST_PATTERN})`;
}

/** The same rule in TypeScript, for a view that already holds the row. */
export function linkIconHost(targetUrl: string): string | null {
  try {
    const host = new URL(targetUrl).hostname;
    return host === '' || host.startsWith('[') ? null : host;
  } catch {
    return null;
  }
}

/** Which of these hosts have a stored icon. */
export async function linkIconHosts(tx: TenantTx, hosts: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(hosts)];
  if (unique.length === 0) return new Set();
  const rows = await tx.execute<{ host: string }>(sql`
    select link_host as host from entity_images
    where link_host = any(${sql.param(unique)}::text[]) and image is not null`);
  return new Set(rows.rows.map((row) => row.host));
}

/** The stored icon of a link's target host, or null. */
export async function trackedLinkIcon(tx: TenantTx, id: string): Promise<StoredImage | null> {
  const result = await tx.execute<StoredImage>(sql`
    select ei.image, ei.content_digest as digest from tracked_links l
    join entity_images ei on ei.link_host = ${linkHostSql(sql`l`)} and ei.image is not null
    where l.id = ${id}::uuid limit 1`);
  return result.rows[0] ?? null;
}

const versionOf = (host: string) => avatarUrlDigest(`favicon:${host}`);

/** Hosts of live links with no attempt in thirty days, oldest attempt first. */
function dueSql(at: Date, only?: string): SQL {
  const host = linkHostSql(sql`l`);
  return sql`
    with h as (
      select distinct ${host} as host from tracked_links l
      where l.archived_at is null and ${host} is not null ${only === undefined ? sql`` : sql`and ${host} = ${only}`}
    )
    select h.host, ei.fetched_at from h left join entity_images ei on ei.link_host = h.host
    where ei.id is null or ei.fetched_at <= ${new Date(at.getTime() - IMAGE_REFRESH_MS).toISOString()}::timestamptz`;
}

async function dueHosts(tx: TenantTx, at: Date, only?: string): Promise<string[]> {
  const rows = await tx.execute<{ host: string }>(sql`${dueSql(at, only)}
    order by fetched_at nulls first, host limit ${IMAGE_WORKSPACE_LIMIT}`);
  return rows.rows.map((row) => row.host);
}

/** No transaction is held across network I/O; a claim is one atomic upsert. */
export async function refreshLinkIcons(
  db: TenantDb,
  workspaceId: string,
  options: LogoOptions = {},
): Promise<{
  fetched: number;
  stored: number;
  due: number;
  dryRun?: boolean;
  wouldProcessThisRun?: number;
}> {
  const result = { fetched: 0, stored: 0, due: 0 };
  if (options.dryRun) {
    const due = await db.tenant(workspaceId, async (tx) => {
      const counted = await tx.execute<{ due: number }>(
        sql`select count(*)::int as due from (${dueSql(options.now?.() ?? new Date())}) due_hosts`,
      );
      return counted.rows[0]?.due ?? 0;
    });
    return {
      ...result,
      due,
      wouldProcessThisRun: Math.min(due, IMAGE_WORKSPACE_LIMIT),
      dryRun: true,
    };
  }
  const deadline = Date.now() + (options.workspaceBudgetMs ?? 5 * 60_000);
  const beforeFetch = options.beforeFetch ?? logoPacer();
  const page = await db.tenant(workspaceId, async (tx) => {
    // An icon lives as long as a link to its host does, archived or not.
    await tx.execute(sql`delete from entity_images ei where ei.link_host is not null
      and not exists (select 1 from tracked_links l where ${linkHostSql(sql`l`)} = ei.link_host)`);
    return dueHosts(tx, options.now?.() ?? new Date());
  });
  result.due = page.length;
  let failure: unknown;
  for (const host of page) {
    if (Date.now() >= deadline) break; // Unclaimed hosts remain due next hour.
    const at = options.now?.() ?? new Date();
    const stamp = at.toISOString();
    try {
      // Claim before any fallible network or decoder work: failures stay attempted.
      const claimed = await db.tenant(workspaceId, async (tx) => {
        if ((await dueHosts(tx, at, host)).length === 0) return false;
        const rows = await tx.execute(sql`
          insert into entity_images(link_host, source_digest, source_version, kind, fetched_at, updated_at)
          values (${host}, ${avatarUrlDigest(`https://${host}/`)}, ${versionOf(host)}, 'favicon',
            ${stamp}::timestamptz, ${stamp}::timestamptz)
          on conflict (workspace_id, link_host) do update
            set fetched_at = excluded.fetched_at, updated_at = excluded.updated_at
            where entity_images.fetched_at <= ${new Date(at.getTime() - IMAGE_REFRESH_MS).toISOString()}::timestamptz
          returning id`);
        return rows.rows.length > 0;
      });
      if (!claimed) continue;
      result.fetched++;
      const icon = await fetchSiteIcon(host, {
        ...options,
        beforeFetch,
        organisationTimeoutMs: Math.max(
          1,
          Math.min(options.organisationTimeoutMs ?? 30_000, deadline - Date.now()),
        ),
      });
      // A failed refresh keeps the previous icon; the attempt still waits thirty days.
      if (!icon) continue;
      const written = await db.tenant(workspaceId, (tx) =>
        tx.execute(sql`update entity_images set image = ${icon.image},
            content_digest = ${thumbnailDigest(icon.image)}, source_digest = ${avatarUrlDigest(icon.url)},
            updated_at = clock_timestamp()
          where link_host = ${host} and fetched_at = ${stamp}::timestamptz returning id`),
      );
      result.stored += written.rows.length;
    } catch (error) {
      failure ??= error;
      options.log?.('images: link icon failed', { workspaceId });
    }
  }
  if (failure !== undefined) throw failure;
  return result;
}

export const LinkIconsPayload = z
  .object({ workspaceId: z.uuid().optional(), after: z.uuid().optional() })
  .strict();
export type LinkIconsPayload = z.infer<typeof LinkIconsPayload>;

export interface LinkIconRuntime {
  /** Absent in an enqueue-only process, which then discovers nothing. */
  workspacesWithLinks?: (limit: number, after?: string) => Promise<string[]>;
  env?: Record<string, string | undefined>;
  /** Tests: the fetch, DNS and pacing seams. */
  options?: LogoOptions;
}

/**
 * With no workspace: one job per workspace holding a tracked link. With one:
 * that workspace's due hosts. One queued and one running per workspace, so a
 * burst of link creations coalesces into a single pass.
 */
export function linkIconJob(runtime: LinkIconRuntime = {}) {
  const beforeFetch = runtime.options?.beforeFetch ?? logoPacer();
  const job = defineSystemJob({
    name: 'images.link_icons',
    schema: LinkIconsPayload,
    queue: { policy: 'stately', retryLimit: 0, expireInSeconds: 900 },
    work: { localConcurrency: 1 },
    sendOptions: (payload) => ({
      singletonKey: payload.workspaceId ?? `all:${payload.after ?? ''}`,
    }),
    run: async (payload: LinkIconsPayload, ctx: JobContext) => {
      if (!linkSettingsFrom(runtime.env ?? process.env).enabled) return;
      if (payload.workspaceId === undefined) {
        const workspaces = await runtime.workspacesWithLinks?.(DISCOVERY_BATCH, payload.after);
        if (workspaces === undefined) return;
        for (const workspaceId of workspaces) await ctx.enqueue(job, { workspaceId });
        if (workspaces.length === DISCOVERY_BATCH)
          await ctx.enqueue(job, { after: workspaces.at(-1) as string });
        return;
      }
      const result = await refreshLinkIcons(ctx.db, payload.workspaceId, {
        ...runtime.options,
        beforeFetch,
        log: ctx.log,
      });
      if (result.fetched > 0) ctx.log('images: link icons', result);
    },
  });
  return job;
}
