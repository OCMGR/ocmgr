import { schema } from '@ocmgr/db';
import { recordInbound } from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { seedConnection } from '../../../packages/db/test/harness.js';
import { apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('inbound inspection credential parity', () => {
  it('returns the same redacted Slack body over REST and MCP', async () => {
    const h = await apiHarness();
    try {
      const receipt = await h.t.db.tenant(h.workspaceId, async (tx) => {
        const connectionId = await seedConnection(tx, 'slack');
        await tx
          .update(schema.connections)
          .set({ config: { teamId: 'T_TEST', includeArchived: true } })
          .where(eq(schema.connections.id, connectionId));
        await tx
          .insert(schema.workspaceSettings)
          .values({
            privacy: { events_include_personal_data: true },
          })
          .onConflictDoUpdate({
            target: schema.workspaceSettings.workspaceId,
            set: { privacy: { events_include_personal_data: true } },
          });
        return recordInbound(tx, {
          connectionId,
          verified: true,
          raw: Buffer.from(
            JSON.stringify({
              type: 'event_callback',
              team_id: 'T_TEST',
              token: 'synthetic-legacy-token',
              event: { type: 'message', channel: 'C_TEST', channel_type: 'channel' },
            }),
          ),
        });
      });
      const rest = await h.json(`/v1/inbound/${receipt.inbound_event_id}`, { token: h.adminToken });
      const tool = TOOLS_BY_NAME.get('get_inbound_event');
      if (!tool) throw new Error('Missing inbound inspection tool');
      const mcp = await tool.handler(
        directContext({ db: h.t.db, workspaceId: h.workspaceId, adminEnabled: true }),
        {
          id: receipt.inbound_event_id,
        },
      );
      for (const token of [h.readToken, h.token]) {
        const restricted = await h.json(`/v1/inbound/${receipt.inbound_event_id}`, { token });
        expect(restricted).toMatchObject({ payloadVisible: false });
        expect(restricted).not.toHaveProperty('payload');
        expect(restricted).not.toHaveProperty('rawPayload');
      }
      const restricted = await tool.handler(
        directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true }),
        { id: receipt.inbound_event_id },
      );
      expect(restricted).toMatchObject({ payloadVisible: false });
      expect(restricted).not.toHaveProperty('payload');
      expect(rest).toEqual(mcp);
      expect(rest).toMatchObject({
        payloadVisible: true,
        payload: { token: '[REDACTED]', event: { channel: 'C_TEST' } },
      });
      expect(JSON.stringify(rest)).not.toContain('synthetic-legacy-token');
    } finally {
      await h.close();
    }
  });
});
