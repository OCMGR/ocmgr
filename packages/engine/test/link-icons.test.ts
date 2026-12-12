/**
 * Tracked-link favicons (ADR 0046): the target host's own icon, fetched
 * server-side once per host per workspace, stored privately and refreshed on
 * the logo sweep's thirty-day cadence. Fetches here go to a stub; the egress
 * rules themselves are the logo discovery's and are tested beside it.
 */
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  linkHostSql,
  linkIconHost,
  linkIconJob,
  refreshLinkIcons,
  trackedLinkIcon,
} from '../src/link-icons.js';
import {
  createTrackedLink,
  getTrackedLink,
  type LinkRuntime,
  linkRuntime,
  listTrackedLinks,
} from '../src/links.js';
import { fetchSiteIcon } from '../src/organisation-images.js';
import { photoPng, publicLookup } from './avatar-fixtures.js';

const user = { type: 'user', id: 'u1' } as const;
const ON = {
  OCMGR_LINKS: 'on',
  OCMGR_LINK_POOL_HOSTS: 'goto.community',
  OCMGR_PUBLIC_URL: 'https://ocmgr.example',
};
const SAMPLE_TARGETS = [
  'https://Example.COM/a',
  'http://www.example.com:8080/x?y=1#z',
  'https://docs.example.com?q',
  'https://example.com#frag',
  'https://xn--bcher-kva.example/',
  'http://[::1]/',
  'https://93.184.216.34/',
];

