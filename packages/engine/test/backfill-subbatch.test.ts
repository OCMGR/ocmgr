import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackfillPage, Connector, ConnectorContext } from '@ocmgr/core';
import { heldGraphFence, schema, type TenantTx } from '@ocmgr/db';
import { heldVaultFence } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createCsvConnector } from '../../connectors/csv/src/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { backfillPageJob } from '../src/backfill-jobs.js';
import { listConnectionRuns } from '../src/connection-reads.js';
import { createConnection, prepareConnectionCreate } from '../src/connections.js';
import { ingest } from '../src/ingest.js';
import { createTag } from '../src/labels.js';
import { PieceStateConflictError, readPieceStore, writePieceStore } from '../src/piece-store.js';

const limit = vi.hoisted(() => ({ rows: 4 }));
vi.mock('../src/backfill-batches.js', async (actual) => ({
  ...(await actual<typeof import('../src/backfill-batches.js')>()),
  get BACKFILL_COMMIT_ROWS() {
    return limit.rows;
  },
}));
vi.mock('../src/ingest.js', async (actual) => {
  const module = await actual<typeof import('../src/ingest.js')>();
  return { ...module, ingest: vi.fn(module.ingest) };
});
const realIngest = (await vi.importActual<typeof import('../src/ingest.js')>('../src/ingest.js'))
  .ingest;
const now = new Date('2026-12-01T12:00:00Z');

function sourcePage(ctx: ConnectorContext, withFacts = false): BackfillPage {
  const ids = ['a', 'b', 'c'];
  return {
    fragments: ids.flatMap((externalId) =>
      ['name', 'handle'].map((field) => ({
        connectionId: ctx.connectionId,
        ingestRunId: ctx.ingestRunId,
        source: 'generic' as const,
        externalId,
        field: field as 'name' | 'handle',
        value: field === 'name' ? `Person ${externalId}` : `person_${externalId}`,
        verified: false,
        observedAt: now.toISOString(),
      })),
    ),
    activities: [...ids, 'actor-only'].map((identityExternalId) => ({
      connectionId: ctx.connectionId,
      ingestRunId: ctx.ingestRunId,
      source: 'generic' as const,
      externalId: `event-${identityExternalId}`,
      identityExternalId,
      type: 'post',
      occurredAt: now.toISOString(),
      payload: {},
    })),
    labels: withFacts ? [{ kind: 'tag', externalId: 'a', key: 'champion' }] : [],
    // Empty presence still requires the page-wide shared vault fence.
    presence: [],
    threads: withFacts
      ? [
          {
            threadRef: 'thread-a',
            rootExternalId: 'a',
            source: 'tightknit',
            title: 'First thread',
            url: null,
            answeredAt: null,
            answerCount: 0,
            postedAt: now.toISOString(),
            origin: 'site',
          },
        ]
      : [],
    pieceStore: { checkpoint: 'done' },
    nextCursor: { page: 1 },
    stats: {},
  };
}

function connector(overrides: Partial<Connector> = {}): Connector {
  return {
    name: 'generic',
    source: 'generic',
    durableState: true,
    setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
    configSchema: z.object({ org: z.string().optional() }),
    cursorSchema: z.unknown(),
    verify: async () => ({ ok: true, message: 'fixture', details: {} }),
    discover: async () => ({}),
    backfill: async (ctx) => sourcePage(ctx),
    ...overrides,
  };
}

