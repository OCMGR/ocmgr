/**
 * The tracked-link redirect (ADR 0046).
 *
 * Three routes, at two addresses:
 *
 * - on the instance host, `GET /l/:slug`, `/l/:slug/q` and `/l/:slug/:token`,
 *   mounted beside the native webhooks and outside `/v1`;
 * - on a pool host (`OCMGR_LINK_POOL_HOSTS`) or a workspace's custom host (a
 *   `link_hosts` row), the same three at the root — and nothing else of the
 *   app: a link domain serves links, `/healthz`, `/robots.txt` and a plain
 *   root page (on a pool host, a redirect to `OCMGR_LINK_POOL_ROOT_URL` when
 *   that is set), so `goto.community/berlin` cannot be a path into the product.
 *
 * With `OCMGR_LINKS` off every one of them answers 404, exactly as if the
 * feature did not exist, and nothing is looked up or recorded.
 *
 * What the redirect promises, in order of how much it matters:
 *
 * 1. **The link works.** A resolution is cached in-process (10,000 links, 60
 *    seconds), and an expired entry is still served when the database cannot
 *    be asked, so a newsletter burst costs one lookup per process per minute
 *    and a database outage does not break a link already clicked once.
 * 2. **The click insert fails open.** It runs in the workspace's own
 *    transaction with a 250 ms statement budget and is given ~400 ms before
 *    the redirect stops waiting for it; a failure or a timeout increments
 *    `clicksDropped` and the visitor never notices. Losing a click is a smaller
 *    harm than a broken link in a sent newsletter. No queue job per click.
 *    Lookups and inserts together hold at most a quarter of the pool, so a
 *    flood here cannot time the rest of the API out at checkout.
 * 3. **Nothing personal crosses.** The target is the link's own URL and UTMs;
 *    a recipient token is hashed, looked up and dropped; `oc_click` is a random
 *    value meaningless without this database. `Sec-GPC: 1` makes the click
 *    anonymous and hashless. The client address is never stored: only HMACs of
 *    (address, user agent, link host) and of the client's network, under a salt
 *    the database draws each UTC day and destroys when the day has passed.
 */
import { createHmac, randomBytes } from 'node:crypto';
import {
  classifyUserAgent,
  customSlugProblem,
  datacenterShapedUserAgent,
  isRandomSlugShape,
  type LinkSettings,
  type LinkUaClass,
  linkRedirectParts,
  linkSettingsFrom,
  RECIPIENT_TOKEN,
  setQueryValue,
  USER_AGENT_CAP,
} from '@ocmgr/core';
import { withStatementTimeout } from '@ocmgr/db';
import {
  finalUrl,
  type LinkResolution,
  linkDaySalt,
  linkHostFingerprint,
  lookupLinkHost,
  recipientTokenHash,
  recordLinkClick,
  resolveTrackedLink,
} from '@ocmgr/engine';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { ApiEnv } from './principal.js';
import { RateLimiter } from './rate-limit.js';
import { bucketAddress, clientIp } from './trusted-proxy.js';
import type { ServerDeps } from './types.js';

/** 10,000 links for 60 seconds: archiving takes effect within the minute. */
export const LINK_CACHE_SIZE = 10_000;
export const LINK_CACHE_TTL_MS = 60_000;
/** Unknown slugs are remembered briefly, so a newly created link is not hidden for long. */
const MISS_CACHE_SIZE = 2_000;
const MISS_CACHE_TTL_MS = 10_000;
/**
 * How long past its 60 seconds an entry may stand in for the database, when the
 * database cannot be asked. A takedown or an archive has to get through in the end,
 * so this is the longest a link can outlive either during an outage or a flood.
 */
export const LINK_STALE_MAX_MS = 5 * 60_000;
/** Custom hosts, positive and negative. */
const HOST_CACHE_SIZE = 1_000;
const HOST_CACHE_TTL_MS = 60_000;
/** The spec's statement timeout for the click insert. */
export const CLICK_STATEMENT_TIMEOUT_MS = 250;
/** How long the redirect waits for the insert before answering anyway. */
export const CLICK_WAIT_MS = 400;
/** How long a cold lookup may take before the stale entry, or a 503, answers. */
const RESOLVE_WAIT_MS = 2_000;
/**
 * Lookups and inserts waiting for a connection slot, holding none. Past this a
 * click is dropped and a lookup answers from a stale entry or a 503.
 */
