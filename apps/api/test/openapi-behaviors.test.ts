import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('OpenAPI finding route behaviours', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('preserves the last successful presence collection after an unknown-only push', async () => {
    const connectionId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const id = await seedConnection(tx, 'generic');
      await seedIdentity(tx, id, { externalId: 'known' });
      return id;
    });
    await h.json('/v1/presence/sources', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ connectionId, enabled: true }),
    });
    const push = (externalId: string) =>
      h.json('/v1/presence', {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({
          connectionId,
          records: [{ externalId, day: '2026-09-01', basis: 'daily_active' }],
        }),
      });
    await push('known');
    const read = () =>
      h.t.db.tenant(
        h.workspaceId,
        async (tx) =>
          (
            await tx
              .select()
              .from(schema.presenceSources)
              .where(eq(schema.presenceSources.connectionId, connectionId))
          )[0],
      );
    const successful = await read();
    expect(successful?.lastSuccessAt).toBeTruthy();
    await push('missing');
    expect(await read()).toMatchObject({
      lastSuccessAt: successful?.lastSuccessAt,
      lastError: expect.stringContaining('No pushed account matched'),
    });
  });

  it('returns the same needs-reply state on busiest threads and the feed', async () => {
    const threadRef = `openapi:${randomUUID()}`;
    const root = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId);
      const [event] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId,
          identityId: identity.id,
          externalId: threadRef,
          type: 'issue',
          occurredAt: new Date('2026-01-01T00:00:00Z'),
          threadRef,
          ref: 'https://example.com/issue/1',
        })
        .returning({ id: schema.activityEvents.id });
      return event;
    });
    const result = await h.json<{ threads: { threadRef: string; needsReply: boolean }[] }>(
      '/v1/activity/threads?since=2020-01-01T00:00:00Z',
      { token: h.readToken },
    );
    expect(result.threads.find((row) => row.threadRef === threadRef)?.needsReply).toBe(true);
    const feed = await h.json<{ events: { id: string }[] }>(
      '/v1/activity?needs_reply=true&since=2020-01-01T00:00:00Z',
      { token: h.readToken },
    );
    expect(feed.events.some((event) => event.id === root?.id)).toBe(true);
  });

  it('round-trips writable settings read casing', async () => {
    const result = await h.json('/v1/settings', {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({
        teamDomains: ['openapi.example'],
        replySlaHours: 48,
        eventsIncludePersonalData: false,
      }),
    });
    expect(result).toMatchObject({
      teamDomains: ['openapi.example'],
      replySlaHours: 48,
      eventsIncludePersonalData: false,
    });
  });

  it('round-trips a sink filter and returns explicit verification state', async () => {
    const connection = await h.json<{ id: string }>('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        kind: 'piece:s3',
        config: { connector: 'piece:s3', bucket: 'probe' },
      }),
    });
    const segment = await h.json<{ id: string }>('/v1/segments', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ name: 'openapi sink audience' }),
    });
    const sink = await h.json<{
      id: string;
      filter: { segmentId: string };
      verifiedAt: string | null;
      status: string;
    }>('/v1/sinks', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        name: 'OpenAPI round trip',
        mapping: 's3',
        connection_id: connection.id,
        filter: { segment_id: segment.id },
      }),
    });
    expect(sink).toMatchObject({
      verifiedAt: null,
      status: 'not_verified',
      filter: { segmentId: segment.id },
    });
    expect(
      await h.json(`/v1/sinks/${sink.id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({ filter: sink.filter }),
      }),
    ).toMatchObject({ filter: sink.filter });
  });

  it('returns 200 when enrichment queues nothing and 202 when it queues work', async () => {
    const id = randomUUID();
    for (const status of ['not_configured', 'no_cap', 'queued'] as const) {
      const spy = vi
        .spyOn(TOOL_DEFINITIONS.enrich_member, 'handler')
        .mockResolvedValue({ memberId: id, status, cached: false, fragments: 0 });
      try {
        const res = await h.request(`/v1/members/${id}/enrich`, {
          method: 'POST',
          token: h.adminToken,
          body: '{}',
        });
        expect(res.status).toBe(status === 'queued' ? 202 : 200);
        expect(await res.json()).toMatchObject({ status });
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('passes repeated tone label JSON values to the shared evaluator', async () => {
    const labels = [
      { event_id: randomUUID(), label: 'positive' },
      { event_id: randomUUID(), label: 'negative' },
    ];
    const spy = vi
      .spyOn(TOOL_DEFINITIONS.evaluate_tone, 'handler')
      .mockImplementation(async (_ctx, input) => {
        expect(input.labels).toEqual(labels);
        throw new Error('evaluation reached');
      });
    try {
      const query = new URLSearchParams({ connection: randomUUID(), dryRun: 'true' });
      for (const label of labels) query.append('labels', JSON.stringify(label));
      await h.request(`/v1/activity/tone-eval?${query}`, { token: h.adminToken });
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });
});
