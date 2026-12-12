import { signForward } from '@ocmgr/auth/polar-webhook';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AuthHarness, authHarness, databaseUrl } from '../../../packages/auth/test/harness.js';
import { createApp } from '../src/app.js';

const secret = 'app-discovery-test';
describe.skipIf(databaseUrl() === null)('control app tenant discovery database', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('reads live claims across workspaces through the restricted role, maps only supported vendors and refuses replay', async () => {
    const expected = [];
    for (const [i, kind] of ['github', 'slack', 'piece:hubspot', 'discord'].entries()) {
      const workspaceId = await h.workspace(`app discovery ${i}`);
      await h.t.db.tenant(workspaceId, async (tx) => {
        const [connection] = await tx
          .insert(schema.connections)
          .values({ kind: 'generic', name: 'Discovery fixture', config: {} })
          .returning();
        if (!connection) throw new Error('missing connection');
        await tx.insert(schema.instanceAppInstallations).values([
          { connectionId: connection.id, kind, tenantId: `live-${i}` },
          { connectionId: connection.id, kind, tenantId: `released-${i}`, releasedAt: new Date() },
        ]);
      });
      if (kind !== 'discord')
        expected.push({
          vendor: kind === 'piece:hubspot' ? 'hubspot' : kind,
          tenantId: `live-${i}`,
        });
    }
    const request = (id: string) =>
      createApp({ db: h.t.db, auth: h.auth, controlSecret: secret }).request(
        '/webhooks/control/app-tenants',
        {
          method: 'POST',
          body: '{}',
          headers: { 'webhook-id': id, 'x-ocmgr-forward-signature': signForward('{}', id, secret) },
        },
      );
    const response = await request('app-tenants:shape');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { tenants: { vendor: string; tenantId: string }[] };
    expect(body.tenants).toHaveLength(3);
    expect(body.tenants).toEqual(expect.arrayContaining(expected));
    expect(
      (await Promise.all([request('app-tenants:replicas'), request('app-tenants:replicas')]))
        .map((r) => r.status)
        .sort(),
    ).toEqual([200, 401]);
    expect((await request('sso-domains:wrong-prefix')).status).toBe(401);
  });
});
