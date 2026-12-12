import { randomBytes } from 'node:crypto';
import { CONNECTORS } from '@ocmgr/connectors';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createConnection, readCredentials, updateConnection } from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

vi.mock('@ocmgr/egress', async (original) => {
  const actual = await original<typeof import('@ocmgr/egress')>();
  return {
    ...actual,
    policyFetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
  };
});

describe.skipIf(databaseUrl() === null)('piece OAuth population binding', () => {
  let h: ApiHarness;
  let owner: string[];
  const provider = vi.fn<typeof fetch>();
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `scope:${randomBytes(32).toString('base64')}`);
    h = await apiHarness({ auth: true });
    owner = (await h.signIn?.('piece-scope@example.test', { role: 'owner' })) ?? [];
    vi.stubGlobal('fetch', provider);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await h?.close();
  });
  async function connection(kind: string, config: Record<string, unknown>, credentials = {}) {
    return h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind,
          config,
          credentials: { clientId: 'test-client', clientSecret: 'test-secret', ...credentials },
        },
        CONNECTORS[kind] as Connector,
      ),
    );
  }
  async function authorize(kind: string, id: string, response: Record<string, unknown>) {
    const start = await h.request(`/connect/${kind}/start?connection=${id}`, { cookies: owner });
    expect(start.status).toBe(302);
    const state = new URL(start.headers.get('location') as string).searchParams.get('state');
    provider.mockResolvedValueOnce(Response.json({ access_token: 'test-new', ...response }));
    return h.request(`/connect/${kind}/callback?state=${state}&code=test-code`, { cookies: owner });
  }
  it('requests HubSpot writes only for an existing sink or explicit sink authorization', async () => {
    const row = await connection('piece:hubspot', {});
    const authorizeUrl = async (query = '') => {
      const result = await h.request(`/connect/piece:hubspot/start?connection=${row.id}${query}`, {
        cookies: owner,
      });
      expect(result.status).toBe(302);
      return new URL(result.headers.get('location') as string);
    };
    const source = await authorizeUrl();
    expect(source.searchParams.get('scope')).toBe(
      'crm.objects.contacts.read crm.objects.companies.read',
    );
    expect(source.searchParams.has('optional_scope')).toBe(false);
    const sink = await authorizeUrl('&scopes=sinks');
    expect(sink.searchParams.get('optional_scope')?.split(' ')).toEqual([
      'crm.objects.contacts.write',
      'crm.schemas.contacts.write',
      'crm.objects.companies.write',
      'crm.schemas.companies.write',
    ]);
    const rest = await h.request(`/v1/connections/${row.id}/connect`, {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ scopes: 'sinks' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(rest.status).toBe(200);
    const restLink = (await rest.json()) as { human_url: string };
    expect(new URL(restLink.human_url).searchParams.get('scopes')).toBe('sinks');
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      adminEnabled: true,
      publicUrl: 'https://ocmgr.test',
    });
    const tool = TOOLS_BY_NAME.get('connect_connection');
    if (!tool) throw new Error('missing connect tool');
    const linked = (await tool.handler(ctx, tool.input.parse({ id: row.id, scopes: 'sinks' }))) as {
      human_url: string;
    };
    expect(new URL(linked.human_url).searchParams.get('scopes')).toBe('sinks');
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .insert(schema.sinks)
        .values({ name: 'Writes', kind: 'crm', mapping: 'hubspot', connectionId: row.id }),
    );
    expect((await authorizeUrl()).searchParams.get('optional_scope')).toBe(
      sink.searchParams.get('optional_scope'),
    );
  });
  it('makes a parked unfinished setup due as soon as OAuth completes', async () => {
    const row = await connection('piece:zoom', {});
    const clock = () =>
      h.t.db.tenant(h.workspaceId, async (tx) => {
        const [state] = await tx
          .select({ nextPollAt: schema.pieceStates.nextPollAt })
          .from(schema.pieceStates)
          .where(eq(schema.pieceStates.connectionId, row.id));
        return state?.nextPollAt.getTime() ?? Number.NaN;
      });
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.pieceStates)
        .set({ nextPollAt: new Date(Date.now() + 15 * 60000) })
        .where(eq(schema.pieceStates.connectionId, row.id)),
    );
    expect(await clock()).toBeGreaterThan(Date.now());
    expect((await authorize('piece:zoom', row.id, {})).status).toBe(302);
    expect(await clock()).toBeLessThanOrEqual(Date.now());
  });

  it('refuses portal 222 on portal 111 without changing credentials or identities', async () => {
    const row = await connection(
      'piece:hubspot',
      { hubspotPortalId: '111' },
      { access_token: 'test-old' },
    );
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('missing member');
      await tx.insert(schema.identities).values({
        connectionId: row.id,
        sourceKind: 'generic',
        externalId: '123',
        memberId: member.id,
      });
    });
    const before = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.identities));
    const refused = await authorize('piece:hubspot', row.id, { hub_id: 222 });
    expect(refused.status).toBe(500);
    expect(await refused.json()).toMatchObject({
      error: { code: 'CONFIG', message: expect.stringMatching(/new connection/i) },
    });
    const credentials = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, row.id));
    expect(credentials.access_token === 'test-old').toBe(true);
    expect(await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.identities))).toEqual(
      before,
    );
  });
  it('binds an unbound portal and accepts only that portal on reconnect', async () => {
    const row = await connection('piece:hubspot', {});
    expect((await authorize('piece:hubspot', row.id, { hub_id: 111 })).status).toBe(302);
    const [saved] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, row.id)),
    );
    expect(saved?.config.hubspotPortalId).toBe('111');
    expect((await authorize('piece:hubspot', row.id, { hub_id: 111 })).status).toBe(302);
    expect((await authorize('piece:hubspot', row.id, {})).status).toBe(500);
  });
  it('refuses a Salesforce reconnect to another instance before replacing credentials', async () => {
    const row = await connection(
      'piece:salesforce',
      {},
      { access_token: 'test-old', instance_url: 'https://old.my.salesforce.com' },
    );
    const response = await authorize('piece:salesforce', row.id, {
      instance_url: 'https://other.my.salesforce.com',
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: { code: 'CONFIG', message: expect.stringMatching(/new connection/i) },
    });
    expect(
      (await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, row.id))).instance_url,
    ).toBe('https://old.my.salesforce.com');
  });
  it('keeps PostHog personal keys bound to the configured project and region', async () => {
    // On the personal-key path, both the probe and ingest request the
    // immutable project URL with the supplied key.
    const row = await connection(
      'piece:posthog',
      { projectId: '111', region: 'us' },
      { apiKey: 'test-old' },
    );
    for (const config of [{ projectId: '222' }, { region: 'eu' }]) {
      await expect(
        h.t.db.tenant(h.workspaceId, (tx) =>
          updateConnection(tx, {
            connectionId: row.id,
            config,
            credentials: { apiKey: 'test-other' },
            connectorFor: () => CONNECTORS['piece:posthog'],
          }),
        ),
      ).rejects.toThrow(/new connection/i);
    }
    expect(
      (await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, row.id))).apiKey ===
        'test-old',
    ).toBe(true);
  });
});
