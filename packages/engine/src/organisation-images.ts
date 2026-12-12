import { domainToASCII } from 'node:url';
import { lockWorkspace, type TenantDb, type TenantTx } from '@ocmgr/db';
import { defineSystemJob } from '@ocmgr/jobs';
import { type SQL, sql } from 'drizzle-orm';
import { fetch as undiciFetch } from 'undici';
import { z } from 'zod';
import {
  avatarUrlDigest,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_TIMEOUT_MS,
  type FetchImageOptions,
  fetchImage,
  withinImageDeadline,
} from './avatar-image.js';
import { imageThumbnail, thumbnailDigest } from './image-thumbnail.js';
import { logoEligibleOrganisationSql, organisationReadySql } from './organisation-community.js';
import { getWorkspaceSettings, isOutsideCommunitySql } from './team-state.js';

export const LOGO_HTML_CAP = 64 * 1024;
/** Fetch attempts one workspace makes per run, for logos and, separately, link icons. */
export const IMAGE_WORKSPACE_LIMIT = 200;
const WORKSPACE_LIMIT = IMAGE_WORKSPACE_LIMIT;
const MAX_LINKS = 12;
/** A stored image, or a failed attempt, is not fetched again for thirty days. */
export const IMAGE_REFRESH_MS = 30 * 86400_000;
const REFRESH_MS = IMAGE_REFRESH_MS;

/** No favicon aggregators, credentials, non-web schemes or alternate ports. */
function ownHost(url: URL, domain: string): boolean {
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    (url.hostname === domain || url.hostname.endsWith(`.${domain}`))
  );
}

const space = (c: string | undefined) => c !== undefined && ' \t\r\n\f'.includes(c);
const nameChar = (c: string | undefined) =>
  c !== undefined &&
  ((c >= 'a' && c <= 'z') ||
    (c >= 'A' && c <= 'Z') ||
    (c >= '0' && c <= '9') ||
    c === '-' ||
    c === '_');

/** Each character is visited a bounded number of times; malformed tags never restart a search. */
function linkAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null);
  let at = 5;
  while (at < tag.length) {
    while (space(tag[at])) at++;
    const start = at;
    while (nameChar(tag[at])) at++;
    if (at === start) {
      at++;
      continue;
    }
    const name = tag.slice(start, at).toLowerCase();
    while (space(tag[at])) at++;
    if (tag[at] !== '=') continue;
    at++;
    while (space(tag[at])) at++;
    const quote = tag[at] === '"' || tag[at] === "'" ? tag[at++] : undefined;
    const valueAt = at;
    while (at < tag.length && (quote ? tag[at] !== quote : !space(tag[at]) && tag[at] !== '>'))
      at++;
    // Literal replacement is linear, unlike regex HTML parsing.
    attrs[name] ??= tag.slice(valueAt, at).split('&amp;').join('&');
    if (quote) at++;
  }
  return attrs;
}

