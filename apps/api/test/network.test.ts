import { CommunityNetwork } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { ingest } from '@ocmgr/engine';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIngestRun } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('network REST and MCP', () => {
  let h: ApiHarness;
  let connectionId: string;
  let ingestRunId: string;
  const window = { since: '2026-10-01T00:00:00Z', until: '2026-11-01T00:00:00Z' };
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      connectionId = await seedConnection(tx);
      ingestRunId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [],
        activities: ['a', 'b'].map((id, index) => ({
          source: 'github' as const,
          connectionId,
          externalId: id,
          identityExternalId: id,
          type: 'comment',
          occurredAt: '2026-10-25T00:00:00Z',
          payload: { networkVisibility: 'public' },
          context: {
            version: 1 as const,
            contentKey: id,
            ...(index ? { response: { kind: 'reply' as const, targetContentKey: 'a' } } : {}),
          },
        })),
      });
    });
  });
  afterAll(async () => h?.close());
  it('returns identical graph and member evidence through both read surfaces', async () => {
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId });
    const tool = TOOL_DEFINITIONS.get_community_network;
    const graph = await tool.handler(ctx, tool.input.parse(window));
    expect(graph.totalEdges).toBe(1);
    const params = new URLSearchParams(window);
    expect(await h.json(`/v1/network?${params}`)).toEqual(graph);
    const memberId = graph.nodes[0]?.memberId;
    if (!memberId) throw new Error('missing node');
    const evidence = TOOL_DEFINITIONS.list_network_evidence;
    expect(await h.json(`/v1/network/evidence?${params}&memberId=${memberId}`)).toEqual(
      await evidence.handler(ctx, evidence.input.parse({ ...window, memberId })),
    );
  });
  it('reports collection state independently of observed reply coverage', async () => {
    const read = async () =>
      CommunityNetwork.parse(await h.json(`/v1/network?${new URLSearchParams(window)}`)).sources[0]
        ?.collection;
    expect((await read())?.state).toBe('in_progress');
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      await tx
        .update(schema.ingestRuns)
        .set({ status: 'succeeded' })
        .where(eq(schema.ingestRuns.id, ingestRunId));
      await tx
        .update(schema.connections)
        .set({ lastSuccessAt: new Date('2026-10-25T01:00:00Z') })
        .where(eq(schema.connections.id, connectionId));
    });
    expect(await read()).toEqual({
      state: 'idle',
      lastRunStatus: 'succeeded',
      lastSuccessAt: '2026-10-25T01:00:00.000Z',
    });
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.ingestRuns)
        .set({ status: 'failed' })
        .where(eq(schema.ingestRuns.id, ingestRunId)),
    );
    expect((await read())?.state).toBe('failed');
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: { enabled: false } })
        .where(eq(schema.connections.id, connectionId)),
    );
    expect((await read())?.state).toBe('disabled');
  });
  it('rejects invalid intervals and relationship kinds', async () => {
    expect(
      (await h.request('/v1/network?since=2024-01-01T00:00:00Z&until=2026-01-01T00:00:00Z')).status,
    ).toBe(400);
    expect((await h.request('/v1/network?kinds=shared_channel')).status).toBe(400);
    expect((await h.request('/v1/network/evidence')).status).toBe(400);
  });
});
