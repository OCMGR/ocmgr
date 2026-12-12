import { createHash, randomUUID } from 'node:crypto';
import { linkSettingsFrom } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { rebuildAttribution, sweepAttributionPage } from '../src/attribution.js';
import { compactLinkClicks, LINK_COMPACT_QUEUE, linkCompactJob } from '../src/link-redirect.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * The 13-month retention of anonymous clicks (ADR 0046, migration 0236):
 * closed days past the cutoff become one `link_click_days` row per link, and
 * nothing personal, nothing younger and nothing of another kind is touched.
 */
describe.skipIf(databaseUrl() === null)('link click compaction', () => {
  let t: TestDatabase;
  let a: string;
  let b: string;
  const links: Record<string, string> = {};

  async function link(tx: TenantTx, name: string, slug: string): Promise<string> {
    const [row] = await tx
      .insert(schema.trackedLinks)
      .values({
        host: 'goto.community',
        slug,
        targetUrl: `https://example.com/${name}`,
        channel: 'newsletter',
        source: 'ocmgr',
        utmSource: 'ocmgr',
        utmMedium: 'newsletter',
        utmContent: slug,
        createdByType: 'user',
      })
      .returning({ id: schema.trackedLinks.id });
    if (!row) throw new Error('missing link');
    await tx.insert(schema.linkSlugs).values({
      host: 'goto.community',
      slug,
      linkId: row.id,
      kind: 'random',
      createdByType: 'user',
    });
    links[name] = row.id;
    return row.id;
  }

  const click = (
    tx: TenantTx,
    linkId: string,
    at: ReturnType<typeof sql>,
    extra: Partial<typeof schema.linkClicks.$inferInsert> = {},
  ) =>
    tx.insert(schema.linkClicks).values({
      linkId,
      via: 'link',
      uaClass: 'browser',
      clickedAt: at as unknown as Date,
      ...extra,
    });

  // Fourteen months back, at fixed UTC hours of that day.
  const old = (hour: number) =>
    sql`date_trunc('day', (now() at time zone 'UTC') - interval '14 months') at time zone 'UTC' + ${`${hour} hours`}::interval`;

  beforeAll(async () => {
    t = await freshDatabase();
    a = await seedWorkspace(t.system);
    b = await seedWorkspace(t.system);
    await t.db.tenant(a, async (tx) => {
      const one = await link(tx, 'one', 'abcdefg');
      const two = await link(tx, 'two', 'bcdefgh');
      // Link one, fourteen months ago: the same browser three times, a browser with
      // no hash (GPC), a Slack unfurl, a suspect scanner.
      await click(tx, one, old(9), { visitorDayHash: hash('v1') });
      await click(tx, one, sql`${old(9)} + interval '10 minutes'`, { visitorDayHash: hash('v1') });
      await click(tx, one, old(10), { visitorDayHash: hash('v1') });
      await click(tx, one, old(11));
      await click(tx, one, old(9), { uaClass: 'preview' });
      await click(tx, one, old(9), { suspect: 'many_recipients', visitorDayHash: hash('v2') });
      // The next day as well, so a second batch has work.
      await click(tx, one, sql`${old(9)} + interval '1 day'`, { visitorDayHash: hash('v3') });
      await click(tx, two, old(12), { via: 'qr', visitorDayHash: hash('v4') });
      // Younger than 13 months: kept.
      await click(tx, one, sql`now() - interval '12 months'`, { visitorDayHash: hash('v5') });
      // Personal and old: kept, it goes with the member.
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection);
      const [recipient] = await tx
        .insert(schema.linkRecipients)
        .values({
          linkId: one,
          tokenHash: hash('token'),
          identityId: identity.id,
          batchId: randomUUID(),
        })
        .returning({ id: schema.linkRecipients.id });
      await click(tx, one, old(9), { recipientId: recipient?.id, identityId: identity.id });
    });
    await t.db.tenant(b, async (tx) => {
      const three = await link(tx, 'three', 'cdefghj');
      await click(tx, three, old(15), { visitorDayHash: hash('v6') });
    });
  });
  afterAll(async () => t?.close());

  it('folds every closed day past 13 months into one row per link, and nothing else', async () => {
    const ctx: JobContext = {
      db: t.db,
      jobId: randomUUID(),
      jobName: LINK_COMPACT_QUEUE,
      now: () => new Date(),
      enqueue: vi.fn(),
      log: vi.fn(),
    };
    const job = linkCompactJob();
    expect(job.tenant).toBe(false);
    expect(job.queue).toEqual({ policy: 'singleton', retryLimit: 0, expireInSeconds: 300 });
    await job.run({}, ctx);
    expect(ctx.log).toHaveBeenCalledWith('Link click retention compaction', {
      groups: 4,
      clicks: 9,
      batches: 2,
      failedDays: [],
    });

    const days = await t.db.tenant(a, (tx) =>
      tx.execute<{
        link_id: string;
        day_offset: number;
        clicks: number;
        unique_visitors: number;
        bots: number;
        scans: number;
      }>(sql`
        select link_id, (day - (date_trunc('day', (now() at time zone 'UTC') - interval '14 months'))::date)::int as day_offset,
          clicks, unique_visitors, bots, scans
        from link_click_days order by link_id, day`),
    );
    const byLink = (id: string | undefined) => days.rows.filter((row) => row.link_id === id);
    expect(byLink(links.one)).toEqual([
      // Four browser clicks: one hash twice inside 30 minutes, then again an hour
      // later, and one with no hash. The unfurl and the suspect click are bots.
      { link_id: links.one, day_offset: 0, clicks: 4, unique_visitors: 3, bots: 2, scans: 0 },
      { link_id: links.one, day_offset: 1, clicks: 1, unique_visitors: 1, bots: 0, scans: 0 },
    ]);
    expect(byLink(links.two)).toEqual([
      { link_id: links.two, day_offset: 0, clicks: 1, unique_visitors: 1, bots: 0, scans: 1 },
    ]);
    const other = await t.db.tenant(b, (tx) => tx.select().from(schema.linkClickDays));
    expect(other.map((row) => [row.linkId, row.clicks])).toEqual([[links.three, 1]]);

    const left = await t.db.tenant(a, (tx) =>
      tx.execute<{ personal: boolean; young: boolean }>(sql`
        select recipient_id is not null as personal, clicked_at > now() - interval '13 months' as young
        from link_clicks order by personal`),
    );
    expect(left.rows).toEqual([
      { personal: false, young: true },
      { personal: true, young: false },
    ]);
    // Nothing is left to do.
    expect(await t.db.sweeper(compactLinkClicks)).toEqual({ groups: 0, clicks: 0 });
  });

  describe('with credited clicks and bad days', () => {
    /** A fresh database each: `oldestCompactableDay` walks every workspace. */
    let d: TestDatabase;
    let ws: string;
    const ctxFor = (db: TestDatabase): JobContext => ({
      db: db.db,
      jobId: randomUUID(),
      jobName: LINK_COMPACT_QUEUE,
      now: () => new Date(),
      enqueue: vi.fn(),
      log: vi.fn(),
    });
    beforeAll(async () => {
      d = await freshDatabase();
      ws = await seedWorkspace(d.system);
    });
    afterAll(async () => d?.close());

    it('compacts a click a conversion cites: the answer keeps its link and loses the click', async () => {
      const { linkId, clickId, activityId } = await d.db.tenant(ws, async (tx) => {
        const linkId = await link(tx, 'credited', 'cdefgjk');
        const [row] = await click(tx, linkId, old(9), {
          clickToken: 'AbCdEfGhIjKlMnOp',
        }).returning({ id: schema.linkClicks.id });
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
        await tx.insert(schema.activityAttributions).values({
          activityEventId: activity?.id as string,
          clickToken: 'AbCdEfGhIjKlMnOp',
        });
        return {
          linkId,
          clickId: row?.id as string,
          activityId: activity?.id as string,
        };
      });
      await d.db.tenant(ws, (tx) => sweepAttributionPage(tx, new Date()));
      const credited = await d.db.tenant(ws, (tx) =>
        tx.select().from(schema.conversionAttributions),
      );
      expect(credited.map((r) => [r.basis, r.clickId])).toEqual([['click_token', clickId]]);

      await linkCompactJob().run({}, ctxFor(d));

      const left = await d.db.tenant(ws, (tx) => tx.select().from(schema.conversionAttributions));
      expect(left).toEqual([
        expect.objectContaining({
          activityEventId: activityId,
          linkId,
          basis: 'click_token',
          clickId: null,
        }),
      ]);
      // A rebuild has no click to find and keeps the answer the token already gave.
      const settings = linkSettingsFrom({
        OCMGR_LINKS: 'on',
        OCMGR_PUBLIC_URL: 'https://ocmgr.example',
      });
      const rebuilt = await rebuildAttribution(d.db, ws, {}, settings);
      expect(rebuilt.attributed.click_token).toBe(1);
      const after = await d.db.tenant(ws, (tx) => tx.select().from(schema.conversionAttributions));
      expect(after.map((r) => [r.linkId, r.basis, r.clickId])).toEqual([
        [linkId, 'click_token', null],
      ]);
    });

    it('lets one bad day fail without stopping the days after it', async () => {
      const bad = await d.db.tenant(ws, async (tx) => {
        const bad = await link(tx, 'bad-day', 'dfghjkm');
        await click(tx, bad, old(9), { visitorDayHash: hash('b1') });
        await click(tx, bad, sql`${old(9)} + interval '2 days'`, { visitorDayHash: hash('b2') });
        return bad;
      });
      // The day already has a total, which the sweeper may not read or rewrite: the
      // same shape as a batch that fails every hour until somebody looks.
      await d.superuser.query(
        `insert into link_click_days (workspace_id, link_id, day, clicks)
         values ($1, $2, (date_trunc('day', (now() at time zone 'UTC') - interval '14 months'))::date, 1)`,
        [ws, bad],
      );
      const ctx = ctxFor(d);
      await expect(linkCompactJob().run({}, ctx)).rejects.toThrow(/Link click compaction failed/);
      const left = await d.db.tenant(ws, (tx) =>
        tx.execute<{ age: number }>(sql`select extract(day from now() - clicked_at)::int as age
          from link_clicks where link_id = ${bad}::uuid`),
      );
      // The bad day is still there, and the later day was folded anyway.
      expect(left.rows).toHaveLength(1);
      const days = await d.db.tenant(ws, (tx) =>
        tx.execute(sql`select day from link_click_days where link_id = ${bad}::uuid`),
      );
      expect(days.rows).toHaveLength(2);
      expect(ctx.log).toHaveBeenCalledWith(
        'Link click retention compaction: day failed',
        expect.objectContaining({ error: expect.any(String) }),
      );
    });
  });
});
