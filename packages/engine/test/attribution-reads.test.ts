/**
 * Attribution where people look (ADR 0046): a member's first link (conversions
 * oldest first) and own clicks, an organisation's links, and the link on
 * a feed row. All read through `identities`, so merges move them; none of it
 * appears while the switch is off.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { ATTRIBUTION_MODEL_VERSION } from '@ocmgr/core';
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
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  explainAttribution,
  getAttributionReport,
  listConversionAttributions,
  sweepAttributionPage,
} from '../src/attribution.js';
import { RequestRefusedError } from '../src/errors.js';
import { ingest } from '../src/ingest.js';
import { tagMember } from '../src/labels.js';
import { listMemberLinkClicks } from '../src/link-reads.js';
import { createTrackedLink, type LinkRuntime, linkRuntime } from '../src/links.js';
import { getOrganisation } from '../src/organisations.js';
import { getMember, listActivity } from '../src/query.js';
import { redactMember } from '../src/redact.js';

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

    it('says where a source reported a signup came from, when no link explains it', async () => {
      const s = await seed();
      const now = Date.now();
      const ids = await t.db.tenant(s.ws, async (tx) => {
        const luma = await seedConnection(tx, 'luma');
        const guest = await seedIdentity(tx, luma);
        const at = (days: number) => new Date(now - days * DAY);
        const registered = (days: number, reported?: Record<string, string>) =>
          conversion(tx, luma, guest.id, {
            type: 'event_registered',
            at: at(days),
            ...(reported ? { reported } : {}),
          });
        // Neither says anything a person could read, so neither is a source.
        await registered(9);
        await registered(8, { utmTerm: 'community' });
        const first = await registered(7, { utmSource: 'LinkedIn', utmCampaign: 'spring-launch' });
        await registered(6, { utmSource: 'linkedin', utmCampaign: 'spring-launch' });
        const ad = await registered(5, { adNetwork: 'google', utmCampaign: 'community-night' });
        await registered(4, { referrerHost: 'news.example' });
        return { guest, first, ad };
      });
      await t.superuser.query("update identities set source_kind = 'luma' where id = $1", [
        ids.guest.id,
      ]);
      await t.db.tenant(s.ws, (tx) => sweepAttributionPage(tx, new Date()));
      await t.db.tenant(s.ws, async (tx) => {
        const report = await getAttributionReport(tx, { by: 'link' }, on.settings);
        const none = { adNetwork: null, source: null, campaign: null };
        const luma = (conversions: number) => ({
          conversions,
          sources: [{ source: 'luma', conversions }],
        });
        expect(report.reported).toEqual([
          { ...none, source: 'linkedin', campaign: 'spring-launch', ...luma(2) },
          { ...none, adNetwork: 'google', campaign: 'community-night', ...luma(1) },
          { ...none, source: 'news.example', ...luma(1) },
        ]);
        expect(report.totals).toMatchObject({ conversions: 8, unattributed: 7, reported: 4 });
        expect(report.rows[0]).toMatchObject({
          key: s.link.id,
          label: s.link.url,
          link: { channel: 'newsletter', campaign: 'october', content: 'issue-12' },
          sources: [{ source: 'github', conversions: 1 }],
        });
        expect(report.rows.at(-1)).toMatchObject({
          attributed: false,
          sources: [
            { source: 'luma', conversions: 6 },
            { source: 'github', conversions: 1 },
          ],
        });
        // The one credited conversion is a join, which this scope leaves out.
        const signups = await getAttributionReport(
          tx,
          { by: 'link', types: 'events_and_forms' },
          on.settings,
        );
        expect(signups.totals).toMatchObject({ conversions: 7, utm_link: 0, reported: 4 });
        const github = await getAttributionReport(tx, { source: 'github' }, on.settings);
        expect(github.totals).toMatchObject({ conversions: 2, utm_link: 1, reported: 0 });
        const nowhere = await getAttributionReport(tx, { source: 'no-such' }, on.settings);
        expect(nowhere.totals.conversions).toBe(0);

        const member = await getMember(tx, ids.guest.memberId, { links: on.settings });
        expect(member.firstCameVia).toMatchObject({
          source: 'luma',
          reported: { ...none, source: 'linkedin', campaign: 'spring-launch' },
        });
        expect(member.firstCameVia).not.toHaveProperty('link');
        const clicked = await getMember(tx, s.form.memberId, { links: on.settings });
        expect(clicked.firstCameVia).toMatchObject({
          source: 'github',
          link: { linkId: s.link.id, basis: 'utm_link', exact: true },
        });
        expect(clicked.firstCameVia).not.toHaveProperty('reported');
        for (const options of [{}, { links: off.settings }])
          expect(await getMember(tx, ids.guest.memberId, options)).not.toHaveProperty(
            'firstCameVia',
          );

        const page = await listActivity(tx, { memberId: ids.guest.memberId, links: on.settings });
        const rows = new Map(page.events.map((e) => [e.id, e]));
        expect(page.events.filter((e) => e.reportedSource)).toHaveLength(4);
        expect(rows.get(ids.ad)?.reportedSource).toEqual({
          ...none,
          adNetwork: 'google',
          campaign: 'community-night',
        });
        const why = await explainAttribution(tx, { id: ids.ad }, on.settings);
        expect(why.reported).toMatchObject({ adNetwork: 'google', utmCampaign: 'community-night' });
      });
      // Erasure takes the network with the UTMs.
      await redactMember(t.db, s.ws, {
        memberId: ids.guest.memberId,
        actor: { type: 'system' },
        reason: 'erasure test',
      });
      const left = await t.superuser.query(
        'select 1 from activity_attributions where activity_event_id = $1 and (ad_network is not null or redacted_at is null)',
        [ids.ad],
      );
      expect(left.rowCount).toBe(0);
    });

    it('fills in an earlier Luma registration once, credits its link, and never an erased one', async () => {
      const s = await seed(false);
      const luma = await t.db.tenant(s.ws, (tx) => seedConnection(tx, 'luma'));
      const read = async (who: string, attribution?: Record<string, string>) => {
        const at = new Date(Date.now() - DAY).toISOString();
        return t.db.tenant(s.ws, async (tx) => {
          const ingestRunId = await seedIngestRun(tx, luma);
          return ingest(tx, {
            connectionId: luma,
            ingestRunId,
            fragments: [
              {
                source: 'luma',
                connectionId: luma,
                ingestRunId,
                externalId: who,
                field: 'name',
                value: `Guest ${who}`,
                observedAt: at,
                verified: false,
              },
            ],
            activities: [
              {
                source: 'luma',
                connectionId: luma,
                ingestRunId,
                externalId: `guest:${who}:registered`,
                identityExternalId: who,
                type: 'event_registered',
                occurredAt: at,
                payload: {},
                ...(attribution ? { attribution: { version: 1 as const, ...attribution } } : {}),
              },
            ],
          });
        });
      };
      const stored = async (who: string) =>
        (
          await t.superuser.query(
            `select a.id, i.member_id, aa.utm_campaign, aa.redacted_at from activity_events a
             join identities i on i.id = a.identity_id
             left join activity_attributions aa on aa.activity_event_id = a.id
             where a.connection_id = $1 and a.external_id = $2`,
            [luma, `guest:${who}:registered`],
          )
        ).rows[0];
      await read('ada');
      await read('eve');
      await read('grace');
      await redactMember(t.db, s.ws, {
        memberId: (await stored('grace')).member_id,
        actor: { type: 'system' },
        reason: 'erasure test',
      });
      expect((await stored('ada')).utm_campaign).toBeNull();
      // Imported long before the sweep's window.
      await t.superuser.query(
        "alter table activity_events disable trigger user; update activity_events set created_at = now() - interval '60 days' where connection_id = '" +
          luma +
          "'; alter table activity_events enable trigger user",
      );
      const again = await read('ada', utmsOf(s.link.finalUrl));
      expect(again.activityEvents).toBe(0);
      await read('grace', utmsOf(s.link.finalUrl));
      await read('ada', { utmSource: 'later', utmCampaign: 'later' });
      // Eve's registration was already credited, by inference, to another link.
      const other = await createTrackedLink(
        t.db,
        s.ws,
        { target_url: 'https://example.com/other', channel: 'print' },
        user,
        on,
      );
      await t.superuser.query(
        `insert into conversion_attributions (workspace_id, activity_event_id, link_id, basis, window_ms, model_version)
         select workspace_id, id, $2, 'member_time', 1000, $3 from activity_events where external_id = $1`,
        ['guest:eve:registered', other.id, ATTRIBUTION_MODEL_VERSION],
      );
      await read('eve', utmsOf(s.link.finalUrl));
      expect((await stored('ada')).utm_campaign).toBe('october');
      expect((await stored('grace'))?.utm_campaign ?? null).toBeNull();
      const swept = await t.db.tenant(s.ws, (tx) => sweepAttributionPage(tx, new Date()));
      expect(swept).toMatchObject({ resolved: 2, attributed: 2 });
      const eve = await t.superuser.query(
        'select link_id, basis from conversion_attributions where activity_event_id = $1',
        [(await stored('eve')).id],
      );
      expect(eve.rows).toEqual([{ link_id: s.link.id, basis: 'utm_link' }]);
      const ada = await stored('ada');
      const member = await t.db.tenant(s.ws, (tx) =>
        getMember(tx, ada.member_id, { links: on.settings }),
      );
      expect(member.firstCameVia).toMatchObject({ source: 'luma', link: { linkId: s.link.id } });
    });

    it('names a mapped source by its connection, leaves out cancellations and lists at most 100', async () => {
      const s = await seed(false);
      const calendly = await t.db.tenant(s.ws, async (tx) => {
        const connectionId = await seedConnection(tx, 'generic');
        await tx.execute(sql`update connections set config = '{"connector": "piece:calendly"}'
          where id = ${connectionId}`);
        const guest = await seedIdentity(tx, connectionId);
        const add = (type: string, utmCampaign: string) =>
          conversion(tx, connectionId, guest.id, {
            type,
            at: new Date(Date.now() - HOUR),
            reported: { utmSource: 'x', utmCampaign },
          });
        for (let n = 0; n < 103; n += 1) await add('event_registered', `c${n}`);
        return { guest, cancelled: await add('event_registration_cancelled', 'gone') };
      });
      await t.superuser.query("update identities set source_kind = 'generic' where id = $1", [
        calendly.guest.id,
      ]);
      await t.db.tenant(s.ws, async (tx) => {
        const report = await getAttributionReport(
          tx,
          { by: 'link', source: 'piece:calendly' },
          on.settings,
        );
        expect(report.totals).toMatchObject({ conversions: 103, unattributed: 103, reported: 103 });
        expect(report.reported).toHaveLength(100);
        expect(report.rows.at(-1)?.sources).toEqual([
          { source: 'piece:calendly', conversions: 103 },
        ]);
        const page = await listActivity(tx, {
          memberId: calendly.guest.memberId,
          limit: 200,
          links: on.settings,
        });
        const byId = new Map(page.events.map((e) => [e.id, e]));
        expect(page.events.filter((e) => e.reportedSource).length).toBeGreaterThan(90);
        expect(byId.get(calendly.cancelled) ?? {}).not.toHaveProperty('reportedSource');
      });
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