const MAX_DB_WAITERS = 64;

/**
 * Abuse on the redirect side. A shortener must keep working for people, so a
 * limit never breaks a known link: past a recording
 * limit the visitor is still redirected and the row is not written
 * (`clicksThrottled`). Only unknown slugs are refused with 429, because each
 * one costs a database lookup and a stream of them is somebody enumerating.
 *
 * Every per-client limit keys on {@link bucketAddress}, the /64 on IPv6: one
 * VPS has 18 quintillion addresses and no more clients than an IPv4 one.
 */
export const LINK_LIMITS = {
  /**
   * Uncached lookups per client per minute, for a slug or for a `Host`. Charged
   * before the database is asked and given back when the answer is a real link,
   * so a client past the limit costs no connection and a known link costs nothing.
   */
  missesPerClient: { limit: 30, intervalSeconds: 60 },
  /**
   * Lookups for clients past their own budget, instance-wide per minute and coalesced
   * per key. A mistyped slug behind a shared NAT must not stop the next real link from
   * resolving, and a flood spends this and no more.
   */
  overflow: { limit: 60, intervalSeconds: 60 },
  /** Recorded rows per client address per minute. */
  recordsPerClient: { limit: 120, intervalSeconds: 60 },
  /** Recorded rows per workspace per minute, in this process. */
  recordsPerWorkspace: { limit: 6_000, intervalSeconds: 60 },
} as const;

/** Heuristic windows for bots, previews and scanners. */
const MANY_RECIPIENTS_WINDOW_MS = 60_000;
const MANY_RECIPIENTS = 3;
const BATCH_BURST_MS = 10_000;
const TRACKER_SIZE = 50_000;

/** What `/healthz?deep=1` reports for this process. */
export interface LinkRedirectStats {
  clicksRecorded: number;
  clicksDropped: number;
  clicksThrottled: number;
  staleRedirects: number;
  resolutionErrors: number;
  cachedLinks: number;
}

interface Cached<T> {
  value: T;
  expiresAt: number;
}

/** Insertion-ordered Map as an LRU: a hit moves to the end, the oldest falls off. */
class Lru<T> {
  private readonly map = new Map<string, Cached<T>>();
  constructor(
    private readonly size: number,
    private readonly ttlMs: number,
  ) {}
  /** The entry, fresh or not; the caller decides whether stale is good enough. */
  get(key: string): Cached<T> | undefined {
    const hit = this.map.get(key);
    if (hit === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }
  set(key: string, value: T, now: number): void {
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: now + this.ttlMs });
    while (this.map.size > this.size) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
  delete(key: string): void {
    this.map.delete(key);
  }
  get count(): number {
    return this.map.size;
  }
}

class LinkDbBusy extends Error {}

/**
 * The connections the redirect may hold, FIFO, with a bounded queue that holds
 * none. A slot is released when the database work settles, not when a caller
 * stops waiting for it, so the count is what the pool actually sees.
 */
class DbSlots {
  private readonly waiting: (() => void)[] = [];
  constructor(
    private free: number,
    private readonly maxWaiting: number,
  ) {}
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free -= 1;
    else {
      if (this.waiting.length >= this.maxWaiting) throw new LinkDbBusy('link database slots full');
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free += 1;
    }
  }
}

type HostKind = 'instance' | 'pool' | 'custom';

/** A request's host as the Host header named it: lower case, no trailing dot. */
export function requestHost(c: Context<ApiEnv>): string {
  let host: string;
  try {
    host = new URL(c.req.url).host;
  } catch {
    host = c.req.header('host') ?? '';
  }
  return host.toLowerCase().replace(/\.$/, '');
}

/** The host of a `Referer`, never its path or query. */
export function referrerHost(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null;
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/\.$/, '');
    return /^[a-z0-9.-]{1,253}$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** The path a request log may carry: a recipient token is a credential to somebody's identity. */
