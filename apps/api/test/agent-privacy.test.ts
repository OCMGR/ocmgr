import { createApiKey, schema } from '@ocmgr/db';
import { setAgentPrivacyMode } from '@ocmgr/engine';
import { setEventsIncludePersonalData } from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('agent privacy over HTTP', () => {
  let h: ApiHarness;
  let memberId: string;
  let agentToken: string;
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    memberId = await h.t.db.tenant(
      h.workspaceId,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
    );
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.memberProfiles).values({ memberId, attrs: { name: 'Ada Example' } }),
    );
    agentToken = (
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createApiKey(tx, {
          name: 'agent',
          scopes: ['admin'],
          purpose: 'agent',
          createdBy: { type: 'user' },
        }),
      )
    ).token;
  });
  afterAll(async () => {
    await h?.close();
  });
  it('applies masked to agent-purpose REST keys but not integration keys or sessions', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) => setAgentPrivacyMode(tx, 'masked'));
    const path = `/v1/members/${memberId}?fields=emails`;
    const denied = await h.request(path, { token: agentToken });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({
      error: { code: 'FORBIDDEN', message: expect.stringContaining('masked') },
    });
    expect((await h.request(path, { token: h.adminToken })).status).toBe(200);
    if (!h.signIn) throw new Error('missing session fixture');
    const cookies = await h.signIn('privacy@example.com', {
      workspaceId: h.workspaceId,
      role: 'owner',
    });
    expect((await h.request(path, { cookies })).status).toBe(200);
    expect(
      (await h.request(`/v1/members/${memberId}?fields=emails_masked`, { token: agentToken }))
        .status,
    ).toBe(200);
  });
  it.each(['/community/v1/auth', '/api/v2/members'])(
    'fails closed on compat %s only for non-standard agent keys',
    async (path) => {
      for (const mode of ['masked', 'pseudonymous'] as const) {
        await h.t.db.tenant(h.workspaceId, (tx) => setAgentPrivacyMode(tx, mode));
        const denied = await h.request(path, { token: agentToken });
        expect(denied.status).toBe(403);
        const body = JSON.stringify(await denied.json());
        expect(body).toContain(mode);
        expect(body).toContain('integration key');
        expect((await h.request(path, { token: h.adminToken })).status).not.toBe(403);
      }
      await h.t.db.tenant(h.workspaceId, (tx) => setAgentPrivacyMode(tx, 'standard'));
      expect((await h.request(path, { token: agentToken })).status).not.toBe(403);
    },
  );
  it('hosted MCP follows masked even with an integration key', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) => setAgentPrivacyMode(tx, 'masked'));
    const response = await h.request(`/mcp/${h.workspaceId}`, {
      method: 'POST',
      token: h.adminToken,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_member', arguments: { id: memberId, fields: ['emails'] } },
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(body)).toContain('FORBIDDEN');
    expect(JSON.stringify(body)).toContain('masked');
  });
  it('binds field updates with admin scope and blocks agent policy loosening', async () => {
    await h.request(`/v1/members/${memberId}/custom-fields`, {
      method: 'POST',
      body: JSON.stringify({ field: 'plan', value: 'pro' }),
    });
    const update = { method: 'PATCH', body: JSON.stringify({ agent_visible: true }) };
    expect((await h.request('/v1/custom-fields/plan', update)).status).toBe(403);
    const updated = await h.request('/v1/custom-fields/plan', { ...update, token: h.adminToken });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toHaveProperty('agentVisible', true);
    await h.t.db.tenant(h.workspaceId, (tx) => setAgentPrivacyMode(tx, 'masked'));
    const denied = await h.request('/v1/settings', {
      method: 'PATCH',
      token: agentToken,
      body: JSON.stringify({ agent_privacy: 'standard' }),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({
      error: { message: expect.stringContaining('masked') },
    });
  });
  it('pseudonymous REST keys get references; integrations and web sessions retain names', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) => setAgentPrivacyMode(tx, 'pseudonymous'));
    const agent = await h.request(`/v1/members/${memberId}`, { token: agentToken });
    expect(agent.status).toBe(200);
    expect(await agent.json()).toMatchObject({
      memberRef: `{{datum:${memberId}}}`,
      memberLabel: expect.stringMatching(/^Member /),
    });
    expect(
      await (await h.request(`/v1/members/${memberId}`, { token: h.adminToken })).json(),
    ).toHaveProperty('name', 'Ada Example');
    if (!h.signIn) throw new Error('session fixture');
    const cookies = await h.signIn('privacy-query@example.com', {
      workspaceId: h.workspaceId,
      role: 'owner',
    });
    expect(await (await h.request(`/v1/members/${memberId}`, { cookies })).json()).toHaveProperty(
      'name',
      'Ada Example',
    );
    await h.t.db.tenant(h.workspaceId, (tx) => setEventsIncludePersonalData(tx, true));
    for (const expression of [
      'display_name',
      'display_name as person',
      'upper(display_name) as person',
    ]) {
      const query = {
        method: 'POST',
        body: JSON.stringify({
          sql: `select ${expression} from analytics.members where member_id = '${memberId}'`,
        }),
      };
      const hidden = await h.request('/v1/analytics/query', { ...query, token: agentToken });
      expect(hidden.status).toBe(200);
      const shown = await h.request('/v1/analytics/query', { ...query, cookies });
      expect(shown.status).toBe(200);
      expect(await hidden.json()).toMatchObject({
        rows: [{ [expression === 'display_name' ? 'display_name' : 'person']: null }],
      });
      expect(JSON.stringify(await shown.json())).toContain(
        expression.startsWith('upper') ? 'ADA EXAMPLE' : 'Ada Example',
      );
    }
  });
});

