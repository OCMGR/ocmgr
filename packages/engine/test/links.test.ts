import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  contrastAgainstWhite,
  customSlugProblem,
  isRandomSlugShape,
  linkSettingsFrom,
  normaliseSlug,
  RANDOM_SLUG_ALPHABET,
} from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { PartialRecipientMintError, RequestRefusedError } from '../src/errors.js';
import { ingest } from '../src/ingest.js';
import { renderQr } from '../src/link-qr.js';
import { resolveTrackedLink } from '../src/link-redirect.js';
import {
  archiveTrackedLink,
  checkLinkSlug,
  createTrackedLink,
  getTrackedLink,
  getTrackedLinkQr,
  type LinkRuntime,
  linkHostChoices,
  linkRuntime,
  listLinkClicks,
  listTrackedLinks,
  mintLinkRecipients,
  poolHostBar,
  randomSlug,
  sweeperSlugHolders,
  takedownTrackedLink,
  trackedLinkByAddress,
  updateTrackedLink,
} from '../src/links.js';
import { redactMember } from '../src/redact.js';
import { addToSegment, createSegment } from '../src/segments.js';
import { listAudit } from '../src/unmerge.js';

const user = { type: 'user', id: 'u1' } as const;
const ON = {
  OCMGR_LINKS: 'on',
  OCMGR_LINK_POOL_HOSTS: 'goto.community,mtup.to',
  OCMGR_PUBLIC_URL: 'https://ocmgr.example',
};

async function refusal(promise: Promise<unknown>): Promise<RequestRefusedError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RequestRefusedError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('slug rules', () => {
  it('draws random slugs of seven characters with no lookalikes', () => {
    for (const lookalike of ['0', 'o', '1', 'l', 'i'])
      expect(RANDOM_SLUG_ALPHABET).not.toContain(lookalike);
    for (let i = 0; i < 500; i++) {
      const slug = randomSlug();
      expect(slug).toHaveLength(7);
      expect(isRandomSlugShape(slug)).toBe(true);
    }
  });

  it('accepts a plain custom slug and refuses bad shapes and reserved words', () => {
    expect(customSlugProblem('spring-meetup')).toBeNull();
    expect(normaliseSlug('  Spring-Meetup ')).toBe('spring-meetup');
    for (const bad of ['abc', 'has space', 'double--hyphen', '-lead', 'trail-', 'x'.repeat(49)])
      expect(customSlugProblem(bad), bad).toBe('invalid');
    for (const reserved of ['admin', 'login', 'billing', 'paypal-refund', 'verify-account'])
      expect(customSlugProblem(reserved), reserved).toBe('reserved');
  });

  it('reads the switch as off unless it is on', () => {
    expect(linkSettingsFrom({}).enabled).toBe(false);
    expect(linkSettingsFrom({ OCMGR_LINKS: 'maybe' }).enabled).toBe(false);
    const on = linkSettingsFrom(ON);
    expect(on.enabled).toBe(true);
    expect(on.poolHosts).toEqual(['goto.community', 'mtup.to']);
    expect(on.instanceHost).toBe('ocmgr.example');
  });

  it('reads a pool root URL apart from the switch, so a bad one leaves links on', () => {
    const root = (value?: string) => linkSettingsFrom({ ...ON, OCMGR_LINK_POOL_ROOT_URL: value });
    expect(root().poolRootUrl).toBeNull();
    expect(root('').poolRootUrl).toBeNull();
    expect(root('https://ocmgr.com').poolRootUrl).toBe('https://ocmgr.com/');
    for (const bad of ['ocmgr.com', 'javascript:alert(1)', 'https://u:p@ocmgr.com/']) {
      expect(root(bad).poolRootUrl, bad).toBeNull();
      expect(root(bad).enabled, bad).toBe(true);
    }
  });
});

describe('QR rendering', () => {
  it('refuses a foreground below 4.5:1 against white', async () => {
    expect(contrastAgainstWhite('#000000')).toBeCloseTo(21, 0);
    expect(contrastAgainstWhite('#ffff00')).toBeLessThan(4.5);
    const error = await refusal(renderQr('https://goto.community/abcdefg/q', { color: '#ffff00' }));
    expect(error.code).toBe('USAGE');
  });

  it('renders SVG by default and PNG at the size asked for', async () => {
    const svg = await renderQr('https://goto.community/abcdefg/q', {});
    expect(svg.format).toBe('svg');
    expect(svg.data).toContain('<svg');
    const png = await renderQr('https://goto.community/abcdefg/q', { format: 'png', size: 256 });
    expect(png.mime_type).toBe('image/png');
    const bytes = Buffer.from(png.data ?? '', 'base64');
    expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG');
    expect(bytes.readUInt32BE(16)).toBe(256);
  });
});