export function linkLogPath(path: string): string {
  const parts = path.split('/');
  // `/l/<slug>/...` on the instance host, `/<slug>/...` on a link host: what follows
  // the slug may be a token, wherever it sits and whatever came after it.
  const first = parts[1] === 'l' ? 3 : 2;
  for (let i = first; i < parts.length; i += 1) {
    if (parts[i] === '' || (i === first && parts[i] === 'q')) continue;
    parts[i] = '[token]';
  }
  return parts.join('/');
}

/** A cold or disabled custom host can still receive a previously issued link. */
function possibleLinkPath(path: string): 'recipient' | 'anonymous' | null {
  const [, rawSlug, tail, rest] = path.split('/', 4);
  if (!rawSlug) return null;
  try {
    const slug = decodeURIComponent(rawSlug).toLowerCase();
    if (!isRandomSlugShape(slug) && customSlugProblem(slug) !== null) return null;
    if (tail && RECIPIENT_TOKEN.test(decodeURIComponent(tail))) return 'recipient';
    return !rest && (!tail || tail === 'q') ? 'anonymous' : null;
  } catch {
    return null;
  }
}

const PLAIN_404 = '<!doctype html><title>Not found</title><p>There is no link here.</p>\n';
const PLAIN_410 =
  '<!doctype html><title>Link retired</title><p>This link has been retired by whoever made it.</p>\n';
const PLAIN_TAKEN_DOWN =
  '<!doctype html><title>Link removed</title><p>This link has been removed.</p>\n';
const ROBOTS = 'User-agent: *\nDisallow: /\n';

function page(c: Context<ApiEnv>, status: 404 | 410 | 429 | 503, body: string): Response {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex');
  return c.html(body, status);
}

export class LinkRedirector {
  readonly stats: Omit<LinkRedirectStats, 'cachedLinks'> = {
    clicksRecorded: 0,
    clicksDropped: 0,
    clicksThrottled: 0,
    staleRedirects: 0,
    resolutionErrors: 0,
  };
  private readonly links = new Lru<LinkResolution>(LINK_CACHE_SIZE, LINK_CACHE_TTL_MS);
  private readonly misses = new Lru<true>(MISS_CACHE_SIZE, MISS_CACHE_TTL_MS);
  private readonly hosts = new Lru<boolean>(HOST_CACHE_SIZE, HOST_CACHE_TTL_MS);
  private readonly missLimiter: RateLimiter;
  private readonly overflowLimiter: RateLimiter;
  private readonly clientLimiter: RateLimiter;
  private readonly workspaceLimiter: RateLimiter;
  private readonly dbSlots: DbSlots;
  /** The one lookup in flight per key: a burst on a cold link costs one connection. */
  private readonly linkFlights = new Map<string, Promise<LinkResolution | null | 'unavailable'>>();
  private readonly hostFlights = new Map<string, Promise<boolean | 'unavailable'>>();
  private salt: { day: string; key: Buffer } | null = null;
  private readonly recipientsByVisitor = new Map<string, { identityId: string; at: number }[]>();
  private readonly batchFirstClick = new Map<string, number>();
  private memo: { key: string; settings: LinkSettings } | null = null;

