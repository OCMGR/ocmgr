/**
 * The attribution resolver (ADR 0046), checked against a real database.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  applyJsonRecord,
  builtinCatalogueDir,
  loadCatalogue,
  mappingById,
} from '@ocmgr/connector-catalogue';
import { ATTRIBUTION_MODEL_VERSION, MEMBER_TIME_WINDOW_MS } from '@ocmgr/core';
import { createDb, lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { eq, type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CircleConfig } from '../../connectors/circle/src/config.js';
import { communityEvent as circleEvent, rsvp } from '../../connectors/circle/src/parse.js';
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
import { runQuery } from '../src/analytics.js';
import {
  ATTRIBUTION_PAGE,
  explainAttribution,
  getAttributionReport,
  listConversionAttributions,
  rebuildAttribution,
  reresolveActivities,
  reresolveAttributionFor,
  sweepAttributionPage,
} from '../src/attribution.js';
import { RequestRefusedError } from '../src/errors.js';
import { ingest } from '../src/ingest.js';
import { tagMember } from '../src/labels.js';
import { listMemberLinkClicks } from '../src/link-reads.js';
import {
  clearLinkClickSuspect,
  compactLinkClicks,
  recipientTokenHash,
  recordLinkClick,
} from '../src/link-redirect.js';
import {
  createTrackedLink,
  getTrackedLink,
  type LinkRuntime,
  linkRuntime,
  listLinkClicks,
  updateTrackedLink,
} from '../src/links.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { unmergeLink } from '../src/unmerge.js';

const user = { type: 'user', id: 'u1' } as const;
const ON = {
  OCMGR_LINKS: 'on',
  OCMGR_LINK_POOL_HOSTS: 'goto.community',
  OCMGR_PUBLIC_URL: 'https://ocmgr.example',
};
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

interface Reported {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
  clickToken?: string;
}

async function conversion(
  tx: TenantTx,
  connectionId: string,
  identityId: string,
  options: { type?: string; at: Date | SQL; threadRef?: string; reported?: Reported },
): Promise<string> {
  const [row] = await tx
    .insert(schema.activityEvents)
    .values({
      connectionId,
      externalId: randomUUID(),
      identityId,
      type: options.type ?? 'event_registered',
      occurredAt: options.at,
      ...(options.threadRef ? { threadRef: options.threadRef } : {}),
    })
    .returning({ id: schema.activityEvents.id });
  const id = row?.id as string;
  if (options.reported)
    await tx
      .insert(schema.activityAttributions)
      .values({ activityEventId: id, ...options.reported });
  return id;
}

async function personalClick(
  tx: TenantTx,
  linkId: string,
  identityId: string,
  at: Date | SQL,
  ua: 'browser' | 'bot' = 'browser',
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
  const [click] = await tx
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
  return click?.id as string;
}

async function anonymousClick(
  tx: TenantTx,
  linkId: string,
  at: Date,
  clickToken?: string,
): Promise<string> {
  const [click] = await tx
    .insert(schema.linkClicks)
    .values({ linkId, via: 'link', uaClass: 'browser', clickedAt: at, clickToken })
    .returning({ id: schema.linkClicks.id });
  return click?.id as string;
}

async function communityEvent(tx: TenantTx, connectionId: string, externalId: string) {
  const [row] = await tx
    .insert(schema.communityEvents)
    .values({
      connectionId,
      externalId,
      threadRef: `luma:event:${externalId}`,
      title: 'Berlin meetup',
      startsAt: new Date(Date.now() + 14 * DAY),
      venue: 'in_person',
      url: `https://lu.ma/${externalId}`,
      status: 'scheduled',
    })
    .returning({ id: schema.communityEvents.id, threadRef: schema.communityEvents.threadRef });
  return row as { id: string; threadRef: string };
}

/** The UTMs a link's final URL carries, as a source would report them back. */
function utmsOf(finalUrl: string): Reported {
  const params = new URL(finalUrl).searchParams;
  const pick = (key: string) => params.get(key) ?? undefined;
  return Object.fromEntries(
    Object.entries({
      utmSource: pick('utm_source'),
      utmMedium: pick('utm_medium'),
      utmCampaign: pick('utm_campaign'),
      utmContent: pick('utm_content'),
      utmTerm: pick('utm_term'),
    }).filter(([, v]) => v !== undefined),
  );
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

describe.skipIf(databaseUrl() === null)('attribution resolver', () => {
  let t: TestDatabase;
  let on: LinkRuntime;
  let before: string | undefined;

  beforeAll(async () => {
    // Ingest keeps attribution, and recompute re-resolves, only while it is on.
    before = process.env.OCMGR_LINKS;
    process.env.OCMGR_LINKS = 'on';
    t = await freshDatabase();
    on = linkRuntime(t.db, ON);
  });
  afterAll(async () => {
    if (before === undefined) delete process.env.OCMGR_LINKS;
    else process.env.OCMGR_LINKS = before;
    await t?.close();
  });

  const sweep = (ws: string, now = new Date()) =>
    t.db.tenant(ws, (tx) => sweepAttributionPage(tx, now));
  const storedFor = (ws: string, activityId: string) =>
    t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select()
        .from(schema.conversionAttributions)
        .where(eq(schema.conversionAttributions.activityEventId, activityId));
      return rows[0] ?? null;
    });

  it('refuses every read and the rebuild with CONFIG naming OCMGR_LINKS while off', async () => {
    const ws = await seedWorkspace(t.system);
    const off = linkRuntime(t.db, { OCMGR_PUBLIC_URL: 'https://ocmgr.example' }).settings;
    const calls = [
      () => t.db.tenant(ws, (tx) => getAttributionReport(tx, {}, off)),
      () => t.db.tenant(ws, (tx) => listConversionAttributions(tx, {}, off)),
      () => t.db.tenant(ws, (tx) => explainAttribution(tx, { id: randomUUID() }, off)),
      () => rebuildAttribution(t.db, ws, {}, off),
    ];
    for (const call of calls) {
      const error = await refusal(call());
      expect(error.code).toBe('CONFIG');
      expect(error.hint).toContain('OCMGR_LINKS');
    }
    expect(await t.db.tenant(ws, (tx) => reresolveAttributionFor(tx, [randomUUID()], {}))).toBe(0);
  });

  it('credits a Calendly NA campaign over a competing link with no campaign', async () => {
    const ws = await seedWorkspace(t.system);
    const fields = {
      target_url: 'https://calendly.com/acme/office-hours',
      channel: 'newsletter',
      utm_content: 'issue-12',
    } as const;
    await createTrackedLink(t.db, ws, fields, user, on);
    const link = await createTrackedLink(t.db, ws, { ...fields, campaign: 'NA' }, user, on);
    const mapping = mappingById('calendly', loadCatalogue(join(builtinCatalogueDir(), 'pieces')));
    const activityId = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const now = new Date().toISOString();
      const { activities } = applyJsonRecord(
        mapping,
        'booked',
        {
          uri: 'https://api.calendly.com/scheduled_events/EV-1/invitees/INV-1',
          name: 'Grace Hopper',
          created_at: now,
          tracking: Object.fromEntries(new URL(link.finalUrl).searchParams),
          ocmgr_parent: { id: 'EV-1', title: 'Office hours' },
        },
        { connectionId, ingestRunId, observedAt: now },
      );
      const result = await ingest(tx, { connectionId, ingestRunId, activities, fragments: [] });
      return result.activityEventIds[0];
    });
    if (!activityId) throw new Error('Expected one Calendly booking');
    await sweep(ws);
    expect(await storedFor(ws, activityId)).toMatchObject({
      linkId: link.id,
      basis: 'utm_link',
    });
  });

  it('attributes a Calendly booking made through a tracked link to it (utm_link)', async () => {
    const ws = await seedWorkspace(t.system);
    const link = await createTrackedLink(
      t.db,
      ws,
      {
        target_url: 'https://calendly.com/acme/office-hours',
        channel: 'newsletter',
        campaign: 'october',
        content: 'issue-12',
      },
      user,
      on,
    );
    await t.superuser.query(
      "update tracked_links set created_at = now() - interval '4 hours' where id = $1",
      [link.id],
    );
    // Calendly fills `tracking` from the booking page's URL: the link's final URL.
    const calendly = mappingById('calendly', loadCatalogue(join(builtinCatalogueDir(), 'pieces')));
    const params = new URL(link.finalUrl).searchParams;
    const mapped = applyJsonRecord(
      calendly,
      'invitees',
      {
        event: 'invitee.created',
        created_at: new Date().toISOString(),
        payload: {
          uri: 'https://api.calendly.com/scheduled_events/EV-1/invitees/INV-1',
          email: 'ada@example.com',
          name: 'Ada Lovelace',
          tracking: Object.fromEntries(
            ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'].map((k) => [
              k,
              params.get(k),
            ]),
          ),
          scheduled_event: {
            uri: 'https://api.calendly.com/scheduled_events/EV-1',
            name: 'Office hours',
          },
        },
      },
      { connectionId: 'c', ingestRunId: 'r', observedAt: new Date().toISOString() },
    );
    const booked = mapped.activities[0];
    expect(booked?.attribution?.utmContent).toBe(link.utm.content);
    const { connectionId, ingestRunId } = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      return { connectionId, ingestRunId: await seedIngestRun(tx, connectionId) };
    });
    await t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [],
        activities: [
          {
            ...(booked as NonNullable<typeof booked>),
            source: 'github',
            connectionId,
            ingestRunId,
          },
        ],
      }),
    );
    const [activity] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.type, 'event_registered')),
    );
    expect((await sweep(ws)).attributed).toBe(1);
    expect(await storedFor(ws, activity?.id as string)).toMatchObject({
      linkId: link.id,
      basis: 'utm_link',
      clickId: null,
      windowMs: null,
      modelVersion: ATTRIBUTION_MODEL_VERSION,
    });

    // With a personal click by the same member first, it is click-level.
    const grace = await t.db.tenant(ws, async (tx) => {
      const identity = await seedIdentity(tx, connectionId);
      const click = await personalClick(tx, link.id, identity.id, new Date(Date.now() - 3 * HOUR));
      const id = await conversion(tx, connectionId, identity.id, {
        at: new Date(Date.now() - HOUR),
        reported: utmsOf(link.finalUrl),
      });
      return { click, id };
    });
    await sweep(ws);
    expect(await storedFor(ws, grace.id)).toMatchObject({
      linkId: link.id,
      basis: 'utm_link',
      clickId: grace.click,
    });

    // A reported click token is exact and outranks the UTMs.
    const token = await t.db.tenant(ws, async (tx) => {
      const other = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/signup', channel: 'slack' },
        user,
        on,
      );
      const click = await anonymousClick(
        tx,
        other.id,
        new Date(Date.now() - 2 * HOUR),
        'AbCdEfGhIjKlMnOp',
      );
      const identity = await seedIdentity(tx, connectionId);
      const id = await conversion(tx, connectionId, identity.id, {
        type: 'form_submitted',
        at: new Date(Date.now() - HOUR),
        reported: { ...utmsOf(link.finalUrl), clickToken: 'AbCdEfGhIjKlMnOp' },
      });
      return { click, id, linkId: other.id };
    });
    await sweep(ws);
    expect(await storedFor(ws, token.id)).toMatchObject({
      linkId: token.linkId,
      basis: 'click_token',
      clickId: token.click,
    });
    const explained = await t.db.tenant(ws, (tx) =>
      explainAttribution(tx, { id: token.id }, on.settings),
    );
    expect(explained.steps.map((s) => [s.basis, s.outcome])).toEqual([
      ['click_token', 'matched'],
      ['utm_link', 'matched'],
      ['member_time', 'no_match'],
    ]);
    expect(explained.reported?.clickToken).toBe(true);
    expect(JSON.stringify(explained)).not.toContain('AbCdEfGhIjKlMnOp');
    expect(explained.stored?.basis).toBe('click_token');
  });

  it('attributes a Luma registration member_time only once two identities merge, and not after a split', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const luma = await seedIdentity(tx, connectionId);
      const slack = await seedIdentity(tx, connectionId);
      const event = await communityEvent(tx, connectionId, 'evt-berlin');
      return { connectionId, luma, slack, event };
    });
    const link = await createTrackedLink(
      t.db,
      ws,
      { target_url: 'https://lu.ma/evt-berlin', channel: 'slack', event_id: f.event.id },
      user,
      on,
    );
    const ids = await t.db.tenant(ws, async (tx) => {
      // The Slack identity clicked a personal link to the event two days before.
      const click = await personalClick(tx, link.id, f.slack.id, new Date(Date.now() - 2 * DAY));
      // The Luma registration reports nothing.
      const registration = await conversion(tx, f.connectionId, f.luma.id, {
        at: new Date(),
        threadRef: f.event.threadRef,
      });
      return { click, registration };
    });

    await sweep(ws);
    expect(await storedFor(ws, ids.registration)).toBeNull();

    // The matcher merges them; the profile recompute it sends re-resolves.
    const merged = await t.db.tenant(ws, async (tx) => {
      const result = await linkPair(tx, f.luma.id, f.slack.id);
      await recomputeProfiles(tx, [await memberOf(tx, f.luma.id)], { membershipChanged: true });
      return result;
    });
    expect(await storedFor(ws, ids.registration)).toMatchObject({
      linkId: link.id,
      basis: 'member_time',
      clickId: ids.click,
      windowMs: MEMBER_TIME_WINDOW_MS.event,
    });
    const listed = await t.db.tenant(ws, (tx) =>
      listConversionAttributions(tx, { event_id: f.event.id }, on.settings),
    );
    expect(listed.conversions).toMatchObject([
      {
        activityId: ids.registration,
        basis: 'member_time',
        exact: false,
        communityEventId: f.event.id,
      },
    ]);

    // A person splits them again: the inference goes with the merge.
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged.linkId, { by: user, reason: 'two people' }),
    );
    expect(await storedFor(ws, ids.registration)).toBeNull();
    const explained = await t.db.tenant(ws, (tx) =>
      explainAttribution(tx, { id: ids.registration }, on.settings),
    );
    expect(explained.steps.at(-1)).toMatchObject({ basis: 'member_time', outcome: 'no_match' });
  });

  it('attributes a Circle yes registration after a later withdrawal and excludes other RSVP rows', async () => {
    const ws = await seedWorkspace(t.system);
    const at = new Date(Date.now() + 3 * DAY).toISOString();
    const later = new Date(Date.parse(at) + HOUR).toISOString();
    const event = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'circle');
      const ctx = {
        connectionId,
        ingestRunId: await seedIngestRun(tx, connectionId),
        credentials: {},
        now: () => at,
        config: CircleConfig.parse({ communityId: '123', monthlyRequestBudget: 100 }),
      };
      const fact = circleEvent(ctx, {
        id: 5,
        name: 'Meetup',
        space: { community_id: 123 },
        starts_at: later,
      });
      if (!fact) throw new Error('missing Circle event fixture');
      const responses = new Map<string, string>();
      for (const [status, when] of [
        ['yes', at],
        ['no', later],
        ['maybe', later],
      ] as const) {
        const page = rsvp(
          ctx,
          { id: 1, event_id: 5, rsvp_status: status, rsvp_date: when },
          '30',
          '5',
        );
        if (!page) throw new Error('missing Circle RSVP fixture');
        const { activityEventIds } = await ingest(tx, { ...ctx, ...page, events: [fact] });
        const [id] = activityEventIds;
        if (!id) throw new Error('missing RSVP activity');
        responses.set(status, id);
      }
      const [row] = await tx.select().from(schema.communityEvents);
      const [identity] = await tx.select().from(schema.identities);
      if (!row || !identity) throw new Error('missing event or identity');
      const statusless = await conversion(tx, connectionId, identity.id, {
        at: new Date(at),
        type: 'event_rsvp',
        threadRef: row.threadRef,
      });
      const generic = await seedConnection(tx, 'generic');
      const foreign = await seedIdentity(tx, generic);
      const [otherSource] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: generic,
          identityId: foreign.id,
          externalId: 'rsvp',
          type: 'event_rsvp',
          payload: { rsvpStatus: 'yes' },
          threadRef: row.threadRef,
          occurredAt: new Date(at),
        })
        .returning();
      const yes = responses.get('yes');
      if (!yes || !otherSource) throw new Error('missing RSVP fixtures');
      responses.delete('yes');
      return {
        id: row.id,
        identityId: identity.id,
        yes,
        excluded: [statusless, otherSource.id, ...responses.values()],
      };
    });
    const link = await createTrackedLink(
      t.db,
      ws,
      {
        channel: 'email',
        target_url: 'https://example.com/meetup',
        event_id: event.id,
      },
      user,
      on,
    );
    await t.db.tenant(ws, (tx) =>
      personalClick(tx, link.id, event.identityId, new Date(Date.parse(at) - 2 * DAY)),
    );
    const report = () =>
      t.db.tenant(ws, (tx) => getAttributionReport(tx, { event_id: event.id }, on.settings));
    expect((await report()).totals).toMatchObject({ conversions: 1, unattributed: 1 });
    const roster = await runQuery(t.db, ws, {
      sql: 'select is_registered from analytics.event_rsvps',
    });
    expect(roster.rows).toEqual([{ is_registered: false }]);
    // A previously ingested registration lies outside the sweep's window; a full rebuild finds it.
    expect((await sweep(ws, new Date(Date.parse(at) + 8 * DAY))).resolved).toBe(0);
    expect(await rebuildAttribution(t.db, ws, { dry_run: true }, on.settings)).toMatchObject({
      conversions: 1,
      attributed: { member_time: 1 },
    });
    expect(await storedFor(ws, event.yes)).toBeNull();
    expect(await sweep(ws)).toMatchObject({ resolved: 1, attributed: 1 });
    expect(await rebuildAttribution(t.db, ws, {}, on.settings)).toMatchObject({
      conversions: 1,
      attributed: { member_time: 1 },
    });
    expect((await report()).totals).toMatchObject({
      conversions: 1,
      member_time: 1,
      unattributed: 0,
    });
    await t.db.tenant(ws, async (tx) => {
      const listed = await listConversionAttributions(tx, { event_id: event.id }, on.settings);
      expect(listed.conversions).toMatchObject([
        { activityId: event.yes, windowMs: MEMBER_TIME_WINDOW_MS.event },
      ]);
      const explained = await explainAttribution(tx, { id: event.yes }, on.settings);
      expect(explained).toMatchObject({
        conversion: true,
        stored: { linkId: link.id, basis: 'member_time' },
      });
      for (const id of event.excluded)
        expect(await explainAttribution(tx, { id }, on.settings)).toMatchObject({
          conversion: false,
          stored: null,
          steps: [],
        });
    });
  });

  it('follows the named account through merge and split for conversion lists and rebuilds', async () => {
    const ws = await seedWorkspace(t.system);
    const { conn, a, b } = await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      const a = await seedIdentity(tx, conn, { activity: 3 });
      const b = await seedIdentity(tx, conn);
      return { conn, a, b };
    });
    const link = await createTrackedLink(
      t.db,
      ws,
      { target_url: 'https://example.com/form', channel: 'email' },
      user,
      on,
    );
    const { own, other, merge } = await t.db.tenant(ws, async (tx) => {
      const report = { type: 'form_submitted', at: new Date(), reported: utmsOf(link.finalUrl) };
      const own = await conversion(tx, conn, b.id, report);
      const other = await conversion(tx, conn, a.id, report);
      const merge = await linkPair(tx, a.id, b.id);
      expect(await memberOf(tx, b.id)).toBe(a.memberId);
      return { own, other, merge };
    });
    const rebuild = () => rebuildAttribution(t.db, ws, { member_id: b.memberId }, on.settings);
    const listed = (id: string) =>
      t.db.tenant(ws, async (tx) =>
        (await listConversionAttributions(tx, { member_id: id }, on.settings)).conversions
          .map((c) => c.activityId)
          .sort(),
      );
    expect((await rebuild()).conversions).toBe(2);
    expect(await listed(b.memberId)).toEqual([own, other].sort());
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merge.linkId, { by: user, reason: 'two people' }),
    );
    expect((await rebuild()).conversions).toBe(1);
    expect(await listed(b.memberId)).toEqual([own]);
    expect(await listed(a.memberId)).toEqual([other]);
    expect(await listed(randomUUID())).toEqual([]);
  });

  it('never attributes a conversion to an anonymous click, however close', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const person = await seedIdentity(tx, connectionId);
      const event = await communityEvent(tx, connectionId, 'evt-anon');
      return { connectionId, person, event };
    });
    const link = await createTrackedLink(
      t.db,
      ws,
      { target_url: 'https://lu.ma/evt-anon', channel: 'social', event_id: f.event.id },
      user,
      on,
    );
    const ids = await t.db.tenant(ws, async (tx) => {
      const at = new Date();
      await anonymousClick(tx, link.id, new Date(at.getTime() - 60_000));
      // A bot's personal-looking click is not read either.
      await personalClick(tx, link.id, f.person.id, new Date(at.getTime() - 120_000), 'bot');
      return conversion(tx, f.connectionId, f.person.id, { at, threadRef: f.event.threadRef });
    });
    expect((await sweep(ws)).attributed).toBe(0);
    expect(await storedFor(ws, ids)).toBeNull();
    const rebuilt = await rebuildAttribution(t.db, ws, {}, on.settings);
    expect(rebuilt).toMatchObject({ conversions: 1, unattributed: 1 });
  });

  it('ends the rolling report and Signup Sources at now, including both linked and unlinked conversions', async () => {
    const ws = await seedWorkspace(t.system);
    const link = await createTrackedLink(
      t.db,
      ws,
      { target_url: 'https://example.com/form', channel: 'newsletter', campaign: 'window' },
      user,
      on,
    );
    await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      const person = await seedIdentity(tx, conn);
      for (const age of [90 * DAY - HOUR, 90 * DAY + HOUR, -DAY]) {
        const at = new Date(Date.now() - age);
        const clickToken = randomBytes(12).toString('base64url');
        await anonymousClick(tx, link.id, new Date(at.getTime() - 60000), clickToken);
        await conversion(tx, conn, person.id, {
          type: 'form_submitted',
          at,
          reported: { clickToken },
        });
        await conversion(tx, conn, person.id, { type: 'form_submitted', at });
      }
    });
    await sweep(ws);
    for (const input of [
      {},
      {
        since: new Date(Date.now() - 90 * DAY).toISOString(),
        by: 'link' as const,
        types: 'events_and_forms' as const,
      },
    ]) {
      const report = await t.db.tenant(ws, (tx) => getAttributionReport(tx, input, on.settings));
      expect(report.totals).toMatchObject({ conversions: 2, click_token: 1, unattributed: 1 });
      expect(report.rows.find((row) => row.attributed)?.clicks).toBe(1);
    }
  });

  it('leaves the team out of reports unless asked, and the breakdown sums to the count', async () => {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    const link = await createTrackedLink(
      t.db,
      ws,
      { target_url: 'https://example.com/join', channel: 'newsletter', campaign: 'october' },
      user,
      on,
    );
    await t.superuser.query(
      "update tracked_links set created_at = now() - interval '4 days' where id = $1",
      [link.id],
    );
    const now = Date.now();
    await t.db.tenant(ws, async (tx) => {
      const exact = await seedIdentity(tx, connectionId);
      await conversion(tx, connectionId, exact.id, {
        type: 'joined_community',
        at: new Date(now - HOUR),
        reported: utmsOf(link.finalUrl),
      });
      const inferred = await seedIdentity(tx, connectionId);
      await personalClick(tx, link.id, inferred.id, new Date(now - 3 * HOUR));
      await conversion(tx, connectionId, inferred.id, {
        type: 'joined_community',
        at: new Date(now - HOUR),
      });
      // Outside the 24-hour window of a non-event conversion: unattributed.
      const late = await seedIdentity(tx, connectionId);
      await personalClick(tx, link.id, late.id, new Date(now - 3 * DAY));
      await conversion(tx, connectionId, late.id, {
        type: 'form_submitted',
        at: new Date(now - HOUR),
      });
      const staff = await seedIdentity(tx, connectionId);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      await personalClick(tx, link.id, staff.id, new Date(now - 2 * HOUR));
      await tx.insert(schema.linkClicks).values([
        { linkId: link.id, via: 'link', uaClass: 'bot' },
        { linkId: link.id, via: 'link', uaClass: 'preview' },
        { linkId: link.id, via: 'link', uaClass: 'scanner' },
        { linkId: link.id, via: 'link', uaClass: 'browser', suspect: 'many_recipients' },
      ]);
      await conversion(tx, connectionId, staff.id, {
        type: 'joined_community',
        at: new Date(now - HOUR),
        reported: utmsOf(link.finalUrl),
      });
    });
    await sweep(ws);

    const check = (report: Awaited<ReturnType<typeof getAttributionReport>>) => {
      const bases = report.rows.reduce(
        (sum, r) =>
          sum + r.conversions.click_token + r.conversions.utm_link + r.conversions.member_time,
        0,
      );
      const unattributed = report.rows.reduce((sum, r) => sum + r.unattributed, 0);
      expect(bases + unattributed).toBe(report.totals.conversions);
      expect(
        report.totals.click_token +
          report.totals.utm_link +
          report.totals.member_time +
          report.totals.unattributed,
      ).toBe(report.totals.conversions);
    };
    const community = await t.db.tenant(ws, (tx) => getAttributionReport(tx, {}, on.settings));
    check(community);
    expect(community.totals).toEqual({
      conversions: 3,
      click_token: 0,
      utm_link: 1,
      member_time: 1,
      unattributed: 1,
      reported: 0,
    });
    expect(community.rows[0]).toMatchObject({
      attributed: true,
      key: 'newsletter',
      clicks: 2,
      conversions: { click_token: 0, utm_link: 1, member_time: 1 },
    });
    expect(community.rows.at(-1)).toMatchObject({ attributed: false, key: null, unattributed: 1 });

    const withTeam = await t.db.tenant(ws, (tx) =>
      getAttributionReport(tx, { team: true, by: 'link' }, on.settings),
    );
    check(withTeam);
    expect(withTeam.totals.conversions).toBe(4);
    expect(withTeam.totals.utm_link).toBe(2);
    expect(withTeam.rows[0]).toMatchObject({
      key: link.id,
      label: link.url,
      clicks: 3,
    });

    const detail = await t.db.tenant(ws, (tx) =>
      getTrackedLink(tx, { id: link.id, team: true }, on),
    );
    expect(detail.counts.clicks).toBe(3);
    const raw = await t.db.tenant(ws, (tx) =>
      listLinkClicks(tx, { id: link.id, team: true, include_bots: true }, on),
    );
    expect(raw.clicks).toHaveLength(7);

    const listed = await t.db.tenant(ws, (tx) => listConversionAttributions(tx, {}, on.settings));
    expect(listed.conversions).toHaveLength(2);
    const listedTeam = await t.db.tenant(ws, (tx) =>
      listConversionAttributions(tx, { team: true, basis: 'utm_link', limit: 1 }, on.settings),
    );
    expect(listedTeam.conversions).toHaveLength(1);
    expect(listedTeam.nextCursor).not.toBeNull();
    const second = await t.db.tenant(ws, (tx) =>
      listConversionAttributions(
        tx,
        { team: true, basis: 'utm_link', cursor: listedTeam.nextCursor as string },
        on.settings,
      ),
    );
    expect(second.conversions).toHaveLength(1);
    expect(second.conversions[0]?.activityId).not.toBe(listedTeam.conversions[0]?.activityId);
  });

  it('rebuilds the stored answers, and a dry run writes nothing', async () => {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    const link = await createTrackedLink(
      t.db,
      ws,
      { target_url: 'https://example.com/form', channel: 'email' },
      user,
      on,
    );
    const id = await t.db.tenant(ws, async (tx) => {
      const person = await seedIdentity(tx, connectionId);
      return conversion(tx, connectionId, person.id, {
        type: 'form_submitted',
        at: new Date(),
        reported: utmsOf(link.finalUrl),
      });
    });
    const dry = await rebuildAttribution(t.db, ws, { dry_run: true }, on.settings);
    expect(dry).toMatchObject({
      conversions: 1,
      attributed: { utm_link: 1 },
      dryRun: true,
    });
    expect(await storedFor(ws, id)).toBeNull();
    const real = await rebuildAttribution(t.db, ws, {}, on.settings);
    expect(real).toMatchObject({ conversions: 1, attributed: { utm_link: 1 }, dryRun: false });
    expect(await storedFor(ws, id)).toMatchObject({ basis: 'utm_link', linkId: link.id });
    // Rebuilding again finds the same answer and leaves it alone.
    const again = await rebuildAttribution(t.db, ws, {}, on.settings);
    expect(again.removed).toBe(0);
    expect(
      await t.db.tenant(ws, (tx) => tx.select().from(schema.conversionAttributions)),
    ).toHaveLength(1);
    const missing = await refusal(
      rebuildAttribution(t.db, ws, { member_id: randomUUID() }, on.settings),
    );
    expect(missing.code).toBe('NOT_FOUND');
  });

  describe('review 2026-11-06', () => {
    /** One workspace with a connection and one person in it. */
    const fixture = async () => {
      const ws = await seedWorkspace(t.system);
      const { connectionId, identityId, memberId } = await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, 'github');
        const identity = await seedIdentity(tx, connectionId);
        return {
          connectionId,
          identityId: identity.id,
          memberId: await memberOf(tx, identity.id),
        };
      });
      return { ws, connectionId, identityId, memberId };
    };

    it('resolves and reports each connection’s event separately when thread references coincide', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const { local, other } = await t.db.tenant(ws, async (tx) => {
        const local = await communityEvent(tx, connectionId, 'shared');
        const other = await communityEvent(tx, await seedConnection(tx), 'shared');
        return { local, other };
      });
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/shared', channel: 'email', event_id: other.id },
        user,
        on,
      );
      const { inferred, reported } = await t.db.tenant(ws, async (tx) => {
        await personalClick(tx, link.id, identityId, new Date(Date.now() - HOUR));
        const options = { at: new Date(), threadRef: local.threadRef };
        const inferred = await conversion(tx, connectionId, identityId, options);
        const reported = await conversion(tx, connectionId, identityId, {
          ...options,
          reported: utmsOf(link.finalUrl),
        });
        return { inferred, reported };
      });
      await sweep(ws);
      expect(await storedFor(ws, inferred)).toBeNull();
      const explained = await t.db.tenant(ws, (tx) =>
        explainAttribution(tx, { id: reported }, on.settings),
      );
      expect(explained.communityEventId).toBe(local.id);
      expect(explained.stored?.communityEventId).toBe(local.id);
      for (const [event, count] of [
        [local, 2],
        [other, 0],
      ] as const) {
        const { report, listed } = await t.db.tenant(ws, async (tx) => ({
          report: await getAttributionReport(tx, { event_id: event.id }, on.settings),
          listed: await listConversionAttributions(tx, { event_id: event.id }, on.settings),
        }));
        expect(report.totals.conversions).toBe(count);
        expect(listed.conversions.map((r) => r.activityId)).toEqual(count ? [reported] : []);
      }
    });

    it('counts only registrations when a generic source puts forms in the same event thread', async () => {
      const ws = await seedWorkspace(t.system);
      const { connectionId, event } = await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, 'generic');
        return { connectionId, event: await communityEvent(tx, connectionId, 'welcome') };
      });
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/welcome', channel: 'email', event_id: event.id },
        user,
        on,
      );
      await t.db.tenant(ws, async (tx) => {
        const activities = ['event_registered', 'form_submitted'].flatMap((type) =>
          [true, false].map((attributed) => ({
            source: 'generic' as const,
            connectionId,
            externalId: `${type}-${attributed}`,
            identityExternalId: 'guest',
            occurredAt: new Date().toISOString(),
            type,
            payload: { thread_ref: event.threadRef },
            ...(attributed
              ? { attribution: { version: 1 as const, ...utmsOf(link.finalUrl) } }
              : {}),
          })),
        );
        await ingest(tx, {
          connectionId,
          ingestRunId: await seedIngestRun(tx, connectionId),
          fragments: [],
          activities,
        });
      });
      await sweep(ws);
      const read = (filter: { event_id?: string; since?: string }) =>
        t.db.tenant(ws, async (tx) => ({
          totals: (await getAttributionReport(tx, filter, on.settings)).totals,
          types: (await listConversionAttributions(tx, filter, on.settings)).conversions
            .map((c) => c.type)
            .sort(),
        }));
      expect(await read({ event_id: event.id })).toMatchObject({
        totals: { conversions: 2, utm_link: 1, unattributed: 1 },
        types: ['event_registered'],
      });
      expect(await read({})).toMatchObject({
        totals: { conversions: 4, utm_link: 2, unattributed: 2 },
        types: ['event_registered', 'form_submitted'],
      });

      // A source can date a signup after now. The list for a period leaves it
      // out, as the report for that period does, and an event keeps it.
      const since = new Date(Date.now() - 86_400_000).toISOString();
      expect((await read({ since })).types).toEqual(['event_registered', 'form_submitted']);
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`update activity_events set occurred_at = now() + interval '2 days'
          where external_id = 'event_registered-true' and connection_id = ${connectionId}`),
      );
      expect(await read({ since })).toMatchObject({
        totals: { conversions: 3, utm_link: 1 },
        types: ['form_submitted'],
      });
      expect((await read({ since, event_id: event.id })).types).toEqual(['event_registered']);
    });

    it('repairs old stored answers after the model changes, outside the new-conversion window', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const remote = await t.db.tenant(ws, (tx) => communityEvent(tx, connectionId, 'shared'));
      const link = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/shared',
          channel: 'email',
          event_id: remote.id,
        },
        user,
        on,
      );
      const { wrong, valid } = await t.db.tenant(ws, async (tx) => {
        const otherId = await seedConnection(tx);
        const other = await communityEvent(tx, otherId, 'shared');
        const clickId = await personalClick(tx, link.id, identityId, new Date(Date.now() - HOUR));
        const at = new Date();
        const wrong = await conversion(tx, otherId, identityId, { at, threadRef: other.threadRef });
        const valid = await conversion(tx, connectionId, identityId, {
          at,
          threadRef: remote.threadRef,
        });
        for (const activityEventId of [wrong, valid]) {
          await tx.insert(schema.conversionAttributions).values({
            activityEventId,
            linkId: link.id,
            clickId,
            basis: 'member_time',
            windowMs: MEMBER_TIME_WINDOW_MS.event,
            modelVersion: 1,
          });
        }
        return { wrong, valid };
      });
      const afterWindow = new Date(Date.now() + 14 * DAY);
      expect(await sweep(ws, afterWindow)).toMatchObject({ resolved: 2, attributed: 1 });
      expect(await storedFor(ws, wrong)).toBeNull();
      expect(await storedFor(ws, valid)).toMatchObject({
        linkId: link.id,
        modelVersion: ATTRIBUTION_MODEL_VERSION,
      });
      expect(await sweep(ws, afterWindow)).toMatchObject({ resolved: 0, attributed: 0 });
    });

    it('moves inferred event credit on reassignment, including competing links and clearing', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const { a, b } = await t.db.tenant(ws, async (tx) => ({
        a: await communityEvent(tx, connectionId, 'first'),
        b: await communityEvent(tx, connectionId, 'second'),
      }));
      const make = (event_id: string) =>
        createTrackedLink(
          t.db,
          ws,
          { target_url: 'https://example.com/workshop', channel: 'email', event_id },
          user,
          on,
        );
      const original = await make(b.id);
      const edited = await make(a.id);
      const { first, second, fresh, exact, join } = await t.db.tenant(ws, async (tx) => {
        const guest = await seedIdentity(tx, connectionId);
        const at = sql`clock_timestamp()`;
        await personalClick(tx, original.id, identityId, at);
        await personalClick(tx, edited.id, identityId, at);
        await personalClick(tx, edited.id, guest.id, at);
        return {
          fresh: await conversion(tx, connectionId, guest.id, { at, threadRef: b.threadRef }),
          first: await conversion(tx, connectionId, identityId, { at, threadRef: a.threadRef }),
          second: await conversion(tx, connectionId, identityId, { at, threadRef: b.threadRef }),
          exact: await conversion(tx, connectionId, identityId, {
            at,
            threadRef: a.threadRef,
            reported: utmsOf(edited.finalUrl),
          }),
          join: await conversion(tx, connectionId, identityId, { at, type: 'joined_community' }),
        };
      });
      await sweep(ws);
      const move = { id: edited.id, event_id: b.id };
      await updateTrackedLink(t.db, ws, move, user, on, { dryRun: true });
      expect(await storedFor(ws, first)).toMatchObject({ linkId: edited.id, basis: 'member_time' });
      expect(await storedFor(ws, second)).toMatchObject({ linkId: original.id });
      expect(await storedFor(ws, fresh)).toBeNull();
      await updateTrackedLink(t.db, ws, move, user, on);
      expect(await storedFor(ws, fresh)).toMatchObject({ linkId: edited.id });
      expect(await storedFor(ws, first)).toBeNull();
      expect(await storedFor(ws, second)).toMatchObject({ linkId: edited.id });
      await updateTrackedLink(t.db, ws, { id: edited.id, event_id: null }, user, on);
      expect(await storedFor(ws, second)).toMatchObject({ linkId: original.id });
      expect(await storedFor(ws, fresh)).toBeNull();
      expect(await storedFor(ws, exact)).toMatchObject({ linkId: edited.id, basis: 'utm_link' });
      expect(await storedFor(ws, join)).toMatchObject({ linkId: edited.id, basis: 'member_time' });
      await sweep(ws);
      expect(await storedFor(ws, first)).toBeNull();
    });

    it('credits the most recent eligible click within the conversion’s millisecond', async () => {
      const { ws, connectionId, identityId, memberId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/form', channel: 'email' },
        user,
        on,
      );
      const { before, inferred, reported } = await t.db.tenant(ws, async (tx) => {
        const at = (micros: number) =>
          sql`date_trunc('milliseconds', now()) + ${micros} * interval '1 microsecond'`;
        const before = await personalClick(tx, link.id, identityId, at(100));
        await personalClick(tx, link.id, identityId, at(300));
        const options = { type: 'form_submitted', at: at(200) };
        const inferred = await conversion(tx, connectionId, identityId, options);
        const reported = await conversion(tx, connectionId, identityId, {
          ...options,
          reported: utmsOf(link.finalUrl),
        });
        return { before, inferred, reported };
      });
      await sweep(ws);
      expect(await storedFor(ws, inferred)).toMatchObject({
        basis: 'member_time',
        clickId: before,
      });
      expect(await storedFor(ws, reported)).toMatchObject({ basis: 'utm_link', clickId: before });
      await t.db.tenant(ws, async (tx) => {
        const byLink = await listLinkClicks(tx, { id: link.id }, on);
        const byMember = await listMemberLinkClicks(tx, { id: memberId }, on.settings);
        const times = byLink.clicks.map((c) => c.clickedAt);
        expect(times).toEqual([
          expect.stringMatching(/\.\d{3}300Z$/),
          expect.stringMatching(/\.\d{3}100Z$/),
        ]);
        expect(byMember.clicks.map((c) => c.clickedAt)).toEqual(times);
        const report = await getAttributionReport(tx, { by: 'link', since: times[0] }, on.settings);
        expect(report.totals.conversions).toBe(0);
        expect(report.rows.find((r) => r.key === link.id)?.clicks).toBe(1);
      });
    });

    it('keeps a conversion on its link after the link’s labels are edited and rebuilt', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/signup',
          channel: 'newsletter',
          campaign: 'october',
          content: 'issue-12',
        },
        user,
        on,
      );
      const activityId = await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(),
          reported: utmsOf(link.finalUrl),
        }),
      );
      await sweep(ws);
      expect((await storedFor(ws, activityId))?.basis).toBe('utm_link');
      await updateTrackedLink(
        t.db,
        ws,
        { id: link.id, channel: 'slack', campaign: 'november', content: 'issue-13' },
        user,
        on,
      );
      const rebuilt = await rebuildAttribution(t.db, ws, {}, on.settings);
      expect(rebuilt.attributed.utm_link).toBe(1);
      expect(await storedFor(ws, activityId)).toMatchObject({
        linkId: link.id,
        basis: 'utm_link',
      });
    });

    it.each([
      ['', undefined],
      ['%20stage%20', 'stage'],
    ] as const)('matches a destination term of "%s" as reported by Luma', async (term, trimmed) => {
      const { ws, connectionId, identityId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: `https://example.com/conf?utm_term=${term}`,
          channel: 'email',
          utm_content: 'session',
        },
        user,
        on,
      );
      const record = () =>
        t.db.tenant(ws, (tx) =>
          conversion(tx, connectionId, identityId, {
            at: sql`clock_timestamp()`,
            reported: {
              utmSource: 'email',
              utmMedium: 'email',
              utmContent: 'session',
              ...(trimmed ? { utmTerm: trimmed } : {}),
            },
          }),
        );
      const first = await record();
      await updateTrackedLink(t.db, ws, { id: link.id, campaign: 'later' }, user, on);
      await sweep(ws);
      expect(await storedFor(ws, first)).toMatchObject({ linkId: link.id, basis: 'utm_link' });
      // Two links now send the same normalized tuple. Neither gets sole credit.
      await updateTrackedLink(t.db, ws, { id: link.id, campaign: null }, user, on);
      await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/other',
          channel: 'email',
          utm_content: 'session',
          ...(trimmed ? { utm_term: trimmed } : {}),
        },
        user,
        on,
      );
      const ambiguous = await record();
      await sweep(ws);
      expect(await storedFor(ws, ambiguous)).toBeNull();
    });

    it('keeps a pre-v7 override answer without granting new credit to the cleared campaign', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/t?utm_campaign=old',
          utm_policy: 'override',
          channel: 'email',
          utm_content: 'session',
        },
        user,
        on,
      );
      const [prior, later] = await t.db.tenant(ws, async (tx) => {
        const record = () =>
          conversion(tx, connectionId, identityId, {
            at: sql`clock_timestamp()`,
            reported: { ...utmsOf(link.finalUrl), utmCampaign: 'old' },
          });
        const id = await record();
        await tx
          .insert(schema.conversionAttributions)
          .values({ activityEventId: id, linkId: link.id, basis: 'utm_link', modelVersion: 6 });
        return [id, await record()] as const;
      });
      await sweep(ws);
      expect(await storedFor(ws, prior)).toMatchObject({
        linkId: link.id,
        modelVersion: ATTRIBUTION_MODEL_VERSION,
      });
      expect(await storedFor(ws, later)).toBeNull();
    });

    it('keeps a pre-v7 override answer for a visitor who clicked before the campaign was edited', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/t?utm_campaign=old',
          utm_policy: 'override',
          channel: 'email',
          utm_content: 'session',
        },
        user,
        on,
      );
      const record = () =>
        t.db.tenant(ws, async (tx) => {
          const id = await conversion(tx, connectionId, identityId, {
            at: sql`clock_timestamp()`,
            reported: { ...utmsOf(link.finalUrl), utmCampaign: 'old' },
          });
          await tx
            .insert(schema.conversionAttributions)
            .values({ activityEventId: id, linkId: link.id, basis: 'utm_link', modelVersion: 6 });
          return id;
        });
      await t.superuser.query(
        "update tracked_links set created_at = now() - interval '1 hour' where id = $1",
        [link.id],
      );
      await updateTrackedLink(t.db, ws, { id: link.id, campaign: 'spring' }, user, on);
      const carried = await record();
      const before = await record();
      await t.superuser.query(
        "update activity_events set occurred_at = now() - interval '2 hours' where id = $1",
        [before],
      );
      await sweep(ws);
      expect(await storedFor(ws, carried)).toMatchObject({
        linkId: link.id,
        modelVersion: ATTRIBUTION_MODEL_VERSION,
      });
      // The link did not exist yet, so nothing it sent can explain this one.
      expect(await storedFor(ws, before)).toBeNull();
    });

    it('checks full UTMs before a copied slug, including ties and stored v7 credit', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const common = {
        channel: 'newsletter' as const,
        target_url: 'https://example.com/event',
        campaign: 'first',
      };
      const base = await createTrackedLink(t.db, ws, { ...common, content: 'cover' }, user, on);
      const destination = new URL(base.finalUrl);
      destination.searchParams.delete('utm_campaign');
      const next = await createTrackedLink(
        t.db,
        ws,
        { ...common, target_url: destination.href, campaign: 'second' },
        user,
        on,
      );
      const override = await createTrackedLink(
        t.db,
        ws,
        { ...common, utm_content: `hero.${base.slug}` },
        user,
        on,
      );
      const identical = await createTrackedLink(
        t.db,
        ws,
        { ...common, utm_content: base.utm.content },
        user,
        on,
      );
      const cases = await t.db.tenant(ws, async (tx) => {
        const register = (reported: Reported) =>
          conversion(tx, connectionId, identityId, { at: sql`clock_timestamp()`, reported });
        const copied = await register(utmsOf(next.finalUrl));
        const tied = await register(utmsOf(identical.finalUrl));
        await tx.insert(schema.conversionAttributions).values(
          [copied, tied].map((activityEventId) => ({
            activityEventId,
            linkId: base.id,
            basis: 'utm_link' as const,
            modelVersion: 7,
          })),
        );
        return {
          copied,
          tied,
          custom: await register(utmsOf(override.finalUrl)),
          partial: await register({ utmContent: base.slug }),
        };
      });
      // These stored decisions must be revisited even outside the weekly lookback.
      await sweep(ws, new Date(Date.now() + 14 * DAY));
      expect(await storedFor(ws, cases.tied)).toBeNull();
      expect(await storedFor(ws, cases.copied)).toMatchObject({
        linkId: next.id,
        modelVersion: ATTRIBUTION_MODEL_VERSION,
      });
      await sweep(ws);
      expect(await storedFor(ws, cases.custom)).toMatchObject({ linkId: override.id });
      expect(await storedFor(ws, cases.partial)).toMatchObject({ linkId: base.id });
      expect(await storedFor(ws, cases.tied)).toBeNull();
      const explanation = await t.db.tenant(ws, (tx) =>
        explainAttribution(tx, { id: cases.tied }, on.settings),
      );
      expect(explanation.steps.find((s) => s.basis === 'utm_link')?.outcome).toBe('ambiguous');
      await rebuildAttribution(t.db, ws, {}, on.settings);
      expect(await storedFor(ws, cases.tied)).toBeNull();
      expect(await storedFor(ws, cases.copied)).toMatchObject({ linkId: next.id });
    });

    it('matches an overridden utm_content on the whole tuple, and only that', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/o', channel: 'email', utm_content: 'hero-banner' },
        user,
        on,
      );
      const [exact, renamed] = await t.db.tenant(ws, async (tx) => [
        await conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(),
          reported: utmsOf(link.finalUrl),
        }),
        await conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(),
          reported: { ...utmsOf(link.finalUrl), utmCampaign: 'something-else' },
        }),
      ]);
      await sweep(ws);
      expect((await storedFor(ws, exact as string))?.linkId).toBe(link.id);
      expect(await storedFor(ws, renamed as string)).toBeNull();
    });

    it('re-resolves on a membership change only, and writes nothing when nothing moved', async () => {
      const { ws, connectionId, identityId, memberId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/m', channel: 'email' },
        user,
        on,
      );
      const activityId = await t.db.tenant(ws, async (tx) => {
        await personalClick(tx, link.id, identityId, new Date(Date.now() - 2 * HOUR));
        return conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(),
        });
      });
      await sweep(ws);
      const before = await storedFor(ws, activityId);
      expect(before?.basis).toBe('member_time');

      const statements: string[] = [];
      const db = createDb(
        recording(t.pool, (query) => {
          statements.push(query);
        }),
      );
      const touching = () =>
        statements.filter((q) => /conversion_attributions|tracked_links/.test(q));

      // An inbound delivery or a backfill page: no attribution statement at all.
      await db.tenant(ws, (tx) => recomputeProfiles(tx, [memberId]));
      expect(touching()).toEqual([]);

      // A membership change reads, and leaves an unchanged answer alone.
      statements.length = 0;
      await db.tenant(ws, (tx) => recomputeProfiles(tx, [memberId], { membershipChanged: true }));
      expect(touching().length).toBeGreaterThan(0);
      expect(
        statements.filter((q) =>
          /^\s*(insert into|delete from)\s+"?conversion_attributions/i.test(q),
        ),
      ).toEqual([]);
      expect((await storedFor(ws, activityId))?.resolvedAt).toEqual(before?.resolvedAt);
    });

    it('lets two resolvers race over one conversion and converge', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/race', channel: 'email' },
        user,
        on,
      );
      const activityId = await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(),
          reported: utmsOf(link.finalUrl),
        }),
      );
      // The first holds its uncommitted answer while the second resolves the same
      // conversion, which is the merge landing mid-page on the sweep.
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let wrote = () => {};
      const written = new Promise<void>((resolve) => {
        wrote = resolve;
      });
      const first = t.db.tenant(ws, async (tx) => {
        await reresolveActivities(tx, [activityId]);
        wrote();
        await held;
      });
      await written;
      const second = t.db.tenant(ws, (tx) => reresolveActivities(tx, [activityId]));
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      await expect(Promise.all([first, second])).resolves.toBeDefined();
      expect((await storedFor(ws, activityId))?.linkId).toBe(link.id);
    });

    it('rechecks ambiguous UTM keys when links change between rebuild pages', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const input = {
        target_url: 'https://example.com/first',
        channel: 'email' as const,
        utm_content: 'shared-banner',
      };
      const first = await createTrackedLink(t.db, ws, input, user, on);
      const second = await createTrackedLink(
        t.db,
        ws,
        { ...input, target_url: 'https://example.com/second', campaign: 'different' },
        user,
        on,
      );
      const conversions = await t.db.tenant(ws, async (tx) => {
        const events = await tx
          .insert(schema.activityEvents)
          .values(
            Array.from({ length: ATTRIBUTION_PAGE + 1 }, () => ({
              connectionId,
              identityId,
              externalId: randomUUID(),
              type: 'form_submitted',
              occurredAt: new Date(Date.now() + HOUR),
            })),
          )
          .returning({ id: schema.activityEvents.id });
        await tx.insert(schema.activityAttributions).values(
          events.map(({ id }) => ({
            activityEventId: id,
            ...utmsOf(first.finalUrl),
          })),
        );
        return events.map((row) => row.id).sort();
      });
      const last = conversions.at(-1) as string;
      let edited = false;
      const db = {
        ...t.db,
        tenant: async <T>(workspaceId: string, fn: (tx: TenantTx) => Promise<T>) => {
          const result = await t.db.tenant(workspaceId, fn);
          if (!edited && (await storedFor(ws, conversions[0] as string))) {
            edited = true;
            await updateTrackedLink(t.db, ws, { id: second.id, campaign: null }, user, on);
          }
          return result;
        },
      };
      const rebuilt = await rebuildAttribution(db, ws, {}, on.settings);
      expect(edited).toBe(true);
      expect(rebuilt.attributed.utm_link).toBe(ATTRIBUTION_PAGE);
      expect(await storedFor(ws, last)).toBeNull();
    });

    it('pages a rebuild, one transaction per page', async () => {
      const { ws, connectionId, identityId } = await fixture();
      await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/page', channel: 'email' },
        user,
        on,
      );
      await t.db.tenant(ws, async (tx) => {
        for (let i = 0; i < ATTRIBUTION_PAGE + 5; i += 1)
          await tx.insert(schema.activityEvents).values({
            connectionId,
            externalId: randomUUID(),
            identityId,
            type: 'form_submitted',
            occurredAt: new Date(Date.now() - HOUR),
          });
      });
      let transactions = 0;
      const db = {
        ...t.db,
        tenant: <T>(workspaceId: string, fn: (tx: TenantTx) => Promise<T>) => {
          transactions += 1;
          return t.db.tenant(workspaceId, fn);
        },
      };
      const rebuilt = await rebuildAttribution(db, ws, {}, on.settings);
      expect(rebuilt.conversions).toBe(ATTRIBUTION_PAGE + 5);
      // Two pages and the stale sweep at the end.
      expect(transactions).toBe(3);
    });

    it('counts a conversion exactly once when a sweep commits during the report', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const read = () => t.db.tenant(ws, (tx) => getAttributionReport(tx, {}, on.settings));
      expect((await read()).totals.conversions).toBe(0);
      const link = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/snapshot',
          channel: 'email',
        },
        user,
        on,
      );
      await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(),
          reported: utmsOf(link.finalUrl),
        }),
      );
      let swept = false;
      const db = createDb(
        recording(t.pool, async (query) => {
          if (!swept && /with unlinked as/.test(query)) {
            swept = true;
            await sweep(ws);
          }
        }),
      );
      const report = await db.tenant(ws, (tx) => getAttributionReport(tx, {}, on.settings));
      expect(swept).toBe(true);
      expect(report.totals).toMatchObject({ conversions: 1, unattributed: 1, utm_link: 0 });
      expect((await read()).totals).toMatchObject({ conversions: 1, unattributed: 0, utm_link: 1 });
    });

    it('defaults an unfiltered report to a window it names, and keeps its sums', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/window', channel: 'email' },
        user,
        on,
      );
      await t.superuser.query(
        "update tracked_links set created_at = now() - interval '201 days' where id = $1",
        [link.id],
      );
      await t.db.tenant(ws, async (tx) => {
        for (const at of [new Date(Date.now() - HOUR), new Date(Date.now() - 200 * DAY)])
          await conversion(tx, connectionId, identityId, {
            type: 'form_submitted',
            at,
            reported: utmsOf(link.finalUrl),
          });
        await conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(Date.now() - HOUR),
        });
      });
      await rebuildAttribution(t.db, ws, {}, on.settings);
      const recent = await t.db.tenant(ws, (tx) => getAttributionReport(tx, {}, on.settings));
      expect(Date.now() - Date.parse(recent.since ?? '')).toBeCloseTo(90 * DAY, -6);
      expect(recent.totals).toMatchObject({ conversions: 2, utm_link: 1, unattributed: 1 });
      const all = await t.db.tenant(ws, (tx) =>
        getAttributionReport(
          tx,
          { since: new Date(Date.now() - 365 * DAY).toISOString() },
          on.settings,
        ),
      );
      expect(all.totals).toMatchObject({ conversions: 3, utm_link: 2, unattributed: 1 });
    });

    it('keeps conversion-only groups and omits bot-only groups across compaction', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const makeLink = (campaign: string) =>
        createTrackedLink(
          t.db,
          ws,
          { target_url: 'https://example.com', channel: 'email', campaign },
          user,
          on,
        );
      const bots = await makeLink('bots');
      const credited = await makeLink('credited');
      const day = '2020-01-10';
      await t.db.tenant(ws, async (tx) => {
        await tx.insert(schema.linkClicks).values({
          linkId: bots.id,
          via: 'link',
          uaClass: 'preview',
          clickedAt: new Date(`${day}T12:00:00Z`),
        });
        await conversion(tx, connectionId, identityId, {
          at: new Date(),
          reported: utmsOf(credited.finalUrl),
        });
      });
      await sweep(ws);
      const report = () =>
        t.db.tenant(ws, (tx) =>
          getAttributionReport(tx, { since: `${day}T00:00:00Z`, by: 'campaign' }, on.settings),
        );
      const before = await report();
      expect(before.rows.filter((r) => r.attributed)).toMatchObject([
        { key: 'credited', clicks: 0, conversions: { utm_link: 1 } },
      ]);
      await t.db.sweeper((tx) => compactLinkClicks(tx, day));
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.linkClickDays))).toMatchObject([
        { linkId: bots.id, clicks: 0, bots: 1 },
      ]);
      expect((await report()).rows).toEqual(before.rows);
    });

    it('preserves mixed-browser unique clicks across compaction and recipient erasure', async () => {
      const { ws, identityId, memberId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/cohorts',
          channel: 'email',
        },
        user,
        on,
      );
      const day = '2020-01-15';
      await t.db.tenant(ws, async (tx) => {
        const [recipient] = await tx
          .insert(schema.linkRecipients)
          .values({
            linkId: link.id,
            tokenHash: randomBytes(32).toString('hex'),
            identityId,
            batchId: randomUUID(),
          })
          .returning({ id: schema.linkRecipients.id });
        if (!recipient) throw new Error('missing recipient');
        const browser = createHash('sha256').update('same browser').digest('hex');
        // A QR visit, a recipient URL, then one repeat of each, all within 30 minutes.
        for (const [minute, token] of [
          ['00', false],
          ['05', true],
          ['10', false],
          ['15', true],
        ] as const) {
          await tx.insert(schema.linkClicks).values({
            linkId: link.id,
            via: token ? 'link' : 'qr',
            uaClass: 'browser',
            visitorDayHash: browser,
            clickedAt: new Date(`${day}T11:${minute}:00Z`),
            ...(token ? { recipientId: recipient.id, identityId } : {}),
          });
        }
      });
      const report = () =>
        t.db.tenant(ws, (tx) =>
          getAttributionReport(tx, { since: `${day}T00:00:00Z` }, on.settings),
        );
      const expected = { clicks: 4, uniqueClicks: 2 };
      expect((await report()).rows[0]).toMatchObject(expected);
      let compacted = false;
      const db = createDb(
        recording(t.pool, async (query) => {
          if (!compacted && query.includes('lag(c.clicked_at)')) {
            compacted = true;
            await t.db.sweeper((tx) => compactLinkClicks(tx, day));
          }
        }),
      );
      const counts = () =>
        db.tenant(ws, (tx) => getTrackedLink(tx, { id: link.id }, on)).then((view) => view.counts);
      expect(await counts()).toMatchObject({ ...expected, scans: 2 });
      expect(compacted).toBe(true);
      expect(await counts()).toMatchObject({ ...expected, scans: 2 });
      expect((await report()).rows[0]).toMatchObject(expected);
      await redactMember(t.db, ws, { memberId, reason: 'erasure test', actor: { type: 'system' } });
      expect(await counts()).toMatchObject({ ...expected, scans: 2 });
      expect((await report()).rows[0]).toMatchObject(expected);
    });

    it('honours exact cutoffs before compaction and explains when a matching daily total crosses one', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const otherEvent = await t.db.tenant(ws, (tx) => communityEvent(tx, connectionId, 'other'));
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/older', channel: 'email' },
        user,
        on,
      );
      await t.db.tenant(ws, async (tx) => {
        for (const hour of ['09', '15'])
          await anonymousClick(tx, link.id, new Date(`2020-06-01T${hour}:00:00Z`));
        await personalClick(tx, link.id, identityId, new Date('2020-06-03T09:00:00Z'));
        await tx.insert(schema.linkClicks).values({
          linkId: link.id,
          via: 'link',
          uaClass: 'bot',
          clickedAt: new Date('2020-06-02T15:00:00Z'),
        });
      });
      const report = (since: string, event_id?: string) =>
        t.db.tenant(ws, (tx) => getAttributionReport(tx, { since, event_id }, on.settings));
      const noon = '2020-06-01T12:00:00Z';
      expect((await report(noon)).rows[0]).toMatchObject({ clicks: 2, uniqueClicks: 2 });
      for (const day of ['2020-06-01', '2020-06-02'])
        await t.db.sweeper((tx) => compactLinkClicks(tx, day));
      await expect(report(noon)).rejects.toMatchObject({ code: 'USAGE', hint: /UTC midnight/ });
      await expect(report('2020-06-01T00:00:00.000001Z')).rejects.toMatchObject({ code: 'USAGE' });
      const midnight = '2020-06-01T02:00:00+02:00';
      const whole = await report(midnight);
      expect(whole.since).toBe(midnight);
      expect(whole.rows[0]).toMatchObject({ clicks: 3, uniqueClicks: 3 });
      expect((await report('2020-06-02T12:00:00Z')).rows[0]).toMatchObject({ clicks: 1 });
      expect((await report(noon, otherEvent.id)).rows).toHaveLength(1);
    });

    it('pages conversions and clicks without skipping rows in one millisecond', async () => {
      const { ws, connectionId, identityId, memberId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/ms', channel: 'email' },
        user,
        on,
      );
      const stamp = (offset: number) =>
        sql`'2026-10-01T10:00:00.123000Z'::timestamptz + ${`${offset} microseconds`}::interval`;
      await t.db.tenant(ws, async (tx) => {
        const [recipient] = await tx
          .insert(schema.linkRecipients)
          .values({
            linkId: link.id,
            tokenHash: randomBytes(32).toString('hex'),
            identityId,
            batchId: randomUUID(),
          })
          .returning({ id: schema.linkRecipients.id });
        for (let i = 0; i < 6; i += 1) {
          const at = stamp(i * 100) as unknown as Date;
          await tx.insert(schema.linkClicks).values({
            linkId: link.id,
            via: 'link',
            recipientId: recipient?.id as string,
            identityId,
            uaClass: 'browser',
            clickedAt: at,
          });
          const id = await conversion(tx, connectionId, identityId, {
            type: 'form_submitted',
            at,
            reported: utmsOf(link.finalUrl),
          });
          await tx.insert(schema.conversionAttributions).values({
            activityEventId: id,
            linkId: link.id,
            basis: 'utm_link',
            modelVersion: 1,
          });
        }
      });
      for (const order of ['newest', 'oldest'] as const) {
        const seen = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await t.db.tenant(ws, (tx) =>
            listConversionAttributions(
              tx,
              { limit: 4, sort: order, ...(cursor ? { cursor } : {}) },
              on.settings,
            ),
          );
          for (const row of page.conversions) seen.add(row.activityId);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(seen.size, order).toBe(6);
      }
      const clicks = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await t.db.tenant(ws, (tx) =>
          listMemberLinkClicks(
            tx,
            { id: memberId, limit: 4, ...(cursor ? { cursor } : {}) },
            on.settings,
          ),
        );
        for (const row of page.clicks) clicks.add(row.id);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(clicks.size).toBe(6);
    });

    /** A token on a fresh link, and a way to open it from a network. */
    const tokenFixture = async (ws: string, identityId: string, path: string) => {
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: `https://example.com/${path}`, channel: 'email' },
        user,
        on,
      );
      const token = randomBytes(16).toString('base64url');
      const [recipient] = await t.db.tenant(ws, (tx) =>
        tx
          .insert(schema.linkRecipients)
          .values({
            linkId: link.id,
            tokenHash: recipientTokenHash(token),
            identityId,
            batchId: randomUUID(),
          })
          .returning({ id: schema.linkRecipients.id }),
      );
      const click = (tx: TenantTx, network: string, clickToken: string | null = null) =>
        recordLinkClick(tx, {
          linkId: link.id,
          via: 'link',
          tokenHash: recipientTokenHash(token),
          clickToken,
          referrerHost: null,
          uaClass: 'browser',
          visitorDayHash: createHash('sha256').update(`visitor-${network}`).digest('hex'),
          networkDayHash: createHash('sha256').update(network).digest('hex'),
        });
      const open = (network: string, token?: string) =>
        t.db.tenant(ws, (tx) => click(tx, network, token));
      return { link, click, open, recipientId: recipient?.id as string };
    };

    it('restores exact token credit across members and inferred recipient credit when clearing a shared day', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const { link, open } = await tokenFixture(ws, identityId, 'cross-member');
      const other = await t.db.tenant(ws, (tx) => seedIdentity(tx, connectionId));
      const token = randomBytes(12).toString('base64url');
      await open('home', token);
      await open('office');
      const [exact, inferred] = await t.db.tenant(
        ws,
        async (tx) =>
          [
            await conversion(tx, connectionId, other.id, {
              type: 'form_submitted',
              at: new Date(),
              reported: { ...utmsOf(link.finalUrl), clickToken: token },
            }),
            await conversion(tx, connectionId, identityId, {
              type: 'form_submitted',
              at: new Date(),
            }),
          ] as const,
      );
      await sweep(ws);
      expect((await storedFor(ws, exact))?.basis).toBe('click_token');
      expect((await storedFor(ws, inferred))?.basis).toBe('member_time');
      const third = await open('train');
      expect((await storedFor(ws, exact))?.basis).toBe('utm_link');
      expect(await storedFor(ws, inferred)).toBeNull();
      // The authorized runtime can have its own explicit configuration.
      const before = process.env.OCMGR_LINKS;
      try {
        process.env.OCMGR_LINKS = 'off';
        await clearLinkClickSuspect(
          t.db,
          ws,
          { id: link.id, click_id: third.id, reason: 'one owner' },
          user,
          on,
        );
      } finally {
        if (before === undefined) delete process.env.OCMGR_LINKS;
        else process.env.OCMGR_LINKS = before;
      }
      expect((await storedFor(ws, exact))?.basis).toBe('click_token');
      expect((await storedFor(ws, inferred))?.basis).toBe('member_time');
    });

    it('credits somebody else’s older conversion again when the clicker is erased', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const { link, open } = await tokenFixture(ws, identityId, 'erased-clicker');
      const other = await t.db.tenant(ws, (tx) => seedIdentity(tx, connectionId));
      const token = randomBytes(12).toString('base64url');
      await open('home', token);
      const [labelled, bare, own] = await t.db.tenant(
        ws,
        async (tx) =>
          [
            await conversion(tx, connectionId, other.id, {
              type: 'form_submitted',
              at: new Date(),
              reported: { ...utmsOf(link.finalUrl), clickToken: token },
            }),
            await conversion(tx, connectionId, other.id, {
              type: 'form_submitted',
              at: new Date(),
              reported: { clickToken: token },
            }),
            await conversion(tx, connectionId, identityId, {
              type: 'form_submitted',
              at: new Date(),
            }),
          ] as const,
      );
      await sweep(ws);
      expect((await storedFor(ws, labelled))?.basis).toBe('click_token');
      expect((await storedFor(ws, bare))?.basis).toBe('click_token');
      expect((await storedFor(ws, own))?.basis).toBe('member_time');
      const memberId = await t.db.tenant(ws, (tx) => memberOf(tx, identityId));
      await redactMember(t.db, ws, { memberId, reason: 'request', actor: user });
      // The labels the form reported still name the link; nothing names the click.
      expect(await storedFor(ws, labelled)).toMatchObject({
        linkId: link.id,
        basis: 'utm_link',
        clickId: null,
      });
      expect(await storedFor(ws, bare)).toBeNull();
      expect(await storedFor(ws, own)).toBeNull();
    });

    it('settles registrations when a link is moved to another event', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const [berlin, paris] = await t.db.tenant(
        ws,
        async (tx) =>
          [
            await communityEvent(tx, connectionId, `berlin-${randomUUID()}`),
            await communityEvent(tx, connectionId, `paris-${randomUUID()}`),
          ] as const,
      );
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://events.example/all', channel: 'newsletter', event_id: berlin.id },
        user,
        on,
      );
      const [toBerlin, toParis] = await t.db.tenant(ws, async (tx) => {
        await personalClick(tx, link.id, identityId, new Date(Date.now() - HOUR));
        const register = (threadRef: string) =>
          conversion(tx, connectionId, identityId, { at: new Date(), threadRef });
        return [await register(berlin.threadRef), await register(paris.threadRef)] as const;
      });
      await sweep(ws);
      const credited = async () => [
        (await storedFor(ws, toBerlin))?.linkId ?? null,
        (await storedFor(ws, toParis))?.linkId ?? null,
      ];
      expect(await credited()).toEqual([link.id, null]);
      await updateTrackedLink(t.db, ws, { id: link.id, event_id: paris.id }, user, on);
      expect(await credited()).toEqual([null, link.id]);
      await updateTrackedLink(t.db, ws, { id: link.id, event_id: null }, user, on);
      expect(await credited()).toEqual([null, null]);
      // The same as deciding everything afresh.
      expect((await rebuildAttribution(t.db, ws, {}, on.settings)).removed).toBe(0);
    });

    it('previews a move to another event while somebody else makes it', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const events = await t.db.tenant(ws, async (tx) => [
        await communityEvent(tx, connectionId, `one-${randomUUID()}`),
        await communityEvent(tx, connectionId, `two-${randomUUID()}`),
      ]);
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://events.example/all', channel: 'newsletter' },
        user,
        on,
      );
      await t.db.tenant(ws, async (tx) => {
        await personalClick(tx, link.id, identityId, new Date(Date.now() - HOUR));
        for (const event of events)
          for (let n = 0; n < 5; n++)
            await conversion(tx, connectionId, identityId, {
              at: new Date(),
              threadRef: event.threadRef,
            });
      });
      for (let round = 0; round < 12; round++) {
        const move = (n: number, dryRun: boolean) =>
          updateTrackedLink(
            t.db,
            ws,
            { id: link.id, event_id: events[(round + n) % 2]?.id as string },
            user,
            on,
            { dryRun },
          );
        await Promise.all([move(0, false), move(1, true), move(0, true)]);
      }
    });

    it('counts concurrent network arrivals on one recipient token', async () => {
      const { ws, identityId } = await fixture();
      const { click, open } = await tokenFixture(ws, identityId, 'concurrent-networks');
      await open('first');
      const signal = () => {
        let release = () => {};
        const ready = new Promise<void>((resolve) => {
          release = resolve;
        });
        return { ready, release };
      };
      const secondRecorded = signal();
      const commit = signal();
      const second = t.db.tenant(ws, async (tx) => {
        await click(tx, 'second');
        secondRecorded.release();
        await commit.ready;
      });
      await secondRecorded.ready;
      const thirdStarted = signal();
      const third = t.db.tenant(ws, (tx) => {
        thirdStarted.release();
        return click(tx, 'third');
      });
      await thirdStarted.ready;
      // Let the third request overlap the uncommitted second click.
      await new Promise((resolve) => setTimeout(resolve, 100));
      commit.release();
      await second;
      expect(await third).toMatchObject({ personal: false });
      const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.linkClicks));
      expect(rows.map((row) => row.suspect)).toEqual(Array(3).fill('shared_token'));
    });

    it('treats a token opened from three networks as nobody’s that day, and no longer', async () => {
      const { ws, connectionId, identityId, memberId } = await fixture();
      const { link, open, recipientId } = await tokenFixture(ws, identityId, 'forward');
      // Yesterday's click is the member's and stays so, whatever happens today.
      const yesterday = await t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .insert(schema.linkClicks)
          .values({
            linkId: link.id,
            via: 'link',
            recipientId,
            identityId,
            uaClass: 'browser',
            clickedAt: new Date(Date.now() - DAY),
          })
          .returning({ id: schema.linkClicks.id });
        return row?.id as string;
      });
      await open('home');
      await open('home');
      await open('office');
      const credited = await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(Date.now() + HOUR),
        }),
      );
      await sweep(ws, new Date());
      expect((await storedFor(ws, credited))?.basis).toBe('member_time');

      // The third network: today's clicks stop being evidence, and the answer that
      // cited one goes with them.
      expect(await open('stranger')).toMatchObject({ personal: false });
      const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.linkClicks));
      expect(rows).toHaveLength(5);
      expect(rows.filter((row) => row.suspect === 'shared_token')).toHaveLength(4);
      expect(rows.find((row) => row.id === yesterday)?.suspect).toBeNull();
      expect(await storedFor(ws, credited)).toBeNull();
      const clicks = await t.db.tenant(ws, (tx) =>
        listMemberLinkClicks(tx, { id: memberId }, on.settings),
      );
      expect(clicks.clicks.map((click) => click.id)).toEqual([yesterday]);
      const later = await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(Date.now() + 2 * HOUR),
        }),
      );
      await sweep(ws, new Date());
      expect(await storedFor(ws, later)).toBeNull();
      // The rest of the day is marked too, even from a network it has already seen.
      expect(await open('home')).toMatchObject({ personal: false });
      const view = await t.db.tenant(ws, (tx) => getTrackedLink(tx, { id: link.id }, on));
      expect(view.counts.clicks).toBe(1);
    });

    it('lets an owner or the operator clear a mark, with an audit row', async () => {
      const { ws, connectionId, identityId, memberId } = await fixture();
      const { link, open } = await tokenFixture(ws, identityId, 'clear');
      await open('home');
      await open('office');
      const credited = await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(Date.now() + HOUR),
        }),
      );
      await sweep(ws, new Date());
      const third = await open('train');
      expect(await storedFor(ws, credited)).toBeNull();

      const refused = await refusal(
        clearLinkClickSuspect(
          t.db,
          ws,
          { id: link.id, click_id: randomUUID(), reason: 'one person' },
          user,
          on,
        ),
      );
      expect(refused.code).toBe('NOT_FOUND');
      const dry = await clearLinkClickSuspect(
        t.db,
        ws,
        { id: link.id, click_id: third.id, reason: 'one person' },
        user,
        on,
        { dryRun: true },
      );
      expect(dry.cleared).toBe(3);
      expect(await storedFor(ws, credited)).toBeNull();

      const done = await clearLinkClickSuspect(
        t.db,
        ws,
        { id: link.id, click_id: third.id, reason: 'one person' },
        user,
        on,
      );
      expect(done.cleared).toBe(3);
      // Back as the member's, with the answer it had.
      expect((await storedFor(ws, credited))?.basis).toBe('member_time');
      const clicks = await t.db.tenant(ws, (tx) =>
        listMemberLinkClicks(tx, { id: memberId }, on.settings),
      );
      expect(clicks.clicks).toHaveLength(3);
      // Today is exempt, so the next network does not mark it straight back.
      expect(await open('cafe')).toMatchObject({ personal: true });
      const audit = await t.db.tenant(ws, (tx) =>
        tx.execute<{ reason: string; after: { cleared: number } }>(sql`select reason, after
          from audit_events where action = 'tracked_link.shared_token_cleared'`),
      );
      expect(audit.rows).toEqual([
        { reason: 'one person', after: expect.objectContaining({ cleared: 3 }) },
      ]);
      const again = await refusal(
        clearLinkClickSuspect(
          t.db,
          ws,
          { id: link.id, click_id: third.id, reason: 'again' },
          user,
          on,
        ),
      );
      expect(again.code).toBe('CONFLICT');
    });

    it('does not let scanners, previews or unknown agents count as networks', async () => {
      const { ws, identityId } = await fixture();
      const { link } = await tokenFixture(ws, identityId, 'scanners');
      const token = randomBytes(16).toString('base64url');
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.linkRecipients).values({
          linkId: link.id,
          tokenHash: recipientTokenHash(token),
          identityId,
          batchId: randomUUID(),
        }),
      );
      for (const [i, uaClass] of (
        ['scanner', 'preview', 'unknown', 'bot', 'unknown'] as const
      ).entries())
        await t.db.tenant(ws, (tx) =>
          recordLinkClick(tx, {
            linkId: link.id,
            via: 'link',
            tokenHash: recipientTokenHash(token),
            clickToken: null,
            referrerHost: null,
            uaClass,
            visitorDayHash: createHash('sha256').update(`v${i}`).digest('hex'),
            networkDayHash: createHash('sha256').update(`n${i}`).digest('hex'),
          }),
        );
      const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.linkClicks));
      expect(rows.filter((row) => row.suspect !== null)).toEqual([]);
    });

    it('leaves genuinely competing UTMs ambiguous, and repairs same-microsecond future credit without a surviving match', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const input = {
        target_url: 'https://example.com/first',
        channel: 'email' as const,
        utm_content: 'shared-banner',
      };
      const first = await createTrackedLink(t.db, ws, input, user, on);
      const other = await createTrackedLink(
        t.db,
        ws,
        { ...input, target_url: 'https://example.com/other' },
        user,
        on,
      );
      const base = new Date(Date.now() - HOUR).toISOString();
      // Two link births and a conversion share a millisecond, so Date precision
      // would incorrectly make the younger link eligible.
      await t.superuser.query(
        "update tracked_links set created_at = $1::timestamptz + case when id = $2 then interval '200 microseconds' else interval '800 microseconds' end where id = any($3::uuid[])",
        [base, first.id, [first.id, other.id]],
      );
      const at = (us: number) => sql`${base}::timestamptz + ${us} * interval '1 microsecond'`;
      const make = (tx: TenantTx, us: number) =>
        conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: at(us),
          reported: utmsOf(first.finalUrl),
        });
      const [impossible, single, ambiguous] = await t.db.tenant(ws, async (tx) => {
        const ids = [await make(tx, 100), await make(tx, 500), await make(tx, 900)];
        // Seed stale credit to a later link and an arbitrary competitor.
        for (const index of [0, 2])
          await tx.insert(schema.conversionAttributions).values({
            activityEventId: ids[index] as string,
            linkId: other.id,
            basis: 'utm_link',
            modelVersion: ATTRIBUTION_MODEL_VERSION - 1,
          });
        return ids;
      });
      await rebuildAttribution(t.db, ws, {}, on.settings);
      expect(await storedFor(ws, impossible as string)).toBeNull();
      expect((await storedFor(ws, single as string))?.linkId).toBe(first.id);
      expect(await storedFor(ws, ambiguous as string)).toBeNull();
      const explanation = await t.db.tenant(ws, (tx) =>
        explainAttribution(tx, { id: ambiguous as string }, on.settings),
      );
      expect(explanation.steps.find((s) => s.basis === 'utm_link')?.outcome).toBe('ambiguous');
      expect(explanation.occurredAt).toBe(base.replace('Z', '900Z'));
      const listed = await t.db.tenant(ws, (tx) => listConversionAttributions(tx, {}, on.settings));
      expect(listed.conversions).toMatchObject([
        { activityId: single, occurredAt: base.replace('Z', '500Z') },
      ]);
      const cutoff = { since: base.replace('Z', '5001Z') };
      const newer = await t.db.tenant(ws, (tx) =>
        listConversionAttributions(tx, cutoff, on.settings),
      );
      expect(newer.conversions).toEqual([]);
    });

    it.each(['rebuild', 'sweep'])(
      'removes future-campaign credit during %s when an earlier unknown interval has closed',
      async (repair) => {
        const { ws, connectionId, identityId } = await fixture();
        const link = await createTrackedLink(
          t.db,
          ws,
          {
            target_url: 'https://example.com/signup',
            channel: 'email',
            campaign: 'winter',
            utm_content: 'header',
          },
          user,
          on,
        );
        // Tied archived edits leave the original campaign uncertain up to this
        // timestamp. After both edits the URL is known to carry winter.
        await t.db.tenant(ws, (tx) =>
          tx.execute(sql`insert into audit_events(actor_type, action, subjects, "before", "after", created_at)
            values ('system','tracked_link.updated',jsonb_build_object('linkId',${link.id}::text),'{"utmCampaign":"spring"}','{"utmCampaign":"autumn"}',now()),
                   ('system','tracked_link.updated',jsonb_build_object('linkId',${link.id}::text),'{"utmCampaign":"autumn"}','{"utmCampaign":"winter"}',now())`),
        );
        const id = await t.db.tenant(ws, (tx) =>
          conversion(tx, connectionId, identityId, {
            at: sql`clock_timestamp()`,
            reported: { ...utmsOf(link.finalUrl), utmCampaign: 'summer' },
          }),
        );
        await updateTrackedLink(t.db, ws, { id: link.id, campaign: 'summer' }, user, on);
        // Seed stale credit that mistakes earlier uncertainty for evidence
        // about the later conversion.
        await t.db.tenant(ws, (tx) =>
          tx.insert(schema.conversionAttributions).values({
            activityEventId: id,
            linkId: link.id,
            basis: 'utm_link',
            modelVersion: 5,
          }),
        );
        const explain = () => t.db.tenant(ws, (tx) => explainAttribution(tx, { id }, on.settings));
        const before = await explain();
        expect(before.stored?.linkId).toBe(link.id);
        expect(before.steps.find((s) => s.basis === 'utm_link')?.outcome).toBe('no_match');
        if (repair === 'rebuild') await rebuildAttribution(t.db, ws, {}, on.settings);
        else
          expect(await sweep(ws, new Date(Date.now() + 14 * DAY))).toMatchObject({
            resolved: 1,
            attributed: 0,
          });
        expect((await explain()).stored).toBeNull();
      },
    );

    it('uses stored evidence when historical edits have no provable order', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/tied',
          channel: 'email',
          campaign: 'first',
          utm_content: 'banner',
        },
        user,
        on,
      );
      // Every instant here is the database's. The link's creation and the
      // audited edits are stamped by Postgres, so a conversion stamped by this
      // process's clock can land outside the link's lifetime whenever the two
      // clocks disagree by more than a few milliseconds (as Docker's VM clock
      // and the host's do), and then nothing matches at all.
      await t.superuser.query(
        "update tracked_links set created_at = now() - interval '4 hours' where id = $1",
        [link.id],
      );
      const prior = {
        type: 'form_submitted',
        at: sql`now() - interval '1 hour'`,
        reported: utmsOf(link.finalUrl),
      };
      const retained = await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, prior),
      );
      await sweep(ws);
      const lateImport = await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, prior),
      );
      // A retained archive may have collapsed edit timestamps. UUID ordering
      // cannot establish which change it recorded first.
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`update tracked_links set utm_campaign = 'third' where id = ${link.id}::uuid`,
        );
        await tx.execute(sql`insert into audit_events(actor_type, action, subjects, "before", "after", created_at)
          values ('system','tracked_link.updated',jsonb_build_object('linkId',${link.id}::text),'{"utmCampaign":"first"}','{"utmCampaign":"second"}',now()),
                 ('system','tracked_link.updated',jsonb_build_object('linkId',${link.id}::text),'{"utmCampaign":"second"}','{"utmCampaign":"third"}',now())`);
      });
      await rebuildAttribution(t.db, ws, {}, on.settings);
      expect((await storedFor(ws, retained))?.linkId).toBe(link.id);
      const explanation = await t.db.tenant(ws, (tx) =>
        explainAttribution(tx, { id: retained }, on.settings),
      );
      expect(explanation.steps.find((s) => s.basis === 'utm_link')).toMatchObject({
        outcome: 'matched',
        detail: expect.stringContaining('stored UTM attribution'),
      });
      expect(await storedFor(ws, lateImport)).toBeNull();
      const current = await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, {
          ...prior,
          at: sql`now()`,
          reported: { ...prior.reported, utmCampaign: 'third' },
        }),
      );
      await sweep(ws);
      expect((await storedFor(ws, current))?.linkId).toBe(link.id);
    });

    it('keeps a no-slug link’s answer after its campaign is edited, until erasure', async () => {
      const { ws, connectionId, identityId, memberId } = await fixture();
      const overridden = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/o',
          channel: 'email',
          campaign: 'october',
          utm_content: 'hero-banner',
        },
        user,
        on,
      );
      const own = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/t?utm_content=their-own',
          channel: 'email',
          campaign: 'october',
        },
        user,
        on,
      );
      const [a, b] = await t.db.tenant(ws, async (tx) => [
        await conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(),
          reported: utmsOf(overridden.finalUrl),
        }),
        await conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(),
          reported: utmsOf(own.finalUrl),
        }),
      ]);
      await sweep(ws);
      expect((await storedFor(ws, a as string))?.linkId).toBe(overridden.id);
      // The second conversion arrives only after the links have been edited.
      // Its event time still falls before the new link and those edits.
      const oldConversionAt = new Date();
      for (const link of [overridden, own])
        await updateTrackedLink(t.db, ws, { id: link.id, campaign: 'november' }, user, on);
      const later = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/reused',
          channel: 'email',
          campaign: 'october',
          utm_content: 'hero-banner',
        },
        user,
        on,
      );
      const [historical, current] = await t.db.tenant(ws, async (tx) => [
        await conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: oldConversionAt,
          reported: utmsOf(overridden.finalUrl),
        }),
        await conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(),
          reported: utmsOf(later.finalUrl),
        }),
      ]);
      // Seed an existing answer incorrectly assigned to the newer link.
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.conversionAttributions)
          .set({ linkId: later.id, modelVersion: ATTRIBUTION_MODEL_VERSION - 1 })
          .where(eq(schema.conversionAttributions.activityEventId, a as string)),
      );
      expect(await sweep(ws, new Date(Date.now() + 14 * DAY))).toMatchObject({
        resolved: 1,
        attributed: 1,
      });
      expect((await storedFor(ws, a as string))?.linkId).toBe(overridden.id);
      const rebuilt = await rebuildAttribution(t.db, ws, {}, on.settings);
      expect(rebuilt.attributed.utm_link).toBe(4);
      expect((await storedFor(ws, historical as string))?.linkId).toBe(overridden.id);
      expect((await storedFor(ws, current as string))?.linkId).toBe(later.id);
      expect((await storedFor(ws, a as string))?.linkId).toBe(overridden.id);
      expect((await storedFor(ws, b as string))?.linkId).toBe(own.id);
      await redactMember(t.db, ws, { memberId, reason: 'erasure test', actor: { type: 'system' } });
      await rebuildAttribution(t.db, ws, {}, on.settings);
      expect(await storedFor(ws, a as string)).toBeNull();
      expect(await storedFor(ws, b as string)).toBeNull();
    });

    it('credits a no-slug link for UTMs it sent before a later campaign edit', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        {
          target_url: 'https://example.com/spring',
          channel: 'email',
          campaign: 'spring',
          utm_content: 'banner',
        },
        user,
        on,
      );
      // Somebody clicks under "spring"; the owner then renames the campaign,
      // and the form they submit afterwards still carries the old UTMs.
      const clicked = utmsOf(link.finalUrl);
      await updateTrackedLink(t.db, ws, { id: link.id, campaign: 'summer' }, user, on);
      const id = await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(Date.now() + HOUR),
          reported: clicked,
        }),
      );
      await sweep(ws, new Date(Date.now() + 2 * HOUR));
      expect((await storedFor(ws, id as string))?.linkId).toBe(link.id);
    });

    it('does not restore a stale personal attribution after the click was marked shared', async () => {
      const { ws, connectionId, identityId } = await fixture();
      const { link, open, click } = await tokenFixture(ws, identityId, 'overlap-mark');
      await open('one');
      await open('two');
      const id = await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(Date.now() + HOUR),
        }),
      );
      let openSweep = () => {};
      const marked = new Promise<void>((resolve) => {
        openSweep = resolve;
      });
      let release = () => {};
      const commit = new Promise<void>((resolve) => {
        release = resolve;
      });
      const marking = t.db.tenant(ws, async (tx) => {
        // The graph lock also represents a merge or split changing the evidence.
        await lockWorkspace(tx);
        await click(tx, 'three');
        openSweep();
        await commit;
      });
      await marked;
      const sweeping = sweep(ws);
      await new Promise((resolve) => setTimeout(resolve, 100));
      release();
      await Promise.all([marking, sweeping]);
      expect(await storedFor(ws, id)).toBeNull();
      const view = await t.db.tenant(ws, (tx) => getTrackedLink(tx, { id: link.id }, on));
      expect(view.counts.clicks).toBe(0);
    });

    it('writes no answer about somebody erased while it was resolving', async () => {
      const { ws, connectionId, identityId, memberId } = await fixture();
      const link = await createTrackedLink(
        t.db,
        ws,
        { target_url: 'https://example.com/erasing', channel: 'email' },
        user,
        on,
      );
      const activityId = await t.db.tenant(ws, (tx) =>
        conversion(tx, connectionId, identityId, {
          type: 'form_submitted',
          at: new Date(),
          reported: utmsOf(link.finalUrl),
        }),
      );
      // Erasure holds the graph lock until it commits: the sweep resolves meanwhile,
      // and the tombstone is what it must find when the lock comes free.
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => {};
      const hasLock = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const erasing = t.db.tenant(ws, async (tx) => {
        await lockWorkspace(tx);
        await tx.insert(schema.auditEvents).values({
          actorType: 'user',
          action: 'member.redacted',
          subjects: { memberId },
        });
        locked();
        await held;
      });
      await hasLock;
      const sweeping = sweep(ws);
      await new Promise((resolve) => setTimeout(resolve, 150));
      release();
      await erasing;
      await sweeping;
      expect(await storedFor(ws, activityId)).toBeNull();
    });
  });
});

/** The pool, recording the text of every statement. */
function recording<T extends object>(
  target: T,
  afterQuery: (query: string) => void | Promise<void>,
): T {
  return new Proxy(target, {
    get(object, prop, receiver) {
      const value = Reflect.get(object, prop, receiver);
      if (prop === 'connect' && typeof value === 'function')
        return async () => recording(await value.call(object), afterQuery);
      if (prop === 'query' && typeof value === 'function')
        return async (...args: unknown[]) => {
          const config = args[0] as string | { text: string };
          const result = await value.apply(object, args);
          await afterQuery(typeof config === 'string' ? config : config.text);
          return result;
        };
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}
