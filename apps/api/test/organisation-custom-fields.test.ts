import { genericConnector } from '@ocmgr/connector-generic';
import { schema } from '@ocmgr/db';
import { createConnection } from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('organisation custom fields parity', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .insert(schema.organisations)
        .values({ key: 'domain:acme.io', name: 'Acme', kind: 'email_domain' }),
    );
  });
  afterAll(async () => {
    await h?.close();
  });
  it('sets through REST and clears through MCP with the same detail and definition reads', async () => {
    const path = '/v1/organisations/domain%3Aacme.io';
    expect(
      await h.json(`${path}/custom-fields`, post({ field: 'plan', value: 'Enterprise' })),
    ).toMatchObject({ key: 'plan', value: 'Enterprise' });
    expect(await h.json('/v1/custom-fields?subject=organisation')).toMatchObject({
      fields: [expect.objectContaining({ subject: 'organisation', organisationCount: 1 })],
    });
    const tool = TOOLS_BY_NAME.get('set_organisation_custom_field');
    if (!tool) throw new Error('missing tool');
    await tool.handler(
      directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true }),
      { organisation: 'domain:acme.io', field: 'plan', value: null },
    );
    expect(await h.json(path)).toMatchObject({
      customFields: [expect.objectContaining({ key: 'plan', value: null })],
    });
  });

  it('refuses a field on the wrong subject as USAGE, not a 500', async () => {
    await h.json(
      '/v1/organisations/domain%3Aacme.io/custom-fields',
      post({ field: 'tier', value: 'Gold' }),
    );
    const memberId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const identity = await seedIdentity(tx, await seedConnection(tx));
      return identity.memberId;
    });
    const onMember = await h.request(
      `/v1/members/${memberId}/custom-fields`,
      post({ field: 'tier', value: 'Gold' }),
    );
    expect(onMember.status).toBe(400);
    expect(((await onMember.json()) as { error: { code: string } }).error.code).toBe('USAGE');
    await h.json(`/v1/members/${memberId}/custom-fields`, post({ field: 'seat', value: 'A1' }));
    const onOrganisation = await h.request(
      '/v1/organisations/domain%3Aacme.io/custom-fields',
      post({ field: 'seat', value: 'A1' }),
    );
    expect(onOrganisation.status).toBe(400);
    expect(((await onOrganisation.json()) as { error: { code: string } }).error.code).toBe('USAGE');
  });

  it('answers a clash with an ordinary connection called Manual as CONFLICT', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(tx, { kind: 'generic', name: 'Manual', config: {} }, genericConnector),
    );
    const response = await h.request('/v1/connections', {
      ...post({ kind: 'generic', name: 'Manual', config: { manual: true } }),
      token: h.adminToken,
    });
    expect(response.status).toBe(409);
    const renamed = await h.request('/v1/connections', {
      ...post({ kind: 'generic', name: 'Contributions', config: { manual: true } }),
      token: h.adminToken,
    });
    expect(renamed.status).toBe(400);
  });
});
