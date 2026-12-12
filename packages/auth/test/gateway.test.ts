import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gatewayResource, gatewaySlugInResource, workspaceInResource } from '../src/mcp.js';
import { type AuthHarness, authHarness, databaseUrl, PUBLIC_URL } from './harness.js';

const workspace = '11111111-1111-4111-8111-111111111111';
const registration = '22222222-2222-4222-8222-222222222222';
it('parses only canonical gateway resources while consent retains its workspace', () => {
  const url = gatewayResource(PUBLIC_URL, workspace, 'vendor', registration);
  expect(workspaceInResource(PUBLIC_URL, url)).toBe(workspace);
  expect(gatewaySlugInResource(PUBLIC_URL, url)).toBe('vendor');
  expect(
    gatewaySlugInResource(
      PUBLIC_URL,
      gatewayResource(PUBLIC_URL, workspace, 'vendor', registration, 4),
    ),
  ).toBe('vendor');
  for (const suffix of ['.0', '.01', '.2147483648'])
    expect(gatewaySlugInResource(PUBLIC_URL, url + suffix)).toBeNull();
  expect(gatewaySlugInResource(PUBLIC_URL, url.split('~')[0] as string)).toBeNull();
  expect(gatewaySlugInResource(PUBLIC_URL, url.replace('22222222', 'ABCDEFAB'))).toBeNull();
  for (const suffix of ['?x=1', '/', '#fragment', '/other'])
    expect(gatewaySlugInResource(PUBLIC_URL, url + suffix)).toBeNull();
  expect(gatewaySlugInResource(PUBLIC_URL, `${PUBLIC_URL}/mcp/${workspace}`)).toBeNull();
});
describe.skipIf(databaseUrl() === null)('restricted gateway resource probe', () => {
  let h: AuthHarness, ws: string, id: string;
  beforeAll(async () => {
    h = await authHarness();
    ws = await h.workspace('Gateway auth');
    id = await h.t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.gatewayServers)
        .values({
          slug: 'vendor',
          displayName: 'Vendor',
          url: 'https://vendor.example/mcp',
          authMode: 'none',
          createdByType: 'system',
        })
        .returning();
      if (!row) throw new Error('Gateway fixture missing');
      return row.id;
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  it('allows only auth to ask a boolean; app cannot call it and auth cannot read tenant config', async () => {
    const query = 'select public.gateway_server_is_live($1::uuid, $2, $3::uuid) as live';
    expect((await h.pool.query(query, [ws, 'vendor', id])).rows).toEqual([{ live: true }]);
    expect((await h.pool.query(query, [workspace, 'vendor', id])).rows).toEqual([{ live: false }]);
    expect((await h.pool.query(query, [ws, 'invented', id])).rows).toEqual([{ live: false }]);
    await expect(h.pool.query('select * from gateway_servers')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      h.t.db.tenant(ws, (tx) =>
        tx.execute(sql`select public.gateway_server_is_live(${ws}::uuid, 'vendor', ${id}::uuid)`),
      ),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
  });
  it('scopes FORCE RLS to the requested workspace and restores the caller context', async () => {
    const client = await h.pool.connect();
    try {
      await client.query('begin');
      for (const previous of ['', workspace]) {
        await client.query("select set_config('app.workspace_id', $1, true)", [previous]);
        for (const [tenant, slug, live] of [
          [ws, 'vendor', true],
          [workspace, 'vendor', false],
          [ws, 'Vendor', false],
          [ws, 'invented', false],
        ] as const) {
          expect(
            (
              await client.query(
                'select public.gateway_server_is_live($1::uuid, $2, $3::uuid) as live',
                [tenant, slug, id],
              )
            ).rows,
          ).toEqual([{ live }]);
          expect(
            (await client.query("select current_setting('app.workspace_id', true) as tenant")).rows,
          ).toEqual([{ tenant: previous }]);
        }
      }
    } finally {
      await client.query('rollback');
      client.release();
    }
  });
  it('mints only live-slug resources and refuses a deleted slug even if a resource already exists', async () => {
    const register = await h.call('/auth/oauth2/register', {
      method: 'POST',
      body: {
        client_name: 'Gateway',
        redirect_uris: ['http://127.0.0.1:8765/callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
        scope: 'read write',
      },
    });
    expect(register.status).toBe(201);
    const clientId = (register.body as { client_id: string }).client_id;
    const authorize = (resource: string) =>
      h.call(
        `/auth/oauth2/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: 'http://127.0.0.1:8765/callback', response_type: 'code', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', scope: 'read', resource })}`,
      );
    const canonical = gatewayResource(PUBLIC_URL, ws, 'vendor', id);
    const invented = gatewayResource(PUBLIC_URL, ws, 'invented', id);
    await authorize(canonical);
    await authorize(invented);
    const resources = await h.auth.db.select().from(h.auth.tables.oauthResource);
    expect(resources.some((r) => r.identifier === canonical)).toBe(true);
    expect(resources.some((r) => r.identifier === invented)).toBe(false);
    await h.t.db.tenant(ws, (tx) =>
      tx
        .update(schema.gatewayServers)
        .set({ deletedAt: new Date() })
        .where(eq(schema.gatewayServers.id, id)),
    );
    expect(
      (
        await h.pool.query('select public.gateway_server_is_live($1::uuid, $2, $3::uuid) as live', [
          ws,
          'vendor',
          id,
        ])
      ).rows,
    ).toEqual([{ live: false }]);
    // A previously minted slug-only resource row can outlive its registration.
    const legacy = canonical.split('~')[0] as string;
    await h.auth.db.insert(h.auth.tables.oauthResource).values({
      id: 'legacy-gateway',
      identifier: legacy,
      name: 'Legacy gateway',
    });
    expect((await authorize(legacy)).body).toMatchObject({ error: 'invalid_target' });
    const [replacement] = await h.t.db.tenant(ws, (tx) =>
      tx
        .insert(schema.gatewayServers)
        .values({
          slug: 'vendor',
          displayName: 'Replacement',
          url: 'https://vendor.example/mcp',
          authMode: 'none',
          createdByType: 'system',
        })
        .returning(),
    );
    if (!replacement) throw new Error('Replacement gateway missing');
    const renewed = gatewayResource(PUBLIC_URL, ws, 'vendor', replacement.id);
    await authorize(renewed);
    const rows = await h.auth.db.select().from(h.auth.tables.oauthResource);
    expect(rows.some((r) => r.identifier === renewed)).toBe(true);
    const denied = await authorize(canonical);
    expect(denied.status).toBe(400);
    expect(denied.body).toMatchObject({ error: 'invalid_target' });
  });
});
