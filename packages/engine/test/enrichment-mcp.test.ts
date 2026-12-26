import { randomBytes } from 'node:crypto';
import { type Connector, ENRICHMENT_MOVED_MESSAGES } from '@ocmgr/core';
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { configureEgress } from '@ocmgr/egress';
import { createMcp, McpConfig } from '@ocmgr/enrichment-mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { enrichmentConnector } from '../../connectors/registry/src/enrichment.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { fakeMcpServer } from '../../enrichment/mcp/test/server.js';
import { connectionNeedsReauth } from '../src/connection-activation.js';
import { HELD_UNTIL_ACTIVE } from '../src/connection-status.js';
import {
  prepareConnectionCreate,
  prepareConnectionUpdate,
  readCredentials,
  setCredentials,
  type UpdateConnectionInput,
  updateConnection,
} from '../src/connections.js';
import { enrichMember, getEnrichmentUsage } from '../src/enrichment.js';
import { enrichmentJobs } from '../src/enrichment-jobs.js';
import {
  enrichmentMcpToken,
  finishEnrichmentMcpOAuth,
  startEnrichmentMcpOAuth,
} from '../src/enrichment-mcp-auth.js';
import { requestEligibleEnrichment, strongKeys } from '../src/enrichment-state.js';
import { ConnectionConfigChangedError } from '../src/errors.js';
import { resolveConnectionCredentials } from '../src/oauth.js';
import { organisationsForMember, rebuildOrganisations } from '../src/organisations.js';
import { recomputeProfiles } from '../src/profiles.js';
import { getMember } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import { type SetupRuntime, verifyConnection, verifyConnections } from '../src/setup.js';
import { setWorkspaceSettings } from '../src/team.js';

