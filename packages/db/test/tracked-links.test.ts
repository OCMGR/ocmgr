import { createHash, randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

/**
 * Tracked links (ADR 0046): the storage rules the engine relies on but does
 * not enforce itself. A slug is held across workspaces forever, the history
 * tables are insert-only, only the redactor may clear an identity, and the
 * one pre-tenant read is a function only the sweeper may call.
 */
describe.skipIf(databaseUrl() === null)('tracked link storage', () => {
  let t: TestDatabase;
  let a: string;
  let b: string;
  let linkId: string;
  let identityId: string;
  let recipientId: string;
  let activityId: string;
  const host = 'goto.community';

  beforeAll(async () => {
    t = await freshDatabase();
    a = await seedWorkspace(t.system);
    b = await seedWorkspace(t.system);
    await t.db.tenant(a, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection, { activity: 1 });
      identityId = identity.id;
      const [event] = await tx.select().from(schema.activityEvents);
      if (!event) throw new Error('missing activity');
      activityId = event.id;
      const [link] = await tx
        .insert(schema.trackedLinks)
        .values({
          host,
          slug: 'abcdefg',
          targetUrl: 'https://example.com/spring',
          channel: 'email',
          source: 'ocmgr',
          utmSource: 'ocmgr',
          utmMedium: 'email',
          utmContent: 'abcdefg',
          createdByType: 'user',
        })
        .returning({ id: schema.trackedLinks.id });
      if (!link) throw new Error('missing link');
      linkId = link.id;
      await tx.insert(schema.linkSlugs).values([
        { host, slug: 'abcdefg', linkId, kind: 'random', createdByType: 'user' },
        { host, slug: 'spring-meetup', linkId, kind: 'custom', createdByType: 'user' },
      ]);
      const [recipient] = await tx
        .insert(schema.linkRecipients)
        .values({
          linkId,
          tokenHash: createHash('sha256').update('token').digest('hex'),
          identityId,
          batchId: crypto.randomUUID(),
        })
        .returning({ id: schema.linkRecipients.id });
      if (!recipient) throw new Error('missing recipient');
      recipientId = recipient.id;
      await tx.insert(schema.linkClicks).values({
        linkId,
        via: 'link',
        recipientId,
        identityId,
        uaClass: 'browser',
      });
      await tx.insert(schema.activityAttributions).values({
        activityEventId: activityId,
        utmContent: 'abcdefg',
        referrerHost: 'news.test',
        adNetwork: 'google',
      });
    });
  });
  afterAll(async () => t?.close());

  it('keeps the recipient row lock explicitly scoped to the active tenant', async () => {
    const { rows } = await t.db.tenant(a, (tx) =>
      tx.execute<{ definition: string }>(sql`
        select pg_get_functiondef('public.link_click_recipient(uuid,uuid)'::regprocedure) as definition
      `),
    );
    expect(rows[0]?.definition).toMatch(
      /r\.workspace_id\s*=\s*nullif\(current_setting\('app\.workspace_id', true\), ''\)::uuid/i,
    );
    expect(rows[0]?.definition).toMatch(/for share/i);
  });

  it('holds a slug against every other workspace, retired or not', async () => {
    await t.db.tenant(a, (tx) =>
      tx
        .update(schema.linkSlugs)
        .set({ retiredAt: new Date() })
        .where(eq(schema.linkSlugs.slug, 'spring-meetup')),
    );
    await expectDbError(
      t.db.tenant(b, async (tx) => {
        const [link] = await tx
          .insert(schema.trackedLinks)
          .values({
            host,
            slug: 'spring-meetup',
            targetUrl: 'https://elsewhere.test/',
            channel: 'email',
            source: 'ocmgr',
            utmSource: 'ocmgr',
            utmMedium: 'email',
            utmContent: 'x',
            createdByType: 'user',
          })
          .returning({ id: schema.trackedLinks.id });
        await tx.insert(schema.linkSlugs).values({
          host,
          slug: 'spring-meetup',
          linkId: link?.id as string,
          kind: 'custom',
          createdByType: 'user',
        });
      }),
      /duplicate key/,
    );
  });

  it('refuses a random slug outside the alphabet and a slug moved to another link', async () => {
    await expectDbError(
      t.db.tenant(a, (tx) =>
        tx
          .insert(schema.linkSlugs)
          .values({ host, slug: 'abcdef1', linkId, kind: 'random', createdByType: 'user' }),
      ),
      /random slug|check constraint/,
    );
    await expectDbError(
      t.db.tenant(a, (tx) =>
        tx.execute(sql`update link_slugs set slug = 'other-slug' where slug = 'abcdefg'`),
      ),
      /permission denied|only retired_at/i,
    );
  });

  it('denies deletion and truncation of link history to the app', async () => {
    for (const statement of [
      sql`delete from link_slugs`,
      sql`delete from tracked_links`,
      sql`delete from link_clicks`,
      sql`delete from link_recipients`,
      sql`delete from activity_attributions`,
      sql`truncate link_clicks`,
      sql`update link_clicks set identity_id = null`,
      sql`update activity_attributions set utm_content = null`,
      sql`insert into link_click_days(link_id, day, clicks) values (${linkId}, current_date, 1)`,
    ]) {
      await expectDbError(
        t.db.tenant(a, (tx) => tx.execute(statement)),
        /permission denied|immutable/,
      );
    }
  });

  it('lets only the redactor clear an identity, once', async () => {
    const stamp = new Date('2026-11-05T12:00:00Z');
    await t.db.redactor(a, async (tx) => {
      await tx
        .update(schema.linkClicks)
        .set({ identityId: null, redactedAt: stamp })
        .where(eq(schema.linkClicks.linkId, linkId));
      await tx
        .update(schema.linkRecipients)
        .set({ identityId: null, redactedAt: stamp })
        .where(eq(schema.linkRecipients.id, recipientId));
      // Names no ad network, as a process from before the column does.
      await tx
        .update(schema.activityAttributions)
        .set({ utmContent: null, referrerHost: null, redactedAt: stamp })
        .where(eq(schema.activityAttributions.activityEventId, activityId));
    });
    const [click] = await t.db.tenant(a, (tx) => tx.select().from(schema.linkClicks));
    expect(click?.identityId).toBeNull();
    expect(click?.redactedAt?.toISOString()).toBe(stamp.toISOString());
    const [attribution] = await t.db.tenant(a, (tx) =>
      tx.select().from(schema.activityAttributions),
    );
    expect(attribution).toMatchObject({ adNetwork: null, redactedAt: stamp });
    await expectDbError(
      t.db.redactor(a, (tx) =>
        tx
          .update(schema.linkRecipients)
          .set({ identityId, redactedAt: null })
          .where(eq(schema.linkRecipients.id, recipientId)),
      ),
      /immutable|check constraint/i,
    );
  });

  it('resolves (host, slug) before a tenant is known, for the sweeper only', async () => {
    const rows = await t.db.sweeper((tx) =>
      tx.execute<{ workspace_id: string; link_id: string; current_slug: string }>(
        sql`select workspace_id, link_id, current_slug from resolve_tracked_link(${host}, ${'spring-meetup'})`,
      ),
    );
    expect(rows.rows).toEqual([{ workspace_id: a, link_id: linkId, current_slug: 'abcdefg' }]);
    const none = await t.db.sweeper((tx) =>
      tx.execute(sql`select * from resolve_tracked_link(${host}, ${'no-such-slug'})`),
    );
    expect(none.rows).toEqual([]);
    await expectDbError(
      t.db.tenant(b, (tx) =>
        tx.execute(sql`select * from resolve_tracked_link(${host}, ${'abcdefg'})`),
      ),
      /permission denied/,
    );
  });

  /*
   * Migration 0236: the 13-month retention is the sweeper's alone, and only
   * for anonymous clicks past the cutoff. A personal click goes with its
   * member; a younger one stays; the totals are insert-only.
   */
  it('lets only the sweeper remove anonymous clicks older than 13 months', async () => {
    await t.db.tenant(a, async (tx) => {
      await tx.execute(sql`insert into link_clicks (link_id, via, ua_class, clicked_at)
        values (${linkId}::uuid, 'link', 'browser', now() - interval '14 months'),
               (${linkId}::uuid, 'link', 'browser', now() - interval '12 months')`);
      // Personal, through a recipient the redactor has already erased above:
      // still not anonymous, so still not the sweeper's.
      await tx.execute(sql`insert into link_clicks (link_id, via, ua_class, recipient_id, clicked_at)
        values (${linkId}::uuid, 'link', 'browser', ${recipientId}::uuid, now() - interval '14 months')`);
    });
    const count = () =>
      t.db.tenant(a, async (tx) => {
        const rows = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from link_clicks`,
        );
        return rows.rows[0]?.n;
      });
    const before = await count();
    // The app may not, whatever the age.
    await expectDbError(
      t.db.tenant(a, (tx) =>
        tx.execute(sql`delete from link_clicks where clicked_at < now() - interval '13 months'`),
      ),
      /permission denied/,
    );
    // The sweeper sees, and removes, exactly the one old anonymous click.
    const removed = await t.db.sweeper((tx) =>
      tx.execute<{ id: string }>(sql`delete from link_clicks returning id`),
    );
    expect(removed.rows).toHaveLength(1);
    expect(await count()).toBe((before ?? 0) - 1);
    // Never a referrer, a token or an identity, and never a total read back.
    for (const statement of [
      sql`select referrer_host from link_clicks`,
      sql`select identity_id from link_clicks`,
      sql`select * from link_click_days`,
    ])
      await expectDbError(
        t.db.sweeper((tx) => tx.execute(statement)),
        /permission denied/,
      );
    // A total only for a UTC day that closed before the cutoff.
    await expectDbError(
      t.db.sweeper((tx) =>
        tx.execute(sql`insert into link_click_days (workspace_id, link_id, day, clicks)
          values (${a}::uuid, ${linkId}::uuid, (now() - interval '12 months')::date, 1)`),
      ),
      /row-level security/,
    );
    await t.db.sweeper((tx) =>
      tx.execute(sql`insert into link_click_days (workspace_id, link_id, day, clicks, unique_visitors)
        values (${a}::uuid, ${linkId}::uuid, (now() - interval '14 months')::date, 1, 1)`),
    );
    const [day] = await t.db.tenant(a, (tx) => tx.select().from(schema.linkClickDays));
    expect(day?.clicks).toBe(1);
  });

  describe('marking a click suspect', () => {
    const click = (recipient: string | null, identity: string | null) =>
      t.db.tenant(a, async (tx) => {
        const [row] = await tx
          .insert(schema.linkClicks)
          .values({
            linkId,
            via: 'link',
            uaClass: 'browser',
            ...(recipient === null ? {} : { recipientId: recipient }),
            ...(identity === null ? {} : { identityId: identity }),
          })
          .returning({ id: schema.linkClicks.id });
        return row?.id as string;
      });

    it('is the one change the app may make to a click, and only once', async () => {
      const id = await click(recipientId, identityId);
      await t.db.tenant(a, (tx) =>
        tx
          .update(schema.linkClicks)
          .set({ suspect: 'shared_token' })
          .where(eq(schema.linkClicks.id, id)),
      );
      await expectDbError(
        t.db.tenant(a, (tx) =>
          tx
            .update(schema.linkClicks)
            .set({ suspect: 'another' })
            .where(eq(schema.linkClicks.id, id)),
        ),
        /may only be marked suspect, once/,
      );
      const other = await click(recipientId, identityId);
      await expectDbError(
        t.db.tenant(a, (tx) =>
          tx.execute(
            sql`update link_clicks set suspect = 'x', identity_id = null where id = ${other}::uuid`,
          ),
        ),
        /permission denied|marked suspect/,
      );
      await expectDbError(
        t.db.tenant(a, (tx) =>
          tx.execute(sql`update link_clicks set suspect = null where id = ${other}::uuid`),
        ),
        /may only be marked suspect/,
      );
    });
  });

  describe('a click in flight during an erasure', () => {
    async function freshRecipient() {
      return t.db.tenant(a, async (tx) => {
        const [row] = await tx
          .insert(schema.linkRecipients)
          .values({
            linkId,
            tokenHash: createHash('sha256').update(randomUUID()).digest('hex'),
            identityId,
            batchId: randomUUID(),
          })
          .returning({ id: schema.linkRecipients.id });
        return row?.id as string;
      });
    }
    const insertClick = (tx: TenantTx, recipient: string) =>
      tx
        .insert(schema.linkClicks)
        .values({ linkId, via: 'link', uaClass: 'browser', recipientId: recipient, identityId })
        .returning({ id: schema.linkClicks.id, identityId: schema.linkClicks.identityId });
    const erase = (tx: TenantTx, recipient: string) =>
      tx.execute(sql`update link_recipients set identity_id = null, redacted_at = now()
        where id = ${recipient}::uuid`);
    const eraseClicks = (tx: TenantTx, recipient: string) =>
      tx.execute(sql`update link_clicks set identity_id = null, redacted_at = now()
        where recipient_id = ${recipient}::uuid and redacted_at is null`);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 100));

    it('is cleared by the erasure when it committed first', async () => {
      const recipient = await freshRecipient();
      let commit = () => {};
      const committing = new Promise<void>((resolve) => {
        commit = resolve;
      });
      let inserted = () => {};
      const hasInserted = new Promise<void>((resolve) => {
        inserted = resolve;
      });
      const clicking = t.db.tenant(a, async (tx) => {
        const [row] = await insertClick(tx, recipient);
        inserted();
        await committing;
        return row?.id as string;
      });
      await hasInserted;
      // The click holds the recipient's share lock, so the erasure waits for it.
      let erased = false;
      const erasing = t.db
        .redactor(a, async (tx) => {
          await erase(tx, recipient);
          await eraseClicks(tx, recipient);
        })
        .then(() => {
          erased = true;
        });
      await pause();
      expect(erased).toBe(false);
      commit();
      const id = await clicking;
      await erasing;
      const [row] = await t.db.tenant(a, (tx) =>
        tx.select().from(schema.linkClicks).where(eq(schema.linkClicks.id, id)),
      );
      expect(row).toMatchObject({ identityId: null, redactedAt: expect.any(Date) });
    });

    it('records no identity when it arrives during the erasure', async () => {
      const recipient = await freshRecipient();
      let commit = () => {};
      const committing = new Promise<void>((resolve) => {
        commit = resolve;
      });
      let cleared = () => {};
      const hasCleared = new Promise<void>((resolve) => {
        cleared = resolve;
      });
      const erasing = t.db.redactor(a, async (tx) => {
        await erase(tx, recipient);
        await eraseClicks(tx, recipient);
        cleared();
        await committing;
      });
      await hasCleared;
      // This read sees the identity: the erasure has not committed.
      let done = false;
      const clicking = t.db
        .tenant(a, async (tx) => {
          const [row] = await insertClick(tx, recipient);
          return row;
        })
        .then((row) => {
          done = true;
          return row;
        });
      await pause();
      expect(done).toBe(false);
      commit();
      await erasing;
      expect(await clicking).toMatchObject({ identityId: null });
    });
  });
});
