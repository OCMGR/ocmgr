/**
 * The tracked-link redirect (ADR 0046), driven through the real app over a
 * real database.
 */
import { createHash, randomBytes } from 'node:crypto';
import { linkSettingsFrom } from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import {
  archiveTrackedLink,
  createTrackedLink,
  getTrackedLink,
  type LinkRuntime,
  linkHostFingerprint,
  sweeperSlugHolders,
  takedownTrackedLink,
  updateTrackedLink,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../../packages/db/test/harness.js';
import { createApp, DEEP_HEALTH_CACHE_MS } from '../src/app.js';
import {
  LINK_CACHE_TTL_MS,
  LINK_LIMITS,
  LINK_STALE_MAX_MS,
  linkLogPath,
} from '../src/link-redirect.js';
import type { ApiEnv } from '../src/principal.js';
import { parseTrustProxy } from '../src/trusted-proxy.js';
import { databaseUrl, PUBLIC_URL } from './harness.js';

const POOL = 'goto.community';
const CUSTOM = 'go.example.org';
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const SLACK = 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)';
const ENV = {
  OCMGR_LINKS: 'on',
  OCMGR_LINK_POOL_HOSTS: POOL,
  OCMGR_PUBLIC_URL: PUBLIC_URL,
};
const actor = { type: 'user' as const, id: 'tester' };