  constructor(
    private readonly deps: Pick<ServerDeps, 'db' | 'requestLog' | 'publicUrl'> & {
      now?: () => number;
    },
  ) {
    const clock = deps.now;
    this.dbSlots = new DbSlots(this.deps.db.sidePathSlots?.() ?? 2, MAX_DB_WAITERS);
    this.missLimiter = new RateLimiter(LINK_LIMITS.missesPerClient, clock);
    this.overflowLimiter = new RateLimiter(LINK_LIMITS.overflow, clock);
    this.clientLimiter = new RateLimiter(LINK_LIMITS.recordsPerClient, clock);
    this.workspaceLimiter = new RateLimiter(LINK_LIMITS.recordsPerWorkspace, clock);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * The switch, read per request (so a test or a restart sees a change) and
   * parsed once per distinct value. The instance host is this process's own
   * public URL when it was given one, the same address every OAuth identifier
   * and every `/l/` link is derived from.
   */
  settings(): LinkSettings {
    const env = process.env;
    const publicUrl = this.deps.publicUrl ?? env.OCMGR_PUBLIC_URL;
    const key = [
      env.OCMGR_LINKS,
      env.OCMGR_LINK_POOL_HOSTS,
      env.OCMGR_LINK_POOL_ROOT_URL,
      env.OCMGR_SNIPPET,
      env.OCMGR_LINK_DAILY_CAP,
      env.OCMGR_LINK_DAILY_MINT_CAP,
      publicUrl,
    ].join('\n');
    if (this.memo?.key !== key) {
      this.memo = {
        key,
        settings: linkSettingsFrom({
          ...env,
          ...(publicUrl === undefined ? {} : { OCMGR_PUBLIC_URL: publicUrl }),
        }),
      };
    }
    return this.memo.settings;
  }

  snapshot(): LinkRedirectStats {
    return { ...this.stats, cachedLinks: this.links.count };
  }

  /** What `/healthz` on a link host answers, so `doctor` can tell this instance from another. */
  fingerprint(): string {
    const settings = this.settings();
    return linkHostFingerprint(
      this.deps.publicUrl ?? `${settings.instanceScheme}://${settings.instanceHost}`,
    );
  }

  /**
   * Which kind of link host a `Host` is, or `null` for an unrecognised address.
   * The configured app host is always `instance`. Custom hosts are
   * looked up through the sweeper's column grant and cached. A `Host` is the
   * caller's to choose, so an uncached one is charged to the client first and
   * coalesced per host. A client past its limit, a lookup that fails and a full
   * queue all answer from the cache or `null`, so neither a flood nor a database
   * outage turns the app into a 404 for an address it does not recognise.
   */
  async hostKind(host: string, client: string): Promise<HostKind | null> {
    const settings = this.settings();
    if (host === settings.instanceHost) return 'instance';
    if (settings.poolHosts.includes(host)) return 'pool';
    if (!settings.enabled) return null;
    const now = this.now();
    const hit = this.hosts.get(host);
    if (hit !== undefined && hit.expiresAt > now) return hit.value ? 'custom' : null;
    const fallback = hit?.value === true ? 'custom' : null;
    let flight = this.hostFlights.get(host);
    if (flight === undefined) {
      // Give back only what this client paid: a lookup the shared overflow
      // covered refunds nothing, as in `resolve`, or a client past its limit
      // would earn an own lookup back for every real custom host it names.
      const own = this.missLimiter.take(client).allowed;
      if (!own && !this.overflowLimiter.take('all').allowed) return fallback;
      flight = this.dbSlots
        .run(() => lookupLinkHost(this.deps.db, host))
        .then(
          (row) => {
            this.hosts.set(host, row !== null, now);
            if (row !== null && own) this.missLimiter.refund(client);
            return row !== null;
          },
          () => 'unavailable' as const,
        )
        .finally(() => this.hostFlights.delete(host));
      this.hostFlights.set(host, flight);
    }
    const found = await flight;
    if (found === 'unavailable') return fallback;
    return found ? 'custom' : null;
  }

  /**
   * One resolution: fresh from the cache, else the database, else a stale entry no
   * older than {@link LINK_STALE_MAX_MS}, else nothing. Returns `'unavailable'` when
   * the database could not answer and nothing usable was cached, and `'limited'` when
   * this client has spent its lookups and has no real link to show for it. The limit
   * runs before the lookup and concurrent callers share one, so a burst costs one
   * connection, and past a client's limit only the small global overflow is spent.
   */
  private async resolve(
    host: string,
    slug: string,
    client: string,
  ): Promise<LinkResolution | null | 'unavailable' | 'limited'> {
    const key = `${host}\n${slug}`;
    const now = this.now();
    const hit = this.links.get(key);
    if (hit !== undefined && hit.expiresAt > now) return hit.value;
    // A cached miss costs the database nothing, so it costs the client nothing.
    const miss = this.misses.get(key);
    if (miss !== undefined && miss.expiresAt > now) return null;
    const stale = hit !== undefined && hit.expiresAt + LINK_STALE_MAX_MS > now ? hit : undefined;
    let flight = this.linkFlights.get(key);
    if (flight !== undefined) return flight;
    const own = this.missLimiter.take(client).allowed;
    if (!own && !this.overflowLimiter.take('all').allowed) {
      if (stale === undefined) return 'limited';
      this.stats.staleRedirects += 1;
      return stale.value;
    }
    flight = this.lookup(key, host, slug, now, stale).finally(() => this.linkFlights.delete(key));
    this.linkFlights.set(key, flight);
    const answer = await flight;
    if (answer !== null && answer !== 'unavailable') {
      if (own) this.missLimiter.refund(client);
      return answer;
    }
    // Past its own budget, a client gets a real link and nothing else for free.
    return own ? answer : 'limited';
  }

  private async lookup(
    key: string,
    host: string,
    slug: string,
    now: number,
    hit: Cached<LinkResolution> | undefined,
  ): Promise<LinkResolution | null | 'unavailable'> {
    try {
      const found = await withTimeout(
        this.dbSlots.run(() => resolveTrackedLink(this.deps.db, host, slug)),
        RESOLVE_WAIT_MS,
      );
      if (found === null) {
        this.links.delete(key);
        this.misses.set(key, true, now);
      } else {
        this.misses.delete(key);
        this.links.set(key, found, now);
      }
      return found;
    } catch (err) {
      this.stats.resolutionErrors += 1;
      this.deps.requestLog?.('link resolution failed', { error: errorName(err) });
      if (hit !== undefined) {
        this.stats.staleRedirects += 1;
        return hit.value;
      }
      return 'unavailable';
    }
  }

  /**
   * The day's salt, from the database so every process and restart agrees (migration
   * 0235), held here for the day and forgotten when the day turns. Called with a
   * connection slot held, and a failure drops the click rather than the redirect.
   */
  private async daySalt(): Promise<Buffer> {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.salt?.day === day) return this.salt.key;
    const key = await linkDaySalt(this.deps.db);
    this.salt = { day, key };
    return key;
  }

