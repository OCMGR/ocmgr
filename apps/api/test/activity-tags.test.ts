import { GenericConfig, mapGenericPayload } from '@ocmgr/connector-generic';
import { schema } from '@ocmgr/db';
import { ingest } from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity, seedIngestRun } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('activity labels REST/MCP parity', () => {
  let h: ApiHarness;
  let eventId: string;
  beforeAll(async () => {
    h = await apiHarness();
    eventId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection);
      const [event] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: connection,
          identityId: identity.id,
          externalId: 'one',
          type: 'issue',
          occurredAt: new Date(),
        })
        .returning();
      if (!event) throw new Error('event missing');
      return event.id;
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  it('includes filtered status fields and finds replies by their thread title', async () => {
    const ids = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection);
      const rows = await tx
        .insert(schema.activityEvents)
        .values(
          [0, 1, 2].map((n) => ({
            connectionId: connection,
            identityId: identity.id,
            externalId: `title-${n}`,
            type: 'comment',
            occurredAt: new Date(`2020-01-01T00:00:0${n}Z`),
            threadRef: 'title-thread',
            payload: n === 0 ? { title: 'Lagos API parity' } : {},
          })),
        )
        .returning({ id: schema.activityEvents.id });
      return rows.map((r) => r.id);
    });
    const page = await h.json<{ events: { id: string; title: string; needsReply: boolean }[] }>(
      '/v1/activity?title=Lagos&needs_reply=false',
    );
    expect(page.events.map((r) => r.id).sort()).toEqual(ids.sort());
    expect(page.events.every((r) => r.title === 'Lagos API parity' && r.needsReply === false)).toBe(
      true,
    );
  });

  it('shares writes, filters, totals and path errors', async () => {
    expect(
      (await h.request(`/v1/activity/${eventId}/tags`, post({ tag: 'feedback' }))).status,
    ).toBe(200);
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true });
    const tool = TOOLS_BY_NAME.get('list_activity');
    if (!tool) throw new Error('tool missing');
    const input = tool.input.parse({ filters: { tags: ['feedback'] }, include: ['totals'] });
    const rest = await h.json(`/v1/activity?tags=feedback&include=totals`);
    expect(rest).toEqual(await tool.handler(ctx, input));
    const bad = await h.request('/v1/activity?actor_tags=misspelled');
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('filters.actor_tags');
    const untag = TOOLS_BY_NAME.get('untag_activity');
    if (!untag) throw new Error('tool missing');
    await untag.handler(ctx, untag.input.parse({ event_id: eventId, tag: 'feedback' }));
    const page = await h.json<{ events: unknown[] }>('/v1/activity?tags=feedback');
    expect(page.events).toEqual([]);
  });
  it('filters a comma-containing tag by exact name with the same result as MCP', async () => {
    const tag = 'Sales, EMEA';
    expect((await h.request(`/v1/activity/${eventId}/tags`, post({ tag }))).status).toBe(200);
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true });
    const tool = TOOLS_BY_NAME.get('list_activity');
    if (!tool) throw new Error('tool missing');
    const input = tool.input.parse({ filters: { tags: [tag] }, include: ['totals'] });
    const query = new URLSearchParams({ tags: tag, include: 'totals' });
    const rest = await h.json<{ events: { id: string }[] }>(`/v1/activity?${query}`);
    expect(rest.events.map((event) => event.id)).toEqual([eventId]);
    expect(rest).toEqual(await tool.handler(ctx, input));
  });
});