describe.skipIf(databaseUrl() === null)('the tracked-link redirect', () => {
  let t: TestDatabase;
  let ws: string;
  let app: Hono<ApiEnv>;
  let runtime: LinkRuntime;
  let down = false;
  let downable: TenantDb;
  const logs: { message: string; fields: Record<string, unknown> }[] = [];
  let address = 0;
  /** A fresh client address per request, so no limit is shared between tests. */
  const nextIp = () => `198.51.100.${(address++ % 250) + 1}`;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    const refuse = () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.1:5432'));
    // The real database, until a test pulls the plug.
    downable = {
      ...t.db,
      sweeper: (fn) => (down ? refuse() : t.db.sweeper(fn)),
      tenant: (workspaceId, fn) => (down ? refuse() : t.db.tenant(workspaceId, fn)),
    };
    app = createApp({
      db: downable,
      publicUrl: PUBLIC_URL,
      trustProxy: parseTrustProxy('1'),
      requestLog: (message, fields) => logs.push({ message, fields }),
    });
    runtime = { settings: linkSettingsFrom(ENV), holders: sweeperSlugHolders(t.db) };
  });
  beforeEach(() => {
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    down = false;
  });
  afterAll(async () => t?.close());

  const create = (input: Parameters<typeof createTrackedLink>[2]) =>
    createTrackedLink(t.db, ws, input, actor, runtime);

  const get = (url: string, headers: Record<string, string> = {}, method = 'GET') =>
    Promise.resolve(
      app.request(url, {
        method,
        headers: { 'user-agent': CHROME, 'x-forwarded-for': nextIp(), ...headers },
      }),
    );

  const clicks = (linkId: string) =>
    t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.linkClicks)
        .where(eq(schema.linkClicks.linkId, linkId))
        .orderBy(schema.linkClicks.clickedAt),
    );

  it('answers 404 at every address while OCMGR_LINKS is off, and records nothing', async () => {
    const link = await create({ target_url: 'https://example.com/off', channel: 'docs' });
    vi.stubEnv('OCMGR_LINKS', 'off');
    for (const url of [
      `https://${POOL}/${link.slug}`,
      `https://${POOL}/${link.slug}/q`,
      `https://${POOL}/healthz`,
      `https://${POOL}/`,
      `${PUBLIC_URL}/l/${link.slug}`,
      `${PUBLIC_URL}/l/anything`,
    ])
      expect((await get(url)).status, url).toBe(404);
    expect(await clicks(link.id)).toEqual([]);
  });

  it('keeps recipient links private when their custom host cannot be classified', async () => {
    const token = randomBytes(16).toString('base64url');
    const slug = 'winter-news';
    const path = `/${slug}/${token}`;
    const host = 'cold.go.example.org';
    down = true;
    for (const setting of ['on', 'off']) {
      vi.stubEnv('OCMGR_LINKS', setting);
      const response = await get(`https://${host}${path}`, { accept: 'text/html' });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(token);
      const line = logs.at(-1);
      expect(line?.fields.path).toBe(`/${slug}/[token]`);
      expect(line?.fields).not.toHaveProperty('client_ip');
      for (const suffix of ['', '/q']) {
        await get(`https://${host}/${slug}${suffix}`);
        expect(logs.at(-1)?.fields).not.toHaveProperty('client_ip');
      }
    }
    const disabled = await get(`${PUBLIC_URL}/l${path}`);
    expect(disabled.status).toBe(404);
    expect(await disabled.text()).not.toContain(token);
  });

  it('redirects a random slug at once, appending the generated UTMs to the target’s own query', async () => {
    const link = await create({
      target_url: 'https://example.com/spring?ref=partner&utm_source=theirs',
      channel: 'newsletter',
      campaign: 'autumn',
      content: 'issue-12',
    });
    const res = await get(`https://${POOL}/${link.slug}`, {
      referer: 'https://news.example/p?q=x',
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('referrer-policy')).toBe('origin');
    const to = new URL(res.headers.get('location') ?? '');
    expect(`${to.origin}${to.pathname}`).toBe('https://example.com/spring');
    expect(Object.fromEntries(to.searchParams)).toEqual({
      ref: 'partner',
      // `append` keeps what the target already said.
      utm_source: 'theirs',
      utm_medium: 'newsletter',
      utm_campaign: 'autumn',
      utm_content: `issue-12.${link.slug}`,
    });
    const [click] = await clicks(link.id);
    expect(click).toMatchObject({
      via: 'link',
      uaClass: 'browser',
      recipientId: null,
      identityId: null,
      referrerHost: 'news.example',
      suspect: null,
    });
    // A daily-salted hash, never the address.
    expect(click?.visitorDayHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('serves instance-host links at /l/<slug>', async () => {
    const link = await create({
      target_url: 'https://example.com/instance',
      channel: 'slack',
      host: 'ocmgr.test',
    });
    expect(link.url).toBe(`${PUBLIC_URL}/l/${link.slug}`);
    const res = await get(link.url);
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location') ?? '').searchParams.get('utm_medium')).toBe('slack');
    expect(await clicks(link.id)).toHaveLength(1);
  });

  it('keeps the random slug redirecting after a custom slug becomes current', async () => {
    const link = await create({ target_url: 'https://example.com/berlin', channel: 'print' });
    const random = link.slug;
    await updateTrackedLink(t.db, ws, { id: link.id, slug: 'Berlin-Meetup' }, actor, runtime);
    const custom = await get(`https://${POOL}/berlin-meetup`);
    const old = await get(`https://${POOL}/${random}`);
    expect(custom.status).toBe(302);
    expect(old.status).toBe(302);
    // The UTMs carry the first slug for good, whichever slug was clicked.
    for (const res of [custom, old])
      expect(new URL(res.headers.get('location') ?? '').searchParams.get('utm_content')).toBe(
        random,
      );
    expect(await clicks(link.id)).toHaveLength(2);
  });

  it('records a QR scan with via = qr and the same destination', async () => {
    const link = await create({ target_url: 'https://example.com/poster', channel: 'print' });
    const scan = await get(`https://${POOL}/${link.slug}/q`);
    const plain = await get(`https://${POOL}/${link.slug}`);
    expect(scan.status).toBe(302);
    expect(scan.headers.get('location')).toBe(plain.headers.get('location'));
    expect((await clicks(link.id)).map((c) => c.via).sort()).toEqual(['link', 'qr']);
  });

  async function recipient(linkId: string): Promise<{ token: string; identityId: string }> {
    const token = randomBytes(16).toString('base64url');
    const identityId = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection);
      await tx.insert(schema.linkRecipients).values({
        linkId,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        identityId: identity.id,
        batchId: crypto.randomUUID(),
      });
      return identity.id;
    });
    return { token, identityId };
  }

  it('records a personal click through a recipient token and never passes the token on', async () => {
    const link = await create({ target_url: 'https://example.com/personal', channel: 'email' });
    const { token, identityId } = await recipient(link.id);
    const res = await get(`https://${POOL}/${link.slug}/${token}`, { 'accept-language': 'en' });
    expect(res.status).toBe(302);
    const location = res.headers.get('location') ?? '';
    expect(location).not.toContain(token);
    expect(location).not.toContain(identityId);
    const [click] = await clicks(link.id);
    expect(click?.recipientId).not.toBeNull();
    expect(click?.identityId).toBe(identityId);
    // The request log names neither the token nor the address.
    const line = [...logs]
      .reverse()
      .find(
        (entry) => entry.message === 'request' && String(entry.fields.path).includes(link.slug),
      );
    expect(line?.fields.path).toBe(`/${link.slug}/[token]`);
    expect(line?.fields).not.toHaveProperty('client_ip');
  });

  it('honours Sec-GPC: the token is not linked and no visitor hash is kept', async () => {
    const link = await create({
      target_url:
        'https://example.com/gpc?/topic/12/&oc_click=AbCdEfGhIjKlMnOp&keep=a%20b&%6Fc_click=old',
      channel: 'email',
      pass_click_token: true,
    });
    const { token } = await recipient(link.id);
    const res = await get(`https://${POOL}/${link.slug}/${token}`, { 'sec-gpc': '1' });
    expect(res.status).toBe(302);
    // No click token either: it would tie a later conversion back to this click.
    const target = new URL(res.headers.get('location') ?? '');
    expect(target.search).toMatch(/^\?\/topic\/12\/&keep=a%20b&/);
    expect(target.searchParams.has('oc_click')).toBe(false);
    const [click] = await clicks(link.id);
    expect(click).toMatchObject({ recipientId: null, identityId: null, visitorDayHash: null });
    // Without GPC the same link passes oc_click, and it is the recorded one.
    const plain = await get(`https://${POOL}/${link.slug}`);
    const destination = new URL(plain.headers.get('location') ?? '');
    expect(destination.search).toMatch(/^\?\/topic\/12\/&keep=a%20b&/);
    const passed = destination.searchParams.get('oc_click');
    expect(destination.searchParams.getAll('oc_click')).toEqual([passed]);
    expect(passed).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect((await clicks(link.id)).map((c) => c.clickToken)).toContain(passed);
  });

  it('records a Slack unfurl, or any HEAD, as a preview row and never as a click', async () => {
    const link = await create({
      target_url: 'https://example.com/unfurl?oc_click=AbCdEfGhIjKlMnOp',
      channel: 'slack',
      utm_policy: 'off',
      pass_click_token: true,
    });
    const preview = await get(`https://${POOL}/${link.slug}`, { 'user-agent': SLACK });
    expect(preview.status).toBe(302);
    expect(preview.headers.get('location')).toBe('https://example.com/unfurl');
    expect((await get(`https://${POOL}/${link.slug}`, {}, 'HEAD')).status).toBe(302);
    const rows = await clicks(link.id);
    expect(rows.map((row) => row.uaClass)).toEqual(['preview', 'preview']);
    expect(rows.every((row) => row.clickToken === null)).toBe(true);
    const view = await t.db.tenant(ws, (tx) => getTrackedLink(tx, { id: link.id }, runtime));
    expect(view.counts.clicks).toBe(0);
  });

  it('answers 410 for an archived link and a plain 404 for an unknown slug', async () => {
    const link = await create({ target_url: 'https://example.com/gone', channel: 'docs' });
    await archiveTrackedLink(t.db, ws, { id: link.id }, actor, runtime);
    const gone = await get(`https://${POOL}/${link.slug}`);
    expect(gone.status).toBe(410);
    expect(gone.headers.get('location')).toBeNull();
    const unknown = await get(`https://${POOL}/no-such-link`);
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).not.toMatch(/ocmgr/i);
    expect(await clicks(link.id)).toEqual([]);
  });

  it('serves nothing of the app on a link host', async () => {
    for (const path of ['/v1/members', '/openapi.json', '/auth/context', '/mcp/x', '/l/abcdefg'])
      expect((await get(`https://${POOL}${path}`)).status, path).toBe(404);
    const health = await get(`https://${POOL}/healthz`);
    expect(await health.json()).toEqual({
      status: 'ok',
      service: 'ocmgr-links',
      host: POOL,
      instance: linkHostFingerprint(PUBLIC_URL),
    });
    expect((await get(`https://${POOL}/`)).status).toBe(200);
    expect(await (await get(`https://${POOL}/robots.txt`)).text()).toContain('Disallow: /');
  });

  it('redirects the root of a pool host only when a root URL is configured', async () => {
    const plain = await get(`https://${POOL}/`);
    expect(plain.status).toBe(200);
    expect(plain.headers.get('location')).toBeNull();

    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.linkHosts).values({
        host: 'root.example.org',
        verificationToken: 'r',
        verifiedAt: new Date(),
      }),
    );
    vi.stubEnv('OCMGR_LINK_POOL_ROOT_URL', 'https://ocmgr.example/about');
    for (const method of ['GET', 'HEAD']) {
      const root = await get(`https://${POOL}/`, {}, method);
      expect(root.status, method).toBe(302);
      expect(root.headers.get('location'), method).toBe('https://ocmgr.example/about');
    }
    // A custom host is a workspace's own, so the operator's page is not its root.
    const custom = await get('https://root.example.org/');
    expect(custom.status).toBe(200);
    expect(custom.headers.get('location')).toBeNull();
    // Nothing but the root moves.
    expect((await get(`https://${POOL}/healthz`)).status).toBe(200);
    expect(await (await get(`https://${POOL}/robots.txt`)).text()).toContain('Disallow: /');
    expect((await get(`https://${POOL}/no-such-link`)).status).toBe(404);

    // A value that cannot be a redirect target keeps the plain page, and links stay on.
    vi.stubEnv('OCMGR_LINK_POOL_ROOT_URL', 'javascript:alert(1)');
    const refused = await get(`https://${POOL}/`);
    expect(refused.status).toBe(200);
    expect(refused.headers.get('location')).toBeNull();
    vi.stubEnv('OCMGR_LINK_POOL_ROOT_URL', 'not a url');
    expect((await get(`https://${POOL}/healthz`)).status).toBe(200);
    expect((await get(`https://${POOL}/`)).status).toBe(200);
  });

  it('resolves links on a verified custom host only', async () => {
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.linkHosts).values([
        { host: CUSTOM, verificationToken: 'v', verifiedAt: new Date() },
        { host: 'unverified.example.org', verificationToken: 'u' },
      ]),
    );
    const link = await create({
      target_url: 'https://example.com/custom',
      channel: 'partner',
      host: CUSTOM,
    });
    expect((await get(`https://${CUSTOM}/${link.slug}`)).status).toBe(302);
    expect((await get(`https://${CUSTOM}/v1/members`)).status).toBe(404);
    // A slug on a host that never passed verification does not resolve.
    await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.trackedLinks)
        .values({
          host: 'unverified.example.org',
          slug: 'phish',
          targetUrl: 'https://example.com/elsewhere',
          channel: 'other',
          source: 'x',
          utmSource: 'x',
          utmMedium: 'other',
          utmContent: 'phish',
          createdByType: 'user',
        })
        .returning({ id: schema.trackedLinks.id });
      await tx.insert(schema.linkSlugs).values({
        host: 'unverified.example.org',
        slug: 'phish',
        linkId: row?.id as string,
        kind: 'custom',
        createdByType: 'user',
      });
    });
    expect((await get('https://unverified.example.org/phish')).status).toBe(404);
  });

  it('still redirects a cached link with the database down, and counts the dropped click', async () => {
    const link = await create({ target_url: 'https://example.com/outage', channel: 'newsletter' });
    const cold = await create({ target_url: 'https://example.com/cold', channel: 'newsletter' });
    expect((await get(`https://${POOL}/${link.slug}`)).status).toBe(302);
    // Expire any earlier deep-health snapshot before each counter read. `get`
    // supplies a fresh client IP so the health rate limit cannot hide the result.
    const realNow = performance.now.bind(performance);
    let healthOffset = 0;
    const stats = async () => {
      healthOffset += DEEP_HEALTH_CACHE_MS + 1;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + healthOffset);
      try {
        const response = await get(`${PUBLIC_URL}/healthz?deep=1`);
        expect(response.status).toBe(200);
        const snapshot = (await response.json()) as {
          links: { clicksDropped: number; clicksRecorded: number };
        };
        expect(snapshot.links).toBeDefined();
        return snapshot.links;
      } finally {
        clock.mockRestore();
      }
    };
    const before = await stats();
    down = true;
    const res = await get(`https://${POOL}/${link.slug}`);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('https://example.com/outage');
    // A link never resolved before cannot be guessed at: try again later.
    const unknown = await get(`https://${POOL}/${cold.slug}`);
    expect(unknown.status).toBe(503);
    down = false;
    const after = await stats();
    expect(after.clicksDropped).toBe(before.clicksDropped + 1);
    expect(after.clicksRecorded).toBe(before.clicksRecorded);
    expect(await clicks(link.id)).toHaveLength(1);
  });

  it('marks personal clicks that look like a scanner as suspect, and still redirects them', async () => {
    const link = await create({ target_url: 'https://example.com/scan', channel: 'newsletter' });
    const tokens = await Promise.all([1, 2, 3, 4].map(() => recipient(link.id)));
    // One browser opening four members' tokens within a minute.
    const ip = nextIp();
    for (const { token } of tokens) {
      const res = await get(`https://${POOL}/${link.slug}/${token}`, {
        'x-forwarded-for': ip,
        'accept-language': 'en',
      });
      expect(res.status).toBe(302);
    }
    expect((await clicks(link.id)).map((c) => c.suspect)).toEqual([
      null,
      null,
      null,
      'many_recipients',
    ]);
    // A server-shaped browser with no Accept-Language, seconds after its batch's first click.
    const other = await create({ target_url: 'https://example.com/scan2', channel: 'newsletter' });
    const { token } = await recipient(other.id);
    await get(`https://${POOL}/${other.slug}/${token}`, {
      'user-agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    });
    expect((await clicks(other.id)).map((c) => c.suspect)).toEqual(['scanner_burst']);
    const view = await t.db.tenant(ws, (tx) => getTrackedLink(tx, { id: link.id }, runtime));
    expect(view.counts.clicks).toBe(3);
  });

  it('refuses a stream of unknown slugs from one client with 429', async () => {
    const ip = nextIp();
    const statuses: number[] = [];
    // Thirty a minute, refilling continuously: a slow machine may earn one or
    // two back while the loop runs, so ask forty times.
    for (let i = 0; i < 40; i += 1)
      statuses.push((await get(`https://${POOL}/nothing-${i}`, { 'x-forwarded-for': ip })).status);
    expect(statuses.slice(0, 30).every((status) => status === 404)).toBe(true);
    expect(statuses.slice(30)).toContain(429);
    // Somebody else is untouched.
    expect((await get(`https://${POOL}/nothing-else`)).status).toBe(404);
  });

  it('answers a hostile User-Agent quickly, as an unknown class', async () => {
    const link = await create({ target_url: 'https://example.com/ua', channel: 'docs' });
    const started = performance.now();
    const res = await get(`https://${POOL}/${link.slug}`, {
      'user-agent': `Mozilla/5.0 (${')'.repeat(16_000)}`,
    });
    expect(res.status).toBe(302);
    expect(performance.now() - started).toBeLessThan(150);
    expect((await clicks(link.id)).map((c) => c.uaClass)).toEqual(['unknown']);
  });

  it('records a speculative prefetch as a preview, never a click', async () => {
    const link = await create({ target_url: 'https://example.com/prefetch', channel: 'docs' });
    const res = await get(`https://${POOL}/${link.slug}`, { 'sec-purpose': 'prefetch;prerender' });
    expect(res.status).toBe(302);
    expect((await clicks(link.id)).map((c) => c.uaClass)).toEqual(['preview']);
    const view = await t.db.tenant(ws, (tx) => getTrackedLink(tx, { id: link.id }, runtime));
    expect(view.counts.clicks).toBe(0);
  });

  it('keeps a recipient token out of the log when the path ends in a slash', () => {
    const token = randomBytes(16).toString('base64url');
    expect(linkLogPath(`/abcdefg/${token}`)).toBe('/abcdefg/[token]');
    expect(linkLogPath(`/abcdefg/${token}/`)).toBe('/abcdefg/[token]/');
    expect(linkLogPath(`/abcdefg/${token}//`)).toBe('/abcdefg/[token]//');
    expect(linkLogPath(`/l/abcdefg/${token}/`)).toBe('/l/abcdefg/[token]/');
    expect(linkLogPath(`/abcdefg/${token}/more/`)).toBe('/abcdefg/[token]/[token]/');
    expect(linkLogPath(`/l/abcdefg/q`)).toBe('/l/abcdefg/q');
    expect(linkLogPath('/abcdefg/q/')).toBe('/abcdefg/q/');
    expect(linkLogPath('/abcdefg/')).toBe('/abcdefg/');
  });

  it('masks a token under /l/ even where no route matches, through the real logger', async () => {
    const link = await create({
      target_url: 'https://example.com/logged',
      channel: 'docs',
      host: 'ocmgr.test',
    });
    const token = randomBytes(16).toString('base64url');
    for (const path of [
      `/l/${link.slug}/${token}/`,
      `/l/${link.slug}/${token}/more`,
      `/l/${link.slug}/${token}`,
    ]) {
      logs.length = 0;
      await get(`${PUBLIC_URL}${path}`);
      const line = logs.find((entry) => entry.message === 'request');
      expect(line?.fields.path, path).toContain('[token]');
      expect(JSON.stringify(line)).not.toContain(token);
      expect(line?.fields).not.toHaveProperty('client_ip');
    }
    logs.length = 0;
    await get(`https://${POOL}/${link.slug}/${token}/extra/`);
    expect(JSON.stringify(logs)).not.toContain(token);
  });

  it('caps how long a stale entry stands in for the database', async () => {
    // Its own app: moving the clock back afterwards would confuse a shared limiter.
    const staling = createApp({
      db: downable,
      publicUrl: PUBLIC_URL,
      trustProxy: parseTrustProxy('1'),
    });
    const link = await create({ target_url: 'https://example.com/stale', channel: 'docs' });
    const open = async () =>
      (
        await staling.request(`https://${POOL}/${link.slug}`, {
          headers: { 'user-agent': CHROME, 'x-forwarded-for': nextIp() },
        })
      ).status;
    expect(await open()).toBe(302);
    const started = Date.now();
    const clock = vi.spyOn(Date, 'now');
    try {
      down = true;
      clock.mockReturnValue(started + LINK_CACHE_TTL_MS + LINK_STALE_MAX_MS - 1_000);
      expect(await open()).toBe(302);
      clock.mockReturnValue(started + LINK_CACHE_TTL_MS + LINK_STALE_MAX_MS + 5_000);
      expect(await open()).toBe(503);
    } finally {
      clock.mockRestore();
      down = false;
    }
  });

  describe('a forwarded recipient token, through real requests', () => {
    const browser = (ua = CHROME) => ({ 'user-agent': ua, 'accept-language': 'en' });
    const marked = async (linkId: string) => (await clicks(linkId)).map((click) => click.suspect);

    it('takes one address rotating user agents, and a restart, as one network', async () => {
      const link = await create({ target_url: 'https://example.com/fw1', channel: 'email' });
      const { token } = await recipient(link.id);
      const ip = nextIp();
      const url = `https://${POOL}/${link.slug}/${token}`;
      for (const version of ['130', '131', '132', '133'])
        await get(url, { ...browser(CHROME.replace('130', version)), 'x-forwarded-for': ip });
      // Two deploys later, in processes that have never seen this token.
      for (let restart = 0; restart < 2; restart += 1) {
        const fresh = createApp({
          db: t.db,
          publicUrl: PUBLIC_URL,
          trustProxy: parseTrustProxy('1'),
        });
        await fresh.request(url, { headers: { ...browser(), 'x-forwarded-for': ip } });
      }
      expect(await marked(link.id)).toEqual([null, null, null, null, null, null]);
      const rows = await clicks(link.id);
      expect(new Set(rows.map((row) => row.networkDayHash)).size).toBe(1);
      expect(rows[0]?.networkDayHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('takes an IPv6 /64 as one network', async () => {
      const link = await create({ target_url: 'https://example.com/fw2', channel: 'email' });
      const { token } = await recipient(link.id);
      for (const suffix of ['1', '2', '3', '4'])
        await get(`https://${POOL}/${link.slug}/${token}`, {
          ...browser(),
          'x-forwarded-for': `2001:db8:9:9::${suffix}`,
        });
      expect(await marked(link.id)).toEqual([null, null, null, null]);
    });

    it('leaves a token alone for unknown agents from many addresses', async () => {
      const link = await create({ target_url: 'https://example.com/fw3', channel: 'email' });
      const { token } = await recipient(link.id);
      for (let i = 0; i < 4; i += 1)
        await get(`https://${POOL}/${link.slug}/${token}`, {
          'user-agent': 'something odd',
          'accept-language': 'en',
          'x-forwarded-for': nextIp(),
        });
      expect(await marked(link.id)).toEqual([null, null, null, null]);
    });

    it('marks the day’s clicks at the third network, and only that day’s', async () => {
      const link = await create({ target_url: 'https://example.com/fw4', channel: 'email' });
      const { token, identityId } = await recipient(link.id);
      const url = `https://${POOL}/${link.slug}/${token}`;
      const earlier = await t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .select()
          .from(schema.linkRecipients)
          .where(eq(schema.linkRecipients.identityId, identityId));
        const [click] = await tx
          .insert(schema.linkClicks)
          .values({
            linkId: link.id,
            via: 'link',
            recipientId: row?.id as string,
            identityId,
            uaClass: 'browser',
            clickedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
          })
          .returning({ id: schema.linkClicks.id });
        return click?.id as string;
      });
      for (let i = 0; i < 2; i += 1) await get(url, { ...browser(), 'x-forwarded-for': nextIp() });
      expect((await marked(link.id)).filter((mark) => mark !== null)).toEqual([]);
      await get(url, { ...browser(), 'x-forwarded-for': nextIp() });
      const rows = await clicks(link.id);
      expect(rows.find((row) => row.id === earlier)?.suspect).toBeNull();
      expect(rows.filter((row) => row.id !== earlier).map((row) => row.suspect)).toEqual([
        'shared_token',
        'shared_token',
        'shared_token',
      ]);
      // Still redirects: the mark is about evidence, never the link.
      expect((await get(url, browser())).status).toBe(302);
    });
  });

  it('stops redirecting a taken-down link, without naming its target or recording anything', async () => {
    const link = await create({ target_url: 'https://evil.example/login', channel: 'docs' });
    const neighbour = await create({ target_url: 'https://example.com/fine', channel: 'docs' });
    expect((await get(`https://${POOL}/${link.slug}`)).status).toBe(302);
    await takedownTrackedLink(t.db, ws, { id: link.id, reason: 'phishing report' }, actor, runtime);
    // A redirect in another process, past the minute of cache.
    const fresh = createApp({ db: t.db, publicUrl: PUBLIC_URL, trustProxy: parseTrustProxy('1') });
    const res = await fresh.request(`https://${POOL}/${link.slug}`, {
      headers: { 'user-agent': CHROME, 'x-forwarded-for': nextIp() },
    });
    expect(res.status).toBe(410);
    expect(res.headers.get('location')).toBeNull();
    expect(await res.text()).not.toContain('evil.example');
    expect(await clicks(link.id)).toHaveLength(1);
    const other = await fresh.request(`https://${POOL}/${neighbour.slug}`, {
      headers: { 'user-agent': CHROME, 'x-forwarded-for': nextIp() },
    });
    expect(other.status).toBe(302);
  });

  describe('what an unknown address may cost the database', () => {
    /** A fresh app whose database counts, and can hold, its pre-tenant lookups. */
    function counted(slots = 2) {
      const seen = { lookups: 0, running: 0, peak: 0, tenants: 0 };
      let gate: Promise<void> | null = null;
      const db: TenantDb = {
        ...t.db,
        sidePathSlots: () => slots,
        sweeper: async (fn) => {
          seen.lookups += 1;
          seen.running += 1;
          seen.peak = Math.max(seen.peak, seen.running);
          try {
            if (gate) await gate;
            return await t.db.sweeper(fn);
          } finally {
            seen.running -= 1;
          }
        },
        tenant: async (workspaceId, fn) => {
          seen.tenants += 1;
          seen.running += 1;
          seen.peak = Math.max(seen.peak, seen.running);
          try {
            return await t.db.tenant(workspaceId, fn);
          } finally {
            seen.running -= 1;
          }
        },
      };
      return {
        seen,
        hold: (until: Promise<void>) => {
          gate = until;
        },
        app: createApp({ db, publicUrl: PUBLIC_URL, trustProxy: parseTrustProxy('1') }),
      };
    }
    const hit = (
      a: Hono<ApiEnv>,
      url: string,
      ip: string,
      headers: Record<string, string> = {},
    ): Promise<Response> =>
      Promise.resolve(
        a.request(url, {
          headers: { 'user-agent': CHROME, 'x-forwarded-for': ip, ...headers },
        }),
      );

    // A client's own 30 a minute, then the instance's overflow of 60; a slow machine
    // may earn a few back while a loop runs.
    const BUDGET = LINK_LIMITS.missesPerClient.limit + LINK_LIMITS.overflow.limit;

    it('stops looking up past the client’s limit and the overflow, for a slug or a Host', async () => {
      const { app: limited, seen } = counted();
      const ip = nextIp();
      for (let i = 0; i < 30; i += 1)
        expect((await hit(limited, `https://${POOL}/nothing-${i}`, ip)).status).toBe(404);
      expect(seen.lookups).toBe(30);
      for (let i = 0; i < BUDGET + 40; i += 1)
        expect((await hit(limited, `https://${POOL}/flood-${i}`, ip)).status).toBe(429);
      expect(seen.lookups).toBeLessThanOrEqual(BUDGET + 5);
      const settled = seen.lookups;
      expect((await hit(limited, `https://${POOL}/nothing-more`, ip)).status).toBe(429);
      expect(seen.lookups).toBeLessThanOrEqual(settled + 1);

      const hosts = counted();
      const other = nextIp();
      for (let i = 0; i < BUDGET + 40; i += 1)
        await hit(hosts.app, `https://random-${i}.example/healthz`, other);
      expect(hosts.seen.lookups).toBeLessThanOrEqual(BUDGET + 5);
      // Past the limit the app still answers for an address it does not recognise.
      expect((await hit(hosts.app, 'https://one-more.example/healthz', other)).status).toBe(200);
    });

    it('lets a real link resolve behind a shared address, after misses and with no address', async () => {
      const { app: nat, seen } = counted();
      const ip = nextIp();
      // Thirty people behind one NAT hitting one mistyped slug cost the database once.
      for (let i = 0; i < 40; i += 1)
        expect((await hit(nat, `https://${POOL}/mistyped-slug`, ip)).status).toBe(404);
      expect(seen.lookups).toBe(1);
      const cold = await create({ target_url: 'https://example.com/nat', channel: 'docs' });
      expect((await hit(nat, `https://${POOL}/${cold.slug}`, ip)).status).toBe(302);

      // Past its own budget a client still reaches a real link, through the overflow.
      for (let i = 0; i < 30; i += 1) await hit(nat, `https://${POOL}/typo-${i}`, ip);
      const another = await create({ target_url: 'https://example.com/nat2', channel: 'docs' });
      expect((await hit(nat, `https://${POOL}/${another.slug}`, ip)).status).toBe(302);

      // With no trusted proxy every client is one bucket, and the same holds.
      const bare = createApp({ db: t.db, publicUrl: PUBLIC_URL });
      const get = (slug: string) =>
        Promise.resolve(
          bare.request(`https://${POOL}/${slug}`, { headers: { 'user-agent': CHROME } }),
        );
      for (let i = 0; i < 30; i += 1) await get(`nobody-${i}`);
      const third = await create({ target_url: 'https://example.com/nat3', channel: 'docs' });
      expect((await get(third.slug)).status).toBe(302);
    });

    it('does not charge a real link against the limit', async () => {
      const { app: limited } = counted();
      const ip = nextIp();
      const links = await Promise.all(
        Array.from({ length: 35 }, (_, i) =>
          create({ target_url: `https://example.com/real-${i}`, channel: 'docs' }),
        ),
      );
      for (const link of links)
        expect((await hit(limited, `https://${POOL}/${link.slug}`, ip)).status).toBe(302);
    });

    it('asks once for a burst on one cold slug and holds at most its slots', async () => {
      const { app: burst, seen, hold } = counted(2);
      let open = () => {};
      hold(
        new Promise<void>((resolve) => {
          open = resolve;
        }),
      );
      const same = Array.from({ length: 20 }, () =>
        hit(burst, `https://${POOL}/nothing-burst`, nextIp()),
      );
      const distinct = Array.from({ length: 20 }, (_, i) =>
        hit(burst, `https://${POOL}/nothing-${i}-apart`, nextIp()),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(seen.running).toBe(2);
      open();
      for (const res of await Promise.all([...same, ...distinct])) expect(res.status).toBe(404);
      expect(seen.peak).toBe(2);
      // The burst on one slug was one lookup; each distinct slug was one.
      expect(seen.lookups).toBe(21);
    });

    it('keeps clicks to the same slots, dropping past its bounded queue', async () => {
      const { app: busy, seen } = counted(1);
      const link = await create({ target_url: 'https://example.com/busy', channel: 'docs' });
      await Promise.all(
        Array.from({ length: 30 }, () => hit(busy, `https://${POOL}/${link.slug}`, nextIp())),
      );
      expect(seen.peak).toBe(1);
    });

    it('limits an IPv6 client by its /64, however it rotates within it', async () => {
      const { app: limited, seen } = counted();
      const statuses: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        const res = await hit(
          limited,
          `https://${POOL}/nothing-six-${i}`,
          `2001:db8:1:2::${(i + 1).toString(16)}`,
        );
        statuses.push(res.status);
      }
      expect(statuses.slice(30)).toContain(429);
      expect(seen.lookups).toBeLessThanOrEqual(40);
      // The next /64 is somebody else.
      expect((await hit(limited, `https://${POOL}/nothing-six`, '2001:db8:1:3::1')).status).toBe(
        404,
      );
    });
  });

  it('keeps every address the app’s own when Host is the instance', async () => {
    const health = await get(`${PUBLIC_URL}/healthz`);
    expect(((await health.json()) as { database: string }).database).toBe('ok');
    // A JSON 404 from the app, not the link host's plain page.
    const missing = await get(`${PUBLIC_URL}/no-such-route`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('application/json');
  });
});
