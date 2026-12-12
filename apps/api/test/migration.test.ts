import { randomBytes, randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, PUBLIC_URL } from './harness.js';

describe.skipIf(databaseUrl() === null)('Common Room migration controls', () => {
  let h: ApiHarness;
  let connectionId: string;
  let id: string;
  const manifest = {
    version: 1,
    sourceWorkspace: 'room',
    extractedAt: '2026-09-11T12:00:00.000Z',
    coverage: [
      {
        dataset: 'contacts',
        complete: false,
        note: 'Only the active contact segment was exported.',
      },
    ],
    files: [
      {
        name: 'contacts.jsonl',
        dataset: 'contacts',
        format: 'jsonl',
        dialect: 'normalized',
        sha256: 'a'.repeat(64),
        complete: true,
      },
    ],
  };
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    h = await apiHarness();
    const result = await h.request('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ kind: 'commonroom', config: { sourceWorkspace: 'room' } }),
    });
    expect(result.status).toBe(201);
    connectionId = ((await result.json()) as { id: string }).id;
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  it('publishes OAuth client metadata without credentials and keeps authorization browser-only', async () => {
    const metadata = await h.request('/connect/commonroom/client-metadata.json', { token: null });
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      redirect_uris: [`${PUBLIC_URL}/connect/commonroom/callback`],
      token_endpoint_auth_method: 'none',
    });
    expect(
      (
        await h.request(`/connect/commonroom/start?connection=${connectionId}`, {
          token: h.adminToken,
        })
      ).status,
    ).toBe(401);
  });
  it('requires admin for reads as well as writes', async () => {
    const request = {
      method: 'POST',
      body: JSON.stringify({ connectionId, transport: 'bundle', manifest }),
    };
    expect(
      (await h.request('/v1/migrations/inspect', { ...request, token: h.readToken })).status,
    ).toBe(403);
    expect((await h.request('/v1/migrations/inspect', { ...request, token: h.token })).status).toBe(
      403,
    );
    const result = await h.request('/v1/migrations/inspect', { ...request, token: h.adminToken });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      sourceWorkspace: 'room',
      datasets: expect.arrayContaining([
        expect.objectContaining({ dataset: 'contacts', status: 'unverified' }),
      ]),
    });
    const context = directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true });
    await expect(
      TOOLS_BY_NAME.get('get_migration_status')?.handler(context, { id: randomUUID() }),
    ).rejects.toThrow('admin');
  });
  it('stages and imports a page through REST, with status, source inspection and reconciliation through MCP', async () => {
    const input = {
      requestId: randomUUID(),
      connectionId,
      sourceWorkspace: 'room',
      datasets: [{ dataset: 'contacts', transport: 'bundle' }],
      manifest,
    };
    const started = await h.request('/v1/migrations', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify(input),
    });
    expect(started.status).toBe(200);
    id = ((await started.json()) as { id: string }).id;
    const again = await h.json<{ id: string }>('/v1/migrations', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify(input),
    });
    expect(again.id).toBe(id);
    const upload = {
      dataset: 'contacts',
      cursor: null,
      page: {
        records: [
          {
            version: 1,
            dataset: 'contacts',
            id: 'contact',
            name: 'Ada',
            emails: ['ada@example.test'],
            extractedAt: manifest.extractedAt,
          },
        ],
        nextCursor: null,
        total: 1,
      },
    };
    expect(
      (
        await h.request(`/v1/migrations/${id}/pages`, {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify(upload),
        })
      ).status,
    ).toBe(200);
    expect(
      await h.json(`/v1/migrations/${id}/run`, { method: 'POST', token: h.adminToken, body: '{}' }),
    ).toMatchObject({ status: 'processed' });
    expect(
      await h.json(`/v1/migrations/${id}/run`, { method: 'POST', token: h.adminToken, body: '{}' }),
    ).toMatchObject({ status: 'ready' });
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      adminEnabled: true,
    });
    const report = await TOOLS_BY_NAME.get('get_migration_report')?.handler(ctx, { id });
    expect(report).toMatchObject({
      status: 'ready',
      blockers: expect.arrayContaining([
        'activities: not extracted',
        'memberships: not extracted',
        'providers: not extracted',
        'Bundle coverage: contacts: Only the active contact segment was exported.',
      ]),
    });
    expect(
      (
        await h.request(`/v1/migrations/${id}/cutover`, {
          method: 'POST',
          token: h.readToken,
          body: JSON.stringify({ action: 'verify' }),
        })
      ).status,
    ).toBe(403);
    expect(
      await h.json(`/v1/migrations/${id}/cutover`, {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({ action: 'verify' }),
      }),
    ).toMatchObject({ status: 'ready', live: { prepared: false } });
    const minimal = await h.json<{ records: unknown[] }>(`/v1/migrations/${id}/records`, {
      token: h.adminToken,
    });
    expect(JSON.stringify(minimal)).not.toContain('ada@example.test');
    expect((await h.request(`/v1/migrations/${id}`, { token: h.readToken })).status).toBe(403);
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.outboundEvents)),
    ).toHaveLength(0);
  });
  it('cancellation leaves imported observations intact', async () => {
    expect(
      (
        await h.request(`/v1/migrations/${id}/cancel`, {
          method: 'POST',
          token: h.adminToken,
          body: '{}',
        })
      ).status,
    ).toBe(200);
    expect(await h.json(`/v1/migrations/${id}`, { token: h.adminToken })).toMatchObject({
      status: 'cancelled',
    });
    expect(
      (await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.observations))).length,
    ).toBeGreaterThan(0);
  });
});