/** Scan only the head/first 64 KiB. Comments and raw text cannot supply link tags. */
export function discoverLogoLinks(input: string, base: string, domain: string): string[] {
  const html = Buffer.from(input.slice(0, LOGO_HTML_CAP))
    .subarray(0, LOGO_HTML_CAP)
    .toString('utf8');
  // Unicode case folding can change string length (e.g. İ); keep offsets in
  // the original text by folding only the ASCII tag-name alphabet.
  const lower = Array.from(html, (c) => (c >= 'A' && c <= 'Z' ? c.toLowerCase() : c)).join('');
  const found: { url: string; apple: number; size: number }[] = [];
  let at = 0;
  while (at < html.length) {
    at = lower.indexOf('<', at);
    if (at < 0) break;
    if (html.startsWith('<!--', at)) {
      const end = html.indexOf('-->', at + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    let end = at + 1;
    let quote: string | undefined;
    let value: 'before' | 'unquoted' | undefined;
    while (end < html.length && end - at <= 8192) {
      const c = html[end];
      if (quote) {
        if (c === quote) quote = undefined;
      } else if (c === '>' || c === '<') break;
      else if (value === 'unquoted') {
        if (space(c)) value = undefined;
      } else if (value === 'before') {
        if (!space(c)) {
          if (c === '"' || c === "'") {
            quote = c;
            value = undefined;
          } else value = 'unquoted';
        }
      } else if (c === '=') value = 'before';
      end++;
    }
    const start = at;
    at = end;
    if (html[end] !== '>') {
      if (end === start) at++;
      continue;
    }
    at++;
    const tag = lower.slice(start, end + 1);
    const boundary = (prefix: string) =>
      tag.startsWith(prefix) &&
      (space(tag[prefix.length]) || tag[prefix.length] === '>' || tag[prefix.length] === '/');
    if (boundary('</head') || boundary('<body')) break;
    if (boundary('<script') || boundary('<style')) {
      const close = lower.indexOf(boundary('<script') ? '</script' : '</style', at);
      if (close < 0) break;
      at = close;
      continue;
    }
    if (tag.indexOf('<link') !== 0 || !boundary('<link')) continue;
    const attrs = linkAttributes(html.slice(start, end + 1));
    const rel = (attrs.rel ?? '').toLowerCase().split(' ').filter(Boolean);
    // HTML whitespace tokens, without a backtracking expression.
    const tokens = rel
      .flatMap((r) => r.split('\t'))
      .flatMap((r) => r.split('\n'))
      .flatMap((r) => r.split('\r'))
      .flatMap((r) => r.split('\f'));
    const apple =
      tokens.includes('apple-touch-icon') || tokens.includes('apple-touch-icon-precomposed');
    if (!apple && !tokens.includes('icon')) continue;
    try {
      const url = new URL(attrs.href ?? '', base);
      if (!attrs.href || !ownHost(url, domain)) continue;
      let size = 0;
      for (const token of (attrs.sizes ?? '').toLowerCase().split(' ')) {
        const parts = token.split('x');
        if (parts.length !== 2 || parts.some((p) => p.length > 5)) continue;
        const n = Math.min(Number(parts[0]), Number(parts[1]));
        if (Number.isFinite(n)) size = Math.max(size, n);
      }
      if (!found.some((f) => f.url === url.href)) {
        found.push({ url: url.href, apple: Number(apple), size });
        found.sort((a, b) => b.apple - a.apple || b.size - a.size || a.url.localeCompare(b.url));
        if (found.length > MAX_LINKS) found.pop();
      }
    } catch {
      /* malformed source href */
    }
  }
  return found.map((f) => f.url);
}

export type LogoSource = { key: string; domain: string | null; githubUrl: string | null };
export type LogoOptions = Partial<
  Pick<FetchImageOptions, 'fetch' | 'lookup' | 'beforeFetch' | 'beforeLookup' | 'signal'>
> & {
  now?: () => Date;
  organisationTimeoutMs?: number;
  workspaceBudgetMs?: number;
  dryRun?: boolean;
  log?: (message: string, fields?: Record<string, unknown>) => void;
};

export async function fetchOrganisationLogo(
  source: LogoSource,
  options: LogoOptions = {},
): Promise<{ image: Buffer; url: string } | null> {
  const deadline = AbortSignal.timeout(options.organisationTimeoutMs ?? 30_000);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  const common = {
    signal,
    fetch: options.fetch ?? undiciFetch,
    maxBytes: DEFAULT_MAX_BYTES,
    maxRedirects: DEFAULT_MAX_REDIRECTS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    ...(options.lookup ? { lookup: options.lookup } : {}),
    ...(options.beforeFetch ? { beforeFetch: options.beforeFetch } : {}),
    ...(options.beforeLookup ? { beforeLookup: options.beforeLookup } : {}),
  };
  const tryImage = async (url: string, allowUrl: (url: URL) => boolean) => {
    try {
      signal.throwIfAborted();
      const response = await fetchImage(url, { ...common, allowUrl });
      if ('unavailable' in response) return null;
      const image = await withinImageDeadline(imageThumbnail(response.bytes), signal);
      return image ? { image, url } : null;
    } catch {
      return null;
    }
  };
  if (source.githubUrl) {
    const image = await tryImage(
      source.githubUrl,
      (url) =>
        ownHost(url, 'avatars.githubusercontent.com') &&
        url.hostname === 'avatars.githubusercontent.com',
    );
    if (image) return image;
  }
  if (!source.domain) return null;
  let domain: string, home: string;
  try {
    if (
      [...'/\\?#:@'].some((c) => source.domain?.includes(c)) ||
      source.domain.trim() !== source.domain
    )
      return null;
    const parsed = new URL(`https://${source.domain}`);
    domain = domainToASCII(source.domain).toLowerCase();
    if (
      !domain ||
      parsed.hostname !== domain ||
      !ownHost(parsed, domain) ||
      parsed.pathname !== '/'
    )
      return null;
    home = parsed.href;
  } catch {
    return null;
  }
  const allowed = (url: URL) => ownHost(url, domain);
  let links: string[] = [];
  try {
    const html = await fetchImage(home, {
      ...common,
      maxBytes: LOGO_HTML_CAP,
      accept: 'text/html',
      prefix: true,
      allowUrl: allowed,
    });
    if (!('unavailable' in html))
      links = discoverLogoLinks(Buffer.from(html.bytes).toString('utf8'), html.finalUrl, domain);
  } catch {
    /* A failed home page can still have a favicon. */
  }
  for (const url of [...new Set([...links, new URL('/favicon.ico', home).href])]) {
    if (signal.aborted) break;
    const image = await tryImage(url, allowed);
    if (image) return image;
  }
  return null;
}

/**
 * The same own-site discovery for a bare host: a tracked link's target
 * (ADR 0046). Its home page's raster icons, then `/favicon.ico`, under the
 * same pinned egress, caps and deadline; never a favicon aggregator.
 */
export function fetchSiteIcon(
  host: string,
  options: LogoOptions = {},
): Promise<{ image: Buffer; url: string } | null> {
  return fetchOrganisationLogo({ key: host, domain: host, githubUrl: null }, options);
}

/** Match JSON.stringify(LogoSource) exactly, including nulls and property order.
 * Existing source versions stay valid; due filtering happens before any graph fence.
 */
const sourceVersionSql = sql`encode(sha256(convert_to(
  '{"key":' || to_json(s.key)::text || ',"domain":' || coalesce(to_json(s.domain)::text, 'null') ||
  ',"githubUrl":' || coalesce(to_json(s."githubUrl")::text, 'null') || '}', 'UTF8')), 'hex')`;

async function sourceQuery(tx: TenantTx, at: Date, only?: string): Promise<SQL> {
  const settings = await getWorkspaceSettings(tx);
  // One organisation asks about its own few members. The page asks about
  // every organisation, so it reads the staff set once; for a single key that
  // set is a scan of every email sighting in the workspace, three times per
  // organisation and twice inside the graph fence (ADR 0053).
  const eligible = only
    ? logoEligibleOrganisationSql(
        settings,
        sql`o`,
        isOutsideCommunitySql(settings, sql`lm.member_id`),
      )
    : logoEligibleOrganisationSql(settings);
  return sql`
    with s as (
      select o.key, o.domain, (
        select p.value->>'url' from piece_store p join connections c on c.id = p.connection_id
        where c.kind = 'github' and p.key = 'github:orgAvatar' and p.value->>'org' = o.github_login
        order by c.id limit 1
      ) as "githubUrl" from organisations o
      where ${organisationReadySql(sql`o.id`)} and ${eligible} ${only ? sql`and o.key = ${only}` : sql``}
    )
    select s.* from s left join entity_images ei on ei.organisation_key = s.key
    where ${only ? sql`true` : sql`ei.id is null or ei.fetched_at <= ${new Date(at.getTime() - REFRESH_MS).toISOString()}::timestamptz or ei.source_version <> ${sourceVersionSql}`}`;
}

async function sources(tx: TenantTx, at: Date, only?: string): Promise<LogoSource[]> {
  return (
    await tx.execute<LogoSource>(sql`${await sourceQuery(tx, at, only)}
      order by ei.fetched_at nulls first, s.key limit ${WORKSPACE_LIMIT}`)
  ).rows;
}
const versionOf = (source: LogoSource) => avatarUrlDigest(JSON.stringify(source));

/** One limiter per sweep, shared across tenants and redirect hops. */
export function logoPacer(): (url: URL) => Promise<void> {
  const ready = new Map<string, number>();
  return async (url) => {
    const at = Math.max(Date.now(), ready.get(url.hostname) ?? 0);
    ready.set(url.hostname, at + 200);
    const delay = at - Date.now();
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  };
}

/**
 * The fence for a logo write: shared, never exclusive.
 *
 * A logo is a derived image of a company's own public site, and every reader
 * checks the organisation's eligibility again when it serves one
 * (`organisationLogo`, `hasLogoSql`), so a write cannot publish a logo the
 * graph has since withdrawn. The shared fence still excludes erasure and the
 * settings changes that take the exclusive one. KEY SHARE on the organisation
 * row orders a claim or store against that organisation's dissolution, whose
 * `for update` then waits and deletes the row this wrote, or wins and leaves the
 * recheck empty.
 *
 * An exclusive request here waited behind long shared holds (a derived-profile
 * page holds for seconds), and Postgres queued every new shared request behind
 * it: on the large-tier cell vl, 67 such acquisitions in one hourly run left
 * 85% of all ingest-commit fence wait in the 45 seconds after each one.
 */
async function lockLogoOrganisation(tx: TenantTx, key: string): Promise<boolean> {
  await lockWorkspace(tx, 'shared', 'images.logos');
  const locked = await tx.execute(
    sql`select 1 from organisations where key = ${key} for key share`,
  );
  return locked.rows.length > 0;
}

/** No transaction is held across network I/O. Recheck sources under the graph fence before writing. */
export async function refreshOrganisationLogos(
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
      const query = await sourceQuery(tx, options.now?.() ?? new Date());
      const counted = await tx.execute<{ due: number }>(
        sql`select count(*)::int as due from (${query}) due_sources`,
      );
      return counted.rows[0]?.due ?? 0;
    });
    return { ...result, due, wouldProcessThisRun: Math.min(due, WORKSPACE_LIMIT), dryRun: true };
  }
  const deadline = Date.now() + (options.workspaceBudgetMs ?? 5 * 60_000);
  const beforeFetch = options.beforeFetch ?? logoPacer();
  const page = await db.tenant(workspaceId, (tx) => sources(tx, options.now?.() ?? new Date()));
  result.due = page.length;
  // Clean up ineligible legacy logos too, including protected one-person domain organisations.
  await db.tenant(workspaceId, async (tx) => {
    await lockWorkspace(tx, 'shared', 'images.logos');
    const settings = await getWorkspaceSettings(tx);
    await tx.execute(sql`delete from entity_images ei where ei.organisation_key is not null
      and not exists(select 1 from organisations o where o.key = ei.organisation_key
        and ${logoEligibleOrganisationSql(settings)})`);
  });
  let failure: unknown;
  for (const source of page) {
    if (Date.now() >= deadline) break; // Unclaimed rows remain due next hour.
    const version = versionOf(source);
    const at = options.now?.() ?? new Date();
    try {
      // Claim before any fallible network/decoder work. Failures remain attempted.
      const claimed = await db.tenant(workspaceId, async (tx) => {
        if (!(await lockLogoOrganisation(tx, source.key))) return false;
        const [current] = await sources(tx, at, source.key);
        if (!current || versionOf(current) !== version) return false;
        const rows =
          await tx.execute(sql`insert into entity_images(organisation_key, source_digest, source_version, kind, fetched_at, updated_at)
          values (${source.key}, ${avatarUrlDigest(source.githubUrl ?? (source.domain ? `https://${source.domain}/` : source.key))}, ${version}, 'logo', ${at.toISOString()}::timestamptz, ${at.toISOString()}::timestamptz)
          on conflict (workspace_id, organisation_key) do update set source_version = excluded.source_version,
            source_digest = case when entity_images.source_version <> excluded.source_version then excluded.source_digest else entity_images.source_digest end,
            image = case when entity_images.source_version <> excluded.source_version then null else entity_images.image end,
            content_digest = case when entity_images.source_version <> excluded.source_version then null else entity_images.content_digest end,
            fetched_at = excluded.fetched_at, updated_at = excluded.updated_at
          where entity_images.source_version <> excluded.source_version or entity_images.fetched_at <= ${new Date(at.getTime() - REFRESH_MS).toISOString()}::timestamptz
          returning id`);
        return rows.rows.length > 0;
      });
      if (!claimed) continue;
      result.fetched++;
      const controller = new AbortController();
      let readError: unknown;
      const checkSource = async () => {
        try {
          const [current] = await db.tenant(workspaceId, (tx) => sources(tx, at, source.key));
          if (!current || versionOf(current) !== version) controller.abort();
        } catch (error) {
          readError = error;
          controller.abort();
        }
        controller.signal.throwIfAborted();
      };
      const logo = await fetchOrganisationLogo(source, {
        ...options,
        signal: options.signal
          ? AbortSignal.any([controller.signal, options.signal])
          : controller.signal,
        beforeLookup: checkSource,
        beforeFetch: async (url) => {
          await beforeFetch(url);
          await checkSource();
        },
        organisationTimeoutMs: Math.max(
          1,
          Math.min(options.organisationTimeoutMs ?? 30_000, deadline - Date.now()),
        ),
      });
      if (readError !== undefined) throw readError;
      if (!logo) continue;
      await db.tenant(workspaceId, async (tx) => {
        if (!(await lockLogoOrganisation(tx, source.key))) return;
        const [current] = await sources(tx, at, source.key);
        if (!current || versionOf(current) !== version) return;
        const written =
          await tx.execute(sql`update entity_images set image = ${logo.image}, content_digest = ${thumbnailDigest(logo.image)},
          source_digest = ${avatarUrlDigest(logo.url)}, updated_at = clock_timestamp()
          where organisation_key = ${source.key} and source_version = ${version} and fetched_at = ${at.toISOString()}::timestamptz returning id`);
        result.stored += written.rows.length;
      });
    } catch (error) {
      failure ??= error;
      options.log?.('images: organisation logo failed', { workspaceId });
    }
  }
  if (failure !== undefined) throw failure;
  return result;
}

export function organisationImageJob(db: TenantDb) {
  return defineSystemJob({
    name: 'images.organisation_logos',
    schema: z.object({}).strict(),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 86400 },
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      const beforeFetch = logoPacer();
      const workspaces = await db.sweeper(
        async (tx) =>
          (await tx.execute<{ id: string }>(sql`select id from workspaces order by id`)).rows,
      );
      let failure: unknown;
      for (const workspace of workspaces) {
        try {
          ctx.log(
            'images: organisation logos',
            await refreshOrganisationLogos(db, workspace.id, { beforeFetch, log: ctx.log }),
          );
        } catch (error) {
          failure ??= error;
          ctx.log('images: workspace logo refresh failed', { workspaceId: workspace.id });
        }
      }
      if (failure !== undefined) throw failure;
    },
  });
}