describe.skipIf(databaseUrl() === null)('backfill sub-batch commits', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  beforeEach(() => {
    limit.rows = 4;
    vi.mocked(ingest).mockReset().mockImplementation(realIngest);
  });
  async function fixture(c = connector(), config: Record<string, unknown> = {}) {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) => createTag(tx, { name: 'champion' }));
    const input = await prepareConnectionCreate({ kind: c.name, config }, c);
    const connection = await t.db.tenant(ws, (tx) => createConnection(tx, input, c));
    return { ws, id: connection.id, connector: c };
  }
  function run(
    f: Awaited<ReturnType<typeof fixture>>,
    options: Parameters<typeof runBackfill>[5] = {},
    deferDerived = true,
  ) {
    return runBackfill(
      t.db,
      f.ws,
      f.id,
      f.connector,
      {},
      {
        now: () => now,
        pages: 1,
        ...(deferDerived ? { onDerived: async () => {} } : {}),
        ...options,
      },
    );
  }
  async function snapshot(ws: string) {
    return t.db.tenant(ws, async (tx) => {
      const identities = await tx.select().from(schema.identities);
      const external = new Map(identities.map((r) => [r.id, r.externalId]));
      const member = new Map(identities.map((r) => [r.memberId, r.externalId]));
      const sorted = <T>(rows: T[]) =>
        rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return {
        identities: sorted(
          identities.map((r) => ({ externalId: r.externalId, source: r.sourceKind })),
        ),
        observations: sorted(
          (await tx.select().from(schema.observations)).map((r) => ({
            actor: external.get(r.identityId),
            field: r.field,
            value: r.value,
            verified: r.verified,
          })),
        ),
        activities: sorted(
          (await tx.select().from(schema.activityEvents)).map((r) => ({
            actor: external.get(r.identityId),
            externalId: r.externalId,
            type: r.type,
          })),
        ),
        members: (await tx.select().from(schema.members)).length,
        keys: sorted(
          (await tx.select().from(schema.identityKeys)).map((r) => ({
            actor: external.get(r.identityId),
            kind: r.kind,
            value: r.value,
          })),
        ),
        profiles: sorted(
          (await tx.select().from(schema.memberProfiles)).map((r) => ({
            actor: member.get(r.memberId),
            attrs: r.attrs,
          })),
        ),
        tags: sorted(
          (await tx.select().from(schema.memberTags)).map((r) => member.get(r.memberId)),
        ),
        threads: (await tx.select().from(schema.threadFacts)).map((r) => ({
          root: r.rootIdentityId ? external.get(r.rootIdentityId) : null,
          title: r.title,
        })),
      };
    });
  }
  async function observe(tx: TenantTx) {
    const { rows } = await tx.execute<{ id: string }>(sql`select txid_current()::text as id`);
    return { id: rows[0]?.id, graph: await heldGraphFence(tx), vault: await heldVaultFence(tx) };
  }

  it('commits four transactions with whole-page counts and the same graph as one transaction', async () => {
    const split = await fixture();
    const unsplit = await fixture();
    const transactions: Awaited<ReturnType<typeof observe>>[] = [];
    vi.mocked(ingest).mockImplementation(async (tx, input, locked) => {
      transactions.push(await observe(tx));
      return realIngest(tx, input, locked);
    });
    const onDerived = vi.fn(async () => {});
    const onIdentities = vi.fn(async (ids: readonly string[]) => {
      const visible = await t.db.tenant(split.ws, (tx) => tx.select().from(schema.identities));
      expect(ids.every((id) => visible.some((row) => row.id === id))).toBe(true);
    });
    const onActivityEvents = vi.fn(async (ids: readonly string[]) => {
      const visible = await t.db.tenant(split.ws, (tx) => tx.select().from(schema.activityEvents));
      expect(ids.every((id) => visible.some((row) => row.id === id))).toBe(true);
    });
    const splitReport = await run(split, {
      queuedPageId: randomUUID(),
      onDerived,
      onIdentities,
      onActivityEvents,
    });
    expect(new Set(transactions.map((r) => r.id)).size).toBe(4);
    expect(transactions.map(({ graph, vault }) => ({ graph, vault }))).toEqual(
      Array.from({ length: 4 }, () => ({ graph: 'shared', vault: 'shared' })),
    );
    expect(onDerived).toHaveBeenCalledTimes(4);
    expect(onIdentities).toHaveBeenCalledTimes(4);
    expect(onActivityEvents).toHaveBeenCalledTimes(4);
    const calls = vi.mocked(ingest).mock.calls;
    for (const [, input] of calls.slice(0, -1)) {
      expect(input).not.toHaveProperty('labels');
      expect(input).not.toHaveProperty('presence');
      expect(input).not.toHaveProperty('threads');
    }
    expect(calls.at(-1)?.[1]).toMatchObject({ labels: sourcePage({} as ConnectorContext).labels });
    limit.rows = 1_000;
    transactions.length = 0;
    const unsplitReport = await run(unsplit, { queuedPageId: randomUUID() });
    expect(transactions).toHaveLength(1);
    expect(await snapshot(split.ws)).toEqual(await snapshot(unsplit.ws));
    for (const key of [
      'identitiesCreated',
      'observations',
      'activityEvents',
      'fragments',
      'activities',
      'tags',
    ] as const)
      expect(splitReport[key]).toBe(unsplitReport[key]);
    const readRun = (ws: string) => t.db.tenant(ws, (tx) => tx.select().from(schema.ingestRuns));
    const splitRuns = await readRun(split.ws);
    expect(splitRuns).toHaveLength(1);
    expect(splitRuns[0]?.counts).toEqual((await readRun(unsplit.ws))[0]?.counts);
    expect(splitRuns[0]?.pageCheckpoint?.activityIds).toHaveLength(4);
    expect(splitRuns[0]?.pageCheckpoint?.identityIds).toHaveLength(4);
  });

  it('makes the page labels and thread facts visible before routing its first activity', async () => {
    const f = await fixture(connector({ backfill: async (ctx) => sourcePage(ctx, true) }));
    const route = vi.fn(async () => {
      const graph = await snapshot(f.ws);
      expect(graph.tags).toEqual(['a']);
      expect(graph.threads).toEqual([{ root: 'a', title: 'First thread' }]);
    });
    await run(f, { onActivityEvents: route });
    expect(route).toHaveBeenCalledOnce();
  });

  it('applies labels on split fragment pages only to actors actually ingested', async () => {
    const f = await fixture(
      connector({
        backfill: async (ctx) => {
          const page = sourcePage(ctx, true);
          return {
            ...page,
            activities: [],
            fragments: page.fragments.map((r) =>
              r.externalId === 'b' ? { ...r, connectionId: randomUUID() } : r,
            ),
            labels: ['a', 'b'].map((externalId) => ({ kind: 'tag', externalId, key: 'champion' })),
          };
        },
      }),
    );
    await run(f);
    expect(ingest).toHaveBeenCalledTimes(2);
    const graph = await snapshot(f.ws);
    expect(graph.tags).toEqual(['a']);
    expect(graph.identities.map((r) => r.externalId)).toEqual(['a', 'c']);
  });

  it('counts a committed page when the final dispatch fails on a direct import', async () => {
    const f = await fixture();
    let dispatched = 0;
    const onPage = vi.fn();
    await expect(
      run(f, {
        onPage,
        onActivityEvents: async () => {
          if (++dispatched === 4) throw new Error('dispatch unavailable');
        },
      }),
    ).rejects.toThrow('dispatch unavailable');
    expect(onPage).toHaveBeenCalledWith(expect.objectContaining({ page: 1, activityEvents: 4 }));
    const [row] = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.ingestRuns));
    expect(row).toMatchObject({ status: 'failed', counts: { pages: 1, activityEvents: 4 } });
  });

  it('preserves a newer import cursor committed between two batches', async () => {
    const f = await fixture();
    const newer = randomUUID();
    const onDerived = vi.fn(async () => {
      await t.db.tenant(f.ws, async (tx) => {
        await tx
          .insert(schema.ingestRuns)
          .values({ id: newer, connectionId: f.id, kind: 'backfill' });
        await tx
          .update(schema.connections)
          .set({ cursorRunId: newer, backfillCursor: { page: 42 } })
          .where(eq(schema.connections.id, f.id));
      });
    });
    await expect(run(f, { onDerived })).rejects.toThrow('Another import advanced the cursor');
    expect(onDerived).toHaveBeenCalledOnce();
    const [connection] = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.connections));
    expect(connection).toMatchObject({ cursorRunId: newer, backfillCursor: { page: 42 } });
    expect((await snapshot(f.ws)).identities).toHaveLength(1);
  });

  it('rejects a stale piece store before the first split batch becomes visible', async () => {
    const c = connector();
    const f = await fixture(c);
    c.backfill = async (ctx) => {
      await t.db.tenant(f.ws, (tx) => writePieceStore(tx, f.id, 0, { checkpoint: 'newer' }));
      return sourcePage(ctx);
    };
    await expect(run(f)).rejects.toBeInstanceOf(PieceStateConflictError);
    expect((await snapshot(f.ws)).identities).toHaveLength(0);
    expect(await t.db.tenant(f.ws, async (tx) => (await readPieceStore(tx, f.id)).store)).toEqual({
      checkpoint: 'newer',
    });
  });

  it('recovers an early batch routing failure without routing unrelated or replayed activity', async () => {
    const f = await fixture();
    const delivered = new Set<string>();
    const route = vi
      .fn(async (_ctx: unknown, _ws: string, ids: readonly string[]) => {
        for (const id of ids) delivered.add(id);
      })
      .mockRejectedValueOnce(Object.assign(new Error('queue busy'), { retryAfterSeconds: 15 }));
    const job = backfillPageJob({
      connectorFor: () => f.connector,
      credentialsFor: () => ({}),
      onActivityEvents: route,
    });
    const payload = { workspaceId: f.ws, connectionId: f.id, deferrals: 0, pages: 1 };
    const ctx = {
      db: t.db,
      jobId: randomUUID(),
      jobName: job.name,
      now: () => now,
      log: vi.fn(),
      enqueue: vi.fn(),
    };
    await expect(job.run(payload, ctx)).rejects.toThrow();
    const first = await t.db.tenant(f.ws, async (tx) =>
      (await tx.select().from(schema.activityEvents)).map((r) => r.id),
    );
    expect(first).toHaveLength(1);
    expect(delivered.size).toBe(0);
    expect(ctx.enqueue).not.toHaveBeenCalled();
    await job.run(payload, ctx);
    expect(route.mock.calls[1]?.[2]).toEqual(first);
    const all = await t.db.tenant(f.ws, async (tx) =>
      (await tx.select().from(schema.activityEvents)).map((r) => r.id),
    );
    expect(all).toHaveLength(4);
    expect([...delivered].sort()).toEqual(all.sort());
    expect(route).toHaveBeenCalledTimes(5);
  });

  it('replays a partial page without duplicates and requeues its unmatched identities', async () => {
    const f = await fixture();
    const uninterrupted = await fixture();
    const pageId = randomUUID();
    const queued = new Set<string>();
    const onIdentities = vi.fn(async (ids: readonly string[]) => {
      for (const id of ids) queued.add(id);
    });
    const onActivityEvents = vi.fn(async () => {});
    let batches = 0;
    vi.mocked(ingest).mockImplementation(async (tx, input, locked) => {
      if (++batches === 2) throw new Error('second sub-batch crash');
      return realIngest(tx, input, locked);
    });
    // No matcher callback models the first commit whose dispatch was lost.
    await expect(run(f, { queuedPageId: pageId })).rejects.toThrow('second sub-batch crash');
    const firstIds = await t.db.tenant(f.ws, async (tx) => {
      const [connection] = await tx.select().from(schema.connections);
      const [run] = await tx.select().from(schema.ingestRuns);
      expect(connection?.backfillCursor).toBeNull();
      expect(connection?.cursorRunId).toBeNull();
      expect(run?.queuedPageId).toBeNull();
      expect(run?.pageCheckpoint).toBeNull();
      expect(run?.counts).toMatchObject({
        pages: 0,
        identitiesCreated: 1,
        observations: 2,
        activityEvents: 1,
      });
      expect((await readPieceStore(tx, f.id)).store).toEqual({});
      expect(await tx.select().from(schema.threadFacts)).toEqual([]);
      expect(
        (await tx.select().from(schema.outboundEvents)).filter(
          (r) => r.topic === 'import.completed',
        ),
      ).toEqual([]);
      return (await tx.select().from(schema.identities)).map((r) => r.id);
    });
    expect(firstIds).toHaveLength(1);
    const report = await run(f, { queuedPageId: pageId, onIdentities, onActivityEvents });
    expect(report).toMatchObject({
      identitiesCreated: 3,
      observations: 4,
      observationsSkipped: 2,
      activityEvents: 3,
      activityEventsSkipped: 1,
    });
    expect(firstIds.every((id) => queued.has(id))).toBe(true);
    expect(onActivityEvents).toHaveBeenCalledTimes(3);
    await run(uninterrupted);
    expect(await snapshot(f.ws)).toEqual(await snapshot(uninterrupted.ws));
    await t.db.tenant(f.ws, async (tx) => {
      expect(
        (await tx.select().from(schema.ingestRuns)).filter((r) => r.queuedPageId === pageId),
      ).toHaveLength(1);
      expect((await readPieceStore(tx, f.id)).store).toEqual({ checkpoint: 'done' });
    });
  });

  it('keeps dry-run in one rolled-back transaction and dispatches nothing', async () => {
    const f = await fixture();
    const onIdentities = vi.fn();
    const onActivityEvents = vi.fn();
    const onDerived = vi.fn();
    const report = await run(f, { dryRun: true, onIdentities, onActivityEvents, onDerived });
    expect(report).toMatchObject({ identitiesCreated: 4, observations: 6, activityEvents: 4 });
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(onIdentities).not.toHaveBeenCalled();
    expect(onActivityEvents).not.toHaveBeenCalled();
    expect(onDerived).not.toHaveBeenCalled();
    await t.db.tenant(f.ws, async (tx) => {
      expect(await tx.select().from(schema.identities)).toEqual([]);
      expect(await tx.select().from(schema.ingestRuns)).toEqual([]);
      expect(await tx.select().from(schema.observations)).toEqual([]);
      expect(await tx.select().from(schema.activityEvents)).toEqual([]);
      expect((await tx.select().from(schema.connections))[0]?.backfillCursor).toBeNull();
      expect((await readPieceStore(tx, f.id)).store).toEqual({});
    });
  });

  it.each(['synchronous', 'github-evidence'] as const)(
    'keeps %s in one exclusive transaction',
    async (kind) => {
      const c = connector(
        kind === 'github-evidence'
          ? {
              name: 'github',
              backfill: async (ctx) => ({
                ...sourcePage(ctx),
                pieceStore: { 'github:membershipEvidenceOrg': 'example' },
              }),
            }
          : {},
      );
      const f = await fixture(c, kind === 'github-evidence' ? { org: 'example' } : {});
      const transactions: Awaited<ReturnType<typeof observe>>[] = [];
      vi.mocked(ingest).mockImplementation(async (tx, input, locked) => {
        transactions.push(await observe(tx));
        return realIngest(tx, input, locked);
      });
      await run(f, {}, kind !== 'synchronous');
      expect(transactions).toHaveLength(1);
      expect(transactions[0]?.graph).toBe('exclusive');
    },
  );

  it('dispatches queued sub-batches once and recovers a final dispatch failure from the complete receipt', async () => {
    const f = await fixture();
    const onIdentities = vi.fn(async (_ctx: unknown, _ws: string, _ids: readonly string[]) => {});
    const onActivityEvents = vi.fn(
      async (_ctx: unknown, _ws: string, _ids: readonly string[]) => {},
    );
    let calls = 0;
    const onDerived = vi.fn(async () => {
      if (++calls === 4) throw new Error('dispatch failed');
    });
    const job = backfillPageJob({
      connectorFor: () => f.connector,
      credentialsFor: () => ({}),
      onIdentities,
      onActivityEvents,
      onDerived,
    });
    const payload = { workspaceId: f.ws, connectionId: f.id, deferrals: 0, pages: 1 };
    const ctx = {
      db: t.db,
      jobId: randomUUID(),
      jobName: job.name,
      now: () => now,
      log: vi.fn(),
      enqueue: vi.fn(),
    };
    await expect(job.run(payload, ctx)).rejects.toThrow();
    expect(ingest).toHaveBeenCalledTimes(4);
    expect(onActivityEvents).toHaveBeenCalledTimes(4);
    expect(onIdentities).toHaveBeenCalledTimes(3);
    await t.db.tenant(f.ws, async (tx) => {
      const [run] = await tx.select().from(schema.ingestRuns);
      expect(run?.status).toBe('succeeded');
      expect(run?.pageCheckpoint?.activityIds).toHaveLength(4);
    });
    await job.run(payload, ctx);
    expect(ingest).toHaveBeenCalledTimes(4);
    expect(onActivityEvents).toHaveBeenCalledTimes(5);
    expect(onActivityEvents.mock.lastCall?.[2]).toHaveLength(4);
    expect(onIdentities.mock.lastCall?.[2]).toHaveLength(4);
  });

  it('applies CSV labels on either side of a profile page and reports only unmatched assignments as skipped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'backfill-labels-'));
    try {
      const path = join(dir, 'users.csv');
      await writeFile(
        path,
        [
          'id,username,trust_level,name,group_names,Colour',
          '1,,2,,early,Blue',
          '1,ada,,Ada,,',
          '2,bea,,Bea,,',
          '2,,3,,late,Green',
          '3,,4,,missing,Pink',
        ].join('\n'),
      );
      const f = await fixture(createCsvConnector() as unknown as Connector, {
        path,
        mapping: 'discourse-users-export',
        rowsPerPage: 1,
      });
      for (let page = 0; page < 5; page++) {
        const report = await run(f, { queuedPageId: randomUUID() });
        expect(report.done).toBe(page === 4);
        if (page === 4) {
          expect(report.tags).toBe(0);
          expect(report.customValues).toBe(0);
          expect(report.connectorStats.skippedLabels).toBe(3);
          expect(report.warnings.join(' ')).toContain('without a matching profile');
          expect(report.warnings.join(' ')).not.toContain('custom values imported');
        }
      }
      const graph = await snapshot(f.ws);
      expect(graph.members).toBe(2);
      expect(graph.tags).toEqual(['id:1', 'id:2']);
      await t.db.tenant(f.ws, async (tx) => {
        const values = await tx
          .select({ value: schema.memberCustomValues.value })
          .from(schema.memberCustomValues);
        expect(values.map((v) => v.value).sort()).toEqual(['2', '3', 'Blue', 'Green']);
        const runs = await listConnectionRuns(tx, { id: f.id });
        const skipped = runs.runs.find((r) => r.counts.skippedLabels);
        expect(skipped?.counts.skippedLabels).toBe(3);
        expect(skipped?.warnings?.join(' ')).toContain('without a matching profile');
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([200, 5_000])('imports a real CSV page with rowsPerPage=%i', async (rowsPerPage) => {
    limit.rows = 1_000;
    const dir = await mkdtemp(join(tmpdir(), 'backfill-subbatch-'));
    try {
      const path = join(dir, 'contacts.csv');
      await writeFile(
        path,
        'Email or Identifier (Required),Full Name\n' +
          Array.from(
            { length: rowsPerPage },
            (_, i) => `person-${i}@example.test,Person ${i}`,
          ).join('\n'),
      );
      const c = createCsvConnector() as unknown as Connector;
      const f = await fixture(c, { path, rowsPerPage });
      await run(f);
      const batches = vi.mocked(ingest).mock.calls;
      expect(batches.length).toBe(rowsPerPage === 200 ? 1 : 10);
      expect(batches.reduce((sum, [, input]) => sum + input.fragments.length, 0)).toBe(
        rowsPerPage * 2,
      );
      await t.db.tenant(f.ws, async (tx) => {
        const [run] = await tx.select().from(schema.ingestRuns);
        expect(run?.counts.identitiesCreated).toBe(rowsPerPage);
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
