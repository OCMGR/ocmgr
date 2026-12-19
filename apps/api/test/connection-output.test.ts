import { ConnectorDescriptor, lookupConnector } from '@ocmgr/connectors';
import { type Connector, supportsWebhookSetup } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ListConnectionsOutput } from '../../../packages/mcp/src/schemas/connections.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('connection list output', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('serves webhook capabilities using the shared connector output schema', async () => {
    const result = await h.json<{ connectors: unknown[] }>('/v1/connectors');
    const rows = result.connectors.map((row) => ConnectorDescriptor.parse(row));
    expect(rows).toEqual(result.connectors);
    for (const row of rows)
      expect(row.webhook, row.kind).toBe(
        supportsWebhookSetup(lookupConnector(row.kind) as Connector),
      );
    expect(rows.find((r) => r.kind === 'discourse')?.webhook).toBe(true);
    expect(rows.find((r) => r.kind === 'enrichment')?.webhook).toBe(false);
  });
  it('serves the shared schema, retains internal detail, and exposes enrichment summaries without config', async () => {
    const ids = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const rows = await tx
        .insert(schema.connections)
        .values([
          {
            kind: 'enrichment',
            name: 'Enrichment',
            config: { connector: 'enrichment', provider: 'pdl' },
          },
          { kind: 'enrichment', name: 'enrichment:pdl', config: { provenance: 'enrichment:pdl' } },
          { kind: 'slack', name: 'Unconfigured Slack', config: { connector: 'slack' } },
        ])
        .returning({ id: schema.connections.id });
      await tx.insert(schema.ingestRuns).values({
        connectionId: rows[1]?.id as string,
        kind: 'import',
        status: 'succeeded',
        startedAt: new Date('2026-09-26T12:00:00.000Z'),
        finishedAt: new Date('2026-09-26T12:00:00.000Z'),
      });
      return rows;
    });
    const raw = await h.json('/v1/connections');
    const listed = ListConnectionsOutput.parse(raw);
    expect(listed).toEqual(raw);
    expect(listed.connections.find((r) => r.id === ids[0]?.id)).toMatchObject({
      internal: false,
      provider: 'pdl',
      identityCount: 0,
      health: { state: 'healthy' },
      runs7d: {
        total: 0,
        failed: 0,
        days: Array.from({ length: 7 }, () => ({
          startedAt: expect.any(String),
          total: 0,
          failed: 0,
        })),
      },
      matching: { verifiedEmailAccounts: 0, share: null },
      lastRun: { finishedAt: '2026-09-26T12:00:00.000Z' },
    });
    expect(listed.connections.find((r) => r.id === ids[1]?.id)).toMatchObject({ internal: true });
    expect(listed.connections.find((r) => r.id === ids[2]?.id)).toMatchObject({
      health: { state: 'attention', reason: 'setup_incomplete', fix: { action: 'open_setup' } },
    });
    expect(await h.json(`/v1/connections/${ids[1]?.id}`, { token: h.adminToken })).toMatchObject({
      name: 'enrichment:pdl',
      health: { state: 'healthy' },
    });
    for (const row of listed.connections) {
      expect(row).not.toHaveProperty('config');
      expect(row).not.toHaveProperty('credentials');
    }
  });
});