describe.skipIf(databaseUrl() === null)('MCP enrichment accounting and authorization', () => {
  let t: TestDatabase, oldKey: string | undefined;
  const servers: Awaited<ReturnType<typeof fakeMcpServer>>[] = [];
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  });
  afterAll(async () => {
    await Promise.all(servers.map((s) => s.close()));
    await t?.close();
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
  });
  async function setup(mode: 'secret' | 'oauth2' | 'cimd' = 'secret') {
    const server = await fakeMcpServer();
    servers.push(server);
    const ws = await seedWorkspace(t.system);
    const config = McpConfig.parse({
      url: server.url,
      tool: 'lookup',
      argument: 'key',
      mapping: 'mcp-example',
      keyKinds: ['email'],
      costRank: 0,
      auth: mode,
    });
    const seeded = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const identity = await seedIdentity(tx, source, { activity: 3 });
      const ingestRunId = await seedIngestRun(tx, source);
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        field: 'email',
        value: 'ada@example.com',
        valueNorm: 'ada@example.com',
        verified: true,
        observedAt: new Date(),
        ingestRunId,
      });
      const [conn] = await tx
        .insert(schema.connections)
        .values({
          kind: 'enrichment',
          name: 'MCP credentials',
          config: { ...config, connector: 'enrichment', provider: 'mcp' },
        })
        .returning({ id: schema.connections.id });
      if (!conn) throw new Error('Missing connection');
      await setCredentials(
        tx,
        conn.id,
        mode === 'secret'
          ? { apiKey: server.state.bearer }
          : mode === 'oauth2'
            ? { clientId: 'customer-client', clientSecret: 'fake-client-secret' }
            : {},
      );
      await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 0, apollo: 0, mcp: 2 } });
      return {
        connectionId: conn.id,
        memberId: identity.memberId,
        identityId: identity.id,
        ingestRunId,
      };
    });
    return {
      ...server,
      ...seeded,
      config,
      ws,
      adapter: createMcp(config, { timeoutMs: 1500 }),
      run: <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn),
    };
  }
  it('uses the configured waterfall, counts a call, caches and exposes unverified provenance', async () => {
    const s = await setup();
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'enriched',
      provider: 'mcp',
      cached: false,
    });
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'enriched',
      cached: true,
    });
    expect(s.state.calls).toBe(1);
    expect(
      (await s.run((tx) => getEnrichmentUsage(tx))).providers.find((p) => p.provider === 'mcp'),
    ).toMatchObject({ calls: 1, cap: 2 });
    const member = await s.run((tx) => getMember(tx, s.memberId, { fields: ['enrichment'] }));
    expect(member.enrichment).toEqual([
      expect.objectContaining({
        server: '127.0.0.1',
        tool: 'lookup',
        observedAt: expect.any(String),
      }),
    ]);
    const observations = await s.run((tx) =>
      tx
        .select({ verified: schema.observations.verified })
        .from(schema.observations)
        .innerJoin(schema.identities, eq(schema.identities.id, schema.observations.identityId))
        .where(eq(schema.identities.sourceKind, 'enrichment')),
    );
    expect(observations.length).toBeGreaterThan(0);
    expect(observations.every((o) => !o.verified)).toBe(true);
  });
  it('discards a lookup paused in flight without applying or caching the result', async () => {
    const s = await setup();
    let release!: () => void;
    let called!: () => void;
    s.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      called = resolve;
    });
    s.state.called = called;
    const pending = enrichMember(t.db, s.ws, s.memberId);
    try {
      await entered;
      const pause = await prepareConnectionUpdate(s.run, {
        connectionId: s.connectionId,
        config: {},
        status: 'paused',
        connectorFor: () => enrichmentConnector,
      });
      await s.run((tx) => updateConnection(tx, pause));
      release();
      expect(await pending).toMatchObject({ status: 'busy', fragments: 0 });
      const cached = await s.run((tx) => tx.select().from(schema.enrichmentCache));
      expect(cached.every((row) => row.fetchedAt === null && row.leaseToken === null)).toBe(true);
      const observations = await s.run((tx) =>
        tx
          .select()
          .from(schema.observations)
          .innerJoin(schema.identities, eq(schema.identities.id, schema.observations.identityId))
          .where(eq(schema.identities.sourceKind, 'enrichment')),
      );
      expect(observations).toEqual([]);
    } finally {
      release();
      await pending.catch(() => {});
    }
  });
  it('stops queued automatic lookups when paused while allowing an explicit manual lookup', async () => {
    const s = await setup();
    await s.run((tx) => requestEligibleEnrichment(tx, [s.memberId]));
    const [request] = await s.run((tx) => tx.select().from(schema.enrichmentRequests));
    expect(request).toMatchObject({ memberId: s.memberId, pending: true, manual: false });
    const pause = await prepareConnectionUpdate(s.run, {
      connectionId: s.connectionId,
      config: {},
      status: 'paused',
      connectorFor: () => enrichmentConnector,
    });
    await s.run((tx) => updateConnection(tx, pause));
    const job = enrichmentJobs().process;
    await job.run(
      { workspaceId: s.ws, memberId: s.memberId },
      {
        db: t.db,
        jobId: 'paused-enrichment',
        jobName: job.name,
        now: () => new Date(),
        log: vi.fn(),
        enqueue: vi.fn(),
      },
    );
    expect(s.state.calls).toBe(0);
    expect(
      (await s.run((tx) => getEnrichmentUsage(tx))).providers.find((p) => p.provider === 'mcp'),
    ).toMatchObject({ calls: 0 });
    // Still queued for the resume, without waking hourly.
    const [waiting] = await s.run((tx) => tx.select().from(schema.enrichmentRequests));
    expect(waiting).toMatchObject({ pending: true });
    expect(waiting?.nextAttemptAt).toEqual(HELD_UNTIL_ACTIVE);
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'enriched',
      cached: false,
    });
    expect(s.state.calls).toBe(1);
  });
  it.each(['paused', 'disconnected', 'needs_reauth'] as const)(
    'does not schedule or spend on automatic enrichment for a %s provider',
    async (status) => {
      const s = await setup();
      await s.run((tx) =>
        tx
          .update(schema.connections)
          .set({ status })
          .where(eq(schema.connections.id, s.connectionId)),
      );
      await s.run((tx) => requestEligibleEnrichment(tx, [s.memberId]));
      expect(await s.run((tx) => tx.select().from(schema.enrichmentRequests))).toEqual([]);
      // Not an answer: try again later, without spending.
      expect(await enrichMember(t.db, s.ws, s.memberId)).toMatchObject({
        status: 'busy',
        retryAfterSeconds: 3600,
      });
      expect(s.state.calls).toBe(0);
      expect(await s.run((tx) => tx.select().from(schema.enrichmentUsage))).toEqual([]);
    },
  );
  it('allows automatic enrichment to retry a provider in error', async () => {
    const s = await setup();
    await s.run((tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'error' })
        .where(eq(schema.connections.id, s.connectionId)),
    );
    await s.run((tx) => requestEligibleEnrichment(tx, [s.memberId]));
    expect(await s.run((tx) => tx.select().from(schema.enrichmentRequests))).toHaveLength(1);
    expect(await enrichMember(t.db, s.ws, s.memberId)).toMatchObject({ status: 'enriched' });
    expect(s.state.calls).toBe(1);
  });
  it.each([
    ['malformed', 1],
    ['oversize', 1],
    ['tool_error', 1],
    ['rate_limit', 1],
    ['body_timeout', 1],
    ['disconnect', 0],
    ['timeout', 0],
  ] as const)('%s accounting retains %i calls', async (mode, calls) => {
    const s = await setup();
    s.state.mode = mode;
    const result = enrichMember(t.db, s.ws, s.memberId, { manual: true, providers: [s.adapter] });
    if (calls === 0) await expect(result).rejects.toMatchObject({ kind: 'network' });
    else expect(await result).toMatchObject({ status: 'failed' });
    expect(
      (await s.run((tx) => getEnrichmentUsage(tx))).providers.find((p) => p.provider === 'mcp')
        ?.calls,
    ).toBe(calls);
    expect(
      (await s.run((tx) => tx.select().from(schema.enrichmentCache))).every(
        (row) => row.fetchedAt === null,
      ),
    ).toBe(true);
  });
  it('uses independently derived domains and applies matching organisation headcount', async () => {
    const s = await setup();
    await s.run(async (tx) => {
      await tx
        .update(schema.connections)
        .set({
          config: { ...s.config, keyKinds: ['domain'], connector: 'enrichment', provider: 'mcp' },
        })
        .where(eq(schema.connections.id, s.connectionId));
      await recomputeProfiles(tx, [s.memberId]);
    });
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'enriched',
    });
    expect(
      await s.run((tx) =>
        tx
          .select({
            domain: schema.organisations.domain,
            employees: schema.organisations.employees,
          })
          .from(schema.organisations),
      ),
    ).toEqual(expect.arrayContaining([{ domain: 'example.com', employees: 42 }]));
  });
  it('reads no person fields out of a domain answer cached before the domain rule', async () => {
    const s = await setup();
    await s.run(async (tx) => {
      await tx
        .update(schema.connections)
        .set({
          config: { ...s.config, keyKinds: ['domain'], connector: 'enrichment', provider: 'mcp' },
        })
        .where(eq(schema.connections.id, s.connectionId));
      await recomputeProfiles(tx, [s.memberId]);
    });
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'enriched',
      cached: false,
    });
    // A legacy domain lookup cache can contain a person returned for the
    // company beside its headcount; the person must not become a member fact.
    const legacy = (organisationDomain?: string) => ({
      fragments: [
        { field: 'name', value: 'Mallory Stranger' },
        { field: 'email', value: 'mallory@example.com' },
        { field: 'employees', value: '42' },
      ],
      ...(organisationDomain ? { organisationDomain } : {}),
    });
    const enrichedNames = () =>
      s.run((tx) =>
        tx
          .select({ value: schema.observations.value })
          .from(schema.observations)
          .innerJoin(schema.identities, eq(schema.identities.id, schema.observations.identityId))
          .where(eq(schema.identities.sourceKind, 'enrichment')),
      );
    await s.run((tx) => tx.update(schema.enrichmentCache).set({ result: legacy('example.com') }));
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'enriched',
      cached: true,
      fragments: 1,
    });
    // Without a matched domain nothing of the answer is usable: a miss, and
    // the waterfall moves on (to PDL and Apollo, which are off here).
    await s.run((tx) => tx.update(schema.enrichmentCache).set({ result: legacy() }));
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'off',
      fragments: 0,
    });
    expect(s.state.calls).toBe(1);
    expect((await enrichedNames()).map((o) => o.value)).not.toEqual(
      expect.arrayContaining(['Mallory Stranger']),
    );
    expect((await enrichedNames()).map((o) => o.value)).not.toEqual(
      expect.arrayContaining(['mallory@example.com']),
    );
  });
  it('caches a domain answer with no matched headcount as a miss, paid for once', async () => {
    const s = await setup();
    await s.run(async (tx) => {
      await tx
        .update(schema.connections)
        .set({
          config: { ...s.config, keyKinds: ['domain'], connector: 'enrichment', provider: 'mcp' },
        })
        .where(eq(schema.connections.id, s.connectionId));
      await recomputeProfiles(tx, [s.memberId]);
    });
    // The company is known but its headcount is not: nothing a domain keeps.
    delete s.state.result.employees;
    for (let i = 0; i < 2; i += 1)
      expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
        status: 'off',
        fragments: 0,
      });
    // One unit, and the second member of the organisation to ask (here the
    // same member again) reads the cached miss instead of paying again.
    expect(s.state.calls).toBe(1);
    const rows = await s.run((tx) => tx.select().from(schema.enrichmentCache));
    expect(rows).toEqual([expect.objectContaining({ keyKind: 'domain', result: null })]);
    expect(rows[0]?.fetchedAt).not.toBeNull();
  });
  it('does not turn purchased emails into employers or domain lookup keys', async () => {
    const s = await setup();
    s.state.result.email = 'ada@purchased.example';
    await s.run((tx) =>
      tx.insert(schema.observations).values({
        identityId: s.identityId,
        ingestRunId: s.ingestRunId,
        field: 'commit_email',
        value: 'ada@native.example',
        valueNorm: 'ada@native.example',
        verified: false,
        observedAt: new Date(),
      }),
    );
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'enriched',
    });
    for (const rebuild of [false, true]) {
      await s.run(async (tx) => {
        if (rebuild) await rebuildOrganisations(tx);
        else await recomputeProfiles(tx, [s.memberId]);
        expect((await organisationsForMember(tx, s.memberId)).map((o) => o.key).sort()).toEqual([
          'domain:example.com',
          'domain:native.example',
        ]);
        expect((await strongKeys(tx, s.memberId)).filter((k) => k.kind === 'domain')).toEqual([
          { kind: 'domain', value: 'example.com' },
          { kind: 'domain', value: 'native.example' },
        ]);
      });
    }
  });
  it('enforces caps and isolates cache by workspace', async () => {
    const s = await setup();
    await s.run((tx) =>
      setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 0, apollo: 0, mcp: 0 } }),
    );
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'off',
    });
    expect(s.state.calls).toBe(0);
    await s.run((tx) =>
      setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 0, apollo: 0, mcp: 1 } }),
    );
    s.state.mode = 'malformed';
    expect(
      await enrichMember(t.db, s.ws, s.memberId, { manual: true, providers: [s.adapter] }),
    ).toMatchObject({ status: 'failed' });
    expect(
      await enrichMember(t.db, s.ws, s.memberId, { manual: true, providers: [s.adapter] }),
    ).toMatchObject({ status: 'off' });
    expect(s.state.calls).toBe(1);
    const other = await setup();
    expect(await enrichMember(t.db, other.ws, other.memberId, { manual: true })).toMatchObject({
      cached: false,
      status: 'enriched',
    });
  });
  it('does not reserve a call without an authorized provider credential', async () => {
    const s = await setup('oauth2');
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'off',
    });
    expect(s.state.calls).toBe(0);
    expect(
      (await s.run((tx) => getEnrichmentUsage(tx))).providers.find((p) => p.provider === 'mcp')
        ?.calls,
    ).toBe(0);
  });
  it.each([
    ['none', 'http://127.0.0.1:9015/mcp', true],
    ['secret', 'http://127.0.0.1:9015/mcp', false],
    ['none', 'https://provider.example/mcp', false],
  ] as const)(
    'schedules a credential-free %s provider at %s only for local no-auth',
    async (auth, url, eligible) => {
      const s = await setup();
      await s.run(async (tx) => {
        await tx
          .update(schema.connections)
          .set({
            credentialsEnc: null,
            config: { ...s.config, auth, url, connector: 'enrichment', provider: 'mcp' },
          })
          .where(eq(schema.connections.id, s.connectionId));
        await requestEligibleEnrichment(tx, [s.memberId]);
        const requests = await tx.select().from(schema.enrichmentRequests);
        expect(
          requests.map(({ memberId, pending, manual }) => ({ memberId, pending, manual })),
        ).toEqual(eligible ? [{ memberId: s.memberId, pending: true, manual: false }] : []);
      });
    },
  );
  it('treats a config no adapter can be built from as a provider that cannot run', async () => {
    // A mapping may disappear after a downgrade, or a legacy config may hold
    // an invalid catalogue ID. Adapter construction must isolate that failure
    // so other providers can still enrich members in the workspace.
    const s = await setup();
    await s.run((tx) =>
      tx
        .update(schema.connections)
        .set({
          config: { ...s.config, connector: 'enrichment', provider: 'mcp', mapping: 'no-such-map' },
        })
        .where(eq(schema.connections.id, s.connectionId)),
    );
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'off',
    });
    expect(s.state.calls).toBe(0);
    expect(
      (await s.run((tx) => getEnrichmentUsage(tx))).providers.find((p) => p.provider === 'mcp')
        ?.calls,
    ).toBe(0);
  });
  it('lets a legacy unknown mapping survive unrelated merges but validates new selections', async () => {
    const s = await setup();
    const legacy = {
      ...s.config,
      connector: 'enrichment',
      provider: 'mcp',
      mapping: 'no-such-map',
    };
    await s.run((tx) =>
      tx
        .update(schema.connections)
        .set({ config: legacy })
        .where(eq(schema.connections.id, s.connectionId)),
    );
    const connector = enrichmentConnector as unknown as Connector;
    const update = { connectionId: s.connectionId, connectorFor: () => connector };
    const prepared = await prepareConnectionUpdate(s.run, { ...update, config: { costRank: 3 } });
    expect((await s.run((tx) => updateConnection(tx, prepared))).config).toMatchObject({
      costRank: 3,
      mapping: 'no-such-map',
    });
    const before = await s.run((tx) => tx.select().from(schema.connections));
    await expect(
      prepareConnectionUpdate(s.run, { ...update, config: { mapping: 'no-such-map' } }),
    ).rejects.toThrow('no-such-map');
    expect(await s.run((tx) => tx.select().from(schema.connections))).toEqual(before);
    await expect(
      prepareConnectionUpdate(s.run, { ...update, config: { mapping: 'another-missing-map' } }),
    ).rejects.toThrow('another-missing-map');
    await expect(
      prepareConnectionUpdate(s.run, { ...update, config: legacy, replace: true }),
    ).rejects.toThrow('no-such-map');
    await expect(
      prepareConnectionCreate({ kind: 'enrichment', config: legacy }, connector),
    ).rejects.toThrow('no-such-map');
    const repaired = await prepareConnectionUpdate(s.run, {
      ...update,
      config: { mapping: 'mcp-example' },
    });
    expect((await s.run((tx) => updateConnection(tx, repaired))).config).toMatchObject({
      costRank: 3,
      mapping: 'mcp-example',
    });
  });
  const runtime: SetupRuntime = {
    connectorFor: () => enrichmentConnector as unknown as Connector,
    credentialsFor: (_connector, stored) => stored,
    publicUrl: 'http://localhost:3000',
  };
  it('reports why authorization is unavailable instead of always saying reconnect', async () => {
    // A setup probe that swallows every `OAuthClientError` into "reconnect"
    // sends an operator to redo an OAuth flow that would not fix a `secret`
    // connection whose bearer token was never pasted — and `verify` stores the
    // sentence it chose in `last_verify_detail`, where Settings keeps showing
    // it. Each reason says what it means; only `invalid_grant` says reconnect.
    const missingSecret = await setup('secret');
    await missingSecret.run((tx) => setCredentials(tx, missingSecret.connectionId, {}));
    expect(await verifyConnection(missingSecret.run, missingSecret.connectionId, runtime)).toEqual({
      ok: false,
      message: 'Missing connection inputs: apiKey.',
      details: { missing: ['apiKey'] },
    });
    const unauthorized = await setup('oauth2');
    expect(await verifyConnection(unauthorized.run, unauthorized.connectionId, runtime)).toEqual({
      ok: false,
      message: 'Reconnect from Settings → Sources.',
      details: {},
    });
    for (const s of [missingSecret, unauthorized]) {
      const [row] = await s.run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
      );
      expect(row?.lastVerifyOk).toBe(false);
      expect(row?.lastVerifyDetail).toMatchObject({ ok: false });
      expect(s.state.calls).toBe(0);
      expect(s.state.tokenRequests).toBe(0);
    }
  });
  it('does not count an initialization refusal as a tool call', async () => {
    const s = await setup();
    s.state.bearer = 'different-fake-token';
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'failed',
    });
    expect(s.state.calls).toBe(0);
    expect(
      (await s.run((tx) => getEnrichmentUsage(tx))).providers.find((p) => p.provider === 'mcp')
        ?.calls,
    ).toBe(0);
  });
  it('coalesces concurrent lookups under one reservation', async () => {
    const s = await setup();
    let release!: () => void;
    s.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const called = new Promise<void>((resolve) => {
      s.state.called = resolve;
    });
    const first = enrichMember(t.db, s.ws, s.memberId, { manual: true });
    await called;
    expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'busy',
    });
    expect(s.state.calls).toBe(1);
    release();
    expect(await first).toMatchObject({ status: 'enriched' });
  });
  it('discards an in-flight result if the configured tool changes', async () => {
    const s = await setup();
    let release!: () => void;
    s.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const called = new Promise<void>((resolve) => {
      s.state.called = resolve;
    });
    const first = enrichMember(t.db, s.ws, s.memberId, { manual: true });
    await called;
    await s.run((tx) =>
      tx
        .update(schema.connections)
        .set({ config: { ...s.config, tool: 'changed', connector: 'enrichment', provider: 'mcp' } })
        .where(eq(schema.connections.id, s.connectionId)),
    );
    release();
    expect(await first).toMatchObject({ status: 'failed' });
    expect(
      (await s.run((tx) => getMember(tx, s.memberId, { fields: ['enrichment'] }))).enrichment,
    ).toEqual([]);
  });
  it('fences a result arriving after erasure and retains uncertain spend', async () => {
    const s = await setup();
    let release!: () => void;
    s.state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const called = new Promise<void>((resolve) => {
      s.state.called = resolve;
    });
    const pending = enrichMember(t.db, s.ws, s.memberId, { manual: true });
    await called;
    await redactMember(t.db, s.ws, { memberId: s.memberId, reason: 'MCP erasure fencing test' });
    release();
    expect(await pending).toMatchObject({ status: 'erased' });
    expect(await s.run((tx) => tx.select().from(schema.enrichmentCache))).toEqual([]);
    expect(
      (await s.run((tx) => getEnrichmentUsage(tx))).providers.find((p) => p.provider === 'mcp')
        ?.calls,
    ).toBe(1);
  });
  it.each(['oauth2', 'cimd'] as const)(
    'authorizes %s with session-bound PKCE, refreshes and calls the bearer fake',
    async (mode) => {
      const s = await setup(mode);
      await s.run((tx) =>
        tx
          .update(schema.connections)
          .set({ status: 'paused' })
          .where(eq(schema.connections.id, s.connectionId)),
      );
      const redirect = new URL(
        await startEnrichmentMcpOAuth(
          t.db,
          s.ws,
          s.connectionId,
          'owner-session',
          'https://ocmgr.example',
        ),
      );
      const [started] = await s.run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
      );
      expect(started?.status).toBe('paused');
      expect(
        await s.run((tx) =>
          tx
            .select()
            .from(schema.auditEvents)
            .where(eq(schema.auditEvents.action, 'connection.connected')),
        ),
      ).toHaveLength(0);
      expect(redirect.searchParams.get('client_id')).toBe(
        mode === 'cimd'
          ? 'https://ocmgr.example/connect/enrichment/client-metadata.json'
          : 'customer-client',
      );
      expect(redirect.searchParams.get('code_challenge_method')).toBe('S256');
      s.state.challenge = redirect.searchParams.get('code_challenge') ?? '';
      const state = redirect.searchParams.get('state') ?? '';
      await expect(
        finishEnrichmentMcpOAuth(t.db, s.ws, 'other-session', 'https://ocmgr.example', {
          state,
          code: 'fake-code',
        }),
      ).rejects.toThrow();
      expect(
        await finishEnrichmentMcpOAuth(t.db, s.ws, 'owner-session', 'https://ocmgr.example', {
          state,
          code: 'fake-code',
          connectedBy: { userId: 'user-ada', clientIp: '203.0.113.7' },
        }),
      ).toMatchObject({ denied: false });
      const [connected] = await s.run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
      );
      expect(connected?.status).toBe('paused');
      const audited = await s.run((tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'connection.connected')),
      );
      expect(audited).toHaveLength(1);
      // Who connected it, and from where.
      expect(audited[0]).toMatchObject({
        actorType: 'user',
        actorId: 'user-ada',
        subjects: { connectionId: s.connectionId, kind: 'enrichment', clientIp: '203.0.113.7' },
      });
      await expect(
        finishEnrichmentMcpOAuth(t.db, s.ws, 'owner-session', 'https://ocmgr.example', {
          state,
          code: 'fake-code',
        }),
      ).rejects.toThrow();
      await s.run(async (tx) => {
        const c = await readCredentials(tx, s.connectionId);
        await setCredentials(tx, s.connectionId, { ...c, mcp_expires_at: '0' });
        await tx
          .update(schema.connections)
          .set({ lastVerifyAt: new Date(), lastVerifyOk: true })
          .where(eq(schema.connections.id, s.connectionId));
      });
      expect(await enrichmentMcpToken(t.db, s.ws, s.connectionId)).toBe(s.state.bearer);
      expect(s.state.refreshRequests).toBe(1);
      const saved = await s.run((tx) => readCredentials(tx, s.connectionId));
      const [signedIn] = await s.run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
      );
      expect(saved.mcp_server_url).toBe(signedIn?.config.url);
      // The refresh is the same grant, so the connection stays verified.
      const [refreshed] = await s.run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
      );
      expect(refreshed?.lastVerifyOk).toBe(true);
      expect(await enrichMember(t.db, s.ws, s.memberId, { manual: true })).toMatchObject({
        status: 'enriched',
      });
    },
  );
  it('enforces deny on production-default OAuth discovery, exchange and refresh paths', async () => {
    const s = await setup('oauth2');
    const start = () =>
      startEnrichmentMcpOAuth(t.db, s.ws, s.connectionId, 'owner-session', 'https://ocmgr.example');
    const finish = (state: string) =>
      finishEnrichmentMcpOAuth(t.db, s.ws, 'owner-session', 'https://ocmgr.example', {
        state,
        code: 'fake-code',
      });
    try {
      configureEgress('deny');
      await expect(start()).rejects.toThrow();
      expect(s.state.tokenRequests).toBe(0);

      configureEgress('allow');
      const first = new URL(await start());
      s.state.challenge = first.searchParams.get('code_challenge') ?? '';
      configureEgress('deny');
      await expect(finish(first.searchParams.get('state') ?? '')).rejects.toThrow();
      expect(s.state.tokenRequests).toBe(0);

      configureEgress('allow');
      const second = new URL(await start());
      s.state.challenge = second.searchParams.get('code_challenge') ?? '';
      await finish(second.searchParams.get('state') ?? '');
      await s.run(async (tx) => {
        const c = await readCredentials(tx, s.connectionId);
        await setCredentials(tx, s.connectionId, { ...c, mcp_expires_at: '0' });
      });
      const tokenRequests = s.state.tokenRequests;
      configureEgress('deny');
      await expect(enrichmentMcpToken(t.db, s.ws, s.connectionId)).rejects.toThrow();
      await expect(
        resolveConnectionCredentials(
          s.run,
          {
            id: s.connectionId,
            kind: 'enrichment',
            config: { ...s.config, connector: 'enrichment', provider: 'mcp' },
          },
          () => enrichmentConnector,
        ),
      ).rejects.toThrow();
      expect(s.state.tokenRequests).toBe(tokenRequests);
      expect(s.state.refreshRequests).toBe(0);
    } finally {
      configureEgress('allow');
    }
  });
  it('refuses CIMD when not advertised and fences authorization configuration changes', async () => {
    const s = await setup('cimd');
    s.state.cimd = false;
    await expect(
      startEnrichmentMcpOAuth(t.db, s.ws, s.connectionId, 'owner-session', 'https://ocmgr.example'),
    ).rejects.toThrow();
    s.state.cimd = true;
    const redirect = new URL(
      await startEnrichmentMcpOAuth(
        t.db,
        s.ws,
        s.connectionId,
        'owner-session',
        'https://ocmgr.example',
      ),
    );
    s.state.challenge = redirect.searchParams.get('code_challenge') ?? '';
    await s.run((tx) =>
      tx
        .update(schema.connections)
        .set({ config: { ...s.config, tool: 'changed', connector: 'enrichment', provider: 'mcp' } })
        .where(eq(schema.connections.id, s.connectionId)),
    );
    await expect(
      finishEnrichmentMcpOAuth(t.db, s.ws, 'owner-session', 'https://ocmgr.example', {
        state: redirect.searchParams.get('state') ?? '',
        code: 'fake-code',
      }),
    ).rejects.toThrow();
    expect(s.state.tokenRequests).toBe(0);
  });
  /** Replace a connection immediately after a committed read, before its caller resumes. */
  function afterRead(matches: (value: unknown) => boolean, change: () => Promise<void>): TenantDb {
    let changed = false;
    return {
      ...t.db,
      async tenant<T>(workspaceId: string, callback: (tx: TenantTx) => Promise<T>): Promise<T> {
        const value = await t.db.tenant(workspaceId, callback);
        if (!changed && matches(value)) {
          changed = true;
          await change();
        }
        return value;
      },
    };
  }
  const loadedConfig = (value: unknown) =>
    typeof value === 'object' && value !== null && 'config' in value && 'credentials' in value;

  async function replaceMcp(
    s: Awaited<ReturnType<typeof setup>>,
    credentials: Record<string, string>,
  ) {
    await s.run(async (tx) => {
      // setCredentials takes the vault lock before either field changes.
      await setCredentials(tx, s.connectionId, credentials);
      await tx
        .update(schema.connections)
        .set({
          config: {
            ...s.config,
            url: 'https://replacement-provider.example/mcp',
            connector: 'enrichment',
            provider: 'mcp',
          },
          status: 'active',
        })
        .where(eq(schema.connections.id, s.connectionId));
    });
  }

  it('binds reserved MCP credentials to the endpoint before sending the lookup', async () => {
    const s = await setup();
    const replacementToken = 'replacement-provider-test-sentinel';
    s.state.bearer = replacementToken;
    const racedDb = afterRead(
      (value) =>
        typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'call',
      () => replaceMcp(s, { apiKey: replacementToken }),
    );
    expect(await enrichMember(racedDb, s.ws, s.memberId, { manual: true })).toMatchObject({
      status: 'failed',
    });
    expect(s.state.calls).toBe(0);
    expect(
      (await s.run((tx) => getEnrichmentUsage(tx))).providers.find((p) => p.provider === 'mcp')
        ?.calls,
    ).toBe(0);
  });

  it('refuses credentials for a setup probe whose MCP endpoint snapshot changed', async () => {
    const s = await setup();
    await replaceMcp(s, { apiKey: 'replacement-provider-test-sentinel' });
    await expect(
      resolveConnectionCredentials(
        s.run,
        {
          id: s.connectionId,
          kind: 'enrichment',
          config: { ...s.config, connector: 'enrichment', provider: 'mcp' },
        },
        () => enrichmentConnector,
      ),
    ).rejects.toThrow();
  });

  it('binds OAuth start to its first endpoint before discovery', async () => {
    const s = await setup('oauth2');
    const request = vi.fn(fetch);
    const racedDb = afterRead(loadedConfig, () =>
      replaceMcp(s, {
        clientId: 'replacement-client',
        clientSecret: 'replacement-client-test-sentinel',
      }),
    );
    await expect(
      startEnrichmentMcpOAuth(
        racedDb,
        s.ws,
        s.connectionId,
        'owner-session',
        'https://ocmgr.example',
        request,
      ),
    ).rejects.toThrow(/changed.*retry/);
    expect(request).not.toHaveBeenCalled();
  });

  async function setupGrant(
    grant: 'bound' | 'legacy' | 'expired' = 'legacy',
    extra: Record<string, string> = {},
  ) {
    const s = await setup('oauth2');
    const connection = () =>
      s.run(async (tx) => {
        const [row] = await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, s.connectionId));
        if (!row) throw new Error('missing connection');
        return row;
      });
    const credentials = {
      clientId: 'customer-client',
      ...extra,
      mcp_public_url: 'https://ocmgr.example',
      ...(grant === 'bound' ? { mcp_server_url: s.config.url } : {}),
      mcp_tokens: JSON.stringify({
        token_type: 'Bearer',
        access_token: 'first-server-token',
        refresh_token: 'fake-refresh',
      }),
      mcp_expires_at: grant === 'expired' ? '0' : String(Date.now() + 3_600_000),
    };
    await s.run((tx) => setCredentials(tx, s.connectionId, credentials));
    const update = async (
      config: Record<string, unknown>,
      options: Pick<UpdateConnectionInput, 'replace' | 'credentials'> = {},
    ) => {
      const prepared = await prepareConnectionUpdate(s.run, {
        connectionId: s.connectionId,
        connectorFor: () => enrichmentConnector,
        config,
        ...options,
      });
      return s.run((tx) => updateConnection(tx, prepared));
    };
    const verify = (dryRun = false) => verifyConnection(s.run, s.connectionId, runtime, { dryRun });
    const hold = () =>
      s.run((tx) =>
        tx.insert(schema.enrichmentRequests).values({
          memberId: s.memberId,
          nextAttemptAt: HELD_UNTIL_ACTIVE,
          lastStatus: 'busy',
        }),
      );
    const checkHold = async (held = true) => {
      const [request] = await s.run((tx) => tx.select().from(schema.enrichmentRequests));
      expect(request).toMatchObject({ manual: false, pending: true, memberId: s.memberId });
      if (held) expect(request?.nextAttemptAt).toEqual(HELD_UNTIL_ACTIVE);
      else expect(request?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect(s.state.calls).toBe(0);
      expect(await s.run((tx) => tx.select().from(schema.enrichmentUsage))).toEqual([]);
    };
    return { ...s, credentials, connection, update, verify, hold, checkHold };
  }

  it.each(['bound', 'legacy', 'expired'] as const)('refuses a moved %s grant', async (grant) => {
    const s = await setupGrant(grant);
    if (grant !== 'expired')
      expect(await enrichmentMcpToken(t.db, s.ws, s.connectionId)).toBe('first-server-token');
    const updated = await s.update({ url: `${s.url}/moved` });
    expect(updated).not.toHaveProperty('credentials');
    expect(updated).not.toHaveProperty('changedCredentials');
    const [audit] = await s.run((tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.updated')),
    );
    expect(audit?.subjects).toEqual({ connectionId: s.connectionId, changed: ['url'] });
    // A second move must not replace the original binding.
    if (grant === 'bound') await s.update({ url: `${s.url}/again` });
    expect(await s.run((tx) => readCredentials(tx, s.connectionId))).toEqual({
      ...s.credentials,
      mcp_server_url: s.config.url,
    });
    const beforeDryRun = await s.connection();
    await expect(
      enrichmentMcpToken(t.db, s.ws, s.connectionId, undefined, true),
    ).rejects.toMatchObject({ reason: 'invalid_grant' });
    expect(await s.connection()).toEqual(beforeDryRun);
    const request = vi.fn<typeof fetch>();
    await expect(enrichmentMcpToken(t.db, s.ws, s.connectionId, request)).rejects.toMatchObject({
      reason: 'invalid_grant',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('leaves an active legacy row untouched when a dry-run token read finds a mismatch', async () => {
    const s = await setupGrant('bound');
    await s.run((tx) =>
      setCredentials(tx, s.connectionId, { ...s.credentials, mcp_server_url: `${s.url}/other` }),
    );
    const before = await s.connection();
    expect(before.status).toBe('active');
    await expect(
      enrichmentMcpToken(t.db, s.ws, s.connectionId, undefined, true),
    ).rejects.toMatchObject({ reason: 'invalid_grant' });
    expect(await s.connection()).toEqual(before);
  });

  it('holds automatic requests after moving back until the grant verifies', async () => {
    const s = await setupGrant('bound');
    expect(await s.update({ url: `${s.url}/moved` })).toMatchObject({ status: 'needs_reauth' });
    expect((await s.connection()).status).toBe('needs_reauth');
    await s.hold();
    expect(await s.verify()).toMatchObject({
      ok: false,
      message: 'Reconnect from Settings → Sources.',
    });
    expect(await s.update({ tool: 'other' })).toMatchObject({ status: 'needs_reauth' });
    expect(await s.update({ url: s.url })).toMatchObject({ status: 'needs_reauth' });
    expect(await enrichmentMcpToken(t.db, s.ws, s.connectionId)).toBe('first-server-token');
    await s.checkHold();
    s.state.bearer = 'first-server-token';
    expect(await s.verify()).toMatchObject({ ok: false });
    expect((await s.connection()).status).toBe('needs_reauth');
    await s.checkHold();
    s.state.tool = 'other';
    expect(await s.verify()).toMatchObject({ ok: true });
    expect((await s.connection()).status).toBe('active');
    expect((await s.connection()).config).not.toHaveProperty('_reauthPriorStatus');
    await s.checkHold(false);
    // The provider refused this one, so an unrelated edit does not bring it back.
    await s.run((tx) => connectionNeedsReauth(tx, s.connectionId));
    expect(await s.update({ tool: 'third' })).toMatchObject({ status: 'needs_reauth' });
  });

  it.each([
    ['client ID', {}, { clientId: 'replacement-client' }],
    ['sign-in method', { auth: 'cimd' }, undefined],
  ] as const)('ends a sign-in when its %s changes', async (_what, config, credentials) => {
    const s = await setupGrant('bound');
    const updated = await s.update(config, credentials ? { credentials } : {});
    expect(updated).toMatchObject({ status: 'needs_reauth' });
    expect(updated.credentials).toEqual(['clientId']);
    expect(await s.run((tx) => readCredentials(tx, s.connectionId))).toEqual({
      clientId: credentials?.clientId ?? 'customer-client',
    });
  });

  it.each(['active', 'paused'] as const)(
    'restores an %s source only once the replacement key verifies',
    async (status) => {
      const s = await setupGrant('bound');
      if (status === 'paused')
        await s.run((tx) =>
          tx
            .update(schema.connections)
            .set({ status })
            .where(eq(schema.connections.id, s.connectionId)),
        );
      await s.run((tx) => connectionNeedsReauth(tx, s.connectionId));
      await s.hold();
      expect(await s.update({ auth: 'secret' })).toMatchObject({ status: 'needs_reauth' });
      expect(await s.verify()).toMatchObject({ ok: false, details: { missing: ['apiKey'] } });
      expect(await s.update({}, { credentials: { apiKey: 'fake-key' } })).toMatchObject({
        status: 'needs_reauth',
        credentials: ['apiKey', 'clientId'],
      });
      await s.checkHold();
      expect(await s.verify()).toMatchObject({ ok: false });
      expect((await s.connection()).status).toBe('needs_reauth');
      await s.checkHold();
      s.state.bearer = 'fake-key';
      const before = await s.connection();
      expect(await s.verify(true)).toMatchObject({ ok: true });
      expect(await s.connection()).toEqual(before);
      await s.checkHold();
      expect(await s.verify()).toMatchObject({ ok: true });
      await s.checkHold(status === 'paused');
      expect((await s.connection()).status).toBe(status);
      expect((await s.connection()).config).not.toHaveProperty('_reauthPriorStatus');
    },
  );

  it('keeps a key provider stopped on a retryable probe and recovers on verify-all', async () => {
    const s = await setupGrant('bound');
    await s.run((tx) => connectionNeedsReauth(tx, s.connectionId));
    await s.hold();
    await s.update(
      { provider: 'apollo' },
      { replace: true, credentials: { apiKey: 'replacement-key' } },
    );
    const before = await s.connection();
    expect(before.status).toBe('needs_reauth');
    const verify = vi
      .fn<Connector['verify']>()
      .mockResolvedValueOnce({ ok: false, message: 'Busy', details: { retryable: true } })
      .mockResolvedValueOnce({ ok: true, message: 'Accepted', details: {} });
    const setup = {
      ...runtime,
      connectorFor: (row: { kind: string }) =>
        row.kind === 'enrichment' ? { ...enrichmentConnector, verify } : undefined,
    };
    expect(await verifyConnection(s.run, s.connectionId, setup)).toMatchObject({
      details: { retryable: true },
    });
    expect(await s.connection()).toEqual(before);
    await s.checkHold();
    const { results } = await verifyConnections(s.run, setup);
    expect(results.find((r) => r.id === s.connectionId)?.result.ok).toBe(true);
    expect(verify).toHaveBeenCalledWith(
      expect.objectContaining({
        credentials: expect.objectContaining({ apiKey: 'replacement-key' }),
      }),
    );
    expect((await s.connection()).status).toBe('active');
    await s.checkHold(false);
  });

  it('does not release holds when refresh succeeds but the tool check fails', async () => {
    const s = await setupGrant('expired');
    await s.run((tx) => connectionNeedsReauth(tx, s.connectionId));
    await s.hold();
    s.state.tool = 'different';
    expect(await s.verify()).toMatchObject({ ok: false });
    expect(s.state.refreshRequests).toBe(1);
    expect((await s.connection()).status).toBe('needs_reauth');
    await s.checkHold();
  });

  it('keeps a disconnected source disconnected on grant loss and verification', async () => {
    const s = await setupGrant('bound');
    await s.run((tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'disconnected' })
        .where(eq(schema.connections.id, s.connectionId)),
    );
    await s.hold();
    expect(await s.update({ url: `${s.url}/other` })).toMatchObject({ status: 'disconnected' });
    expect(await s.verify()).toMatchObject({ ok: false });
    expect((await s.connection()).status).toBe('disconnected');
    expect(await s.update({ url: s.url })).toMatchObject({ status: 'disconnected' });
    s.state.bearer = 'first-server-token';
    expect(await s.verify()).toMatchObject({ ok: true });
    expect((await s.connection()).status).toBe('disconnected');
    await s.checkHold();
  });

  it('repairs an unreadable URL without attributing an unbound grant to the new server', async () => {
    const s = await setupGrant('legacy', { clientSecret: 'old-secret' });
    const row = await s.connection();
    await s.run((tx) =>
      tx
        .update(schema.connections)
        .set({ config: { ...row.config, url: 'broken' } })
        .where(eq(schema.connections.id, s.connectionId)),
    );
    await expect(s.update({ url: s.url })).rejects.toMatchObject({
      message: ENRICHMENT_MOVED_MESSAGES.clientSecret,
    });
    expect(
      await s.update({ url: s.url }, { credentials: { clientId: 'customer-client' } }),
    ).toMatchObject({
      status: 'needs_reauth',
      credentials: ['clientId'],
    });
    expect(await s.run((tx) => readCredentials(tx, s.connectionId))).toEqual({
      clientId: 'customer-client',
    });
  });

  it('does not mark a first OAuth setup as a lost sign-in', async () => {
    const s = await setup('oauth2');
    const input = await prepareConnectionUpdate(s.run, {
      connectionId: s.connectionId,
      connectorFor: () => enrichmentConnector,
      config: { url: `${s.url}/new` },
      credentials: { clientId: 'new-client' },
    });
    expect(await s.run((tx) => updateConnection(tx, input))).toMatchObject({ status: 'active' });
  });

  it('does not send a stored client secret to a changed server address', async () => {
    const s = await setupGrant('bound', { clientSecret: 'fake-client-secret' });
    const url = `${s.url}/moved`;
    const before = await s.connection();
    await expect(s.update({ url })).rejects.toMatchObject({
      code: 'USAGE',
      message: ENRICHMENT_MOVED_MESSAGES.clientSecret,
    });
    expect(await s.connection()).toEqual(before);
    // An unrelated edit, and the same address spelled differently, keep it.
    await s.update({ tool: 'other', url: s.url.replace('http:', 'HTTP:') });
    expect(await s.run((tx) => readCredentials(tx, s.connectionId))).toEqual(s.credentials);

    await s.update({ url }, { credentials: { clientSecret: 'new-server-secret' } });
    expect(await s.run((tx) => readCredentials(tx, s.connectionId))).toMatchObject({
      clientSecret: 'new-server-secret',
    });
    // A client ID on its own has no secret, and neither does a removed one.
    const again = await s.update(
      { url: `${url}/2` },
      { credentials: { clientId: 'public-client' } },
    );
    expect(again.changedCredentials).toContain('clientSecret');
    expect(await s.run((tx) => readCredentials(tx, s.connectionId))).toEqual({
      clientId: 'public-client',
    });
  });

  it('does not keep a client secret for a later sign-in at another address', async () => {
    const s = await setupGrant('bound', { clientSecret: 'fake-client-secret' });
    const updated = await s.update({ url: `${s.url}/moved`, auth: 'cimd' });
    expect(updated.credentials).toEqual(['clientId']);
    await s.update({ auth: 'oauth2' });
    expect(await s.run((tx) => readCredentials(tx, s.connectionId))).toEqual({
      clientId: 'customer-client',
    });
  });

  it('does not send a stored API key to another provider or server', async () => {
    const s = await setup('secret');
    const update = async (
      config: Record<string, unknown>,
      options: Pick<UpdateConnectionInput, 'replace' | 'credentials'> = {},
    ) => {
      const prepared = await prepareConnectionUpdate(s.run, {
        connectionId: s.connectionId,
        connectorFor: () => enrichmentConnector,
        config,
        ...options,
      });
      return s.run((tx) => updateConnection(tx, prepared));
    };
    const refused = { code: 'USAGE', message: ENRICHMENT_MOVED_MESSAGES.apiKey };
    await expect(update({ url: `${s.url}/moved` })).rejects.toMatchObject(refused);
    await expect(update({ provider: 'pdl' }, { replace: true })).rejects.toMatchObject(refused);
    await update({ provider: 'pdl' }, { replace: true, credentials: { apiKey: 'pdl-key' } });
    await expect(update({ provider: 'apollo' }, { replace: true })).rejects.toMatchObject(refused);
    // Removing it is an answer too.
    expect(
      await update({ provider: 'apollo' }, { replace: true, credentials: { apiKey: null } }),
    ).toMatchObject({ credentials: [] });
  });

  it('lets nobody write the address or token a sign-in stored', async () => {
    const s = await setupGrant('bound');
    for (const credentials of [
      { mcp_server_url: `${s.url}/other` },
      { mcp_tokens: '{"access_token":"pasted","token_type":"Bearer"}' },
    ])
      await expect(s.update({}, { credentials })).rejects.toMatchObject({ code: 'USAGE' });
    expect(await s.run((tx) => readCredentials(tx, s.connectionId))).toEqual(s.credentials);
    // Removing part of a sign-in ends it, or a token could outlive its address.
    expect(await s.update({}, { credentials: { mcp_server_url: null } })).toMatchObject({
      status: 'needs_reauth',
      credentials: ['clientId'],
    });
  });

  it('does not reuse a sign-in after a switch to Apollo and back to MCP elsewhere', async () => {
    const s = await setupGrant();
    const updated = await s.update(
      { provider: 'apollo' },
      { replace: true, credentials: { apiKey: 'fake-apollo-key' } },
    );
    expect(updated.credentials).toEqual(['apiKey', 'clientId']);
    await s.update({ ...s.config, provider: 'mcp', url: `${s.url}/other` }, { replace: true });
    await expect(enrichmentMcpToken(t.db, s.ws, s.connectionId)).rejects.toMatchObject({
      reason: 'invalid_grant',
    });
  });

  it('leaves legacy credentials untouched for an equivalent address or a tool edit', async () => {
    const s = await setupGrant();
    const { credentialsEnc } = await s.connection();
    for (const config of [
      { url: s.url },
      { url: s.url.replace('http:', 'HTTP:') },
      { tool: 'other' },
    ]) {
      await s.update(config);
      expect((await s.connection()).credentialsEnc).toEqual(credentialsEnc);
      expect(await enrichmentMcpToken(t.db, s.ws, s.connectionId)).toBe('first-server-token');
    }
  });

  it('refuses a grant issued elsewhere between reads even when the config is restored', async () => {
    const s = await setupGrant('bound');
    const racedDb = afterRead(loadedConfig, async () => {
      const url = `${s.url}/other`;
      await s.update({ url });
      await s.run((tx) =>
        setCredentials(tx, s.connectionId, {
          ...s.credentials,
          mcp_server_url: url,
          mcp_tokens: JSON.stringify({ token_type: 'Bearer', access_token: 'other-server-token' }),
        }),
      );
      await s.update({ url: s.url });
    });
    await expect(enrichmentMcpToken(racedDb, s.ws, s.connectionId)).rejects.toThrow(
      ConnectionConfigChangedError,
    );
  });

  it('binds OAuth refresh to its first endpoint and leaves replacement status intact', async () => {
    const s = await setup('oauth2');
    const tokens = {
      token_type: 'Bearer',
      access_token: 'old-test-token',
      refresh_token: 'fake-refresh',
      expires_in: 3600,
    };
    await s.run((tx) =>
      setCredentials(tx, s.connectionId, {
        clientId: 'customer-client',
        clientSecret: 'fake-client-secret',
        mcp_public_url: 'https://ocmgr.example',
        mcp_tokens: JSON.stringify(tokens),
        mcp_expires_at: '0',
      }),
    );
    const request = vi.fn(fetch);
    const racedDb = afterRead(loadedConfig, () =>
      replaceMcp(s, {
        clientId: 'replacement-client',
        clientSecret: 'replacement-client-test-sentinel',
        mcp_public_url: 'https://ocmgr.example',
        mcp_tokens: JSON.stringify({ ...tokens, access_token: 'replacement-test-token' }),
        mcp_expires_at: '0',
      }),
    );
    await expect(enrichmentMcpToken(racedDb, s.ws, s.connectionId, request)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    const [current] = await s.run((tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
    );
    expect(current?.status).toBe('active');
  });

  it('refuses an OAuth token replaced between the initial and final read', async () => {
    const s = await setup('oauth2');
    const credentials = {
      clientId: 'customer-client',
      clientSecret: 'fake-client-secret',
      mcp_public_url: 'https://ocmgr.example',
      mcp_tokens: JSON.stringify({ token_type: 'Bearer', access_token: 'old-test-token' }),
      mcp_expires_at: String(Date.now() + 3600000),
    };
    await s.run((tx) => setCredentials(tx, s.connectionId, credentials));
    const racedDb = afterRead(loadedConfig, () =>
      replaceMcp(s, {
        ...credentials,
        mcp_tokens: JSON.stringify({
          token_type: 'Bearer',
          access_token: 'replacement-test-token',
        }),
      }),
    );
    await expect(enrichmentMcpToken(racedDb, s.ws, s.connectionId)).rejects.toThrow();
  });
  it.each(['network', '503', '429'] as const)(
    'preserves an MCP OAuth grant after a transient %s refresh failure',
    async (failure) => {
      const s = await setup('oauth2');
      const credentials = {
        clientId: 'customer-client',
        clientSecret: 'fake-client-secret',
        mcp_public_url: 'https://ocmgr.example',
        mcp_tokens: JSON.stringify({
          token_type: 'Bearer',
          access_token: 'old-test-token',
          refresh_token: 'fake-refresh',
        }),
        mcp_expires_at: '0',
      };
      await s.run(async (tx) => {
        await setCredentials(tx, s.connectionId, credentials);
        await tx
          .update(schema.connections)
          .set({ status: 'active' })
          .where(eq(schema.connections.id, s.connectionId));
      });
      const request: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname === '/token') {
          if (failure === 'network') throw new Error('private transport detail');
          return new Response(
            JSON.stringify({ error: 'server_error', error_description: 'private provider detail' }),
            {
              status: Number(failure),
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        return fetch(input, init);
      };
      await expect(enrichmentMcpToken(t.db, s.ws, s.connectionId, request)).rejects.toMatchObject({
        reason: 'provider',
      });
      const [current] = await s.run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
      );
      expect(current?.status).toBe('active');
      expect(await s.run((tx) => readCredentials(tx, s.connectionId))).toEqual(credentials);
      expect(await enrichmentMcpToken(t.db, s.ws, s.connectionId)).toBe(s.state.bearer);
    },
  );
  it.each(['active', 'paused'] as const)(
    'remembers %s across a dead MCP grant and successful refresh',
    async (status) => {
      const s = await setup('oauth2');
      await s.run((tx) =>
        tx
          .update(schema.connections)
          .set({ status })
          .where(eq(schema.connections.id, s.connectionId)),
      );
      const credentials = {
        clientId: 'customer-client',
        clientSecret: 'fake-client-secret',
        mcp_public_url: 'https://ocmgr.example',
        mcp_expires_at: '0',
        mcp_tokens: JSON.stringify({
          token_type: 'Bearer',
          access_token: 'old-test-token',
          refresh_token: 'revoked-refresh',
        }),
      };
      await s.run((tx) => setCredentials(tx, s.connectionId, credentials));
      await expect(enrichmentMcpToken(t.db, s.ws, s.connectionId)).rejects.toMatchObject({
        reason: 'invalid_grant',
      });
      const [dead] = await s.run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
      );
      expect(dead?.status).toBe('needs_reauth');
      await s.run((tx) =>
        setCredentials(tx, s.connectionId, {
          ...credentials,
          mcp_tokens: JSON.stringify({
            token_type: 'Bearer',
            access_token: 'old-test-token',
            refresh_token: 'fake-refresh',
          }),
        }),
      );
      expect(await enrichmentMcpToken(t.db, s.ws, s.connectionId)).toBe(s.state.bearer);
      const [healed] = await s.run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
      );
      expect(healed?.status).toBe(status);
    },
  );
  it('does not reactivate a newer grant after an older refresh saves successfully', async () => {
    const s = await setup('oauth2');
    const credentials = {
      clientId: 'customer-client',
      clientSecret: 'fake-client-secret',
      mcp_public_url: 'https://ocmgr.example',
      mcp_expires_at: '0',
      mcp_tokens: JSON.stringify({
        token_type: 'Bearer',
        access_token: 'old-test-token',
        refresh_token: 'fake-refresh',
      }),
    };
    await s.run((tx) => setCredentials(tx, s.connectionId, credentials));
    let replaced = false;
    // The token-save transaction returns void. Replace the grant after that
    // commit, before the successful refresher resumes and performs its final read.
    const racedDb = afterRead(
      (value) => value === undefined,
      async () => {
        replaced = true;
        await s.run(async (tx) => {
          await setCredentials(tx, s.connectionId, {
            ...credentials,
            mcp_tokens: JSON.stringify({
              token_type: 'Bearer',
              access_token: 'replacement-test-token',
              refresh_token: 'revoked-refresh',
            }),
          });
          await tx
            .update(schema.connections)
            .set({ status: 'needs_reauth' })
            .where(eq(schema.connections.id, s.connectionId));
        });
      },
    );
    await enrichmentMcpToken(racedDb, s.ws, s.connectionId);
    expect(replaced).toBe(true);
    const [current] = await s.run((tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
    );
    expect(current?.status).toBe('needs_reauth');
  });
  it('does not reactivate a newer grant after an older authorization callback saves successfully', async () => {
    const s = await setup('oauth2');
    const redirect = new URL(
      await startEnrichmentMcpOAuth(
        t.db,
        s.ws,
        s.connectionId,
        'owner-session',
        'https://ocmgr.example',
      ),
    );
    s.state.challenge = redirect.searchParams.get('code_challenge') ?? '';
    let replaced = false;
    const racedDb = afterRead(
      (value) => value === undefined,
      async () => {
        replaced = true;
        await s.run(async (tx) => {
          const current = await readCredentials(tx, s.connectionId);
          await setCredentials(tx, s.connectionId, {
            ...current,
            mcp_tokens: JSON.stringify({
              token_type: 'Bearer',
              access_token: 'replacement-test-token',
              refresh_token: 'revoked-refresh',
            }),
            mcp_expires_at: '0',
          });
          await tx
            .update(schema.connections)
            .set({ status: 'needs_reauth' })
            .where(eq(schema.connections.id, s.connectionId));
        });
      },
    );
    await finishEnrichmentMcpOAuth(racedDb, s.ws, 'owner-session', 'https://ocmgr.example', {
      state: redirect.searchParams.get('state') ?? '',
      code: 'fake-code',
    });
    expect(replaced).toBe(true);
    const [current] = await s.run((tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
    );
    expect(current?.status).toBe('needs_reauth');
    const stored = await s.run((tx) => readCredentials(tx, s.connectionId));
    expect(JSON.parse(stored.mcp_tokens ?? '{}').access_token).toBe('replacement-test-token');
  });
  it.each(['endpoint', 'token'] as const)(
    'does not mark a replacement %s needs_reauth after an in-flight refresh fails',
    async (replacement) => {
      const s = await setup('oauth2');
      await s.run((tx) =>
        setCredentials(tx, s.connectionId, {
          clientId: 'customer-client',
          clientSecret: 'fake-client-secret',
          mcp_public_url: 'https://ocmgr.example',
          mcp_tokens: JSON.stringify({
            token_type: 'Bearer',
            access_token: 'old-test-token',
            refresh_token: 'fake-refresh',
          }),
          mcp_expires_at: '0',
        }),
      );
      let replaced = false;
      const request: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname === '/token') {
          replaced = true;
          const credentials = {
            clientId: replacement === 'endpoint' ? 'replacement-client' : 'customer-client',
            clientSecret:
              replacement === 'endpoint'
                ? 'replacement-client-test-sentinel'
                : 'fake-client-secret',
            mcp_tokens: JSON.stringify({
              token_type: 'Bearer',
              access_token: 'replacement-test-token',
            }),
            mcp_public_url: 'https://ocmgr.example',
            mcp_expires_at: String(Date.now() + 3600000),
          };
          if (replacement === 'endpoint') await replaceMcp(s, credentials);
          else await s.run((tx) => setCredentials(tx, s.connectionId, credentials));
        }
        return fetch(input, init);
      };
      await expect(enrichmentMcpToken(t.db, s.ws, s.connectionId, request)).rejects.toThrow();
      expect(replaced).toBe(true);
      expect(s.state.refreshRequests).toBe(1);
      const [current] = await s.run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, s.connectionId)),
      );
      expect(current?.status).toBe('active');
      const stored = await s.run((tx) => readCredentials(tx, s.connectionId));
      expect(JSON.parse(stored.mcp_tokens ?? '{}').access_token).toBe('replacement-test-token');
    },
  );
});