  /**
   * The two passive heuristics for scanners that impersonate browsers. Both
   * run in this process's memory, so they are approximate across machines and
   * restarts, to avoid asking the database on the hot path.
   */
  private suspectFor(
    recipient: { identityId: string; batchId: string } | null,
    visitor: string | null,
    automationShaped: boolean,
  ): string | null {
    if (recipient === null) return null;
    const now = this.now();
    let suspect: string | null = null;
    if (visitor !== null) {
      const seen = (this.recipientsByVisitor.get(visitor) ?? []).filter(
        (entry) => now - entry.at < MANY_RECIPIENTS_WINDOW_MS,
      );
      seen.push({ identityId: recipient.identityId, at: now });
      this.recipientsByVisitor.delete(visitor);
      this.recipientsByVisitor.set(visitor, seen);
      bound(this.recipientsByVisitor);
      if (new Set(seen.map((entry) => entry.identityId)).size > MANY_RECIPIENTS)
        suspect = 'many_recipients';
    }
    let first = this.batchFirstClick.get(recipient.batchId);
    if (first === undefined) {
      first = now;
      this.batchFirstClick.set(recipient.batchId, now);
      bound(this.batchFirstClick);
    }
    if (suspect === null && automationShaped && now - first <= BATCH_BURST_MS)
      suspect = 'scanner_burst';
    return suspect;
  }

  /**
   * Write the row, failing open. Resolves once the insert finished or the wait
   * ran out, whichever is first; the insert is never awaited past that, and a
   * late failure is still counted.
   */
  private async record(
    resolution: LinkResolution,
    row: (salt: Buffer) => Parameters<typeof recordLinkClick>[1],
  ): Promise<void> {
    const insert = this.dbSlots
      .run(async () => {
        const click = row(await this.daySalt());
        await withStatementTimeout(CLICK_STATEMENT_TIMEOUT_MS, () =>
          this.deps.db.tenant(resolution.workspaceId, (tx) => recordLinkClick(tx, click)),
        );
      })
      .then(
        () => {
          this.stats.clicksRecorded += 1;
        },
        (err: unknown) => {
          this.stats.clicksDropped += 1;
          // A full queue is the limit doing its job, not something to read per click.
          if (!(err instanceof LinkDbBusy))
            this.deps.requestLog?.('link click dropped', { error: errorName(err) });
        },
      );
    await Promise.race([insert, sleep(CLICK_WAIT_MS)]);
  }