describe('link icon hosts', () => {
  it('is the URL hostname, without port, and nothing for an IPv6 literal', () => {
    expect(linkIconHost('https://Example.COM:8443/a?b#c')).toBe('example.com');
    expect(linkIconHost('https://bücher.example/')).toBe('xn--bcher-kva.example');
    expect(linkIconHost('http://[::1]/')).toBeNull();
    expect(linkIconHost('not a url')).toBeNull();
  });

  it('fetches the bare host’s own icons and never a favicon service', async () => {
    const calls: string[] = [];
    const png = await photoPng();
    const icon = await fetchSiteIcon('docs.example.com', {
      lookup: publicLookup,
      beforeFetch: async () => {},
      fetch: async (url) => {
        calls.push(url);
        if (url.endsWith('/'))
          return new Response(
            '<link rel="icon" href="https://www.google.com/s2/favicons?domain=docs.example.com"><link rel="icon" href="/icon.png">',
          );
        return new Response(new Uint8Array(png));
      },
    });
    expect(icon?.url).toBe('https://docs.example.com/icon.png');
    expect(calls).toEqual(['https://docs.example.com/', 'https://docs.example.com/icon.png']);
  });

  it('refuses a target that resolves to a private address before any request', async () => {
    const fetch = vi.fn();
    expect(
      await fetchSiteIcon('intranet.example', { lookup: async () => ['10.0.0.5'], fetch }),
    ).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('images.link_icons', () => {
  const ctx = (enqueue = vi.fn()) =>
    ({
      enqueue,
      log: () => {},
      now: () => new Date(),
      db: {} as JobContext['db'],
      jobId: 'j',
      jobName: 'images.link_icons',
    }) as unknown as JobContext & { enqueue: typeof enqueue };

  it('does nothing while OCMGR_LINKS is off', async () => {
    const workspacesWithLinks = vi.fn(async () => ['00000000-0000-4000-8000-000000000001']);
    const job = linkIconJob({ env: {}, workspacesWithLinks });
    const c = ctx();
    await job.run({}, c);
    expect(workspacesWithLinks).not.toHaveBeenCalled();
    expect(c.enqueue).not.toHaveBeenCalled();
  });

  it('sends one job per workspace holding a link, coalesced per workspace', async () => {
    const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    const job = linkIconJob({ env: ON, workspacesWithLinks: async () => ids });
    const c = ctx();
    await job.run({}, c);
    expect(c.enqueue.mock.calls.map((call) => call[1])).toEqual(
      ids.map((workspaceId) => ({ workspaceId })),
    );
    expect(job.sendOptions?.({ workspaceId: ids[0] })).toEqual({ singletonKey: ids[0] });
    expect(job.queue?.policy).toBe('stately');
  });
});

describe.skipIf(databaseUrl() === null)('stored link icons', () => {
  let t: TestDatabase;
  let on: LinkRuntime;
  beforeAll(async () => {
    t = await freshDatabase();
    on = linkRuntime(t.db, ON);
  });
  afterAll(async () => t?.close());

  const link = (ws: string, target: string) =>
    createTrackedLink(t.db, ws, { target_url: target, channel: 'email' }, user, on);

  it('extracts the same host in SQL as in TypeScript', async () => {
    const ws = await seedWorkspace(t.system);
    for (const target of SAMPLE_TARGETS) {
      const href = new URL(target).href;
      const rows = await t.db.tenant(ws, (tx) =>
        tx.execute<{ host: string | null }>(
          sql`select ${linkHostSql(sql`l`)} as host from (select ${href}::text as target_url) l`,
        ),
      );
      expect(rows.rows[0]?.host ?? null, href).toBe(linkIconHost(href));
    }
  });

  it('fetches once per host, serves it only to its workspace, and marks the links', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const first = await link(ws, 'https://lattice.dev/newsletter');
    const second = await link(ws, 'https://lattice.dev/docs');
    const third = await link(ws, 'https://blog.example/post');
    const ipv6 = await link(ws, 'http://[::1]/');
    expect(first.hasIcon).toBe(false);
    const png = await photoPng();
    const homes: string[] = [];
    const result = await refreshLinkIcons(t.db, ws, {
      lookup: publicLookup,
      beforeFetch: async () => {},
      fetch: async (url) => {
        if (new URL(url).pathname === '/') {
          homes.push(url);
          return new Response('<head></head>');
        }
        return new Response(new Uint8Array(png));
      },
    });
    expect(result).toMatchObject({ due: 2, fetched: 2, stored: 2 });
    expect(homes.sort()).toEqual(['https://blog.example/', 'https://lattice.dev/']);
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.entityImages));
    expect(rows.map((row) => [row.linkHost, row.kind]).sort()).toEqual([
      ['blog.example', 'favicon'],
      ['lattice.dev', 'favicon'],
    ]);
    const icon = await t.db.tenant(ws, (tx) => trackedLinkIcon(tx, second.id));
    expect(icon?.image.subarray(0, 4).toString('latin1')).toBe('RIFF');
    expect(await t.db.tenant(ws, (tx) => trackedLinkIcon(tx, ipv6.id))).toBeNull();
    expect(await t.db.tenant(other, (tx) => trackedLinkIcon(tx, second.id))).toBeNull();
    const listed = await t.db.tenant(ws, (tx) => listTrackedLinks(tx, {}, on));
    const flags = Object.fromEntries(listed.links.map((l) => [l.id, l.hasIcon]));
    expect(flags).toEqual({
      [first.id]: true,
      [second.id]: true,
      [third.id]: true,
      [ipv6.id]: false,
    });
    expect((await t.db.tenant(ws, (tx) => getTrackedLink(tx, { id: third.id }, on))).hasIcon).toBe(
      true,
    );
  });

  it('negative-caches a failure for thirty days and keeps an icon a later refresh cannot fetch', async () => {
    const ws = await seedWorkspace(t.system);
    const target = await link(ws, 'https://flaky.example/');
    const now = new Date('2026-10-01T00:00:00Z');
    let calls = 0;
    let serve = false;
    const png = await photoPng();
    const options = (at: Date) => ({
      now: () => at,
      lookup: publicLookup,
      beforeFetch: async () => {},
      fetch: async (url: string) => {
        calls++;
        if (serve && url.endsWith('favicon.ico')) return new Response(new Uint8Array(png));
        return new Response(null, { status: 404 });
      },
    });
    expect(await refreshLinkIcons(t.db, ws, options(now))).toMatchObject({ fetched: 1, stored: 0 });
    const attempted = calls;
    expect(await refreshLinkIcons(t.db, ws, options(now))).toMatchObject({ due: 0, fetched: 0 });
    expect(calls).toBe(attempted);
    expect(await t.db.tenant(ws, (tx) => trackedLinkIcon(tx, target.id))).toBeNull();

    serve = true;
    const later = new Date(now.getTime() + 31 * 86_400_000);
    expect(await refreshLinkIcons(t.db, ws, { ...options(later), dryRun: true })).toMatchObject({
      due: 1,
      dryRun: true,
    });
    expect(await refreshLinkIcons(t.db, ws, options(later))).toMatchObject({ stored: 1 });
    const stored = await t.db.tenant(ws, (tx) => trackedLinkIcon(tx, target.id));
    expect(stored).not.toBeNull();

    serve = false;
    const muchLater = new Date(later.getTime() + 31 * 86_400_000);
    expect(await refreshLinkIcons(t.db, ws, options(muchLater))).toMatchObject({
      fetched: 1,
      stored: 0,
    });
    expect((await t.db.tenant(ws, (tx) => trackedLinkIcon(tx, target.id)))?.digest).toBe(
      stored?.digest,
    );
  });

  it('does not fetch for archived-only hosts, and keeps their icon', async () => {
    const ws = await seedWorkspace(t.system);
    const target = await link(ws, 'https://archived.example/');
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update tracked_links set archived_at = now() where id = ${target.id}::uuid`),
    );
    const fetch = vi.fn();
    expect(
      await refreshLinkIcons(t.db, ws, {
        lookup: publicLookup,
        beforeFetch: async () => {},
        fetch,
      }),
    ).toMatchObject({ due: 0, fetched: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
