import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { countUsageDay, createBillingWriter, schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { processInbound } from '../src/inbound.js';
import { acknowledgePieceEffects, type PieceJobRuntime, pollPiece } from '../src/piece-jobs.js';
import { readPieceStore, writePieceStore } from '../src/piece-store.js';
import { configurePresence } from '../src/presence.js';
import { setWorkspaceSettings } from '../src/team.js';

describe.skipIf(databaseUrl() === null)('piece transactional state', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `pieces:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  it('commits pages with store checkpoints and isolates stores between tenants', async () => {
    const ws = await seedWorkspace(t.system),
      other = await seedWorkspace(t.system),
      mapping = pieceMapping('posthog');
    let calls = 0;
    const connector = createPieceConnector(mapping, {
      invoke: async () => ({
        ok: true,
        result: {
          status: 200,
          body: {
            results: [mapping.samples[0]?.json],
            next:
              ++calls === 1 ? 'https://us.posthog.com/api/projects/1/persons/?offset=100' : null,
          },
        },
        store: { page: calls },
      }),
    });
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'piece:posthog', config: { projectId: '1' }, credentials: { apiKey: 'test-key' } },
        connector as unknown as Connector,
      ),
    );
    await runBackfill(t.db, ws, connection.id, connector as unknown as Connector, {}, { pages: 1 });
    expect(await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).toMatchObject({
      revision: 1,
      store: { page: 1 },
    });
    const [row] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection.id)),
    );
    // The cursor is bound to the walk it came from: a scope hash
    // of the settings that decide what the backfill reads.
    expect(row?.backfillCursor).toEqual({
      step: 0,
      cursor: 'https://us.posthog.com/api/projects/1/persons/?offset=100',
      scope: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    await runBackfill(t.db, ws, connection.id, connector as unknown as Connector, {});
    expect(await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).toMatchObject({
      revision: 2,
      store: { page: 2 },
    });
    expect((await t.db.tenant(other, (tx) => readPieceStore(tx, connection.id))).store).toEqual({});
    const observations = await t.db.tenant(ws, (tx) => tx.select().from(schema.observations));
    expect(observations.length).toBeGreaterThan(0);
    expect(observations.every((o) => !o.verified)).toBe(true);
    await expect(
      t.db.tenant(ws, (tx) => writePieceStore(tx, connection.id, 1, { page: 'stale' })),
    ).rejects.toThrow('changed');
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).store).toEqual({
      page: 2,
    });
  });
  it('resumes HubSpot pages after failure with company assertions and no historical activity effects', async () => {
    const ws = await seedWorkspace(t.system),
      mapping = pieceMapping('hubspot');
    const connector = createPieceConnector(mapping);
    let fail = true;
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector as unknown as Connector,
      dispatch: async () => {},
      invoke: async (_m, input) => {
        const path = (input.propsValue.url as { url: string }).url;
        if (path.endsWith('/companies') && fail) throw new Error('temporary source failure');
        return {
          ok: true,
          result: {
            status: 200,
            body: {
              results: path.endsWith('/contacts')
                ? [
                    {
                      id: '1',
                      properties: { email: 'ada@acme.com' },
                      associations: { companies: { results: [{ id: '9' }] } },
                    },
                  ]
                : [
                    {
                      id: '9',
                      properties: { name: 'Acme', domain: 'acme.com', numberofemployees: '50' },
                    },
                  ],
            },
          },
          store: input.store,
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: {},
          credentials: { access_token: 'test-token' },
        },
        connector as unknown as Connector,
      ),
    );
    const first = await pollPiece(t.db, ws, connection.id, runtime);
    expect(first?.activityIds).toEqual([]);
    expect(first?.identityIds).toHaveLength(1);
    if (!first) throw new Error('Missing effects');
    await acknowledgePieceEffects(t.db, ws, connection.id, first.id);
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.pieceStates)
        .set({ nextPollAt: new Date(0) })
        .where(eq(schema.pieceStates.connectionId, connection.id)),
    );
    expect(
      (await t.db.tenant(ws, (tx) => tx.select().from(schema.ingestRuns))).every(
        (r) => !r.completedIngest,
      ),
    ).toBe(true);
    const checkpoint = await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id));
    expect(checkpoint.store['hubspot:fullCursor']).toEqual({ step: 1 });
    await expect(pollPiece(t.db, ws, connection.id, runtime)).rejects.toThrow(
      'temporary source failure',
    );
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).revision).toBe(
      checkpoint.revision,
    );
    fail = false;
    const second = await pollPiece(t.db, ws, connection.id, runtime);
    expect(second?.identityIds).toEqual([]);
    expect(second?.activityIds).toEqual([]);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.crmAssertions))).toHaveLength(2);
    expect(
      (await t.db.tenant(ws, (tx) => tx.select().from(schema.ingestRuns))).filter(
        (r) => r.completedIngest,
      ),
    ).toHaveLength(1);
    expect(
      (await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).store[
        'hubspot:fullCursor'
      ],
    ).toBeUndefined(); // Durable piece store omits cleared (null) keys.
    expect(
      (await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).store['hubspot:lastFull'],
    ).toEqual(expect.any(Number));
  });
  it('keeps PostHog presence free at the cap and retains mixed activity for later', async () => {
    const ws = await seedWorkspace(t.system),
      mapping = structuredClone(pieceMapping('posthog'));
    mapping.piece.triggers = [
      { name: 'fixture', kind: 'POLLING', stream: 'events', cadence_minutes: 15 },
    ];
    // A body-bearing stream (ADR 0038): the deferred copy must not keep its words.
    const words = randomBytes(30).toString('hex');
    (mapping.streams.events as { body_pointer?: string }).body_pointer = '/properties/note';
    const connector = createPieceConnector(mapping);
    const now = new Date().toISOString();
    const connection = await t.db.tenant(ws, async (tx) => {
      const c = await createConnection(
        tx,
        {
          kind: 'piece:posthog',
          config: { projectId: '1', presenceEnabled: true, presenceHost: 'community.test' },
          credentials: { apiKey: 'test-key' },
        },
        connector as unknown as Connector,
      );
      await seedIdentity(tx, c.id, { externalId: 'id:known' });
      await configurePresence(tx, { connectionId: c.id, enabled: true, host: 'community.test' });
      await setWorkspaceSettings(tx, { usageCapEvents: 0 }, 'polar');
      return c;
    });
    await createBillingWriter(t.pool).writePlan(ws, { includedEvents: 0 });
    const runtime: PieceJobRuntime = {
      billingMode: 'polar',
      connectorFor: () => connector as unknown as Connector,
      mappingFor: () => mapping,
      dispatch: async () => {},
      invoke: async (_m, input) => ({
        ok: true,
        store: input.store ?? {},
        result:
          input.kind === 'trigger-poll'
            ? [
                {
                  uuid: 'visit',
                  distinct_id: 'known',
                  event: '$pageview',
                  timestamp: now,
                  properties: {
                    $is_identified: true,
                    $current_url: 'https://community.test/topic',
                  },
                },
                {
                  uuid: 'contribution',
                  distinct_id: 'known',
                  event: 'joined',
                  timestamp: now,
                  properties: { note: words },
                },
              ]
            : null,
      }),
    };
    const result = await pollPiece(t.db, ws, connection.id, runtime);
    expect(result?.activityIds).toEqual([]);
    const data = await t.db.tenant(ws, async (tx) => ({
      presence: await tx.select().from(schema.presenceDays),
      activity: await tx.select().from(schema.activityEvents),
      inbound: await tx.select().from(schema.inboundEvents),
    }));
    expect(data.presence).toHaveLength(1);
    expect(data.activity).toHaveLength(0);
    expect(data.inbound).toHaveLength(1);
    expect(data.inbound[0]?.adapter).toBe('usage-deferred');
    const copy = `${data.inbound[0]?.rawPayload?.toString('utf8')}${JSON.stringify(data.inbound[0]?.payload)}`;
    expect(copy.includes('joined')).toBe(true);
    for (let i = 0; i <= words.length - 12; i++)
      expect(copy.includes(words.slice(i, i + 12))).toBe(false);
    await t.db.tenant(ws, (tx) => setWorkspaceSettings(tx, { usageCapEvents: null }, 'polar'));
    const receipt = data.inbound[0];
    if (!receipt) throw new Error('missing deferred activity');
    const recovered = await processInbound(t.db, ws, receipt.id);
    expect(recovered?.activityIds).toHaveLength(1);
    // The page replays as the poll it was, not as a webhook delivery: free
    // movement until the first complete ingest, as an undeferred poll is.
    const [run] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ kind: schema.ingestRuns.kind, counts: schema.ingestRuns.counts })
        .from(schema.activityEvents)
        .innerJoin(schema.ingestRuns, eq(schema.ingestRuns.id, schema.activityEvents.ingestRunId)),
    );
    expect(run?.kind).toBe('poll');
    // Late evidence, so it does not show that the source was checked since.
    expect(run?.counts).toHaveProperty('partialRead', 1);
  });

  it('keeps the first piece walk free and bills the second poll', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = structuredClone(pieceMapping('posthog'));
    const connector = createPieceConnector(mapping);
    let page = 0;
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector as unknown as Connector,
      mappingFor: () => mapping,
      dispatch: async () => {},
      invoke: async (_m, input) => ({
        ok: true,
        result: {
          status: 200,
          body: {
            results: [
              {
                uuid: `event-${++page}`,
                distinct_id: 'known',
                event: 'joined',
                timestamp: new Date().toISOString(),
                properties: {},
              },
            ],
            next: page === 1 ? 'https://us.posthog.com/api/projects/1/events/?after=100' : null,
          },
        },
        store: input.store,
      }),
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:posthog',
          config: { projectId: '1' },
          credentials: { apiKey: 'fixture-key' },
        },
        connector as unknown as Connector,
      ),
    );
    const poll = async () => {
      const effects = await pollPiece(t.db, ws, connection.id, runtime);
      if (!effects) throw new Error('Missing poll effects');
      await acknowledgePieceEffects(t.db, ws, connection.id, effects.id);
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: new Date(0) })
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
      return t.db.tenant(ws, async (tx) => ({
        counts: Object.fromEntries(
          (await countUsageDay(tx, new Date().toISOString().slice(0, 10))).map((r) => [
            r.metric,
            r.count,
          ]),
        ),
        runs: await tx.select().from(schema.ingestRuns),
      }));
    };
    await t.db.tenant(ws, (tx) => seedIdentity(tx, connection.id, { externalId: 'id:known' }));
    const firstPage = await poll();
    expect(firstPage.runs.every((r) => !r.completedIngest)).toBe(true);
    expect(firstPage.runs.every((r) => r.counts.partialRead === 1)).toBe(true);
    expect(firstPage.counts.events_in).toBe(0);
    expect(firstPage.counts.events_in_backfill).toBeGreaterThan(0);
    const firstWalk = await poll();
    expect(firstWalk.runs.filter((r) => r.completedIngest)).toHaveLength(1);
    expect(firstWalk.runs.filter((r) => r.counts.partialRead)).toHaveLength(1);
    expect(firstWalk.counts.events_in).toBe(0);
    expect(firstWalk.counts.events_in_backfill).toBeGreaterThan(
      firstPage.counts.events_in_backfill ?? 0,
    );
    const secondWalk = await poll();
    expect(secondWalk.counts.events_in).toBeGreaterThan(0);
    expect(secondWalk.counts.events_in_backfill).toBe(firstWalk.counts.events_in_backfill);
  });

  it('records a new subscription even when the poll after it fails', async () => {
    const ws = await seedWorkspace(t.system),
      mapping = structuredClone(pieceMapping('posthog'));
    mapping.piece.triggers = [
      { name: 'fixture', kind: 'POLLING', stream: 'persons', cadence_minutes: 15 },
    ];
    const connector = createPieceConnector(mapping),
      kinds: string[] = [];
    let failPoll = true;
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector as unknown as Connector,
      mappingFor: () => mapping,
      dispatch: async () => {},
      invoke: async (_m, input) => {
        kinds.push(input.kind);
        if (input.kind === 'trigger-poll' && failPoll) {
          failPoll = false;
          throw new Error('vendor timed out');
        }
        return {
          ok: true,
          result: input.kind === 'trigger-poll' ? [mapping.samples[0]?.json] : null,
          store:
            input.kind === 'trigger-enable'
              ? { ...input.store, subscription: `hook-${kinds.length}` }
              : input.store,
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'piece:posthog', config: { projectId: '1' }, credentials: { apiKey: 'key' } },
        connector as unknown as Connector,
      ),
    );
    await expect(pollPiece(t.db, ws, connection.id, runtime)).rejects.toThrow();
    // The vendor holds a subscription now, and so does the record of it.
    const after = await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id));
    expect(after.store.subscription).toBe('hook-1');
    expect(after.state?.enabled).toBe(true);
    // The retry polls; it does not subscribe a second time and orphan the first.
    expect(await pollPiece(t.db, ws, connection.id, runtime)).toBeTruthy();
    expect(kinds).toEqual(['trigger-enable', 'trigger-poll', 'trigger-poll']);
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).store).toMatchObject({
      subscription: 'hook-1',
    });
  });

  it('keeps lifecycle changes and poll effects replayable until dispatch is acknowledged', async () => {
    const ws = await seedWorkspace(t.system),
      mapping = structuredClone(pieceMapping('posthog'));
    mapping.piece.triggers = [
      { name: 'fixture', kind: 'POLLING', stream: 'persons', cadence_minutes: 15 },
    ];
    const connector = createPieceConnector(mapping),
      kinds: string[] = [];
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector as unknown as Connector,
      mappingFor: () => mapping,
      dispatch: async () => {},
      invoke: async (_m, input) => {
        kinds.push(input.kind);
        return {
          ok: true,
          result: input.kind === 'trigger-poll' ? [mapping.samples[0]?.json] : null,
          store: { ...input.store, enabled: input.kind !== 'trigger-disable' },
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'piece:posthog', config: { projectId: '1' }, credentials: { apiKey: 'key' } },
        connector as unknown as Connector,
      ),
    );
    const first = await pollPiece(t.db, ws, connection.id, runtime);
    expect(kinds).toEqual(['trigger-enable', 'trigger-poll']);
    expect(first?.identityIds).toHaveLength(1);
    expect(await pollPiece(t.db, ws, connection.id, runtime)).toEqual(first);
    expect(kinds).toHaveLength(2);
    if (!first) throw new Error('No poll receipt');
    await acknowledgePieceEffects(t.db, ws, connection.id, first.id);
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: connection.id,
        config: { enabled: false },
        connectorFor: () => connector as unknown as Connector,
      }),
    );
    const disabled = await pollPiece(t.db, ws, connection.id, runtime);
    expect(kinds).toEqual(['trigger-enable', 'trigger-poll', 'trigger-disable']);
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).state?.enabled).toBe(
      false,
    );
    const runs = await t.db.tenant(ws, (tx) => tx.select().from(schema.ingestRuns));
    expect(runs.find((r) => r.id === disabled?.id)?.counts.partialRead).toBe(1);
    if (disabled) await acknowledgePieceEffects(t.db, ws, connection.id, disabled.id);
  });
});
