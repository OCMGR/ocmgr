import { schema } from '@ocmgr/db';
import { classifyError, listDeliveries } from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('routing rule name ambiguity across surfaces', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('accepts and echoes B13 filters through REST and MCP from the shared schema', async () => {
    const { connection, tag } = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [connection] = await tx
        .insert(schema.connections)
        .values({ kind: 'slack', name: 'B13 Slack', config: {} })
        .returning();
      const [tag] = await tx
        .insert(schema.tags)
        .values({ name: 'Customer', entityTypes: ['organisation'] })
        .returning();
      if (!connection || !tag) throw new Error('missing fixtures');
      return { connection, tag };
    });
    const response = await h.request('/v1/routing-rules', {
      token: h.adminToken,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'B13',
        destination_connection_id: connection.id,
        destination_channel_id: 'C1',
        enabled: false,
        filter: { organisation_tags: ['CUSTOMER'], needs_reply: { after_hours: 24 } },
      }),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { id: string; filter: unknown };
    expect(body.filter).toMatchObject({
      organisation_tags: [tag.id],
      needs_reply: { after_hours: 24 },
    });
    const tool = TOOLS_BY_NAME.get('update_routing_rule');
    if (!tool) throw new Error('missing routing tool');
    const changed = await tool.handler(
      directContext({ db: h.t.db, workspaceId: h.workspaceId, adminEnabled: true }),
      tool.input.parse({
        rule: body.id,
        filter: { organisation_tags: [tag.id], needs_reply: { after_hours: 48 } },
      }),
    );
    expect(changed).toMatchObject({
      filter: { organisation_tags: [tag.id], needs_reply: { after_hours: 48 } },
    });
    const invalid = await h.request(`/v1/routing-rules/${body.id}`, {
      token: h.adminToken,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filter: { needs_reply: { after_hours: 169 } } }),
    });
    expect(invalid.status).toBe(400);
  });

  // The web form offers the Push API source; the shared schema has to take
  // `generic` on REST as it does on the CLI and MCP.
  it('accepts a generic (Push API) source and echoes it back', async () => {
    const connection = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({ kind: 'slack', name: 'Generic rule Slack', config: {} })
        .returning();
      if (!row) throw new Error('missing connection');
      return row;
    });
    const response = await h.request('/v1/routing-rules', {
      token: h.adminToken,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Push API escalations',
        source: 'generic',
        destination_connection_id: connection.id,
        destination_channel_id: 'C1',
        enabled: false,
        filter: { not_team: true },
      }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ source: 'generic' });
  });

  it('refuses multiple live namesakes and still prefers a live row over deleted history', async () => {
    const ids = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [connection] = await tx
        .insert(schema.connections)
        .values({ kind: 'slack', name: 'Slack', config: {} })
        .returning();
      if (!connection) throw new Error('missing connection');
      const rows = await tx
        .insert(schema.routingRules)
        .values(
          [true, false].map((enabled) => ({
            name: 'Same name',
            sourceKind: 'github' as const,
            destinationConnectionId: connection.id,
            destinationChannelId: 'C1',
            enabled,
          })),
        )
        .returning();
      return rows.map((r) => r.id);
    });
    const rest = await h.request('/v1/routing-deliveries?rule_id=Same%20name', {
      token: h.readToken,
    });
    expect(rest.status).toBe(400);
    expect(await rest.json()).toMatchObject({
      error: { code: 'USAGE', message: expect.stringMatching(/id/) },
    });
    const tool = TOOLS_BY_NAME.get('list_routing_deliveries');
    if (!tool) throw new Error('missing routing tool');
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId });
    const mcp = await tool
      .handler(ctx, tool.input.parse({ rule_id: 'Same name' }))
      .catch((e: unknown) => e);
    expect(classifyError(mcp)).toMatchObject({
      code: 'USAGE',
      message: expect.stringMatching(/id/),
    });
    // The CLI calls this same engine resolver and classifies its refusal.
    const cli = await h.t.db
      .tenant(h.workspaceId, (tx) => listDeliveries(tx, { ruleId: 'Same name' }))
      .catch((e: unknown) => e);
    expect(classifyError(cli).code).toBe('USAGE');
    const old = ids[0];
    if (!old) throw new Error('missing rule');
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.routingRules)
        .set({ deletedAt: new Date() })
        .where(eq(schema.routingRules.id, old)),
    );
    expect(
      (await h.request('/v1/routing-deliveries?rule_id=Same%20name', { token: h.readToken }))
        .status,
    ).toBe(200);
    expect(
      (await h.request(`/v1/routing-deliveries?rule_id=${old}`, { token: h.readToken })).status,
    ).toBe(200);
  });
});
