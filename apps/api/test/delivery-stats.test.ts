import { schema } from '@ocmgr/db';
import { directContext, ListRoutingRulesOutput, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('B12 list contracts', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('serves the same validated stats/readiness through REST and MCP with read scope', async () => {
    const memberId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      const [connection] = await tx
        .insert(schema.connections)
        .values({ kind: 'slack', name: 'Slack', config: {} })
        .returning();
      if (!member || !connection) throw new Error('Missing seed rows');
      await tx.insert(schema.routingRules).values({
        name: 'Follow',
        filter: { member: member.id },
        sourceKind: 'slack',
        destinationConnectionId: connection.id,
        destinationChannelId: 'C1',
        enabled: false,
      });
      await tx.insert(schema.routingRules).values({
        name: 'Everybody',
        sourceKind: 'slack',
        destinationConnectionId: connection.id,
        destinationChannelId: 'C2',
        enabled: false,
      });
      return member.id;
    });
    const response = await h.request(`/v1/routing-rules?member_id=${memberId}&window_days=1`, {
      token: h.readToken,
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    const tool = TOOLS_BY_NAME.get('list_routing_rules');
    if (!tool) throw new Error('Missing tool');
    const direct = await tool.handler(
      directContext({ db: h.t.db, workspaceId: h.workspaceId }),
      tool.input.parse({ member_id: memberId, window_days: 1 }),
    );
    const mcp = ListRoutingRulesOutput.parse(direct);
    expect(mcp.readinessSummary.hint).toContain('verify_connection');
    expect(body).toEqual({
      ...mcp,
      readinessSummary: {
        ...mcp.readinessSummary,
        hint: 'Use POST /v1/connections/{id}/verify for the listed Slack connection; check its chat:write scope.',
      },
    });
    expect(body).toMatchObject({
      total: 1,
      rules: [
        {
          state: 'draft',
          deliveryStats: {
            windowDays: 1,
            counts: { delivered: 0, failed: 0, skipped: 0, held: 0 },
          },
        },
      ],
      readiness: [{ canPost: false, canDm: false, checkedAt: null }],
    });
    for (const route of ['routing-rules', 'sinks', 'destinations']) {
      for (const days of ['0', '91', '1.5'])
        expect(
          (await h.request(`/v1/${route}?window_days=${days}`, { token: h.readToken })).status,
        ).toBe(400);
      expect((await h.request(`/v1/${route}?window_days=90`, { token: h.readToken })).status).toBe(
        200,
      );
    }
  });
});
