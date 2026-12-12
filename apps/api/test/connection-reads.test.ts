import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { ConnectionRunsOutput, ConnectionStatsOutput } from '@ocmgr/engine';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity, seedWorkspace } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('connection reads over REST and MCP', () => {
  let h: ApiHarness;
  let id: string;
  beforeAll(async () => {
    h = await apiHarness();
    id = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const id = await seedConnection(tx);
      await seedIdentity(tx, id);
      await tx.insert(schema.ingestRuns).values({
        connectionId: id,
        kind: 'import',
        status: 'succeeded',
        counts: { identitiesCreated: 1, secretCounter: 99 },
      });
      return id;
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('allows read scope, shares output schemas and needs no write/admin access in MCP', async () => {
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: false });
    const response = await h.request(`/v1/connections/${id}/stats`, { token: h.readToken });
    expect(response.status).toBe(200);
    const stats = ConnectionStatsOutput.parse(await response.json());
    expect(stats).toMatchObject({ accounts: 1, linked: { accounts: 0, share: 0 } });
    const mcpStats = await TOOL_DEFINITIONS.get_connection_stats.handler(ctx, { id });
    expect({ ...stats, computedAt: '' }).toEqual({ ...mcpStats, computedAt: '' });
    const runs = await h.request(`/v1/connections/${id}/runs?limit=1`, { token: h.readToken });
    expect(runs.status).toBe(200);
    expect(ConnectionRunsOutput.parse(await runs.json())).toEqual(
      await TOOL_DEFINITIONS.list_connection_runs.handler(ctx, { id, limit: 1 }),
    );
  });

  it('never exposes historical diagnostics through REST or MCP at any scope', async () => {
    const source = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const source = await seedConnection(tx);
      await tx.insert(schema.ingestRuns).values([
        {
          connectionId: source,
          kind: 'backfill',
          status: 'failed',
          startedAt: new Date('2020-01-01Z'),
          error:
            'https://synthetic-user:synthetic-password@provider.invalid?api_key=synthetic-api-key Authorization: Bearer synthetic-bearer',
        },
        {
          connectionId: source,
          kind: 'backfill',
          status: 'succeeded',
          startedAt: new Date('2020-01-02Z'),
        },
      ]);
      return source;
    });
    for (const token of [h.readToken, h.token, h.adminToken]) {
      const response = await h.request(`/v1/connections/${source}/runs`, { token });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toMatch(/synthetic-|provider.invalid|Authorization/);
      expect(JSON.parse(body).runs[1].error).toBe(
        'The import failed. Verify the connection and retry the import.',
      );
      const mcp = await h.request(`/mcp/${h.workspaceId}`, {
        token,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_connection_runs', arguments: { id: source } },
        }),
      });
      expect(mcp.status).toBe(200);
      const wire = await mcp.text();
      expect(wire).not.toMatch(/synthetic-|provider.invalid|Authorization/);
      expect(wire).toContain('The import failed. Verify the connection and retry the import.');
    }
    for (const [writeEnabled, adminEnabled] of [
      [false, false],
      [true, false],
      [true, true],
    ] as const) {
      const ctx = directContext({
        db: h.t.db,
        workspaceId: h.workspaceId,
        writeEnabled,
        adminEnabled,
      });
      const body = await TOOL_DEFINITIONS.list_connection_runs.handler(ctx, {
        id: source,
        limit: 25,
      });
      expect(JSON.stringify(body)).not.toMatch(/synthetic-|provider.invalid|Authorization/);
      expect(body.runs[1]?.error).toBe(
        'The import failed. Verify the connection and retry the import.',
      );
    }
  });

  it('also conceals the latest failed run in admin operations reads', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.ingestRuns).values({
        connectionId: id,
        kind: 'backfill',
        status: 'failed',
        error:
          'https://synthetic-user:synthetic-password@provider.invalid?api_key=synthetic-api-key',
      }),
    );
    const response = await h.request('/v1/ops', { token: h.adminToken });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toMatch(/synthetic-|provider.invalid/);
    expect(body).toContain('The import failed. Verify the connection and retry the import.');
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      adminEnabled: true,
    });
    const ops = await TOOL_DEFINITIONS.get_ops_status.handler(ctx, {});
    expect(JSON.stringify(ops)).not.toMatch(/synthetic-|provider.invalid/);
    expect(JSON.stringify(ops)).toContain(
      'The import failed. Verify the connection and retry the import.',
    );
  });

  it('validates limits and cursors and keeps other tenants indistinguishable from missing ids', async () => {
    for (const query of ['limit=0', 'limit=101', 'limit=1.5', 'cursor=garbage']) {
      expect(
        (await h.request(`/v1/connections/${id}/runs?${query}`, { token: h.readToken })).status,
      ).toBe(400);
    }
    const other = await seedWorkspace(h.t.system);
    const hidden = await h.t.db.tenant(other, (tx) => seedConnection(tx));
    for (const missing of [hidden, randomUUID()]) {
      for (const read of ['stats', 'runs'])
        expect(
          (await h.request(`/v1/connections/${missing}/${read}`, { token: h.readToken })).status,
        ).toBe(404);
    }
  });
});
