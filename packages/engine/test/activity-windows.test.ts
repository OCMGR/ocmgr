import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { activitySummary } from '../src/activity-summary.js';
import { getConnectionStats } from '../src/connection-reads.js';
import { hasEnrichmentActivity } from '../src/enrichment-state.js';
import { memberImpact } from '../src/impact.js';
import { listMembers } from '../src/members-list.js';
import { getOrganisation, listOrganisations } from '../src/organisations.js';
import { communityPulse } from '../src/pulse.js';
import { activityDaily, activityTotals, listActivity } from '../src/query.js';
import { loadOrganisationCard } from '../src/routing/organisation-card.js';
import { advanceWindow, type WindowCrossing, windowPage } from '../src/sinks/activity-refresh.js';
import { renderSinkSubject } from '../src/sinks-render.js';

describe.skipIf(databaseUrl() === null)('trailing activity counts', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function fixture(days: number) {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const person = await seedIdentity(tx, connectionId);
      const now = Date.now();
      // Allow independent statement clocks on both sides of the boundary.
      const inside = new Date(now - days * 86400000 + 60000);
      const tomorrow = new Date(now + 86400000);
      for (const occurredAt of [inside, new Date(inside.getTime() - 120000), tomorrow]) {
        await tx.insert(schema.activityEvents).values({
          connectionId,
          identityId: person.id,
          externalId: occurredAt.toISOString(),
          type: 'comment',
          occurredAt,
        });
      }
      return { ws, connectionId, memberId: person.memberId, inside, tomorrow };
    });
  }

  it('retains tomorrow in the feed and lifetime total but excludes it from Activity and Pulse', async () => {
    const { ws, tomorrow } = await fixture(28);
    await t.db.tenant(ws, async (tx) => {
      expect(await activityTotals(tx)).toEqual({ total: 3, last28Days: 1 });
      const page = await listActivity(tx);
      expect(page.events).toHaveLength(3);
      expect(page.events[0]?.occurredAt).toBe(tomorrow.toISOString());
      expect(await communityPulse(tx)).toMatchObject({
        events: 1,
        previousEvents: 1,
        activeMembers: 1,
      });
    });
  });

  it('stops the day strip at the snapshot, even for a later event today', async () => {
    const { ws, inside } = await fixture(30);
    await t.db.tenant(ws, async (tx) => {
      const noon = new Date(inside);
      noon.setUTCHours(12, 0, 0, 0);
      const person = await seedIdentity(tx, await seedConnection(tx));
      for (const minute of [-1, 0, 1, 1440]) {
        await tx.insert(schema.activityEvents).values({
          connectionId: person.connectionId,
          identityId: person.id,
          externalId: String(minute),
          type: 'comment',
          occurredAt: new Date(noon.getTime() + minute * 60000),
        });
      }
      const days = await activityDaily(tx, { days: 30, memberId: person.memberId }, noon);
      expect(days.at(-1)?.count).toBe(2);
    });
  });

  it('counts only the inside contribution in the connection', async () => {
    const { ws, connectionId } = await fixture(30);
    await t.db.tenant(ws, async (tx) => {
      expect(
        (await getConnectionStats(tx, { id: connectionId }, () => ({ direction: 'source' })))
          .contributions30d,
      ).toBe(1);
    });
  });

  it('requires three in-window events to qualify for enrichment', async () => {
    const { ws, connectionId, memberId, inside } = await fixture(90);
    await t.db.tenant(ws, async (tx) => {
      const [identity] = await tx
        .select()
        .from(schema.identities)
        .where(sql`member_id=${memberId}`);
      if (!identity) throw Error('missing identity');
      const now = new Date();
      for (const n of [2, 3]) {
        await tx.insert(schema.activityEvents).values({
          connectionId,
          identityId: identity.id,
          externalId: String(n),
          type: 'comment',
          occurredAt: inside,
        });
        expect(await hasEnrichmentActivity(tx, memberId, now)).toBe(n === 3);
      }
    });
  });

  it('refreshes CRM at entry and only after expiry without skipping a tied expiry', async () => {
    const ws = await seedWorkspace(t.system);
    const { sink, expiring } = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const person = await seedIdentity(tx, connectionId);
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          connectionId,
          kind: 'crm',
          mapping: 'hubspot',
          name: 'edges',
          activityRefreshFrom: sql`now()-interval '2 days'`,
        })
        .returning();
      if (!sink) throw Error('missing sink');
      const add = async (externalId: string, occurredAt: ReturnType<typeof sql>, id?: string) => {
        const [row] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId,
            identityId: person.id,
            ...(id ? { id } : {}),
            externalId,
            type: 'comment',
            occurredAt,
            createdAt: sql`now()-interval '1 day'`,
          })
          .returning();
        if (!row) throw Error('missing activity');
        return row.id;
      };
      const expired = await add('expired', sql`now()-interval '90 days 2 microseconds'`);
      // Without distinct crossing times, the larger entry UUID would hide the expiry.
      const expiring = await add(
        'expiring',
        sql`now()-interval '90 days'`,
        '11111111-1111-4111-8111-111111111111',
      );
      const entering = await add('entering', sql`now()`, '22222222-2222-4222-8222-222222222222');
      await add('future', sql`now()+interval '1 day'`);
      expect((await renderSinkSubject(tx, person.memberId))?.activity_90d).toBe(2);
      const [row] = (
        await tx.execute<{ due: WindowCrossing[] }>(sql`select ${windowPage(sink, 10)} as due`)
      ).rows;
      if (!row) throw Error('missing page');
      expect(row.due).toMatchObject([
        { kind: 'expiry', id: expired },
        { kind: 'entry', id: entering },
      ]);
      await advanceWindow(tx, sink, row.due);
      return { sink, expiring };
    });
    await t.db.tenant(ws, async (tx) => {
      const [current] = await tx.select().from(schema.sinks).where(sql`id=${sink.id}`);
      if (!current) throw Error('missing sink');
      const [row] = (
        await tx.execute<{ due: WindowCrossing[] }>(sql`select ${windowPage(current, 10)} as due`)
      ).rows;
      expect(row?.due).toMatchObject([{ kind: 'expiry', id: expiring }]);
      await advanceWindow(tx, current, row?.due ?? []);
      const [moved] = await tx.select().from(schema.sinks).where(sql`id=${sink.id}`);
      if (!moved) throw Error('missing sink');
      // A handled expiry must not come back, or the scan would never move past it.
      const [next] = (
        await tx.execute<{ due: WindowCrossing[] }>(sql`select ${windowPage(moved, 10)} as due`)
      ).rows;
      expect(next?.due).toEqual([]);
    });
  });

  it('agrees on one member’s 90 days across Members, Organisations, activity summary, impact, routing and CRM', async () => {
    const { ws, memberId, inside, tomorrow } = await fixture(90);
    const org = await t.db.tenant(ws, async (tx) => {
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:window.example',
          name: 'Window',
          kind: 'email_domain',
          memberCount: 1,
          domain: 'window.example',
        })
        .returning();
      if (!org) throw Error('missing organisation');
      await tx.insert(schema.organisationMembers).values({ organisationId: org.id, memberId });
      const summary = await activitySummary(tx, { member_id: memberId });
      const sink = await renderSinkSubject(tx, memberId);
      const page = await listOrganisations(tx, { team: false, sort: 'impact' });
      const detail = await getOrganisation(tx, org.id, { team: false });
      const score = await tx.execute<{ n: number }>(
        sql`select ${memberImpact(sql`${memberId}::uuid`)}::int as n`,
      );
      expect([
        summary.sources[0]?.total,
        sink?.activity_90d,
        page.organisations[0]?.activity90d,
        detail.activity90d,
        score.rows[0]?.n,
      ]).toEqual([1, 1, 1, 1, 1]);
      expect(sink?.last_seen).toBe(tomorrow.toISOString());
      expect(detail).toMatchObject({ activeMembers90d: 1, activeMembersPrev90d: 1 });
      const members = await listMembers(tx, {
        sort: 'impact',
        filter: { field: 'activity.count', op: 'eq', value: 1, where: { within_last_days: 90 } },
      });
      expect(members.members.map((m) => m.memberId)).toEqual([memberId]);
      return org;
    });
    const card = await loadOrganisationCard((fn) => t.db.tenant(ws, fn), org.id);
    expect(card.latest?.occurredAt).toBe(inside.toISOString());
  });
});
