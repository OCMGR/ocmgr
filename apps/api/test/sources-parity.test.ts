import { randomBytes } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('source agent readiness', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `sources:${randomBytes(32).toString('base64')}`);
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  const create = async (kind: string, config = {}) => {
    const response = await h.request('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ kind, config }),
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { id: string };
  };
  it('keeps stored Postgres credentials bound to the same destination over REST and MCP', async () => {
    const config = { host: 'warehouse.example', database: 'community' };
    const created = await h.request('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        kind: 'piece:postgres',
        config,
        credentials: { user: 'writer', password: 'test-private-value' },
      }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const path = `/v1/connections/${id}`;
    const changed = await h.request(path, {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ config: { host: 'other.example' } }),
    });
    expect(changed.status).toBe(400);
    const error = await changed.text();
    expect(error).toContain('Create a new Postgres connection');
    expect(error).not.toContain('test-private-value');
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      adminEnabled: true,
    });
    await expect(
      TOOLS_BY_NAME.get('update_connection')?.handler(ctx, { id, config: { port: '6432' } }),
    ).rejects.toMatchObject({ name: 'ConnectionScopeChangeError', key: 'port' });
    const detail = await h.request(path, { token: h.adminToken });
    const result = await detail.json();
    expect(result).toMatchObject({ config: { ...config, port: '5432' } });
    expect(JSON.stringify(result)).not.toContain('test-private-value');
  });
  it.each(['slack', 'github', 'discord', 'dev', 'meetup', 'piece:hubspot'])(
    'explains missing %s credentials before probing',
    async (kind) => {
      const config =
        kind === 'github'
          ? { org: 'example' }
          : kind === 'dev'
            ? { organization: 'example' }
            : kind === 'discord'
              ? { guildId: '123456789012345678' }
              : kind === 'meetup'
                ? { urlname: 'example' }
                : {};
      const { id } = await create(kind, config);
      const response = await h.request(`/v1/connections/${id}/verify`, {
        method: 'POST',
        token: h.adminToken,
      });
      const result = await response.json();
      expect(result).toMatchObject({ ok: false, details: { missing: expect.any(Array) } });
      expect(JSON.stringify(result)).toContain('PATCH /v1/connections/{id}');
      expect(JSON.stringify(result)).not.toMatch(/set [A-Z_]+|Run ocmgr/);
    },
  );
  it('refuses backfill for push sources and failed verification', async () => {
    const generic = await create('generic');
    const push = await h.request(`/v1/connections/${generic.id}/backfill`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(push.status).toBe(400);
    expect(JSON.stringify(await push.json())).toContain('POST /v1/sources/{id}/push');
    const csv = await create('csv', { path: '/data/imports/missing.csv' });
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.connections)
        .set({
          lastVerifyOk: false,
          lastVerifyDetail: {
            ok: false,
            message: 'No file or folder at this server path.',
            details: {},
          },
        })
        .where(eq(schema.connections.id, csv.id)),
    );
    const run = await h.request(`/v1/connections/${csv.id}/backfill`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(run.status).toBe(400);
    expect(await run.json()).toMatchObject({
      error: { code: 'USAGE', message: expect.stringContaining('No file or folder') },
    });
  });
  it('reports changed credential names without exposing values', async () => {
    const { id } = await create('generic');
    const response = await h.request(`/v1/connections/${id}`, {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ credentials: { secret: 'replacement-secret-sentinel-long-enough' } }),
    });
    const result = await response.json();
    expect(result).toMatchObject({ changedCredentials: ['secret'] });
    expect(JSON.stringify(result)).not.toContain('replacement-secret');
  });
  it('refuses unconfigured enrichment caps and does not queue impossible lookups', async () => {
    const member = await h.t.db.tenant(h.workspaceId, async (tx) =>
      seedIdentity(tx, await seedConnection(tx)),
    );
    const { queueEnrichment, setWorkspaceSettings, setCredentials } = await import('@ocmgr/engine');
    await expect(
      h.t.db.tenant(h.workspaceId, (tx) =>
        setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 5, apollo: 0 } }),
      ),
    ).rejects.toThrow('No pdl enrichment credentials');
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => queueEnrichment(tx, member.memberId)),
    ).toMatchObject({ status: 'not_configured' });
    const { id } = await create('enrichment', { provider: 'pdl' });
    await h.t.db.tenant(h.workspaceId, (tx) => setCredentials(tx, id, { apiKey: 'test' }));
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => queueEnrichment(tx, member.memberId)),
    ).toMatchObject({ status: 'no_cap' });
  });
});