  /** `/:slug`, `/:slug/q` or `/:slug/:token` on a link host of this kind. */
  async redirect(
    c: Context<ApiEnv>,
    kind: HostKind,
    host: string,
    rawSlug: string,
    tail: string | undefined,
  ): Promise<Response> {
    const parts = linkRedirectParts(rawSlug, tail);
    if (parts === null) return page(c, 404, PLAIN_404);
    const { slug, via, token } = parts;
    const ip = clientIp(c);
    const client = clientBucket(ip);
    const lookupHost = kind === 'instance' ? this.settings().instanceHost : host;
    const resolved = await this.resolve(lookupHost, slug, client);
    if (resolved === 'limited')
      return page(c, 429, '<!doctype html><title>Slow down</title><p>Too many requests.</p>\n');
    if (resolved === 'unavailable') {
      c.header('Retry-After', '5');
      return page(
        c,
        503,
        '<!doctype html><title>Try again</title><p>This link cannot be looked up just now.</p>\n',
      );
    }
    if (resolved === null || (kind === 'custom' && resolved.customHostVerified !== true))
      return page(c, 404, PLAIN_404);
    if (resolved.takenDown) return page(c, 410, PLAIN_TAKEN_DOWN);
    if (resolved.archived) return page(c, 410, PLAIN_410);

    const method = c.req.method;
    const userAgent = (c.req.header('user-agent') ?? '').slice(0, USER_AGENT_CAP);
    // A browser's speculative fetch of a link nobody has opened yet.
    const prefetch = (c.req.header('sec-purpose') ?? '').toLowerCase().includes('prefetch');
    const uaClass: LinkUaClass = prefetch ? 'preview' : classifyUserAgent(userAgent, method);
    const gpc = c.req.header('sec-gpc')?.trim() === '1';
    const counted = uaClass === 'browser' || uaClass === 'unknown';
    const clickToken =
      resolved.passClickToken && counted && !gpc ? randomBytes(12).toString('base64url') : null;
    const target = new URL(finalUrl(resolved));
    if (clickToken !== null) setQueryValue(target, 'oc_click', clickToken);

    const automationShaped =
      datacenterShapedUserAgent(userAgent) || (c.req.header('accept-language') ?? '') === '';
    const throttled =
      (ip !== null && !this.clientLimiter.take(client).allowed) ||
      !this.workspaceLimiter.take(resolved.workspaceId).allowed;
    if (throttled) this.stats.clicksThrottled += 1;
    else
      await this.record(resolved, (salt) => {
        const hashed = !gpc && ip !== null;
        const visitor = hashed ? saltedHash(salt, `visitor\n${ip}\n${userAgent}\n${host}`) : null;
        return {
          linkId: resolved.linkId,
          via,
          // Under GPC the token is not linked: the click is anonymous.
          tokenHash: token === null || gpc ? null : recipientTokenHash(token),
          clickToken,
          referrerHost: referrerHost(c.req.header('referer')),
          uaClass,
          visitorDayHash: visitor,
          networkDayHash: hashed ? saltedHash(salt, `network\n${client}`) : null,
          suspect: (recipient) => this.suspectFor(recipient, visitor, automationShaped),
        };
      });

    return c.body(null, 302, {
      Location: target.href,
      // A 302, never a 301: a browser keeps a 301 for good, and an archived or
      // edited link would go on pointing at its old target.
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'origin',
      'X-Robots-Tag': 'noindex',
    });
  }

