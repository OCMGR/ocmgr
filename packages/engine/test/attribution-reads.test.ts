/**
 * Attribution where people look (ADR 0046): a member's first link (conversions
 * oldest first) and own clicks, an organisation's links, and the link on
 * a feed row. All read through `identities`, so merges move them; none of it
 * appears while the switch is off.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listConversionAttributions, sweepAttributionPage } from '../src/attribution.js';
import { RequestRefusedError } from '../src/errors.js';
import { tagMember } from '../src/labels.js';
import { listMemberLinkClicks } from '../src/link-reads.js';
import { createTrackedLink, type LinkRuntime, linkRuntime } from '../src/links.js';
import { getOrganisation } from '../src/organisations.js';
import { listActivity } from '../src/query.js';

const user = { type: 'user', id: 'u1' } as const;
const ON = {
  OCMGR_LINKS: 'on',
  OCMGR_LINK_POOL_HOSTS: 'goto.community',
  OCMGR_PUBLIC_URL: 'https://ocmgr.example',
};
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function conversion(
  tx: TenantTx,
  connectionId: string,
  identityId: string,
  options: { type?: string; at: Date; reported?: Record<string, string> },
): Promise<string> {
  const [row] = await tx
    .insert(schema.activityEvents)
    .values({
      connectionId,
      externalId: randomUUID(),
      identityId,
      type: options.type ?? 'form_submitted',
      occurredAt: options.at,
    })
    .returning({ id: schema.activityEvents.id });
  const id = row?.id as string;
  if (options.reported)
    await tx
      .insert(schema.activityAttributions)
      .values({ activityEventId: id, ...options.reported });
  return id;
}

async function click(
  tx: TenantTx,
  linkId: string,
  identityId: string,
  at: Date,
  ua: 'browser' | 'bot' | 'preview' | 'scanner' = 'browser',
): Promise<string> {
  const [recipient] = await tx
    .insert(schema.linkRecipients)
    .values({
      linkId,
      tokenHash: randomBytes(32).toString('hex'),
      identityId,
      batchId: randomUUID(),
    })
    .returning({ id: schema.linkRecipients.id });
  const [row] = await tx
    .insert(schema.linkClicks)
    .values({
      linkId,
      via: 'link',
      recipientId: recipient?.id as string,
      identityId,
      uaClass: ua,
      clickedAt: at,
    })
    .returning({ id: schema.linkClicks.id });
  return row?.id as string;
}

async function refusal(promise: Promise<unknown>): Promise<RequestRefusedError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RequestRefusedError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

function utmsOf(finalUrl: string): Record<string, string> {
  const params = new URL(finalUrl).searchParams;
  const out: Record<string, string> = {};
  for (const [key, field] of [
    ['utm_source', 'utmSource'],
    ['utm_medium', 'utmMedium'],
    ['utm_campaign', 'utmCampaign'],
    ['utm_content', 'utmContent'],
    ['utm_term', 'utmTerm'],
  ] as const) {
    const value = params.get(key);
    if (value !== null) out[field] = value;
  }
  return out;
}

describe.skipIf(databaseUrl() === null)(
  'attribution on member, organisation and feed reads',
  () => {
    let t: TestDatabase;
    let on: LinkRuntime;
    let off: LinkRuntime;
    let before: string | undefined;

    beforeAll(async () => {
      before = process.env.OCMGR_LINKS;
      process.env.OCMGR_LINKS = 'on';
      t = await freshDatabase();
      on = linkRuntime(t.db, ON);
      off = linkRuntime(t.db, { OCMGR_PUBLIC_URL: 'https://ocmgr.example' });
    });
    afterAll(async () => {
      if (before === undefined) delete process.env.OCMGR_LINKS;
      else process.env.OCMGR_LINKS = before;
      await t?.close();
    });

    /** One newsletter link; Ada clicks it on one account and registers on another. */
    async function seed(withExact = true) {
      const ws = await seedWorkspace(t.system);
      const link = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/join',
          channel: 'newsletter',
          campaign: 'october',
          content: 'issue-12',
        },
        user,
        on,
      );
      await t.superuser.query(
        "update tracked_links set created_at = now() - interval '2 days' where id = $1",
        [link.id],
      );
      const now = Date.now();
      const ids = await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, 'github');
        const mail = await seedIdentity(tx, connectionId);
        const form = await seedIdentity(tx, connectionId);
        const browserClick = await click(tx, link.id, mail.id, new Date(now - 3 * HOUR));
        await click(tx, link.id, mail.id, new Date(now - 2 * HOUR), 'bot');
        await click(tx, link.id, mail.id, new Date(now - 2 * HOUR), 'preview');
        const inferred = await conversion(tx, connectionId, form.id, {
          at: new Date(now - HOUR),
        });
        const exact = withExact
          ? await conversion(tx, connectionId, form.id, {
              type: 'joined_community',
              at: new Date(now - DAY),
              reported: utmsOf(link.finalUrl),
            })
          : null;
        const plain = await conversion(tx, connectionId, form.id, {
          type: 'message',
          at: new Date(now - 30 * 60 * 1000),
        });
        return { connectionId, mail, form, browserClick, inferred, exact, plain };
      });
      return { ws, link, ...ids };
    }

    it('adds nothing to the feed and refuses the member clicks while links are off', async () => {
      const s = await seed();
      await t.db.tenant(s.ws, (tx) => sweepAttributionPage(tx, new Date()));
      await t.db.tenant(s.ws, async (tx) => {
        const page = await listActivity(tx, { memberId: s.form.memberId, links: off.settings });
        expect(page.events.length).toBe(3);
        for (const event of page.events) expect(event).not.toHaveProperty('attribution');
        const bare = await listActivity(tx, { memberId: s.form.memberId });
        for (const event of bare.events) expect(event).not.toHaveProperty('attribution');
      });
      const error = await refusal(
        t.db.tenant(s.ws, (tx) => listMemberLinkClicks(tx, { id: s.mail.memberId }, off.settings)),
      );
      expect(error.code).toBe('CONFIG');
      expect(error.hint).toContain('OCMGR_LINKS');
    });

    it('lists own clicks across merged accounts, never bots or previews, a page at a time', async () => {
      const s = await seed();
      // Before the merge the clicking account and the registering one are two people.
      const apart = await t.db.tenant(s.ws, (tx) =>
        listMemberLinkClicks(tx, { id: s.form.memberId }, on.settings),
      );
      expect(apart).toEqual({ clicks: [], nextCursor: null });
      const clicker = await t.db.tenant(s.ws, (tx) =>
        listMemberLinkClicks(tx, { id: s.mail.memberId }, on.settings),
      );
      expect(clicker.clicks.map((c) => c.id)).toEqual([s.browserClick]);

      // Merged, the click follows the account into the survivor, and the old id still answers.
      const { survivor, later } = await t.db.tenant(s.ws, async (tx) => {
        await linkPair(tx, s.mail.id, s.form.id);
        const later = await click(tx, s.link.id, s.form.id, new Date(Date.now() - 10 * 60 * 1000));
        return { survivor: await memberOf(tx, s.form.id), later };
      });
      const first = await t.db.tenant(s.ws, (tx) =>
        listMemberLinkClicks(tx, { id: survivor, limit: 1 }, on.settings),
      );
      expect(first.clicks).toMatchObject([
        { id: later, via: 'link', linkId: s.link.id, url: s.link.url, channel: 'newsletter' },
      ]);
      expect(first.nextCursor).not.toBeNull();
      const second = await t.db.tenant(s.ws, (tx) =>
        listMemberLinkClicks(
          tx,
          { id: survivor, limit: 1, cursor: first.nextCursor as string },
          on.settings,
        ),
      );
      expect(second.clicks.map((c) => c.id)).toEqual([s.browserClick]);
      expect(second.nextCursor).toBeNull();
      const other = survivor === s.mail.memberId ? s.form.memberId : s.mail.memberId;
      const followed = await t.db.tenant(s.ws, (tx) =>
        listMemberLinkClicks(tx, { id: other }, on.settings),
      );
      expect(followed.clicks.map((c) => c.id)).toEqual([later, s.browserClick]);
    });

    it('answers how a member first came: oldest attributed conversion, exact or inferred', async () => {
      const s = await seed();
      const survivor = await t.db.tenant(s.ws, async (tx) => {
        await linkPair(tx, s.mail.id, s.form.id);
        return memberOf(tx, s.form.id);
      });
      await t.db.tenant(s.ws, (tx) => sweepAttributionPage(tx, new Date()));
      const oldest = await t.db.tenant(s.ws, (tx) =>
        listConversionAttributions(
          tx,
          { member_id: survivor, sort: 'oldest', limit: 1 },
          on.settings,
        ),
      );
      expect(oldest.conversions).toMatchObject([
        {
          activityId: s.exact,
          type: 'joined_community',
          linkId: s.link.id,
          linkUrl: s.link.url,
          channel: 'newsletter',
          campaign: 'october',
          content: 'issue-12',
          basis: 'utm_link',
          exact: true,
        },
      ]);
      const next = await t.db.tenant(s.ws, (tx) =>
        listConversionAttributions(
          tx,
          { member_id: survivor, sort: 'oldest', limit: 1, cursor: oldest.nextCursor as string },
          on.settings,
        ),
      );
      expect(next.conversions).toMatchObject([
        { activityId: s.inferred, basis: 'member_time', exact: false },
      ]);
      // A cursor keeps the order it was made for.
      const error = await refusal(
        t.db.tenant(s.ws, (tx) =>
          listConversionAttributions(
            tx,
            { member_id: survivor, limit: 1, cursor: oldest.nextCursor as string },
            on.settings,
          ),
        ),
      );
      expect(error.code).toBe('USAGE');
      const newest = await t.db.tenant(s.ws, (tx) =>
        listConversionAttributions(tx, { member_id: survivor, limit: 1 }, on.settings),
      );
      expect(newest.conversions[0]?.activityId).toBe(s.inferred);
    });

    it('puts the credited link on conversion rows of the feed, and nothing on the rest', async () => {
      const s = await seed();
      await t.db.tenant(s.ws, (tx) => sweepAttributionPage(tx, new Date()));
      const page = await t.db.tenant(s.ws, (tx) =>
        listActivity(tx, { memberId: s.form.memberId, links: on.settings }),
      );
      const byId = new Map(page.events.map((e) => [e.id, e]));
      expect(byId.get(s.exact as string)?.attribution).toEqual({
        linkId: s.link.id,
        url: s.link.url,
        channel: 'newsletter',
        source: s.link.source,
        campaign: 'october',
        content: 'issue-12',
        basis: 'utm_link',
        exact: true,
      });
      expect(byId.get(s.plain)).not.toHaveProperty('attribution');
      // Not merged, so the inferred one has no answer: no click by this member.
      expect(byId.get(s.inferred)).not.toHaveProperty('attribution');
      // The feed never carries clicks.
      expect(page.events.map((e) => e.id).sort()).toEqual(
        [s.exact as string, s.inferred, s.plain].sort(),
      );
    });

    it("rolls up an organisation's links with the team left out unless team: true", async () => {
      const s = await seed();
      const { orgId, staff } = await t.db.tenant(s.ws, async (tx) => {
        const [org] = (
          await tx.execute<{ id: string }>(sql`insert into organisations(key,kind,name,domain)
          values ('domain:acme.example','email_domain','Acme','acme.example') returning id`)
        ).rows;
        const staff = await seedIdentity(tx, s.connectionId);
        await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
        await click(tx, s.link.id, staff.id, new Date(Date.now() - HOUR));
        // A bot "click" by a community member never counts as a person.
        const botOnly = await seedIdentity(tx, s.connectionId);
        await click(tx, s.link.id, botOnly.id, new Date(Date.now() - HOUR), 'scanner');
        for (const memberId of [s.mail.memberId, s.form.memberId, staff.memberId, botOnly.memberId])
          await tx
            .insert(schema.organisationMembers)
            .values({ organisationId: org?.id as string, memberId });
        return { orgId: org?.id as string, staff };
      });
      await t.db.tenant(s.ws, (tx) => sweepAttributionPage(tx, new Date()));
      const community = await t.db.tenant(s.ws, (tx) =>
        getOrganisation(tx, orgId, { team: false, links: on.settings }),
      );
      expect(community.links).toEqual([
        {
          linkId: s.link.id,
          url: s.link.url,
          channel: 'newsletter',
          source: s.link.source,
          campaign: 'october',
          content: 'issue-12',
          people: 1,
          conversions: 1,
        },
      ]);
      // Omitting team leaves the rollup a community count, as every headline number is.
      const unscoped = await t.db.tenant(s.ws, (tx) =>
        getOrganisation(tx, orgId, { links: on.settings }),
      );
      expect(unscoped.links?.[0]?.people).toBe(1);
      const withTeam = await t.db.tenant(s.ws, (tx) =>
        getOrganisation(tx, orgId, { team: true, links: on.settings }),
      );
      expect(withTeam.links?.[0]).toMatchObject({ people: 2, conversions: 1 });
      // A rollup about the organisation, not the page: the later pages do not repeat it.
      const first = await t.db.tenant(s.ws, (tx) =>
        getOrganisation(tx, orgId, { team: false, limit: 1, links: on.settings }),
      );
      expect(first.links).toHaveLength(1);
      expect(first.nextCursor).toBeDefined();
      const later = await t.db.tenant(s.ws, (tx) =>
        getOrganisation(tx, orgId, {
          team: false,
          limit: 1,
          cursor: first.nextCursor as string,
          links: on.settings,
        }),
      );
      expect(later).not.toHaveProperty('links');
      expect(staff.memberId).toBeTruthy();
      const offView = await t.db.tenant(s.ws, (tx) =>
        getOrganisation(tx, orgId, { links: off.settings }),
      );
      expect(offView).not.toHaveProperty('links');
    });
  },
);
