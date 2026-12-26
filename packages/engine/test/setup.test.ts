import { randomBytes } from 'node:crypto';
import { createSlackApiConnector, createSlackExportConnector } from '@ocmgr/connector-slack';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ConnectionNotFoundError } from '../src/backfill.js';
import { readCredentials, setCredentials, updateConnection } from '../src/connections.js';
import {
  type SetupRuntime,
  setupStatus,
  type TenantRun,
  verifyConnection,
  verifyConnections,
} from '../src/setup.js';
import { stats } from '../src/stats.js';
import { listConnections } from '../src/unmerge.js';
import { countBySource } from './serial-queries.js';

describe.skipIf(databaseUrl() === null)('connection setup and verification', () => {
  let t: TestDatabase;
  let ws: string;
  let other: string;
  let run: TenantRun;
  const check = vi.fn();
  const connector = {
    name: 'github',
    source: 'github',
    configSchema: z.object({ region: z.string().optional() }),
    cursorSchema: z.unknown(),
    setup: {
      inputs: [{ name: 'token', label: 'Token', kind: 'secret', required: true }],
      humanSteps: [{ human_url: 'https://example.com/setup', what_to_say: 'Install your app.' }],
      verify: { description: 'Check access.' },
    },
    verify: check,
  } as unknown as Connector;
  const runtime: SetupRuntime = {
    connectorFor: () => connector,
    credentialsFor: () => ({ token: 'fixture-secret-value' }),
    publicUrl: 'https://ocmgr.test',
  };
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
    run = (fn) => t.db.tenant(ws, fn);
  });
  afterAll(async () => {
    await t?.close();
  });
  it('verifies all sources sequentially, continuing after failure without preview writes', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const runAll: TenantRun = (fn) => t.db.tenant(workspaceId, fn);
    const first = await runAll((tx) => seedConnection(tx));
    const second = await runAll((tx) => seedConnection(tx));
    let active = 0;
    let peak = 0;
    const verify = vi.fn(async (ctx: { connectionId: string }) => {
      peak = Math.max(peak, ++active);
      try {
        await Promise.resolve();
        if (ctx.connectionId === first) throw new Error('Temporary verification failure');
        return { ok: true, message: 'Ready', details: {} };
      } finally {
        active--;
      }
    });
    const result = await verifyConnections(
      runAll,
      {
        ...runtime,
        connectorFor: () => ({ ...connector, verify }),
      },
      { dryRun: true },
    );
    expect(result.results).toHaveLength(2);
    expect(result.results.find((row) => row.id === first)?.result.ok).toBe(false);
    expect(result.results.find((row) => row.id === second)?.result.ok).toBe(true);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(peak).toBe(1);
    expect(
      (await runAll((tx) => tx.select().from(schema.connections))).every(
        (row) => row.lastVerifyAt === null,
      ),
    ).toBe(true);
  });

  it('verifies a piece against its persisted tenant-scoped lifecycle coverage', async () => {
    const id = await run((tx) => seedConnection(tx));
    const otherId = await t.db.tenant(other, (tx) => seedConnection(tx));
    await run((tx) =>
      tx.insert(schema.pieceStore).values({
        connectionId: id,
        key: 'typeform:all',
        value: { formsSubscribed: 2 },
      }),
    );
    await t.db.tenant(other, (tx) =>
      tx.insert(schema.pieceStore).values({
        connectionId: otherId,
        key: 'typeform:all',
        value: { formsSubscribed: 99 },
      }),
    );
    const verify = vi.fn(async (ctx: { pieceStore?: Record<string, unknown> }) => ({
      ok: true,
      message: 'Coverage',
      details: ctx.pieceStore?.['typeform:all'] ?? {},
    }));
    const piece = { ...connector, name: 'piece:typeform', verify } as unknown as Connector;
    const result = await verifyConnection(run, id, { ...runtime, connectorFor: () => piece });
    expect(result.details).toEqual({ formsSubscribed: 2 });
    expect(verify).toHaveBeenCalledTimes(1);
    const persisted = await run((tx) => tx.select().from(schema.pieceStore));
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.value).toEqual({ formsSubscribed: 2 });
    const missing = await run((tx) => seedConnection(tx));
    expect(
      (await verifyConnection(run, missing, { ...runtime, connectorFor: () => piece })).details,
    ).toEqual({});
  });

  it.each(['generic', 'commonroom-compat'])(
    'counts a push as an import behind a newer poll for %s',
    async (kind) => {
      const id = await run(async (tx) => {
        const id = await seedConnection(tx, 'generic');
        if (kind === 'commonroom-compat')
          await tx
            .update(schema.connections)
            .set({ config: { connector: kind } })
            .where(eq(schema.connections.id, id));
        return id;
      });
      const at = new Date(Date.now() - 60_000);
      await run((tx) =>
        tx.insert(schema.ingestRuns).values([
          { connectionId: id, kind: 'push', status: 'succeeded', startedAt: at, finishedAt: at },
          { connectionId: id, kind: 'poll', status: 'succeeded' },
        ]),
      );
      const result = (await run((tx) => setupStatus(tx, runtime))).connections.find(
        (row) => row.id === id,
      );
      expect(result?.lastImport).toMatchObject({ kind: 'push', status: 'succeeded' });
      expect(result?.lastDelivery).toBeNull();
    },
  );

  it.each(['failed', 'succeeded'] as const)(
    'keeps a %s webhook visible after a push',
    async (status) => {
      const id = await run((tx) => seedConnection(tx, 'generic'));
      const at = Date.now();
      await run((tx) =>
        tx.insert(schema.ingestRuns).values([
          { connectionId: id, kind: 'import', status: 'succeeded', startedAt: new Date(at - 2000) },
          { connectionId: id, kind: 'webhook', status, startedAt: new Date(at - 1000) },
          { connectionId: id, kind: 'push', status: 'failed', startedAt: new Date(at) },
        ]),
      );
      const result = (await run((tx) => setupStatus(tx, runtime))).connections.find(
        (row) => row.id === id,
      );
      expect(result?.lastImport).toMatchObject({ kind: 'push', status: 'failed' });
      expect(result?.lastDelivery).toMatchObject({ kind: 'webhook', status });
    },
  );

  it('ignores pushes on connections without push support', async () => {
    const id = await run((tx) => seedConnection(tx, 'github'));
    await run((tx) =>
      tx.insert(schema.ingestRuns).values([
        {
          connectionId: id,
          kind: 'backfill',
          status: 'succeeded',
          startedAt: new Date(Date.now() - 1000),
        },
        { connectionId: id, kind: 'push', status: 'failed' },
      ]),
    );
    const result = (await run((tx) => setupStatus(tx, runtime))).connections.find(
      (row) => row.id === id,
    );
    expect(result?.lastImport).toMatchObject({ kind: 'backfill', status: 'succeeded' });
    expect(result?.lastDelivery).toBeNull();
  });
  it('keeps failed imports distinct from later successful webhook processing and scopes the evidence', async () => {
    const id = await run((tx) => seedConnection(tx));
    const started = Date.now() - 6 * 60_000;
    await run((tx) =>
      tx.insert(schema.ingestRuns).values([
        {
          connectionId: id,
          kind: 'backfill',
          status: 'failed',
          startedAt: new Date(started),
          finishedAt: new Date(started + 1 * 60_000),
          error: 'must not be returned',
        },
        {
          connectionId: id,
          kind: 'webhook',
          status: 'succeeded',
          startedAt: new Date(started + 2 * 60_000),
          finishedAt: new Date(started + 3 * 60_000),
        },
        {
          connectionId: id,
          kind: 'poll',
          status: 'succeeded',
          startedAt: new Date(started + 4 * 60_000),
          finishedAt: new Date(started + 5 * 60_000),
        },
      ]),
    );
    const result = (await run((tx) => setupStatus(tx, runtime))).connections.find(
      (row) => row.id === id,
    );
    expect(result?.lastImport).toMatchObject({ kind: 'backfill', status: 'failed' });
    expect(result?.lastDelivery).toMatchObject({ kind: 'webhook', status: 'succeeded' });
    expect(JSON.stringify(result)).not.toContain('must not be returned');
    expect(
      (await t.db.tenant(other, (tx) => setupStatus(tx, runtime))).connections.some(
        (row) => row.id === id,
      ),
    ).toBe(false);
  });
  it('skips zero-page closes in both setup channels and finds a real run at a shared timestamp', async () => {
    const id = await run((tx) => seedConnection(tx));
    const base = Date.UTC(2001, 0, 1);
    await run((tx) =>
      tx.insert(schema.ingestRuns).values([
        {
          connectionId: id,
          kind: 'webhook',
          status: 'succeeded',
          counts: { pages: 1 },
          startedAt: new Date(base + 60_000),
        },
        {
          connectionId: id,
          kind: 'import',
          status: 'failed',
          counts: { pages: 0 },
          startedAt: new Date(base + 2 * 60_000),
        },
        {
          connectionId: id,
          kind: 'webhook',
          status: 'succeeded',
          counts: { pages: 0 },
          startedAt: new Date(base + 3 * 60_000),
        },
        {
          connectionId: id,
          kind: 'backfill',
          status: 'succeeded',
          counts: { pages: 0 },
          startedAt: new Date(base + 4 * 60_000),
        },
        // Keep the newest eligible run outside both channels so both use the lookup.
        {
          connectionId: id,
          kind: 'poll',
          status: 'succeeded',
          counts: { pages: 1 },
          startedAt: new Date(base + 6 * 60_000),
        },
      ]),
    );
    const result = (await run((tx) => setupStatus(tx, runtime))).connections.find(
      (row) => row.id === id,
    );
    expect(result?.lastDelivery).toMatchObject({
      kind: 'webhook',
      status: 'succeeded',
      startedAt: new Date(base + 60_000).toISOString(),
    });
    expect(result?.lastImport).toMatchObject({
      kind: 'import',
      status: 'failed',
      startedAt: new Date(base + 2 * 60_000).toISOString(),
    });

    await run((tx) =>
      tx.insert(schema.ingestRuns).values(
        [0, 1].map<typeof schema.ingestRuns.$inferInsert>((pages) => ({
          connectionId: id,
          kind: 'webhook',
          status: pages === 0 ? 'succeeded' : 'failed',
          counts: { pages },
          startedAt: new Date(base + 5 * 60_000),
        })),
      ),
    );
    const shared = (await run((tx) => setupStatus(tx, runtime))).connections.find(
      (row) => row.id === id,
    );
    expect(shared?.lastDelivery).toMatchObject({
      kind: 'webhook',
      status: 'failed',
      startedAt: new Date(base + 5 * 60_000).toISOString(),
    });
  });
  it('persists first scope loss on verify, preserves it while missing and clears restoration', async () => {
    const id = await run((tx) => seedConnection(tx, 'slack'));
    check.mockResolvedValue({
      ok: true,
      message: 'Verified',
      details: { chatWrite: true, imWrite: true },
    });
    await verifyConnection(run, id, runtime);
    check.mockResolvedValue({
      ok: true,
      message: 'Verified',
      details: { chatWrite: false, imWrite: false },
    });
    await verifyConnection(run, id, runtime, { dryRun: true });
    const readLoss = () =>
      run(
        async (tx) =>
          (
            await tx
              .select({ loss: schema.connections.scopeLostAt })
              .from(schema.connections)
              .where(eq(schema.connections.id, id))
          )[0]?.loss,
      );
    expect(await readLoss()).toEqual({});
    await verifyConnection(run, id, runtime);
    const loss = await readLoss();
    expect(loss).toEqual({ chatWrite: expect.any(String), imWrite: expect.any(String) });
    await verifyConnection(run, id, runtime);
    expect(await readLoss()).toEqual(loss);
    check.mockResolvedValue({
      ok: true,
      message: 'Verified',
      details: { chatWrite: true, imWrite: false },
    });
    await verifyConnection(run, id, runtime);
    expect(await readLoss()).toEqual({ imWrite: loss?.imWrite });
  });
  it('marks fragment provenance only when no connector is stored, retaining every row', async () => {
    const cases = [
      ['manual', {}, true],
      ['enrichment:pdl', {}, true],
      ['enrichment:mcp:provider.example (enrich)', {}, true],
      ['api:clay', {}, true],
      ['manual', { connector: 'generic' }, false],
      ['enrichment:pdl', { connector: 'enrichment' }, false],
      ['legacy source', {}, false],
    ] as const;
    for (const [name, config, internal] of cases) {
      const id = await run((tx) => seedConnection(tx));
      await run((tx) =>
        tx.update(schema.connections).set({ name, config }).where(eq(schema.connections.id, id)),
      );
      const row = (await run((tx) => listConnections(tx))).find((r) => r.id === id);
      expect(row).toMatchObject({ id, name, internal });
    }
  });
  it('reports provenance rows as internal with nothing to set up, as Sources hides them', async () => {
    // The connect-sources skill reads get_setup_status first. A provenance row
    // must not resolve through the registry's enrichment fallback: its inputs
    // and human steps would describe a source nobody configured or can see.
    const own = await seedWorkspace(t.system);
    const ids = await t.db.tenant(own, async (tx) => {
      const source = await seedConnection(tx);
      const rows = await tx
        .insert(schema.connections)
        .values([
          { kind: 'enrichment', name: 'enrichment:pdl', config: { provenance: 'enrichment:pdl' } },
          { kind: 'self', name: 'manual', config: { provenance: 'manual' } },
          { kind: 'generic', name: 'api:clay', config: { provenance: 'api:clay' } },
        ])
        .returning({ id: schema.connections.id });
      return { source, internal: rows.map((r) => r.id) };
    });
    const status = await t.db.tenant(own, (tx) =>
      setupStatus(tx, { ...runtime, credentialsFor: () => ({}) }),
    );
    const listed = await t.db.tenant(own, (tx) => listConnections(tx));
    for (const id of ids.internal) {
      expect(status.connections.find((c) => c.id === id)).toMatchObject({
        internal: true,
        missing: [],
        humanSteps: [],
      });
      expect(listed.find((c) => c.id === id)?.internal).toBe(true);
    }
    expect(status.connections.find((c) => c.id === ids.source)).toMatchObject({
      internal: false,
      missing: ['token', 'authorization'],
    });
    // Manual activities land on a listed source that nobody connects.
    await t.db.tenant(own, (tx) =>
      tx.insert(schema.connections).values({
        kind: 'generic',
        name: 'Manual',
        config: { connector: 'generic', manual: true },
      }),
    );
    expect(
      (
        await t.db.tenant(own, (tx) => setupStatus(tx, { ...runtime, credentialsFor: () => ({}) }))
      ).connections.find((c) => c.name === 'Manual'),
    ).toMatchObject({ internal: false, missing: [], humanSteps: [] });
    // The rows Sources counts and the rows setup status says need work agree.
    expect(status.connections.filter((c) => !c.internal).map((c) => c.id)).toEqual(
      listed.filter((c) => !c.internal).map((c) => c.id),
    );
  });
  it('keeps provenance accounts out of the stats source lines, and in the total', async () => {
    // Source lines must exclude provenance-only kinds from identities.bySource.
    const own = await seedWorkspace(t.system);
    const result = await t.db.tenant(own, async (tx) => {
      const [source, clay, manual] = await tx
        .insert(schema.connections)
        .values([
          { kind: 'generic', name: 'Webhook', config: { connector: 'generic' } },
          { kind: 'generic', name: 'api:clay', config: { provenance: 'api:clay' } },
          { kind: 'self', name: 'manual', config: { provenance: 'manual' } },
        ])
        .returning({ id: schema.connections.id });
      const accounts = [
        [source?.id, 'generic'],
        [clay?.id, 'generic'],
        [clay?.id, 'generic'],
        [manual?.id, 'self'],
      ] as const;
      for (const [n, [connectionId, sourceKind]] of accounts.entries()) {
        const [member] = (
          await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
        ).rows;
        await tx.insert(schema.identities).values({
          connectionId: connectionId as string,
          sourceKind,
          externalId: `account-${n}`,
          memberId: member?.id as string,
        });
      }
      const listed = await countBySource(tx, ['generic'] as const);
      return { stats: await stats(tx), listed };
    });
    expect(result.stats.identities).toEqual({
      total: 4,
      bySource: { generic: 1 },
      provenance: 3,
      accounts: 1,
    });
    // Provenance-only kinds do not get source lines, but their members remain
    // in the totals. For visible kinds, the count must agree with the `source`
    // filter, including api:<client> identities of the configured generic kind.
    expect(result.stats.members.active).toBe(4);
    expect(result.stats.members.community).toBe(4);
    expect(result.stats.members.bySource).toEqual({ generic: 3 });
    expect(result.stats.members.bySource).toEqual(result.listed);
  });
  it('keeps reflected keys and encoded credentials out of the stored verification result', async () => {
    const id = await run((tx) => seedConnection(tx));
    const token = 'private-value/+';
    check.mockResolvedValueOnce({
      ok: false,
      message: 'GET /?key=private-value%2F%2B',
      details: { nested: { [token]: token } },
    });
    const result = await verifyConnection(run, id, {
      ...runtime,
      credentialsFor: () => ({ token }),
    });
    const [stored] = await run((tx) =>
      tx
        .select({ check: schema.connections.lastVerifyDetail })
        .from(schema.connections)
        .where(eq(schema.connections.id, id)),
    );
    expect(stored?.check).toEqual(result);
    expect(JSON.stringify(result)).not.toContain('private-value');
  });
  it('records successful verification and exposes setup state without secrets', async () => {
    const id = await run((tx) => seedConnection(tx));
    check.mockResolvedValue({
      ok: true,
      message: 'Accepted fixture-secret-value',
      details: { token: 'fixture-secret-value', nested: { value: 'fixture-secret-value' } },
    });
    const result = await verifyConnection(run, id, runtime);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain('fixture-secret-value');
    const status = await run((tx) => setupStatus(tx, runtime));
    const row = status.connections.find((row) => row.id === id);
    expect(row?.lastVerify?.ok).toBe(true);
    expect(row?.missing).toEqual([]);
    expect(row?.humanSteps).toEqual([]);
    expect(JSON.stringify(status)).not.toContain('fixture-secret-value');
  });
  it('projects verification details, latest run and Slack pairing without config or credentials', async () => {
    const id = await run((tx) => seedConnection(tx, 'slack'));
    await run((tx) =>
      tx
        .update(schema.connections)
        .set({ config: { connector: 'slack', teamId: 'T0123456', channels: ['private'] } })
        .where(eq(schema.connections.id, id)),
    );
    check.mockResolvedValue({
      ok: true,
      message: 'No addresses read',
      details: { emailScope: false, teamId: 'T0123456' },
    });
    await verifyConnection(run, id, runtime);
    await run((tx) =>
      tx.insert(schema.ingestRuns).values({
        workspaceId: ws,
        connectionId: id,
        kind: 'backfill',
        status: 'running',
        counts: { pages: 14, estimatedPages: 40 },
      }),
    );
    const row = (await run((tx) => listConnections(tx))).find((row) => row.id === id);
    expect(row).toMatchObject({
      direction: 'source',
      teamId: 'T0123456',
      lastVerify: { ok: true, details: { emailScope: false } },
      lastRun: { status: 'running', progress: { done: 14, estimated: 40 } },
    });
    expect(row).not.toHaveProperty('config');
    expect(JSON.stringify(row)).not.toContain('fixture-secret-value');
    expect(JSON.stringify(row)).not.toContain('private');
    expect(await t.db.tenant(other, (tx) => listConnections(tx))).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id })]),
    );
  });
  /**
   * A run's stored `error` is a connector exception: it can carry the provider
   * URL it was calling, a query string, or the token in it. `listConnections`
   * is the read the Sources screen makes on every page load, so it substitutes
   * a sentence rather than passing the exception through.
   */
  it('never puts a stored run exception on the list row', async () => {
    const id = await run((tx) => seedConnection(tx));
    await run((tx) =>
      tx.insert(schema.ingestRuns).values({
        workspaceId: ws,
        connectionId: id,
        kind: 'backfill',
        status: 'failed',
        error: 'GET https://api.example/v1/users?token=fixture-secret-value failed: 401',
      }),
    );
    const row = (await run((tx) => listConnections(tx))).find((row) => row.id === id);
    expect(row?.lastRun?.status).toBe('failed');
    expect(row?.lastRun?.error).toBe(
      'The latest import failed. Verify the connection and retry the import.',
    );
    expect(JSON.stringify(row)).not.toContain('fixture-secret-value');
    expect(JSON.stringify(row)).not.toContain('api.example');
  });

  /**
   * `teamId` is the one key of `config` a list route lifts out, and the reason
   * is specific to Slack: two connections pinned to the same team are one
   * workspace read twice, and the matcher's same-source penalty depends on
   * saying so. It is not a general licence to publish config keys, so a
   * connection of any other kind that happens to store a `teamId` must not
   * carry one onto the row. `slack-export` is not a `SOURCE_KINDS` member —
   * it is a `slack` row with `config.connector` set — which is why the gate
   * reads the connector rather than the column.
   */
  it('lifts teamId out of config for the two Slack kinds and for nothing else', async () => {
    const seed = async (kind: (typeof schema.SOURCE_KINDS)[number], connector: string) => {
      const id = await run((tx) => seedConnection(tx, kind));
      await run((tx) =>
        tx
          .update(schema.connections)
          .set({ config: { connector, teamId: 'T0LEAKED' } })
          .where(eq(schema.connections.id, id)),
      );
      return id;
    };
    const slack = await seed('slack', 'slack');
    const exported = await seed('slack', 'slack-export');
    const github = await seed('github', 'github');
    const discourse = await seed('discourse', 'discourse');
    const rows = await run((tx) => listConnections(tx));
    const teamIdFor = (id: string) => rows.find((row) => row.id === id)?.teamId;
    expect(teamIdFor(slack)).toBe('T0LEAKED');
    expect(teamIdFor(exported)).toBe('T0LEAKED');
    expect(teamIdFor(github)).toBeUndefined();
    expect(teamIdFor(discourse)).toBeUndefined();
    for (const id of [slack, exported, github, discourse]) {
      const row = rows.find((row) => row.id === id);
      expect(row).not.toHaveProperty('config');
      expect(row).not.toHaveProperty('credentials');
    }
  });
  it('pauses and resumes through connection update without removing history', async () => {
    const id = await run((tx) => seedConnection(tx));
    const paused = await run((tx) =>
      updateConnection(tx, {
        connectionId: id,
        config: {},
        status: 'paused',
        connectorFor: () => connector,
      }),
    );
    expect(paused.status).toBe('paused');
    const resumed = await run((tx) =>
      updateConnection(tx, {
        connectionId: id,
        config: {},
        status: 'active',
        connectorFor: () => connector,
      }),
    );
    expect(resumed.status).toBe('active');
    expect((await run((tx) => listConnections(tx))).some((row) => row.id === id)).toBe(true);
  });
  it('leaves retired connections of a removed kind out of setup status, and in the list', async () => {
    // Migration 0145 retains disconnected judgment rows with no connector in
    // this build. Setup status must not report a missing connector as a
    // repair step for these retired rows.
    const own = await seedWorkspace(t.system);
    const ids = await t.db.tenant(own, async (tx) => {
      const rows = await tx
        .insert(schema.connections)
        .values([
          {
            kind: 'enrichment',
            name: 'judgment',
            config: { connector: 'judgment' },
            status: 'disconnected',
          },
          { kind: 'enrichment', name: 'unknown live', config: { connector: 'judgment' } },
          { kind: 'github', name: 'paused source', config: {}, status: 'disconnected' },
        ])
        .returning({ id: schema.connections.id });
      return rows.map((r) => r.id);
    });
    const [retired, live, paused] = ids as [string, string, string];
    const status = await t.db.tenant(own, (tx) =>
      setupStatus(tx, {
        ...runtime,
        connectorFor: (row) => (row.config.connector === 'judgment' ? undefined : connector),
        credentialsFor: () => ({}),
      }),
    );
    expect(status.connections.find((c) => c.id === retired)).toBeUndefined();
    // An unknown kind that is not disconnected is still a problem to report,
    // and a disconnected source this build can read can still be set up again.
    expect(status.connections.find((c) => c.id === live)?.missing).toEqual(['connector']);
    expect(status.connections.find((c) => c.id === paused)?.missing).toEqual([
      'token',
      'authorization',
    ]);
    const listed = await t.db.tenant(own, (tx) => listConnections(tx));
    expect(listed.map((c) => c.id)).toEqual(expect.arrayContaining(ids));
  });
  it('returns missing inputs and human steps before setup', async () => {
    const id = await run((tx) => seedConnection(tx));
    const status = await run((tx) => setupStatus(tx, { ...runtime, credentialsFor: () => ({}) }));
    const row = status.connections.find((row) => row.id === id);
    expect(row?.missing).toEqual(['token', 'authorization']);
    expect(row?.auth.configured).toBe(false);
    expect(row?.humanSteps).toHaveLength(1);
  });
  it.each([
    {},
    { configToken: 'fixture-config-token' },
    { clientId: 'fixture-client', clientSecret: 'fixture-client-secret' },
    { signingSecret: 'fixture-signing-secret' },
    { refreshToken: 'fixture-refresh-token' },
    { token: '' },
  ])('requires an installed Slack token, not bootstrap credentials: %j', async (credentials) => {
    const id = await run((tx) => seedConnection(tx, 'slack'));
    const status = await run((tx) =>
      setupStatus(tx, {
        ...runtime,
        connectorFor: () => createSlackApiConnector(),
        credentialsFor: () => credentials as Record<string, string>,
      }),
    );
    const row = status.connections.find((row) => row.id === id);
    expect(row?.auth).toEqual({ kind: 'oauth2', configured: false });
    expect(row?.missing).toContain('authorization');
    expect(row?.humanSteps.length).toBeGreaterThan(0);
    expect(JSON.stringify(status)).not.toContain('fixture-');
  });
  it.each(['token', 'accessToken', 'access_token'])(
    'accepts the Slack runtime token alternative %s without app credentials',
    async (name) => {
      const id = await run((tx) => seedConnection(tx, 'slack'));
      const slackRuntime: SetupRuntime = {
        ...runtime,
        connectorFor: () => createSlackApiConnector(),
        credentialsFor: () => ({ [name]: 'fixture-installed-token' }),
      };
      const status = await run((tx) => setupStatus(tx, slackRuntime));
      const row = status.connections.find((row) => row.id === id);
      expect(row?.auth.configured).toBe(true);
      expect(row?.missing).toEqual([]);
      expect(JSON.stringify(status)).not.toContain('fixture-installed-token');
      await run((tx) =>
        tx
          .update(schema.connections)
          .set({ status: 'needs_reauth' })
          .where(eq(schema.connections.id, id)),
      );
      const stale = await run((tx) => setupStatus(tx, slackRuntime));
      expect(stale.connections.find((row) => row.id === id)?.auth.configured).toBe(false);
    },
  );
  it('requires neither authorization nor a server path for browser Slack exports', async () => {
    const id = await run((tx) => seedConnection(tx));
    const status = await run((tx) =>
      setupStatus(tx, {
        ...runtime,
        connectorFor: () => createSlackExportConnector(),
        credentialsFor: () => ({}),
      }),
    );
    const row = status.connections.find((row) => row.id === id);
    expect(row?.auth.configured).toBe(true);
    expect(row?.missing).toEqual([]);
  });
  it.each([
    [403, 'denied access'],
    [429, 'limiting requests'],
    [503, 'unavailable'],
  ] as const)('persists only safe guidance after a thrown HTTP %i', async (status, expected) => {
    const id = await run((tx) => seedConnection(tx));
    check.mockRejectedValueOnce(
      Object.assign(new Error('Authorization: fixture-secret-value?signature=private-echo'), {
        status,
        body: 'private-echo',
      }),
    );
    const result = await verifyConnection(run, id, runtime);
    expect(result).toMatchObject({
      ok: false,
      message: expect.stringContaining(expected),
      details: {},
    });
    const [row] = await run((tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(row?.lastVerifyDetail).toEqual(result);
    expect(JSON.stringify(result)).not.toMatch(/private-echo|fixture-secret-value/);
  });
  it('records failure without persisting a thrown request or its secrets', async () => {
    const id = await run((tx) => seedConnection(tx));
    check.mockRejectedValue(new Error('Authorization: fixture-secret-value'));
    const result = await verifyConnection(run, id, runtime);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('fixture-secret-value');
    const [row] = await run((tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(row?.lastVerifyOk).toBe(false);
  });
  it('publishes a refused import path in the connection list only for the checked revision', async () => {
    const id = await run((tx) => seedConnection(tx, 'slack'));
    const stored = { connector: 'slack-export', path: '/legacy/export.zip' };
    const previous = { ok: true, details: {}, message: 'Previous check' };
    await run((tx) =>
      tx
        .update(schema.connections)
        .set({
          config: stored,
          lastVerifyAt: new Date(),
          lastVerifyOk: true,
          lastVerifyDetail: previous,
        })
        .where(eq(schema.connections.id, id)),
    );
    const served = {
      ...runtime,
      connectorFor: () => createSlackExportConnector(),
      importRoot: '/staged',
    };
    const lastCheck = async () =>
      (await run((tx) => listConnections(tx, undefined, { id })))[0]?.lastVerify;
    const preview = await verifyConnection(run, id, served, { dryRun: true });
    expect(preview).toMatchObject({
      ok: false,
      message: expect.stringContaining('import directory'),
    });
    expect(await lastCheck()).toMatchObject(previous);
    expect(await verifyConnection(run, id, served)).toEqual(preview);
    expect(await lastCheck()).toMatchObject(preview);

    let selected = false;
    const editAfterRead: TenantRun = async (fn) => {
      const result = await run(fn);
      if (!selected) {
        selected = true;
        await run((tx) =>
          updateConnection(tx, {
            connectionId: id,
            config: { path: '/staged/current.zip' },
            connectorFor: served.connectorFor,
          }),
        );
      }
      return result;
    };
    await expect(verifyConnection(editAfterRead, id, served)).rejects.toThrow(
      'changed during verification',
    );
    expect(await lastCheck()).toBeUndefined();
  });
  it('dry-run leaves verification state untouched', async () => {
    const id = await run((tx) => seedConnection(tx));
    check.mockResolvedValue({ ok: true, message: 'Accepted', details: {} });
    await verifyConnection(run, id, runtime, { dryRun: true });
    const [row] = await run((tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(row?.lastVerifyAt).toBeNull();
  });
  it('reports an expired native OAuth token on dry-run without refreshing or writing', async () => {
    const oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    const slack = createSlackApiConnector();
    const verify = vi.spyOn(slack, 'verify');
    const network = vi.spyOn(globalThis, 'fetch');
    try {
      const id = await run((tx) => seedConnection(tx, 'slack'));
      const credentials = {
        access_token: 'expired-secret',
        refresh_token: 'refresh-secret',
        expires_at: '2020-01-01T00:00:00.000Z',
      };
      await run((tx) => setCredentials(tx, id, credentials));
      const [before] = await run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
      );
      expect(
        await verifyConnection(
          run,
          id,
          {
            ...runtime,
            connectorFor: () => slack,
            credentialsFor: (_connector, stored) => stored,
          },
          { dryRun: true },
        ),
      ).toEqual({
        ok: false,
        message:
          'The OAuth token needs a refresh. Verify the connection without a dry run, or reconnect from Settings → Sources, then retry the dry run.',
        details: {},
      });
      expect(verify).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
      expect(await run((tx) => readCredentials(tx, id))).toEqual(credentials);
      const [after] = await run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
      );
      expect(after).toEqual(before);
    } finally {
      verify.mockRestore();
      network.mockRestore();
      if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
      else process.env.OCMGR_MASTER_KEYS = oldKey;
    }
  });
  it('records native OAuth verification against raw tokens, not the accessToken adapter alias', async () => {
    const oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    const testWorkspace = await seedWorkspace(t.system);
    const run: TenantRun = (fn) => t.db.tenant(testWorkspace, fn);
    const slack = createSlackApiConnector();
    const verify = vi
      .spyOn(slack, 'verify')
      .mockResolvedValue({ ok: true, message: 'Accepted', details: {} });
    try {
      const id = await run((tx) => seedConnection(tx, 'slack'));
      const raw = {
        access_token: 'native-access-secret',
        expires_at: new Date(Date.now() + 86400_000).toISOString(),
      };
      await run((tx) => setCredentials(tx, id, raw));
      expect(
        (
          await verifyConnection(run, id, {
            ...runtime,
            connectorFor: () => slack,
            credentialsFor: (_connector, stored) => stored,
          })
        ).ok,
      ).toBe(true);
      expect(verify.mock.calls[0]?.[0].credentials.accessToken).toBe(raw.access_token);
      expect(await run((tx) => readCredentials(tx, id))).toEqual(raw);
      const [after] = await run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
      );
      expect(after?.lastVerifyOk).toBe(true);
    } finally {
      verify.mockRestore();
      if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
      else process.env.OCMGR_MASTER_KEYS = oldKey;
    }
  });
  it.each(['secret', 'oauth2', 'missing'] as const)(
    'does not certify replacement MCP credentials after resolving %s authorization',
    async (mode) => {
      const oldKey = process.env.OCMGR_MASTER_KEYS;
      process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
      const testWorkspace = await seedWorkspace(t.system);
      const run: TenantRun = (fn) => t.db.tenant(testWorkspace, fn);
      const verify = vi.fn().mockResolvedValue({ ok: true, message: 'Accepted', details: {} });
      try {
        const id = await run((tx) => seedConnection(tx, 'enrichment'));
        const config = {
          connector: 'enrichment',
          provider: 'mcp',
          url: 'https://provider.example/mcp',
          tool: 'lookup',
          keyKinds: ['email'],
          argument: 'email',
          mapping: 'fixture',
          costRank: 1,
          auth: mode === 'missing' ? 'secret' : mode,
        };
        await run((tx) =>
          tx.update(schema.connections).set({ config }).where(eq(schema.connections.id, id)),
        );
        const raw: Record<string, string> =
          mode === 'oauth2'
            ? {
                mcp_tokens: JSON.stringify({
                  access_token: 'original-secret',
                  token_type: 'Bearer',
                }),
                mcp_expires_at: String(Date.now() + 3600000),
                mcp_public_url: 'https://ocmgr.test',
              }
            : mode === 'secret'
              ? { apiKey: 'original-secret' }
              : {};
        await run((tx) => setCredentials(tx, id, raw));
        let reads = 0;
        const rotateAfterSelection: TenantRun = async (fn) => {
          const value = await run(fn);
          // MCP selects its raw vault record in a short committed transaction.
          // Rotate immediately after the selected read, before verify gets it.
          if (
            value &&
            typeof value === 'object' &&
            'credentials' in value &&
            value.credentials !== null &&
            typeof value.credentials === 'object' &&
            ++reads === (mode === 'oauth2' ? 2 : 1)
          ) {
            await run((tx) =>
              setCredentials(tx, id, {
                ...raw,
                apiKey: 'replacement-secret',
                ...(mode === 'oauth2'
                  ? {
                      mcp_tokens: JSON.stringify({
                        access_token: 'replacement-secret',
                        token_type: 'Bearer',
                      }),
                    }
                  : {}),
              }),
            );
          }
          return value;
        };
        await expect(
          verifyConnection(rotateAfterSelection, id, {
            ...runtime,
            connectorFor: () => ({
              ...connector,
              name: 'enrichment',
              setup: {
                ...connector.setup,
                inputs: [{ name: 'apiKey', label: 'API key', kind: 'secret', required: true }],
              },
              verify,
            }),
            credentialsFor: (_connector, stored) => stored,
          }),
        ).rejects.toThrow('changed during verification');
        if (mode === 'missing') expect(verify).not.toHaveBeenCalled();
        else expect(verify.mock.calls[0]?.[0].credentials.apiKey).toBe('original-secret');
        const [after] = await run((tx) =>
          tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
        );
        expect(after?.lastVerifyOk).toBeNull();
        expect(after?.lastVerifyAt).toBeNull();
      } finally {
        if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
        else process.env.OCMGR_MASTER_KEYS = oldKey;
      }
    },
  );
  it('records missing MCP authorization only against the attempted unchanged record', async () => {
    const testWorkspace = await seedWorkspace(t.system);
    const run: TenantRun = (fn) => t.db.tenant(testWorkspace, fn);
    const id = await run((tx) => seedConnection(tx, 'enrichment'));
    const config = {
      connector: 'enrichment',
      provider: 'mcp',
      url: 'https://provider.example/mcp',
      tool: 'lookup',
      keyKinds: ['email'],
      argument: 'email',
      mapping: 'fixture',
      costRank: 1,
      auth: 'secret',
    };
    await run((tx) =>
      tx.update(schema.connections).set({ config }).where(eq(schema.connections.id, id)),
    );
    const result = await verifyConnection(run, id, {
      ...runtime,
      credentialsFor: (_connector, stored) => stored,
    });
    expect(result.ok).toBe(false);
    const [after] = await run((tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(after?.lastVerifyOk).toBe(false);
    expect(after?.lastVerifyDetail).toEqual(result);
  });
  it('clears verification when configuration changes', async () => {
    const id = await run((tx) => seedConnection(tx));
    check.mockResolvedValue({ ok: true, message: 'Accepted', details: {} });
    await verifyConnection(run, id, runtime);
    await run((tx) =>
      updateConnection(tx, {
        connectionId: id,
        config: { region: 'eu' },
        connectorFor: () => connector,
      }),
    );
    const [row] = await run((tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(row?.lastVerifyAt).toBeNull();
    expect(row?.lastVerifyOk).toBeNull();
  });
  it('cannot verify a connection belonging to another tenant', async () => {
    const id = await t.db.tenant(other, (tx) => seedConnection(tx));
    check.mockClear();
    await expect(verifyConnection(run, id, runtime)).rejects.toBeInstanceOf(
      ConnectionNotFoundError,
    );
    expect(check).not.toHaveBeenCalled();
  });
  it('does not persist a result after configuration changes during the probe', async () => {
    const id = await run((tx) => seedConnection(tx));
    check.mockImplementationOnce(async () => {
      await run((tx) =>
        tx
          .update(schema.connections)
          .set({ config: { changed: true } })
          .where(eq(schema.connections.id, id)),
      );
      return { ok: true, message: 'Accepted', details: {} };
    });
    await expect(verifyConnection(run, id, runtime)).rejects.toThrow('changed during verification');
    const [row] = await run((tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(row?.lastVerifyAt).toBeNull();
  });
});