  /** Everything a link domain answers. Anything else is a plain 404. */
  async linkHost(c: Context<ApiEnv>, kind: 'pool' | 'custom', host: string): Promise<Response> {
    if (!this.settings().enabled) return page(c, 404, PLAIN_404);
    const method = c.req.method;
    if (method !== 'GET' && method !== 'HEAD') return page(c, 404, PLAIN_404);
    const parts = c.req.path.split('/').slice(1);
    if (parts.at(-1) === '' && parts.length > 1) parts.pop();
    const [first = '', second, ...rest] = parts;
    if (first === '' && parts.length === 1) {
      const rootUrl = kind === 'pool' ? this.settings().poolRootUrl : null;
      // A 302 for the same reason as a link's: a browser keeps a 301 for good.
      if (rootUrl !== null)
        return c.body(null, 302, {
          Location: rootUrl,
          'Cache-Control': 'public, max-age=300',
          'X-Robots-Tag': 'noindex',
        });
      c.header('Cache-Control', 'public, max-age=300');
      return c.html(
        `<!doctype html><title>${host}</title><p>${host} hosts short links. There is nothing else here.</p>\n`,
      );
    }
    if ((first === 'healthz' && second === undefined) || (first === 'l' && second === 'healthz'))
      return c.json({
        status: 'ok',
        service: 'ocmgr-links',
        host,
        instance: this.fingerprint(),
      });
    if (first === 'robots.txt' && second === undefined) {
      c.header('Cache-Control', 'public, max-age=3600');
      return c.text(ROBOTS);
    }
    if (rest.length > 0) return page(c, 404, PLAIN_404);
    return this.redirect(c, kind, host, first, second);
  }
}

function saltedHash(salt: Buffer, value: string): string {
  return createHmac('sha256', salt).update(value).digest('hex');
}

/** The bucket every per-client limit here keys on: the /64 on IPv6. */
function clientBucket(ip: string | null): string {
  return ip === null ? 'unresolved' : bucketAddress(ip);
}

/** Drop the oldest entries of an insertion-ordered tracker past its bound. */
function bound<T>(map: Map<string, T>): void {
  while (map.size > TRACKER_SIZE) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('link lookup timed out')), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** A class name for the log, never a driver message (it names hosts and roles). */
function errorName(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? `${err.name} ${code}` : err.name;
  }
  return 'unknown';
}

/**
 * Before anything else of the app: a request whose `Host` is a link domain is
 * answered here and never reaches a router, a sign-in page or the SPA.
 */
export function linkHostDispatch(redirector: LinkRedirector): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const host = requestHost(c);
    const kind = await redirector.hostKind(host, clientBucket(clientIp(c)));
    if (kind === 'instance') return next();
    if (kind === null) {
      // A missing classification can also mean tracking is off, the database
      // is unavailable, or the host lookup budget is exhausted. Keep a
      // recipient URL out of the SPA, the ordinary 404 and the IP request log.
      const path = possibleLinkPath(c.req.path);
      if (path !== null) c.set('linkRequest', true);
      if (path === 'recipient') return page(c, 404, PLAIN_404);
      return next();
    }
    c.set('linkRequest', true);
    const shape = possibleLinkPath(c.req.path);
    c.set(
      'metricRoute',
      shape === 'recipient'
        ? '/:slug/:token'
        : shape !== null && c.req.path.endsWith('/q')
          ? '/:slug/q'
          : shape === null
            ? 'unmatched'
            : '/:slug',
    );
    return redirector.linkHost(c, kind, host);
  };
}

/** `/l/:slug`, `/l/:slug/q` and `/l/:slug/:token` on the instance host. */
export function mountInstanceLinks(app: Hono<ApiEnv>, redirector: LinkRedirector): void {
  const handle = (c: Context<ApiEnv>, tail: string | undefined) => {
    c.set('linkRequest', true);
    if (!redirector.settings().enabled) return page(c, 404, PLAIN_404);
    return redirector.redirect(c, 'instance', requestHost(c), c.req.param('slug') ?? '', tail);
  };
  app.get('/l/:slug', (c) => handle(c, undefined));
  // Registered before the token route, so `q` is never read as a token (a
  // token is always 22 characters anyway).
  app.get('/l/:slug/q', (c) => handle(c, 'q'));
  app.get('/l/:slug/:token', (c) => handle(c, c.req.param('token')));
}