describe.skipIf(databaseUrl() === null)(
  'agent privacy on file, image and compatibility routes',
  () => {
    let h: ApiHarness;
    let memberId: string;
    let agentToken: string;
    let small: string;
    let large: string;
    beforeAll(async () => {
      h = await apiHarness({ auth: true });
      ({ memberId, small, large } = await h.t.db.tenant(h.workspaceId, async (tx) => {
        const connection = await seedConnection(tx);
        const ada = await seedIdentity(tx, connection);
        const bob = await seedIdentity(tx, connection);
        const orgs = await tx
          .insert(schema.organisations)
          .values([
            { key: 'domain:ada-solo.test', name: 'Ada Solo', kind: 'email_domain' },
            { key: 'domain:big.test', name: 'Big Co', kind: 'email_domain' },
          ])
          .returning({ id: schema.organisations.id, key: schema.organisations.key });
        const solo = orgs.find((o) => o.key === 'domain:ada-solo.test')?.id as string;
        const big = orgs.find((o) => o.key === 'domain:big.test')?.id as string;
        await tx.insert(schema.organisationMembers).values([
          { organisationId: solo, memberId: ada.memberId },
          { organisationId: big, memberId: ada.memberId },
          { organisationId: big, memberId: bob.memberId },
        ]);
        return { memberId: ada.memberId, small: solo, large: big };
      }));
      agentToken = (
        await h.t.db.tenant(h.workspaceId, (tx) =>
          createApiKey(tx, {
            name: 'agent',
            scopes: ['admin'],
            purpose: 'agent',
            createdBy: { type: 'user' },
          }),
        )
      ).token;
    });
    afterAll(async () => {
      await h?.close();
    });
    it('refuses exports and rendered reports to non-standard agent keys before writing anything', async () => {
      const report = (await (
        await h.request('/v1/reports', {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify({ name: 'Rendered', sql: 'select 1 as n' }),
        })
      ).json()) as { id: string };
      for (const mode of ['masked', 'pseudonymous'] as const) {
        await h.t.db.tenant(h.workspaceId, (tx) => setAgentPrivacyMode(tx, mode));
        for (const path of [
          '/v1/presence/export',
          '/v1/export?download=1',
          `/v1/reports/${report.id}.svg`,
          `/v1/reports/${report.id}.png`,
        ]) {
          const denied = await h.request(path, { token: agentToken });
          expect(denied.status, `${mode} ${path}`).toBe(403);
          expect(JSON.stringify(await denied.json())).toContain(mode);
          expect((await h.request(path, { token: h.adminToken })).status, path).not.toBe(403);
        }
      }
    });
    it('withholds avatars and small-organisation logos from pseudonymous agent keys only', async () => {
      const avatar = `/v1/members/${memberId}/avatar`;
      const smallLogo = `/v1/organisations/${small}/logo`;
      const largeLogo = `/v1/organisations/${large}/logo`;
      await h.t.db.tenant(h.workspaceId, (tx) => setAgentPrivacyMode(tx, 'pseudonymous'));
      expect((await h.request(avatar, { token: agentToken })).status).toBe(403);
      expect((await h.request(smallLogo, { token: agentToken })).status).toBe(403);
      // No logo is stored: a refusal would be 403, an allowed read is 404.
      expect((await h.request(largeLogo, { token: agentToken })).status).toBe(404);
      for (const path of [avatar, smallLogo])
        expect((await h.request(path, { token: h.adminToken })).status).toBe(404);
      await h.t.db.tenant(h.workspaceId, (tx) => setAgentPrivacyMode(tx, 'masked'));
      expect((await h.request(avatar, { token: agentToken })).status).toBe(404);
      expect((await h.request(smallLogo, { token: agentToken })).status).toBe(404);
    });
    it('keeps compatibility writes and erasure open to agent keys, and refuses only reads', async () => {
      await h.t.db.tenant(h.workspaceId, (tx) => setAgentPrivacyMode(tx, 'masked'));
      const read = await h.request('/community/v1/members?email=ada@example.com', {
        token: agentToken,
      });
      expect(read.status).toBe(403);
      const push = await h.request('/community/v1/source/12345/user', {
        method: 'POST',
        token: agentToken,
        body: JSON.stringify({ id: 'u-1', fullName: 'Ada Lovelace', email: 'ada@example.com' }),
      });
      expect(push.status).not.toBe(403);
      const erase = await h.request('/community/v1/user/nobody@example.com', {
        method: 'DELETE',
        token: agentToken,
      });
      expect(erase.status).not.toBe(403);
    });
    it.each(['masked', 'pseudonymous'] as const)(
      'projects compatibility write receipts in %s workspaces',
      async (mode) => {
        await h.t.db.tenant(h.workspaceId, (tx) => setAgentPrivacyMode(tx, mode));
        const tag = await h.json<{ id: string }>('/community/v1/tags', {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify({ name: `events-${mode}`, description: 'Contact ada@example.com' }),
        });
        const updated = await h.request(`/community/v1/tags/${tag.id}`, {
          method: 'POST',
          token: agentToken,
          body: JSON.stringify({ name: `meetups-${mode}` }),
        });
        expect(updated.status).toBe(200);
        const detail = (await updated.json()) as { id: string; description?: string };
        expect(detail.id).toBe(tag.id);
        if (mode === 'masked') expect(detail.description).toEqual('Contact a***@example.com');
        else expect(detail).toEqual({ id: tag.id });

        const segment = await h.request('/api/v2/segments', {
          method: 'POST',
          token: agentToken,
          body: JSON.stringify({ name: `events-${mode}` }),
        });
        expect(segment.status).toBe(201);
        const created = (await segment.json()) as { data: { id: string } };
        expect(created).toMatchObject({
          success: true,
          data: { id: expect.stringMatching(/^s_/) },
        });
        if (mode === 'pseudonymous') expect(created.data).not.toHaveProperty('name');

        const missing = await h.request('/community/v1/user/missing@example.com', {
          method: 'DELETE',
          token: agentToken,
        });
        expect(missing.status).toBe(404);
        const refusal = (await missing.json()) as { reason: string; message: string };
        expect(refusal.reason).toBe('not-found');
        expect(refusal.message).not.toContain('missing@example.com');
        if (mode === 'pseudonymous') expect(refusal.message).not.toContain('example.com');
      },
    );
  },
);
