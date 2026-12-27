import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('REST contract regressions', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
  });
  afterAll(async () => h?.close());
  const write = (method: string, body: unknown = {}) => ({
    method,
    body: JSON.stringify(body),
    token: h.adminToken,
  });

  it('round-trips writable settings using the GET names and legacy aliases', async () => {
    const patch = await h.request(
      '/v1/settings',
      write('PATCH', {
        teamDomains: ['contract.example'],
        replySlaHours: 9,
        judgmentEnabled: false,
        eventsIncludePersonalData: false,
        enrichmentCaps: {},
      }),
    );
    expect(patch.status, await patch.clone().text()).toBe(200);
    const read = await h.json('/v1/settings');
    expect(read).toMatchObject({
      teamDomains: ['contract.example'],
      replySlaHours: 9,
      judgmentEnabled: false,
    });
    expect(
      (
        await h.request(
          '/v1/settings',
          write('PATCH', { team_domains: [], judgment: { enabled: true } }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h.request(
          '/v1/settings',
          write('PATCH', { teamDomains: [], team_domains: ['different.example'] }),
        )
      ).status,
    ).toBe(400);
  });

  it('POST and DELETE share soft-delete semantics and refuse already-deleted reports and tags', async () => {
    for (const resource of ['reports', 'tags']) {
      const body =
        resource === 'reports'
          ? { name: 'contract report', sql: 'select 1 as n' }
          : { name: 'contract tag' };
      const created = await h.request(`/v1/${resource}`, write('POST', body));
      expect(created.status, await created.clone().text()).toBe(201);
      const { id } = (await created.json()) as { id: string };
      expect(
        (await h.request(`/v1/${resource}/${id}`, { method: 'DELETE', token: h.adminToken }))
          .status,
      ).toBe(200);
      expect(
        (await h.request(`/v1/${resource}/${id}`, { method: 'DELETE', token: h.adminToken }))
          .status,
      ).toBe(404);
      expect((await h.request(`/v1/${resource}/${id}/delete`, write('POST'))).status).toBe(404);
    }
  });

  it('connection GET and PATCH preserve the public connector kind', async () => {
    const id = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({
          kind: 'generic',
          name: 'compat contract',
          config: { connector: 'commonroom-compat', sourceId: 'contract-test' },
        })
        .returning();
      return row?.id as string;
    });
    const read = await h.json<{ kind: string }>(`/v1/connections/${id}`, { token: h.adminToken });
    const patch = await h.request(`/v1/connections/${id}`, write('PATCH', { status: 'paused' }));
    expect(patch.status, await patch.clone().text()).toBe(200);
    expect(((await patch.json()) as { kind: string }).kind).toBe(read.kind);
  });

  it('rejects query typos and an invalid routing source as USAGE', async () => {
    for (const path of [
      '/v1/activity?needsReply=true',
      '/v1/members?tgas=team',
      '/v1/routing-rules?source=no-such-source',
      '/v1/activity?source=pushapi',
      '/v1/members?source=foo',
      '/v1/routing-deliveries?status=foo',
      '/v1/review?status=foo',
      '/v1/audit?actor_type=foo',
    ]) {
      const res = await h.request(path, { token: h.adminToken });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('USAGE');
    }
    const res = await h.request('/v1/routing-rules?dry_run=true', write('POST'));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('dry_run');
  });

  it.each([
    ['/v1/members?team=true&team=false', 'team'],
    ['/v1/events?limit=100&limit=200', 'limit'],
    ['/v1/review?max_score=%20', 'max_score'],
    ['/v1/sink-deliveries?offset=%20', 'offset'],
    [
      '/v1/notes?targetType=member&targetId=00000000-0000-4000-8000-000000000001&limit=0x10',
      'limit',
    ],
  ])('names the invalid parameter on %s', async (path, name) => {
    const response = await h.request(path, { token: h.adminToken });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'USAGE', message: expect.stringContaining(name) },
    });
  });

  it('rejects nested source enum values before PostgreSQL evaluates a saved filter', async () => {
    for (const source of ['foo', 'pushapi']) {
      for (const filter of [
        { field: 'contact.sources', op: 'any_of', value: ['github', source] },
        { field: 'activity.count', op: 'gte', value: 1, where: { source } },
      ]) {
        const res = await h.request(
          '/v1/segments',
          write('POST', { name: `invalid-${source}`, filter }),
        );
        expect(res.status, await res.clone().text()).toBe(400);
        const error = ((await res.json()) as { error: { code: string; message: string } }).error;
        expect(error.code).toBe('USAGE');
        expect(error.message).toContain('generic');
        expect(error.message).toContain('github');
      }
    }
  });

  it('missing credentials name the fix and stay caller errors', async () => {
    const ids = await h.t.db.tenant(h.workspaceId, async (tx) =>
      tx
        .insert(schema.connections)
        .values([
          { kind: 'slack', name: 'unconfigured slack', config: { connector: 'slack' } },
          {
            kind: 'enrichment',
            name: 'unconfigured enrichment',
            config: {
              connector: 'enrichment',
              provider: 'mcp',
              url: 'https://mcp.example.com',
              tool: 'lookup',
              argument: 'email',
              keyKinds: ['email'],
              mapping: 'contract',
              costRank: 1,
              auth: 'secret',
            },
          },
        ])
        .returning({ id: schema.connections.id }),
    );
    const enrichment = ids[1]?.id as string;
    const verified = await h.request(`/v1/connections/${enrichment}/verify`, write('POST'));
    expect(verified.status, await verified.clone().text()).toBe(200);
    expect(await verified.json()).toMatchObject({
      ok: false,
      message: expect.stringContaining('apiKey'),
      details: { missing: ['apiKey'] },
    });
    const enrichmentDiscovery = await h.request(`/v1/connections/${enrichment}/discover`, {
      token: h.adminToken,
    });
    expect(enrichmentDiscovery.status, await enrichmentDiscovery.clone().text()).toBe(400);
    expect(await enrichmentDiscovery.text()).toContain('apiKey');
    const slack = ids[0]?.id as string;
    const discover = await h.request(`/v1/connections/${slack}/discover`, { token: h.adminToken });
    expect(discover.status).toBe(400);
    expect(((await discover.json()) as { error: unknown }).error).toMatchObject({
      code: 'USAGE',
      message: expect.stringMatching(/Missing connection inputs/),
      hint: expect.stringContaining('PATCH /v1/connections/{id}'),
    });
    const connect = await h.request(`/v1/connections/${slack}/connect`, write('POST'));
    expect(connect.status, await connect.clone().text()).toBe(400);
    const sink = await h.request(
      '/v1/sinks',
      write('POST', {
        name: 'missing connection',
        mapping: 'postgres',
        connection_id: randomUUID(),
      }),
    );
    expect(sink.status, await sink.clone().text()).toBe(404);
  });

  it('compat unknown paths use the same envelopes as other compat errors', async () => {
    const core = await h.request('/community/v1/no-such-route');
    expect(core.status).toBe(404);
    expect(await core.json()).toMatchObject({
      reason: expect.any(String),
      message: expect.any(String),
      docs: expect.stringContaining('https://'),
    });
    const v2 = await h.request('/api/v2/no-such-route');
    expect(v2.status).toBe(404);
    expect(await v2.json()).toMatchObject({ success: false, error: { code: expect.any(String) } });
  });

  it('unknown agent disconnect returns 404', async () => {
    const res = await h.request(
      '/v1/agent-connections/disconnect',
      write('POST', { client_id: 'missing-client', user_id: randomUUID() }),
    );
    expect(res.status, await res.clone().text()).toBe(404);
  });
});
