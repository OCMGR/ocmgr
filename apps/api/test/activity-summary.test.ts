import { schema } from '@ocmgr/db';
import { ActivitySummaryOutput, mergeMembers, redactMember } from '@ocmgr/engine';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity, seedWorkspace } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const until = '2026-10-01T12:00:00.000Z';
describe.skipIf(databaseUrl() === null)('complete member activity summaries', () => {
  let h: ApiHarness;
  let member: string;
  let alias: string;
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const github = await seedIdentity(tx, await seedConnection(tx));
      const connectionId = await seedConnection(tx, 'slack');
      const [slackMember] = await tx.insert(schema.members).values({}).returning();
      if (slackMember === undefined) throw new Error('member not seeded');
      const [slack] = await tx
        .insert(schema.identities)
        .values({
          connectionId,
          memberId: slackMember.id,
          sourceKind: 'slack',
          externalId: 'busy-slack',
        })
        .returning();
      if (slack === undefined) throw new Error('identity not seeded');
      // The newest 25 pages of 200 omit older events and an entire source.
      // Counts need no payload.
      await tx.execute(sql`insert into activity_events (connection_id, identity_id, external_id, type, occurred_at)
        select ${slack.connectionId}::uuid, ${slack.id}::uuid, 'recent-' || n, 'message', ${until}::timestamptz - interval '1 day'
        from generate_series(1, 6000) n`);
      for (const [externalId, occurredAt] of [
        ['old', '2026-07-04T12:00:00.000Z'],
        ['boundary', '2026-07-03T12:00:00.000Z'],
        ['too-old', '2026-07-03T11:59:59.999Z'],
        ['future', '2026-10-01T12:00:00.001Z'],
        ['end', until],
      ] as const)
        await tx.insert(schema.activityEvents).values({
          connectionId: github.connectionId,
          identityId: github.id,
          externalId,
          type: 'reaction',
          occurredAt: new Date(occurredAt),
        });
      const merged = await mergeMembers(tx, {
        memberId: github.memberId,
        otherMemberId: slack.memberId,
        reason: 'same person',
      });
      member = merged.memberId;
      alias = member === github.memberId ? slack.memberId : github.memberId;
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('filters the same rows in REST and MCP lists, totals and summaries', async () => {
    const member_id = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx);
      const person = await seedIdentity(tx, connectionId);
      await tx.insert(schema.activityEvents).values(
        ['join', 'reaction', 'badge_granted'].map((type) => ({
          connectionId,
          identityId: person.id,
          externalId: type,
          type,
          occurredAt: new Date(until),
        })),
      );
      return person.memberId;
    });
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId });
    expect(await h.json(`/v1/members/${member_id}`)).toMatchObject({
      activityCount: 3,
      contributionCount: 1,
    });
    for (const is_contribution of [true, false]) {
      const query = new URLSearchParams({ member_id, is_contribution: String(is_contribution) });
      const page = await h.json(`/v1/activity?${query}&include=totals`);
      const total = is_contribution ? 1 : 2;
      expect(page).toMatchObject({ total });
      expect(
        await h.json(`/v1/export/activity?${query}&format=json`, { token: h.adminToken }),
      ).toMatchObject({ events: total });
      expect(
        await TOOL_DEFINITIONS.list_activity.handler(ctx, {
          member_id,
          filters: { is_contribution },
          include: ['totals'],
        }),
      ).toEqual(page);
      const summary = await h.json(`/v1/activity/summary?${query}&until=${until}`);
      expect(summary).toMatchObject({ sources: [{ total }] });
      expect(
        await TOOL_DEFINITIONS.get_activity_summary.handler(ctx, {
          member_id,
          is_contribution,
          until,
          days: 90,
        }),
      ).toEqual(summary);
    }
  });

  it('counts all rows and sources in REST and MCP, follows merged ids and preserves old weeks', async () => {
    const query = new URLSearchParams({ member_id: alias, days: '90', until });
    const summary = ActivitySummaryOutput.parse(
      await h.json(`/v1/activity/summary?${query}`, { token: h.readToken }),
    );
    expect(summary.memberId).toBe(member);
    expect(summary.sources).toEqual([
      { source: 'slack', total: 6000, buckets: [...Array<number>(12).fill(0), 6000] },
      { source: 'github', total: 3, buckets: [2, ...Array<number>(11).fill(0), 1] },
    ]);
    const mcp = await TOOL_DEFINITIONS.get_activity_summary.handler(
      directContext({ db: h.t.db, workspaceId: h.workspaceId }),
      { member_id: member, days: 90, until },
    );
    expect(mcp).toEqual(summary);
    const twelveWeeks = ActivitySummaryOutput.parse(
      await h.json(`/v1/activity/summary?member_id=${member}&days=84&until=${until}`),
    );
    expect(twelveWeeks.sources[1]).toEqual({
      source: 'github',
      total: 1,
      buckets: [...Array<number>(11).fill(0), 1],
    });
  });

  it('counts UTC dates across merged accounts, including quiet days and a partial final day', async () => {
    const summary = ActivitySummaryOutput.parse(
      await h.json(`/v1/activity/summary?member_id=${alias}&days=3&granularity=day&until=${until}`),
    );
    expect(summary.since).toBe('2026-09-29T00:00:00.000Z');
    expect(summary.sources).toEqual([
      { source: 'slack', total: 6000, buckets: [0, 6000, 0] },
      { source: 'github', total: 1, buckets: [0, 0, 1] },
    ]);
    expect(
      await TOOL_DEFINITIONS.get_activity_summary.handler(
        directContext({ db: h.t.db, workspaceId: h.workspaceId }),
        { member_id: member, days: 3, granularity: 'day', until },
      ),
    ).toEqual(summary);
  });

  it('includes the first midnight and splits events a microsecond apart across leap day', async () => {
    const id = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const i = await seedIdentity(tx, await seedConnection(tx));
      await tx.execute(sql`insert into activity_events (connection_id,identity_id,external_id,type,occurred_at)
        select ${i.connectionId}::uuid,${i.id}::uuid,at_time,'issue',at_time::timestamptz from unnest(array[
          '2024-02-28T23:59:59.999999Z','2024-02-29T00:00:00Z','2024-02-29T23:59:59.999999Z',
          '2024-03-01T00:00:00Z','2024-03-01T00:00:00.000001Z']) at_time`);
      return i.memberId;
    });
    const summary = ActivitySummaryOutput.parse(
      await h.json(
        `/v1/activity/summary?member_id=${id}&days=2&granularity=day&until=2024-03-01T00:00:00Z`,
      ),
    );
    expect(summary.sources).toEqual([{ source: 'github', total: 3, buckets: [2, 1] }]);
  });

  it('preserves microseconds when deriving the inclusive window start', async () => {
    const preciseUntil = '2026-10-01T12:00:00.000001Z';
    const summary = ActivitySummaryOutput.parse(
      await h.json(`/v1/activity/summary?member_id=${member}&days=90&until=${preciseUntil}`),
    );
    expect(summary.since).toBe('2026-07-03T12:00:00.000001Z');
    expect(summary.sources.find((source) => source.source === 'github')?.total).toBe(2);
  });

  it('uses the exact requested instant for both ends of the window and its weekly buckets', async () => {
    const person = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const identity = await seedIdentity(tx, await seedConnection(tx), { activity: 0 });
      for (const at of [
        '2026-09-17T12:00:00Z',
        '2026-09-24T12:00:00Z',
        '2026-09-24T12:00:00.000001Z',
        '2026-10-01T12:00:00.000001Z',
      ]) {
        await tx.insert(schema.activityEvents).values({
          connectionId: identity.connectionId,
          identityId: identity.id,
          externalId: at,
          type: 'issue',
          occurredAt: sql`${at}::timestamptz`,
        });
      }
      return identity.memberId;
    });
    for (const fraction of ['0000001', '0000009']) {
      const until = `2026-10-01T12:00:00.${fraction}Z`;
      const summary = ActivitySummaryOutput.parse(
        await h.json(`/v1/activity/summary?member_id=${person}&days=14&until=${until}`),
      );
      expect(summary.since).toBe(`2026-09-17T12:00:00.${fraction}Z`);
      expect(summary.sources).toEqual([{ source: 'github', total: 2, buckets: [1, 1] }]);
    }
  });

  it('allows the first valid calendar date without admitting a window before year one', async () => {
    const path = `/v1/activity/summary?member_id=${member}&granularity=day&until=0001-01-01T12:00:00Z`;
    expect(ActivitySummaryOutput.parse(await h.json(`${path}&days=1`)).since).toBe(
      '0001-01-01T00:00:00.000Z',
    );
    expect((await h.request(`${path}&days=2`)).status).toBe(400);
  });

  it('validates the bounded window and refuses foreign members', async () => {
    for (const suffix of [
      'granularity=month',
      'days=0',
      'days=367',
      'days=1.5',
      'until=garbage',
      'until=0000-01-01T00:00:00Z',
      'until=0001-01-01T00:00:00Z',
    ]) {
      expect((await h.request(`/v1/activity/summary?member_id=${member}&${suffix}`)).status).toBe(
        400,
      );
    }
    const other = await seedWorkspace(h.t.system);
    const outsider = await h.t.db.tenant(other, async (tx) =>
      seedIdentity(tx, await seedConnection(tx)),
    );
    expect((await h.request(`/v1/activity/summary?member_id=${outsider.memberId}`)).status).toBe(
      404,
    );
    expect(
      (await h.request(`/v1/activity/summary?member_id=${member}`, { token: null })).status,
    ).toBe(401);
  });

  it('excludes retained erased activity and redacted source twins on a live member', async () => {
    const [erased, twin] = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const erased = await seedIdentity(tx, await seedConnection(tx), {
        externalId: 'erased-twin',
      });
      const twin = await seedIdentity(tx, await seedConnection(tx), { externalId: 'erased-twin' });
      for (const identity of [erased, twin])
        await tx.insert(schema.activityEvents).values({
          connectionId: identity.connectionId,
          identityId: identity.id,
          externalId: 'private',
          type: 'issue',
          occurredAt: new Date(until),
        });
      return [erased, twin] as const;
    });
    await redactMember(h.t.db, h.workspaceId, {
      memberId: erased.memberId,
      reason: 'erasure request',
    });
    for (const identity of [erased, twin]) {
      const result = ActivitySummaryOutput.parse(
        await h.json(`/v1/activity/summary?member_id=${identity.memberId}&until=${until}`),
      );
      expect(result.sources).toEqual([]);
    }
  });
});