// These tests use a separate workspace so the existing tag tests remain independent.
describe.skipIf(databaseUrl() === null)('B2 activity REST/MCP contract', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection, { activity: 0 });
      await tx.insert(schema.activityEvents).values(
        [1, 2, 3].map((day) => ({
          identityId: identity.id,
          connectionId: connection,
          externalId: `event-${day}`,
          type: 'issue',
          occurredAt: new Date(`2026-10-0${day}T12:00:00Z`),
        })),
      );
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  it('round-trips all controls, rejects invalid requests and preserves minimal projections', async () => {
    const tool = TOOLS_BY_NAME.get('list_activity');
    if (!tool) throw new Error('missing list_activity');
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId });
    const input = {
      filters: { first_contribution: true, exclude_activity_tags: ['handled'] },
      since: '2026-10-01T00:00:00Z',
      until: '2026-10-03T12:00:00Z',
      sort: 'oldest',
      include: ['status', 'totals', 'daily'],
      tz: 'Europe/London',
      days: 3,
      limit: 1,
    };
    const query = new URLSearchParams({
      first_contribution: 'true',
      exclude_activity_tags: 'handled',
      since: input.since,
      until: input.until,
      sort: input.sort,
      include: input.include.join(','),
      tz: input.tz,
      days: '3',
      limit: '1',
    });
    const rest = await h.json<{
      events: { id: string; firstContribution: boolean }[];
      daily: unknown[];
      total: number;
    }>(`/v1/activity?${query}`);
    expect(rest).toEqual(await tool.handler(ctx, tool.input.parse(input)));
    expect(rest.total).toBe(1);
    expect(rest.events[0]?.firstContribution).toBe(true);
    expect(rest.daily).toHaveLength(3);
    expect(
      await h.json(
        `/v1/members/${(await h.json<{ events: { memberId: string }[] }>('/v1/activity')).events[0]?.memberId}/activity?${query}`,
      ),
    ).toEqual(rest);
    for (const query of [
      'tz=Not/AZone',
      'days=91',
      'sort=invalid',
      'since=2026-10-01T00:00:00Z&until=2026-10-01T00:00:00Z',
    ]) {
      expect((await h.request(`/v1/activity?${query}`)).status).toBe(400);
    }
    const first = await h.json<{ nextCursor: string }>('/v1/activity?sort=oldest&limit=1');
    expect((await h.request(`/v1/activity?sort=newest&cursor=${first.nextCursor}`)).status).toBe(
      400,
    );
    const minimal = await h.json<{ events: Record<string, unknown>[] }>('/v1/activity');
    expect(minimal.events.every((e) => !('firstContribution' in e))).toBe(true);
    const exported = await h.json<{ events: number; content: string }>(
      '/v1/export/activity?first_contribution=true&until=2026-10-03T00:00:00Z&exclude_activity_tags=unknown&format=json',
      { token: h.adminToken },
    );
    expect(exported.events).toBe(1);
    expect(exported.content).toContain('firstContribution');
  });

  it('round-trips adjacent source microseconds through the feed and member activity filters', async () => {
    const instants = ['000001', '000002', '000003'].map((us) => `2026-10-04T12:00:00.${us}Z`);
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const page = mapGenericPayload(
        {
          connectionId,
          ingestRunId,
          config: GenericConfig.parse({}),
          credentials: {},
          now: () => '2026-10-05T00:00:00Z',
        },
        {
          activities: instants.map((occurredAt) => ({
            id: occurredAt,
            userId: 'precision',
            type: 'post',
            occurredAt,
            threadId: 'precision',
          })),
        },
      );
      await ingest(tx, {
        connectionId,
        ingestRunId,
        activities: page.activities,
        fragments: page.fragments,
      });
    });
    type Page = { events: { id: string; memberId: string; occurredAt: string }[] };
    const feed = await h.json<Page>('/v1/activity?source=generic&sort=oldest');
    expect(feed.events.map((event) => event.occurredAt)).toEqual(instants);
    const fullRange = await h.json<Page>(
      '/v1/activity?source=generic&sort=oldest&since=0000-12-31T23:59:59.999999Z&until=9999-12-31T23:59:59.9999991Z',
    );
    expect(fullRange.events).toEqual(feed.events);
    const [, middle, last] = feed.events;
    if (!middle || !last) throw new Error('missing activity');
    const bounds = { since: middle.occurredAt, until: last.occurredAt };
    const memberPage = await h.json<Page>(
      `/v1/members/${middle.memberId}/activity?${new URLSearchParams(bounds)}`,
    );
    expect(memberPage.events).toEqual([middle]);
    const between = new URLSearchParams({
      since: '2026-10-04T12:00:00.0000011Z',
      until: '2026-10-04T12:00:00.0000021Z',
    });
    expect(
      (await h.json<Page>(`/v1/members/${middle.memberId}/activity?${between}`)).events,
    ).toEqual([middle]);
    const threads = await h.json<{ threads: { lastActivityAt: string }[] }>(
      '/v1/activity/threads?source=generic',
    );
    expect(threads.threads.map((row) => row.lastActivityAt)).toEqual([last.occurredAt]);
    const tool = TOOLS_BY_NAME.get('list_activity');
    if (!tool) throw new Error('missing list_activity');
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId });
    expect(
      await tool.handler(ctx, tool.input.parse({ member_id: middle.memberId, ...bounds })),
    ).toEqual(memberPage);
  });
});

describe.skipIf(databaseUrl() === null)('initiated activity from a generic source', () => {
  it('keeps lifecycle events in history and identifies the first contribution after them', async () => {
    const h = await apiHarness();
    const types = ['user_created', 'signed_up', 'activated', 'signed_in', 'reaction', 'post'];
    try {
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const connectionId = await seedConnection(tx, 'generic');
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const ctx = {
          connectionId,
          ingestRunId,
          config: GenericConfig.parse({}),
          credentials: {},
          now: () => new Date().toISOString(),
        };
        const page = mapGenericPayload(ctx, {
          activities: types.map((type, i) => ({
            id: type,
            userId: 'visitor',
            type,
            occurredAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
          })),
        });
        await ingest(tx, {
          connectionId,
          ingestRunId,
          activities: page.activities,
          fragments: page.fragments,
        });
      });
      const activity = async (query: string) =>
        (
          await h.json<{ events: { type: string }[] }>(`/v1/activity?sort=oldest&${query}`)
        ).events.map((event) => event.type);
      expect(await activity('')).toEqual(types);
      expect(await activity('initiated_by_member=true')).toEqual(['post']);
      // A reaction is a contribution, as Home counts first-time contributors;
      // the account events before it are not.
      expect(await activity('first_contribution=true')).toEqual(['reaction']);
      expect(await activity('first_contribution=false')).toEqual(
        types.filter((type) => type !== 'reaction'),
      );
    } finally {
      await h.close();
    }
  });
});