describe.skipIf(databaseUrl() === null)('tracked links', () => {
  let t: TestDatabase;
  let a: string;
  let b: string;
  let on: LinkRuntime;
  let off: LinkRuntime;

  beforeAll(async () => {
    t = await freshDatabase();
    a = await seedWorkspace(t.system);
    b = await seedWorkspace(t.system);
    on = linkRuntime(t.db, ON);
    off = linkRuntime(t.db, { OCMGR_PUBLIC_URL: 'https://ocmgr.example' });
  });
  afterAll(async () => t?.close());

  it('refuses invalid cursor dates and IDs before casting them in PostgreSQL', async () => {
    for (const pair of [
      ['2026-02-30T00:00:00.000000Z', randomUUID()],
      ['0000-01-01T00:00:00.000000Z', randomUUID()],
      ['2026-02-28T00:00:00.000000Z', '-'.repeat(36)],
    ]) {
      const cursor = Buffer.from(JSON.stringify(pair)).toString('base64url');
      const error = await refusal(t.db.tenant(a, (tx) => listTrackedLinks(tx, { cursor }, on)));
      expect(error.code).toBe('USAGE');
    }
  });

  it('refuses every link call with CONFIG while the switch is off', async () => {
    const calls: Promise<unknown>[] = [
      createTrackedLink(
        t.db,
        a,
        { target_url: 'https://example.com', channel: 'email' },
        user,
        off,
      ),
      checkLinkSlug(t.db, a, { host: 'goto.community', slug: 'spring' }, off),
      t.db.tenant(a, (tx) => listTrackedLinks(tx, {}, off)),
    ];
    for (const call of calls) {
      const error = await refusal(call);
      expect(error.code).toBe('CONFIG');
      expect(error.hint).toContain('OCMGR_LINKS');
    }
  });

  it('matches imported URLs using the same serialization as the target, newest match first', async () => {
    const ws = await seedWorkspace(t.system);
    const events = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'luma');
      return tx
        .insert(schema.communityEvents)
        .values(
          [
            'https://events.test/Meet-Caf%C3%A9',
            'https://EVENTS.test:443/Meet-Café/?from=home#agenda',
            'https://events.test/meet-Caf%C3%A9',
            'not a URL',
            // Make the newest matching event fall beyond the first cursor batch.
            ...Array.from({ length: 256 }, (_, n) => `https://EVENTS.test/unrelated-${n}`),
          ].map((url, i) => ({
            connectionId,
            externalId: String(i),
            threadRef: `luma:event:${i}`,
            title: 'Meet',
            venue: 'online' as const,
            status: 'scheduled' as const,
            startsAt: new Date(Date.UTC(2026, 0, i + 1)),
            url,
          })),
        )
        .returning({ id: schema.communityEvents.id });
    });
    const link = await createTrackedLink(
      t.db,
      ws,
      { channel: 'email', target_url: 'https://events.test/Meet-Caf%C3%A9?ref=mail' },
      user,
      on,
    );
    expect(link.communityEventId).toBe(events[1]?.id);
    const updated = await updateTrackedLink(t.db, ws, { id: link.id, event_id: null }, user, on);
    expect(updated.communityEventId).toBe(events[1]?.id);
  });

  it.each(['append', 'override', 'off'] as const)(
    'clears a campaign under %s without changing unrelated query fields',
    async (utm_policy) => {
      const ws = await seedWorkspace(t.system);
      const link = await createTrackedLink(
        t.db,
        ws,
        {
          channel: 'email',
          target_url:
            'https://events.test/t?ref=x%20y&utm_term=stage&utm_campaign=old&utm_campaign=older#agenda',
          utm_policy,
          campaign: 'spring',
        },
        user,
        on,
      );
      const updated = await updateTrackedLink(t.db, ws, { id: link.id, campaign: null }, user, on);
      expect(updated.utm.campaign).toBeNull();
      expect(new URL(updated.finalUrl).searchParams.getAll('utm_campaign')).toEqual(
        utm_policy === 'override' ? [] : ['old', 'older'],
      );
      expect(updated.finalUrl).toContain('ref=x%20y&utm_term=stage');
      expect(updated.finalUrl).toMatch(/#agenda$/);
    },
  );

  it('creates a link with a random slug on the first pool host and UTMs naming it', async () => {
    const link = await createTrackedLink(
      t.db,
      a,
      { target_url: 'https://example.com/spring?ref=x', channel: 'email', campaign: 'spring' },
      user,
      on,
    );
    expect(link.updatedAt).toBe(link.createdAt);
    const stamps = await t.db.tenant(a, (tx) =>
      tx.execute(
        sql`select updated_at = created_at as same from tracked_links where id=${link.id}::uuid`,
      ),
    );
    expect(stamps.rows[0]?.same).toBe(true);
    expect(link.host).toBe('goto.community');
    expect(isRandomSlugShape(link.slug)).toBe(true);
    expect(link.url).toBe(`https://goto.community/${link.slug}`);
    expect(link.qrUrl).toBe(`https://goto.community/${link.slug}/q`);
    expect(link.utm.content).toBe(link.slug);
    const final = new URL(link.finalUrl);
    expect(final.searchParams.get('utm_content')).toBe(link.slug);
    expect(final.searchParams.get('utm_campaign')).toBe('spring');
    expect(final.searchParams.get('ref')).toBe('x');
    const audit = await t.db.tenant(a, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'tracked_link.created')),
    );
    expect(audit).toHaveLength(1);
  });

  it('shows creation as the first update on older links with reversed timestamps', async () => {
    const ws = await seedWorkspace(t.system);
    const link = await createTrackedLink(
      t.db,
      ws,
      { target_url: 'https://example.com/legacy', channel: 'email' },
      user,
      on,
    );
    const view = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`update tracked_links set updated_at = created_at - interval '5 seconds'
        where id = ${link.id}::uuid`);
      return getTrackedLink(tx, { id: link.id }, on);
    });
    expect(view.updatedAt).toBe(link.createdAt);
  });

  it('refuses a custom slug on the instance host and a reserved one anywhere', async () => {
    const instance = await refusal(
      createTrackedLink(
        t.db,
        a,
        {
          target_url: 'https://example.com',
          channel: 'email',
          host: 'ocmgr.example',
          slug: 'spring',
        },
        user,
        on,
      ),
    );
    expect(instance.code).toBe('USAGE');
    const reserved = await refusal(
      createTrackedLink(
        t.db,
        a,
        { target_url: 'https://example.com', channel: 'email', slug: 'login' },
        user,
        on,
      ),
    );
    expect(reserved.code).toBe('USAGE');
  });

  it('answers availability across workspaces without saying whose', async () => {
    const link = await createTrackedLink(
      t.db,
      a,
      { target_url: 'https://example.com/a', channel: 'print', slug: 'summit-2026' },
      user,
      on,
    );
    expect(link.slug).toBe('summit-2026');
    const fromB = await checkLinkSlug(t.db, b, { host: 'goto.community', slug: 'summit-2026' }, on);
    expect(fromB.answer).toBe('taken');
    expect(JSON.stringify(fromB)).not.toContain(a);
    expect(fromB.suggestions.length).toBeGreaterThan(0);
    const yours = await checkLinkSlug(
      t.db,
      a,
      { host: 'goto.community', slug: 'summit-2026', link_id: link.id },
      on,
    );
    for (const [workspace, linkId] of [
      [a.toUpperCase(), link.id],
      [a, link.id.toUpperCase()],
    ] as const) {
      const same = await checkLinkSlug(
        t.db,
        workspace,
        {
          host: 'goto.community',
          slug: 'summit-2026',
          link_id: linkId,
        },
        on,
      );
      expect(same.answer).toBe('yours');
    }
    expect(yours.answer).toBe('yours');
    expect(
      (await checkLinkSlug(t.db, b, { host: 'goto.community', slug: 'summit-2027' }, on)).answer,
    ).toBe('available');
    expect(
      (await checkLinkSlug(t.db, b, { host: 'goto.community', slug: 'admin' }, on)).answer,
    ).toBe('reserved');
    expect(
      (await checkLinkSlug(t.db, b, { host: 'ocmgr.example', slug: 'summit-2027' }, on)).answer,
    ).toBe('invalid');
    expect(
      (await checkLinkSlug(t.db, b, { host: 'unknown.test', slug: 'summit-2027' }, on)).answer,
    ).toBe('invalid');
    const taken = await refusal(
      createTrackedLink(
        t.db,
        b,
        { target_url: 'https://elsewhere.test/', channel: 'print', slug: 'summit-2026' },
        user,
        on,
      ),
    );
    expect(taken.code).toBe('CONFLICT');
  });

  it('keeps a retired slug held and pointing at its link; UTMs keep the first slug', async () => {
    const link = await createTrackedLink(
      t.db,
      a,
      { target_url: 'https://example.com/b', channel: 'newsletter' },
      user,
      on,
    );
    const first = link.slug;
    const renamed = await updateTrackedLink(
      t.db,
      a,
      { id: link.id, slug: 'november-letter', note: 'Sent 5 Nov' },
      user,
      on,
    );
    expect(renamed.slug).toBe('november-letter');
    expect(renamed.utm.content).toBe(first);
    expect(renamed.note).toBe('Sent 5 Nov');
    expect(renamed.slugs.map((s) => s.slug).sort()).toEqual([first, 'november-letter'].sort());
    const again = await updateTrackedLink(
      t.db,
      a,
      { id: link.id, slug: 'december-letter' },
      user,
      on,
    );
    expect(again.slug).toBe('december-letter');
    expect(
      (await checkLinkSlug(t.db, b, { host: 'goto.community', slug: 'november-letter' }, on))
        .answer,
    ).toBe('taken');
    const resolved = await t.db.sweeper((tx) =>
      tx.execute<{ link_id: string; current_slug: string }>(
        sql`select link_id, current_slug from resolve_tracked_link('goto.community', 'november-letter')`,
      ),
    );
    expect(resolved.rows).toEqual([{ link_id: link.id, current_slug: 'december-letter' }]);

    const archived = await archiveTrackedLink(t.db, a, { id: link.id }, user, on);
    expect(archived.archivedAt).not.toBeNull();
    const listed = await t.db.tenant(a, (tx) => listTrackedLinks(tx, {}, on));
    expect(listed.links.map((l) => l.id)).not.toContain(link.id);
    const all = await t.db.tenant(a, (tx) => listTrackedLinks(tx, { include_archived: true }, on));
    expect(all.links.map((l) => l.id)).toContain(link.id);
  });

  it('searches UTM labels separately from the item label and treats wildcards literally', async () => {
    const ws = await seedWorkspace(t.system);
    const link = await createTrackedLink(
      t.db,
      ws,
      {
        target_url: 'https://example.com',
        channel: 'email',
        content: 'cover',
        utm_medium: 'weekly-edition',
        utm_content: 'placement',
        utm_term: 'flyer_%sale',
      },
      user,
      on,
    );
    await t.db.tenant(ws, async (tx) => {
      for (const query of ['cover', 'EDITION', 'PlaceMent', 'flyer_%sale']) {
        const result = await listTrackedLinks(tx, { query }, on);
        expect(
          result.links.map((l) => l.id),
          query,
        ).toEqual([link.id]);
      }
      expect((await listTrackedLinks(tx, { query: 'flyer%Sale' }, on)).links).toEqual([]);
    });
  });

  it('preserves precise link and slug times on detail and directory reads', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = randomUUID();
      const host = 'goto.community';
      const slug = 'weekly-issue';
      const createdAt = '2025-01-01T12:00:00.321729Z';
      const updatedAt = '2025-01-01T12:00:00.321739Z';
      const first = sql`${createdAt}::timestamptz`;
      const second = sql`${updatedAt}::timestamptz`;
      await tx.insert(schema.trackedLinks).values({
        id,
        host,
        slug,
        targetUrl: 'https://example.com',
        channel: 'email',
        source: 'email',
        utmSource: 'email',
        utmMedium: 'email',
        utmContent: 'abcdefg',
        createdByType: 'user',
        createdAt: first,
        updatedAt: second,
      });
      const common = { host, linkId: id, createdByType: 'user' } as const;
      await tx.insert(schema.linkSlugs).values([
        { ...common, kind: 'random', slug: 'abcdefg', createdAt: first, retiredAt: second },
        { ...common, kind: 'custom', slug, createdAt: second },
      ]);
      const expected = {
        createdAt,
        updatedAt,
        slugs: [
          { current: false, createdAt },
          { current: true, createdAt: updatedAt },
        ],
      };
      expect(await getTrackedLink(tx, { id }, on)).toMatchObject(expected);
      expect((await listTrackedLinks(tx, {}, on)).links).toMatchObject([expected]);
      await tx.execute(sql`update tracked_links set updated_at = created_at - interval '1 microsecond'
        where id = ${id}::uuid`);
      expect((await getTrackedLink(tx, { id }, on)).updatedAt).toBe(createdAt);
    });
  });

  it('renders the QR code for the /q form of the current slug', async () => {
    const link = await createTrackedLink(
      t.db,
      a,
      { target_url: 'https://example.com/qr', channel: 'print' },
      user,
      on,
    );
    const qr = await t.db.tenant(a, (tx) => getTrackedLinkQr(tx, { id: link.id }, on));
    expect(qr.encodes).toBe(`https://goto.community/${link.slug}/q`);
    expect(qr.data).toContain('<svg');
  });

  it('mints recipient tokens as CSV, stores only hashes, and erasure clears them', async () => {
    const seeded = await t.db.tenant(a, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId, { activity: 1 });
      const segment = await createSegment(tx, { name: 'Speakers' });
      await addToSegment(tx, { segment: segment.id, memberIds: [identity.memberId] });
      return { identity, segment, connectionId };
    });
    const link = await createTrackedLink(
      t.db,
      a,
      { target_url: 'https://example.com/cfp', channel: 'email' },
      user,
      on,
    );
    const failure = new Error('output write failed');
    await expect(
      mintLinkRecipients(t.db, a, { id: link.id, segment: seeded.segment.id }, user, on, {
        writeCsv: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    const failedRows = await t.db.tenant(a, (tx) =>
      tx.select().from(schema.linkRecipients).where(eq(schema.linkRecipients.linkId, link.id)),
    );
    expect(failedRows).toEqual([]);
    let csvOnDisk = '';
    const minted = await mintLinkRecipients(
      t.db,
      a,
      { id: link.id, segment: seeded.segment.id },
      user,
      on,
      {
        writeCsv: async (chunk) => {
          csvOnDisk += chunk;
        },
      },
    );
    expect(csvOnDisk).toBe(minted.csv);
    expect(minted.recipients).toBe(1);
    const [header, row] = minted.csv.trim().split('\n');
    expect(header).toBe('member_id,name,url');
    const url = row?.split(',').at(-1) ?? '';
    const token = url.split('/').at(-1) ?? '';
    expect(url.startsWith(`https://goto.community/${link.slug}/`)).toBe(true);
    const stored = await t.db.tenant(a, (tx) => tx.select().from(schema.linkRecipients));
    expect(stored).toHaveLength(1);
    expect(stored[0]?.tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(stored)).not.toContain(token);

    // A personal click and a reported attribution, then the member is erased.
    const recipient = stored[0] as (typeof stored)[number];
    const [activity] = await t.db.tenant(a, (tx) =>
      tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.identityId, seeded.identity.id)),
    );
    await t.db.tenant(a, async (tx) => {
      await tx.insert(schema.linkClicks).values({
        linkId: link.id,
        via: 'link',
        recipientId: recipient.id,
        identityId: seeded.identity.id,
        uaClass: 'browser',
      });
      await tx.insert(schema.activityAttributions).values({
        activityEventId: activity?.id as string,
        utmContent: link.slug,
        referrerHost: 'mail.test',
      });
    });
    const clicks = await t.db.tenant(a, (tx) => listLinkClicks(tx, { id: link.id }, on));
    expect(clicks.clicks[0]?.member?.memberId).toBe(seeded.identity.memberId);

    await redactMember(t.db, a, {
      memberId: seeded.identity.memberId,
      reason: 'erasure request',
      actor: { type: 'system' },
    });
    const after = await t.db.tenant(a, async (tx) => ({
      recipients: await tx.select().from(schema.linkRecipients),
      clicks: await tx.select().from(schema.linkClicks),
      attributions: await tx.select().from(schema.activityAttributions),
    }));
    expect(after.recipients[0]?.identityId).toBeNull();
    expect(after.recipients[0]?.redactedAt).not.toBeNull();
    expect(after.clicks[0]?.identityId).toBeNull();
    expect(after.clicks[0]?.redactedAt).not.toBeNull();
    expect(after.attributions[0]).toMatchObject({
      utmContent: null,
      referrerHost: null,
    });
    expect(after.attributions[0]?.redactedAt).not.toBeNull();
    const view = await t.db.tenant(a, (tx) => getTrackedLink(tx, { id: link.id }, on));
    expect(view.id).toBe(link.id);
  });

  it('persists source-reported attribution at ingest only while the switch is on', async () => {
    const ws = await seedWorkspace(t.system);
    const { connectionId, ingestRunId } = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      return { connectionId, ingestRunId: await seedIngestRun(tx, connectionId) };
    });
    const add = (externalId: string) =>
      t.db.tenant(ws, (tx) =>
        ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [],
          activities: [
            {
              source: 'github',
              connectionId,
              ingestRunId,
              externalId,
              identityExternalId: 'reg-1',
              occurredAt: '2026-11-01T00:00:00Z',
              type: 'comment',
              payload: {},
              attribution: { version: 1, utmSource: 'newsletter', clickToken: 'AbCdEfGhIjKlMnOp' },
            },
          ],
        }),
      );
    const before = process.env.OCMGR_LINKS;
    try {
      delete process.env.OCMGR_LINKS;
      await add('off-1');
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.activityAttributions))).toEqual(
        [],
      );
      process.env.OCMGR_LINKS = 'on';
      await add('on-1');
      const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityAttributions));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ utmSource: 'newsletter', clickToken: 'AbCdEfGhIjKlMnOp' });
    } finally {
      if (before === undefined) delete process.env.OCMGR_LINKS;
      else process.env.OCMGR_LINKS = before;
    }
  });

  describe('review 2026-11-06', () => {
    it('leaves classified non-persons out of a link’s counts and clicks, as it does staff', async () => {
      const ws = await seedWorkspace(t.system);
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/bots', channel: 'email' },
        user,
        on,
      );
      const { botAccount } = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx, 'slack');
        const bot = await seedIdentity(tx, connection, { externalId: 'a-bot' });
        const person = await seedIdentity(tx, connection);
        await tx.insert(schema.nonPersonAccounts).values({
          connectionId: connection,
          externalId: 'a-bot',
          evidence: 'bot',
          evidenceAt: new Date(),
          classifiedAt: new Date(),
        });
        for (const identity of [bot, person]) {
          const [recipient] = await tx
            .insert(schema.linkRecipients)
            .values({
              linkId: link.id,
              tokenHash: randomBytes(32).toString('hex'),
              identityId: identity.id,
              batchId: randomUUID(),
            })
            .returning({ id: schema.linkRecipients.id });
          await tx.insert(schema.linkClicks).values({
            linkId: link.id,
            via: 'link',
            recipientId: recipient?.id as string,
            identityId: identity.id,
            uaClass: 'browser',
          });
        }
        return { botAccount: await memberOf(tx, bot.id) };
      });
      const view = await t.db.tenant(ws, (tx) => getTrackedLink(tx, { id: link.id }, on));
      expect(view.counts.clicks).toBe(1);
      const withTeam = await t.db.tenant(ws, (tx) =>
        getTrackedLink(tx, { id: link.id, team: true }, on),
      );
      expect(withTeam.counts.clicks).toBe(2);
      const listed = await t.db.tenant(ws, (tx) => listLinkClicks(tx, { id: link.id }, on));
      expect(listed.clicks).toHaveLength(1);
      expect(listed.clicks.map((click) => click.member?.memberId)).not.toContain(botAccount);
    });

    it('builds a view after commit, so the graph lock never waits on a click aggregate', async () => {
      const ws = await seedWorkspace(t.system);
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/lock', channel: 'email' },
        user,
        on,
      );
      // Reads of the clicks table block for as long as this holds. A view built under
      // the graph lock would then hold that lock too, and the probe below would wait.
      const whileViewBlocks = async (
        write: () => Promise<unknown>,
        action: string,
      ): Promise<void> => {
        const blocker = await t.pool.connect();
        try {
          await blocker.query('begin');
          await blocker.query('lock table link_clicks in access exclusive mode');
          const pending = write();
          for (let attempt = 0; ; attempt += 1) {
            const audited = await t.db.tenant(ws, (tx) =>
              tx.execute(sql`select 1 from audit_events where action = ${action} limit 1`),
            );
            if (audited.rows.length > 0) break;
            if (attempt > 200) throw new Error(`${action} never committed behind the blocked read`);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          // Committed, and now blocked reading its view: the lock must be free.
          await t.db.tenant(ws, async (tx) => {
            await tx.execute(sql`set local lock_timeout = '1s'`);
            await lockWorkspace(tx);
          });
          await blocker.query('rollback');
          await pending;
        } finally {
          await blocker.query('rollback').catch(() => undefined);
          blocker.release();
        }
      };
      await whileViewBlocks(
        () => updateTrackedLink(t.db, ws, { id: link.id, note: 'a note' }, user, on),
        'tracked_link.updated',
      );
      await whileViewBlocks(
        () => archiveTrackedLink(t.db, ws, { id: link.id }, user, on),
        'tracked_link.archived',
      );
    });

    it('still returns the link when counting it fails after the commit', async () => {
      const ws = await seedWorkspace(t.system);
      let calls = 0;
      const db = {
        ...t.db,
        tenant: <T>(workspaceId: string, fn: (tx: TenantTx) => Promise<T>) => {
          calls += 1;
          return calls === 2
            ? Promise.reject(new Error('canceling statement due to statement timeout'))
            : t.db.tenant(workspaceId, fn);
        },
      };
      const link = await createTrackedLink(
        db,
        ws,
        { target_url: 'https://example.com/commit', channel: 'email' },
        user,
        on,
      );
      expect(link.warnings?.[0]).toContain('could not be read');
      expect(link.counts.clicks).toBe(0);
      const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.trackedLinks));
      expect(rows.map((row) => row.id)).toEqual([link.id]);
    });

    it('leaves an erased member’s conversion out of a link’s counts', async () => {
      const ws = await seedWorkspace(t.system);
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/erased', channel: 'email' },
        user,
        on,
      );
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const identity = await seedIdentity(tx, connection);
        const [activity] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId: connection,
            externalId: randomUUID(),
            identityId: identity.id,
            type: 'form_submitted',
            occurredAt: new Date(),
          })
          .returning({ id: schema.activityEvents.id });
        await tx.insert(schema.conversionAttributions).values({
          activityEventId: activity?.id as string,
          linkId: link.id,
          basis: 'utm_link',
          modelVersion: 1,
        });
        await tx.insert(schema.auditEvents).values({
          actorType: 'user',
          action: 'member.redacted',
          subjects: { memberId: identity.memberId },
        });
      });
      const view = await t.db.tenant(ws, (tx) => getTrackedLink(tx, { id: link.id }, on));
      expect(view.counts.conversions).toBe(0);
    });

    it('holds concurrent mints to one daily cap, and audits a mint that stops', async () => {
      const ws = await seedWorkspace(t.system);
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/race', channel: 'email' },
        user,
        on,
      );
      const segment = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const ids: string[] = [];
        for (let i = 0; i < 3; i += 1) ids.push((await seedIdentity(tx, connection)).memberId);
        const created = await createSegment(tx, { name: 'race' });
        await addToSegment(tx, { segment: created.id, memberIds: ids });
        return created;
      });
      const capped = linkRuntime(t.db, { ...ON, OCMGR_LINK_DAILY_MINT_CAP: '5' });
      const results = await Promise.allSettled([
        mintLinkRecipients(t.db, ws, { id: link.id, segment: segment.id }, user, capped),
        mintLinkRecipients(t.db, ws, { id: link.id, segment: segment.id }, user, capped),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.linkRecipients));
      expect(rows).toHaveLength(3);
      const actions = await t.db.tenant(ws, (tx) =>
        tx.execute<{ action: string }>(sql`select action from audit_events
          where action like 'tracked_link.recipients_mint%'`),
      );
      // Which of the two refuses depends on timing: a mint that loses at the
      // up-front check writes nothing, and one that loses under the lock has
      // already written its `minted` row and must add `mint_stopped`. Either
      // way exactly one mint stands unstopped.
      const seen = actions.rows.map((row) => row.action).sort();
      expect([
        ['tracked_link.recipients_minted'],
        [
          'tracked_link.recipients_mint_stopped',
          'tracked_link.recipients_minted',
          'tracked_link.recipients_minted',
        ],
      ]).toContainEqual(seen);
    });

    it('mints in short transactions, re-checks erasure, and stops at the daily cap', async () => {
      const ws = await seedWorkspace(t.system);
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/mint', channel: 'email' },
        user,
        on,
      );
      const segment = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const ids: string[] = [];
        for (let i = 0; i < 3; i += 1) {
          const identity = await seedIdentity(tx, connection);
          ids.push(await memberOf(tx, identity.id));
        }
        const created = await createSegment(tx, { name: 'mint' });
        await addToSegment(tx, { segment: created.id, memberIds: ids });
        return created;
      });
      let transactions = 0;
      const db = {
        ...t.db,
        tenant: <T>(workspaceId: string, fn: (tx: TenantTx) => Promise<T>) => {
          transactions += 1;
          return t.db.tenant(workspaceId, fn);
        },
      };
      const dry = await mintLinkRecipients(db, ws, { id: link.id, segment: segment.id }, user, on, {
        dryRun: true,
      });
      expect(dry.recipients).toBe(3);
      expect(transactions).toBe(1);

      const capped = linkRuntime(t.db, { ...ON, OCMGR_LINK_DAILY_MINT_CAP: '5' });
      const minted = await mintLinkRecipients(
        t.db,
        ws,
        { id: link.id, segment: segment.id },
        user,
        capped,
      );
      expect(minted.recipients).toBe(3);
      expect(minted.csv.trim().split('\n')).toHaveLength(4);
      const refused = await refusal(
        mintLinkRecipients(t.db, ws, { id: link.id, segment: segment.id }, user, capped),
      );
      expect(refused.code).toBe('USAGE');
      expect(refused.hint).toContain('OCMGR_LINK_DAILY_MINT_CAP');
      const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.linkRecipients));
      expect(rows).toHaveLength(3);
    });

    it('uses current profiles and skips reassigned identities when minting a selected segment', async () => {
      const ws = await seedWorkspace(t.system);
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/roster', channel: 'email' },
        user,
        on,
      );
      const { first, second, segment } = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const first = await seedIdentity(tx, connection);
        const second = await seedIdentity(tx, connection);
        const segment = await createSegment(tx, { name: 'Current roster' });
        await addToSegment(tx, {
          segment: segment.id,
          memberIds: [first.memberId, second.memberId],
        });
        await tx.insert(schema.memberProfiles).values([
          { memberId: first.memberId, attrs: { email: ['old@example.test'] } },
          { memberId: second.memberId, attrs: { email: ['moved@example.test'] } },
        ]);
        return { first, second, segment };
      });
      let selected = false;
      const db = {
        ...t.db,
        tenant: async <T>(workspaceId: string, work: (tx: TenantTx) => Promise<T>) => {
          const result = await t.db.tenant(workspaceId, work);
          if (!selected) {
            selected = true;
            await t.db.tenant(ws, async (tx) => {
              await tx
                .update(schema.memberProfiles)
                .set({ attrs: { email: ['current@example.test'] } })
                .where(eq(schema.memberProfiles.memberId, first.memberId));
              await tx
                .update(schema.identities)
                .set({ memberId: first.memberId })
                .where(eq(schema.identities.id, second.id));
            });
          }
          return result;
        },
      };
      const minted = await mintLinkRecipients(
        db,
        ws,
        { id: link.id, segment: segment.id, include_emails: true },
        user,
        on,
      );
      expect(minted.recipients).toBe(1);
      expect(minted.csv).toContain('current@example.test');
      expect(minted.csv).not.toMatch(/old@example|moved@example/);
      const audits = await t.db.tenant(ws, (tx) =>
        tx
          .select({ subjects: schema.auditEvents.subjects })
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'member.emails_revealed')),
      );
      expect(audits).toEqual([{ subjects: { memberIds: [first.memberId] } }]);
    });

    it.each(['file', 'response'] as const)(
      'reports a stopped %s mint after the link was archived',
      async (output) => {
        const ws = await seedWorkspace(t.system);
        const link = await createTrackedLink(
          t.db,
          ws,
          { target_url: 'https://example.com/mint', channel: 'email' },
          user,
          on,
        );
        const segment = await t.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx);
          const segment = await createSegment(tx, { name: 'archive between batches' });
          await tx.execute(sql`with people as (
          insert into members (id) select gen_random_uuid() from generate_series(1, 1001) returning id
        ), accounts as (
          insert into identities (connection_id, member_id, source_kind, external_id)
          select ${connection}::uuid, id, 'github', id::text from people returning member_id
        )
        insert into segment_memberships (segment_id, member_id)
        select ${segment.id}::uuid, member_id from accounts`);
          await tx.execute(sql`insert into member_profiles (member_id, attrs)
            select member_id, '{"email":["member@example.test"]}'::jsonb from identities`);
          return segment;
        });
        let transactions = 0;
        const chunks: string[] = [];
        const db = {
          ...t.db,
          tenant: async <T>(workspaceId: string, fn: (tx: TenantTx) => Promise<T>) => {
            const result = await t.db.tenant(workspaceId, fn);
            // Segment read, initial audit, first committed chunk.
            if (++transactions === 3) {
              await archiveTrackedLink(t.db, ws, { id: link.id }, user, on);
            }
            return result;
          },
        };
        const mint = mintLinkRecipients(
          db,
          ws,
          { id: link.id, segment: segment.id, include_emails: output === 'response' },
          user,
          on,
          output === 'file'
            ? {
                writeCsv: async (chunk) => {
                  chunks.push(chunk);
                },
              }
            : {},
        );
        const failure: unknown = await mint.catch((error: unknown) => error);
        if (!(failure instanceof PartialRecipientMintError))
          throw new Error('missing partial mint receipt');
        expect(failure).toMatchObject({ code: 'CONFLICT', confirmed: 1000, requested: 1001 });
        expect(failure.message).toContain('archived');
        if (output === 'file') {
          expect(chunks).toHaveLength(1);
          expect(chunks[0]?.trimEnd().split('\n')).toHaveLength(1001);
        }
        await t.db.tenant(ws, async (tx) => {
          const counts = await tx.execute(sql`select count(*)::int as stored from link_recipients`);
          expect(counts.rows).toEqual([{ stored: 1000 }]);
          const reveals = await tx.execute(
            sql`select id from audit_events where action = 'member.emails_revealed'`,
          );
          expect(reveals.rows).toHaveLength(0);
          const stopped =
            await tx.execute(sql`select subjects->>'batchId' as batch_id, after from audit_events
          where action = 'tracked_link.recipients_mint_stopped'`);
          expect(stopped.rows).toEqual([
            { batch_id: failure.batchId, after: { count: 1001, stored: 1000 } },
          ]);
        });
      },
    );

    it.each(['committed', 'rolled back', 'unavailable'] as const)(
      'reports the first chunk when its COMMIT acknowledgement is lost (%s)',
      async (outcome) => {
        const ws = await seedWorkspace(t.system);
        const link = await createTrackedLink(
          t.db,
          ws,
          { target_url: 'https://example.com/mint', channel: 'email' },
          user,
          on,
        );
        const segment = await t.db.tenant(ws, async (tx) => {
          const member = await seedIdentity(tx, await seedConnection(tx));
          const segment = await createSegment(tx, { name: 'ambiguous first commit' });
          await addToSegment(tx, { segment: segment.id, memberIds: [member.memberId] });
          return segment;
        });
        // A previous successful run for the same link/segment cannot confirm this one.
        const previous = await mintLinkRecipients(
          t.db,
          ws,
          { id: link.id, segment: segment.id },
          user,
          on,
        );
        const failure = Object.assign(new Error('private driver diagnostic'), { code: '08006' });
        let transactions = 0;
        const db = {
          ...t.db,
          tenant: async <T>(workspace: string, fn: (tx: TenantTx) => Promise<T>) => {
            const transaction = ++transactions;
            if (transaction >= 4 && outcome === 'unavailable') throw failure;
            const value = await t.db.tenant(workspace, async (tx) => {
              const result = await fn(tx);
              if (transaction === 3 && outcome === 'rolled back') throw failure;
              return result;
            });
            if (transaction === 3) throw failure;
            return value;
          },
        };
        const error: unknown = await mintLinkRecipients(
          db,
          ws,
          { id: link.id, segment: segment.id },
          user,
          on,
        ).catch((err: unknown) => err);
        if (!(error instanceof PartialRecipientMintError)) throw new Error('missing mint receipt');
        const confirmed = outcome === 'committed' ? 1 : 0;
        const unconfirmed = outcome === 'unavailable' ? 1 : 0;
        expect(error).toMatchObject({ code: 'DATABASE', confirmed, unconfirmed, requested: 1 });
        expect(error.batchId).not.toBe(previous.batchId);
        expect(error.message).not.toContain(failure.message);
        await t.db.tenant(ws, async (tx) => {
          const audit = await tx.execute(sql`select after from audit_events where
            action = 'tracked_link.recipients_mint_stopped' and subjects->>'batchId' = ${error.batchId}`);
          expect(audit.rows).toEqual(
            outcome === 'unavailable' ? [] : [{ after: { stored: confirmed, count: 1 } }],
          );
          const history = await listAudit(tx, { action: 'tracked_link.recipients_committed' });
          const batch = history.events.filter((row) => row.subjects.batchId === error.batchId);
          expect(batch.map((row) => row.after)).toEqual(
            outcome === 'rolled back' ? [] : [{ confirmed: 1 }],
          );
        });
      },
    );

    describe('the bar on shared link domains', () => {
      const hosted = (env: Record<string, string> = {}) =>
        linkRuntime(t.db, { ...ON, OCMGR_HOSTED: '1', ...env });
      const target = { target_url: 'https://example.com/pool', channel: 'email' } as const;

      async function withOwner(verified: boolean) {
        const ws = await seedWorkspace(t.system);
        const id = randomUUID();
        await t.superuser.query(
          `insert into auth_organization (id, name, slug) values ($1, 'W', $2)`,
          [ws, `w-${ws}`],
        );
        await t.superuser.query(
          `insert into auth_user (id, name, email, email_verified) values ($1, 'O', $2, $3)`,
          [id, `${id}@example.com`, verified],
        );
        await t.superuser.query(
          `insert into auth_member (id, organization_id, user_id, role) values ($1, $2, $3, 'owner')`,
          [randomUUID(), ws, id],
        );
        return ws;
      }

      it('asks nothing of a self-hosted instance', async () => {
        const ws = await seedWorkspace(t.system);
        const link = await createTrackedLink(
          t.db,
          ws,
          { ...target, slug: 'self-hosted' },
          user,
          on,
        );
        expect(link.host).toBe('goto.community');
        const bar = await t.db.tenant(ws, (tx) => poolHostBar(tx, on.settings));
        expect(bar).toBe(true);
      });

      it('refuses a workspace with no verified owner, on the pool and the app’s own host', async () => {
        const runtime = hosted();
        for (const ws of [await seedWorkspace(t.system), await withOwner(false)]) {
          for (const host of ['goto.community', 'ocmgr.example']) {
            const refused = await refusal(
              createTrackedLink(t.db, ws, { ...target, host }, user, runtime),
            );
            expect(refused.code, host).toBe('FORBIDDEN');
          }
          const fallback = await refusal(createTrackedLink(t.db, ws, target, user, runtime));
          expect(fallback.code).toBe('FORBIDDEN');
          expect(fallback.hint).toContain('Sign in once as the workspace owner');
          const hosts = await t.db.tenant(ws, (tx) => linkHostChoices(tx, runtime.settings));
          expect(hosts).toEqual([]);
        }
      });

      it('opens the pool and custom slugs to a verified owner', async () => {
        const ws = await withOwner(true);
        const free = hosted();
        expect((await createTrackedLink(t.db, ws, target, user, free)).host).toBe('goto.community');
        expect(
          (await createTrackedLink(t.db, ws, { ...target, slug: 'chosen-slug' }, user, free)).slug,
        ).toBe('chosen-slug');
      });
    });

    describe('taking a link down', () => {
      it('shares the archive lock and preserves an explicit archive with an identical timestamp', async () => {
        const ws = await seedWorkspace(t.system);
        const link = await createTrackedLink(
          t.db,
          ws,
          { target_url: 'https://example.com/archive', channel: 'email' },
          user,
          on,
        );
        const input = { id: link.id, reason: 'reported' };
        const impatient = {
          ...t.db,
          tenant: <T>(workspaceId: string, fn: (tx: TenantTx) => Promise<T>) =>
            t.db.tenant(workspaceId, async (tx) => {
              await tx.execute(sql`set local lock_timeout = '250ms'`);
              return fn(tx);
            }),
        };
        await t.db.tenant(ws, async (locked) => {
          await lockWorkspace(locked);
          await expect(takedownTrackedLink(impatient, ws, input, user, on)).rejects.toMatchObject({
            cause: { code: '55P03' },
          });
        });
        await archiveTrackedLink(t.db, ws, { id: link.id }, user, on);
        // Taking down an already archived link must leave the original instant intact.
        const archivedAt = '2025-03-01T10:00:00.123456Z';
        await t.db.tenant(ws, (tx) =>
          tx.execute(
            sql`update tracked_links set archived_at = ${archivedAt} where id = ${link.id}::uuid`,
          ),
        );
        const held = await takedownTrackedLink(t.db, ws, input, user, on);
        expect(held.archivedAt).toBe(archivedAt);
        // Historical archive and takedown calls can share the same timestamp.
        await t.db.tenant(ws, (tx) =>
          tx.execute(
            sql`update tracked_links set taken_down_at = archived_at where id = ${link.id}::uuid`,
          ),
        );
        const restored = await takedownTrackedLink(
          t.db,
          ws,
          { ...input, restore: true },
          user,
          on,
          { operator: true },
        );
        expect(restored.takenDownAt).toBeNull();
        expect(restored.archivedAt).toBe(archivedAt);
      });

      it('holds the link, leaves its neighbours, and audits who and why', async () => {
        const ws = await seedWorkspace(t.system);
        const bad = await createTrackedLink(
          t.db,
          ws,
          { target_url: 'https://evil.example', channel: 'email' },
          user,
          on,
        );
        const good = await createTrackedLink(
          t.db,
          ws,
          { target_url: 'https://example.com', channel: 'email' },
          user,
          on,
        );
        const view = await takedownTrackedLink(
          t.db,
          ws,
          { id: bad.id, reason: 'phishing report 123' },
          user,
          on,
        );
        expect(view).toMatchObject({
          takenDownReason: 'phishing report 123',
          archivedAt: expect.any(String),
        });
        expect((await resolveTrackedLink(t.db, bad.host, bad.slug))?.takenDown).toBe(true);
        expect(await resolveTrackedLink(t.db, good.host, good.slug)).toMatchObject({
          takenDown: false,
          archived: false,
        });
        expect(
          (await refusal(updateTrackedLink(t.db, ws, { id: bad.id, note: 'no' }, user, on))).code,
        ).toBe('CONFLICT');
        expect(
          (
            await refusal(
              takedownTrackedLink(t.db, ws, { id: bad.id, reason: 'x', restore: true }, user, on),
            )
          ).code,
        ).toBe('FORBIDDEN');
        // Its slugs stay held.
        expect(
          (await checkLinkSlug(t.db, b, { host: bad.host, slug: 'not-this-one' }, on)).answer,
        ).toBe('available');
        const held = await sweeperSlugHolders(t.db)(bad.host, [bad.slug]);
        expect(held.get(bad.slug)?.linkId).toBe(bad.id);

        const restored = await takedownTrackedLink(
          t.db,
          ws,
          { id: bad.id, reason: 'reviewed: not abuse', restore: true },
          user,
          on,
          { operator: true },
        );
        expect(restored).toMatchObject({ takenDownAt: null, archivedAt: null });
        const audit = await t.db.tenant(ws, (tx) =>
          tx.execute<{ action: string; reason: string; after: { operator?: boolean } }>(sql`
            select action, reason, after from audit_events
            where action in ('tracked_link.taken_down', 'tracked_link.restored')
            order by action desc`),
        );
        expect(audit.rows).toEqual([
          {
            action: 'tracked_link.taken_down',
            reason: 'phishing report 123',
            after: expect.objectContaining({ operator: false }),
          },
          {
            action: 'tracked_link.restored',
            reason: 'reviewed: not abuse',
            after: expect.objectContaining({ operator: true }),
          },
        ]);
      });

      it('finds a link by its address across workspaces, for the operator', async () => {
        const ws = await seedWorkspace(t.system);
        const custom = 'short.example.org';
        await t.db.tenant(ws, (tx) =>
          tx
            .insert(schema.linkHosts)
            .values({ host: custom, verifiedAt: new Date(), verificationToken: 'v' }),
        );
        for (const host of [on.settings.instanceHost, 'goto.community', custom]) {
          const link = await createTrackedLink(
            t.db,
            ws,
            { host, target_url: 'https://example.org/news', channel: 'email' },
            user,
            on,
          );
          const expected = { workspaceId: ws, linkId: link.id };
          const lookup = (address: string) => trackedLinkByAddress(t.db, on.settings, address);
          for (const address of [
            link.url,
            link.url.replace('https://', ''),
            `${link.host}${new URL(link.url).pathname}?next=https://example.org/`,
            `${link.url}/q`,
            `${link.url}/${'A'.repeat(22)}?x=1`,
            `${link.url}#about`,
          ])
            expect(await lookup(address), address).toEqual(expected);
          for (const address of [
            `${link.url}/other`,
            `${link.url}/q/extra`,
            `${link.url}//q`,
            link.url.replace(link.slug, `/${link.slug}`),
          ])
            expect(await lookup(address), address).toBeNull();
          await expect(lookup(link.url.replace('https:', 'ftp:'))).rejects.toMatchObject({
            code: 'USAGE',
          });
          if (host === on.settings.instanceHost) {
            expect(await lookup(`${host}/${link.slug}`)).toBeNull();
            expect(await lookup(`${link.url}/`)).toBeNull();
          } else {
            const updated = await updateTrackedLink(
              t.db,
              ws,
              { id: link.id, slug: 'november-meetup' },
              user,
              on,
            );
            expect(await lookup(`${updated.url}/`)).toEqual(expected);
            expect(await lookup(`${link.url}/q/`)).toEqual(expected);
          }
        }
        expect(await trackedLinkByAddress(t.db, on.settings, 'goto.community/nobody')).toBeNull();
      });
    });
  });
});
