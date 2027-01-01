import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import {
  ConnectionRunsOutput,
  ConnectionStatsOutput,
  getConnectionStats,
  listConnectionRuns,
} from '../src/connection-reads.js';
import { PathOutsideImportRootError } from '../src/errors.js';
import { redactMember } from '../src/redact.js';
import {
  IMPORT_PATH_OUTSIDE_IMPORT_DIR,
  IMPORT_RESTART_REQUIRED,
  MISSING_IMPORT_FILE,
} from '../src/run-error.js';

const descriptor = (kind: string) => ({
  direction: kind === 'piece:s3' ? ('sink' as const) : ('source' as const),
});

describe.skipIf(databaseUrl() === null)('connection source-page reads', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it('retains the safe missing-file cause in run history', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await tx.insert(schema.ingestRuns).values({
        connectionId: id,
        kind: 'import',
        status: 'failed',
        error:
          'The server import file or folder is missing. Run ocmgr csv import for an upload source, or correct its path with ocmgr connection update and run ocmgr connection verify.',
      });
      expect((await listConnectionRuns(tx, { id })).runs[0]?.error).toContain(
        'server import file or folder is missing',
      );
    });
  });
  it('names the import directory when a queued run read a path outside it', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      // What a queued backfill stores for a path outside `importRoot/<workspaceId>`.
      await tx.insert(schema.ingestRuns).values({
        connectionId: id,
        kind: 'backfill',
        status: 'failed',
        error: new PathOutsideImportRootError(`/srv/imports/${ws}`).message,
      });
      const [run] = (await listConnectionRuns(tx, { id })).runs;
      expect(run?.error).toBe(IMPORT_PATH_OUTSIDE_IMPORT_DIR);
      expect(run?.error).toContain('$OCMGR_IMPORT_DIR/<workspaceId>');
      // The pattern, never this server's own directory.
      expect(run?.error).not.toContain('/srv/imports');
    });
  });
  it('excludes erased people and erased twins on otherwise live members', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx, 'github');
      const other = await seedConnection(tx, 'github');
      const slack = await seedConnection(tx, 'slack');
      const erased = await seedIdentity(tx, source, { externalId: 'same-person' });
      const twin = await seedIdentity(tx, other, { externalId: 'same-person' });
      const live = await seedIdentity(tx, slack);
      await tx
        .update(schema.identities)
        .set({ memberId: live.memberId })
        .where(eq(schema.identities.id, twin.id));
      for (const identity of [erased, twin])
        await tx.insert(schema.activityEvents).values({
          connectionId: identity.connectionId,
          identityId: identity.id,
          externalId: randomUUID(),
          type: 'message',
          occurredAt: new Date(),
          payload: {},
        });
      return { source, other, slack, erased };
    });
    await redactMember(t.db, ws, { memberId: f.erased.memberId, reason: 'regression' });
    await t.db.tenant(ws, async (tx) => {
      for (const id of [f.source, f.other])
        expect(await getConnectionStats(tx, { id }, descriptor)).toMatchObject({
          accounts: 0,
          linked: { accounts: 0, share: null },
          contributions30d: 0,
        });
      expect(await getConnectionStats(tx, { id: f.slack }, descriptor)).toMatchObject({
        accounts: 1,
        linked: { accounts: 0, share: 0 },
      });
    });
  });

  it('keeps explicit resets separate and folds only the persisted cursor continuation', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const seen: unknown[] = [];
    const connector: Connector = {
      name: 'github',
      source: 'github',
      setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
      configSchema: z.looseObject({}),
      cursorSchema: z.unknown(),
      verify: async () => ({ ok: true, message: 'fixture', details: {} }),
      discover: async () => ({}),
      backfill: async (_ctx, cursor) => {
        seen.push(cursor);
        return { fragments: [], activities: [], nextCursor: { page: seen.length }, stats: {} };
      },
    };
    for (let n = 0; n < 2; n++)
      await runBackfill(
        t.db,
        ws,
        id,
        connector,
        {},
        {
          pages: 1,
          cursor: null,
          queuedPageId: randomUUID(),
        },
      );
    expect(seen).toEqual([null, null]);
    const before = await t.db.tenant(ws, (tx) => listConnectionRuns(tx, { id }));
    expect(before.runs.map((r) => r.pages)).toEqual([1, 1]);
    await runBackfill(
      t.db,
      ws,
      id,
      connector,
      {},
      {
        pages: 1,
        continuation: true,
        cursor: { page: 2 },
        queuedPageId: randomUUID(),
      },
    );
    const after = await t.db.tenant(ws, (tx) => listConnectionRuns(tx, { id }));
    expect(after.runs.map((r) => r.pages)).toEqual([2, 1]);
    expect(after.runs.map((r) => r.id)).toEqual(before.runs.map((r) => r.id));
  });

  it('selects a page before aggregating retained history, including on later pages', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await tx.execute(sql`insert into ingest_runs (connection_id, kind, status, started_at, counts)
        select ${id}::uuid, 'webhook', 'succeeded',
          '2000-01-01'::timestamptz + d * interval '1 day' + n * interval '1 second',
          '{"activities":1}'::jsonb from generate_series(0, 99) d cross join generate_series(1, 20) n`);
      await tx.execute(sql`analyze ingest_runs`);
      let cursor: string | undefined;
      for (let page = 0; page < 2; page++) {
        const queries: SQL[] = [];
        const original = tx.execute.bind(tx);
        const spy = vi.spyOn(tx, 'execute').mockImplementation((query) => {
          queries.push(query as SQL);
          return original(query);
        });
        const result = await listConnectionRuns(tx, { id, limit: 4, cursor });
        spy.mockRestore();
        expect(result.runs.map((r) => r.pages)).toEqual([20, 20, 20, 20]);
        cursor = result.nextCursor;
        const query = queries.find((q) =>
          new PgDialect().sqlToQuery(q).sql.includes('jsonb_build_object'),
        );
        if (!query) throw new Error('History query missing');
        const explained = await tx.execute(sql`explain (analyze, format json) ${query}`);
        type Plan = {
          'Node Type': string;
          'Actual Rows': number;
          'Actual Loops': number;
          Plans?: Plan[];
        };
        const root = (explained.rows[0]?.['QUERY PLAN'] as { Plan: Plan }[] | undefined)?.[0]?.Plan;
        if (!root) throw new Error('Query plan missing');
        const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
        // Access pattern, not a timing budget: aggregate only the selected groups.
        const aggregates = nodes(root).filter((p) => p['Node Type'] === 'Aggregate');
        expect(aggregates.length).toBeGreaterThan(0);
        for (const aggregate of aggregates)
          for (const child of aggregate.Plans ?? [])
            expect(child['Actual Rows'] * child['Actual Loops']).toBeLessThanOrEqual(100);
      }
    });
  });

  it('isolates group heads and rejects cross-tenant group creation', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await seedIngestRun(tx, id);
      expect(await tx.select().from(schema.ingestRunGroups)).toHaveLength(1);
      return id;
    });
    await t.db.tenant(other, async (tx) => {
      expect(await tx.select().from(schema.ingestRunGroups)).toEqual([]);
    });
    await expect(
      t.db.tenant(other, (tx) =>
        tx.insert(schema.ingestRunGroups).values({
          workspaceId: ws,
          connectionId: id,
          groupKey: 'forged',
          kind: 'push',
          startedAt: new Date(),
        }),
      ),
    ).rejects.toThrow();
  });

  it('counts accounts, cross-connection links, either review side and contributions without team or personal data', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx, 'slack');
      const other = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({
          config: { connector: 'slack', history: false, privateSetting: 'never-return-this' },
          createdAt: new Date('2020-01-01Z'),
        })
        .where(eq(schema.connections.id, source));
      const a = await seedIdentity(tx, source, { id: '00000000-0000-4000-8000-000000000001' });
      const b = await seedIdentity(tx, source, { id: '00000000-0000-4000-8000-000000000008' });
      const staff = await seedIdentity(tx, source);
      const domainStaff = await seedIdentity(tx, source);
      await tx
        .insert(schema.workspaceSettings)
        .values({ teamDomains: ['staff.example'] })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { teamDomains: ['staff.example'] },
        });
      await tx.insert(schema.observations).values({
        identityId: domainStaff.id,
        field: 'email',
        value: 'private@staff.example',
        valueNorm: 'private@staff.example',
        verified: true,
        observedAt: new Date(),
        ingestRunId: await seedIngestRun(tx, source),
      });
      const c = await seedIdentity(tx, other, { id: '00000000-0000-4000-8000-000000000003' });
      const d = await seedIdentity(tx, other, { id: '00000000-0000-4000-8000-000000000004' });
      const twin = await seedIdentity(tx, other);
      await tx
        .update(schema.identities)
        .set({ memberId: a.memberId })
        .where(eq(schema.identities.id, twin.id));
      // Two accounts on the same source alone are not cross-source links.
      const sameSource = await seedIdentity(tx, source);
      await tx
        .update(schema.identities)
        .set({ memberId: b.memberId })
        .where(eq(schema.identities.id, sameSource.id));
      const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!tag) throw new Error('Missing team tag');
      await tx.insert(schema.memberTags).values({ tagId: tag.id, memberId: staff.memberId });
      for (const [left, right, status] of [
        [a.id, b.id, 'open'],
        [c.id, b.id, 'open'],
        [c.id, d.id, 'open'],
        [staff.id, c.id, 'open'],
        [a.id, d.id, 'accepted'],
      ] as const) {
        await tx.insert(schema.reviewItems).values({
          aIdentityId: left < right ? left : right,
          bIdentityId: left < right ? right : left,
          score: 0.8,
          logit: 1,
          breakdown: {},
          status,
        });
      }
      const now = new Date(Date.now() - 60_000);
      for (const [identity, type, days] of [
        [a, 'message', 0],
        [b, 'membership', 0],
        [staff, 'message', 0],
        [a, 'message', 31],
        [a, 'message', -1],
        [c, 'message', 0],
      ] as const) {
        await tx.insert(schema.activityEvents).values({
          connectionId: identity.connectionId,
          identityId: identity.id,
          externalId: randomUUID(),
          type,
          occurredAt: new Date(now.getTime() - days * 86400000),
          payload: { title: 'not returned', text: 'never-return-this' },
        });
      }
      const stats = ConnectionStatsOutput.parse(
        await getConnectionStats(tx, { id: source }, descriptor),
      );
      expect(stats).toMatchObject({
        connectionId: source,
        since: '2020-01-01T00:00:00.000Z',
        accounts: 3,
        linked: { accounts: 1, share: 1 / 3 },
        review: { open: 2, created: 3, workspaceOpen: 3 },
        contributions30d: 1,
        historyEnabled: false,
      });
      expect(JSON.stringify(stats)).not.toMatch(/never-return-this|payload|config|email/);
    });
  });

  it('uses the exact connection creation instant for review counts under local date formats', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      const since = '2026-04-05T12:34:56.123456Z';
      await tx
        .update(schema.connections)
        .set({ createdAt: sql`${since}::timestamptz` })
        .where(eq(schema.connections.id, id));
      const a = await seedIdentity(tx, id);
      for (const delta of [-1, 0]) {
        const b = await seedIdentity(tx, id);
        await tx.insert(schema.reviewItems).values({
          aIdentityId: a.id < b.id ? a.id : b.id,
          bIdentityId: a.id < b.id ? b.id : a.id,
          score: 0.8,
          logit: 1,
          breakdown: {},
          status: 'open',
          createdAt: sql`${since}::timestamptz + ${delta} * interval '1 microsecond'`,
        });
      }
      await tx.execute(sql`set local DateStyle = 'SQL, DMY'`);
      await tx.execute(sql`set local time zone 'Asia/Kathmandu'`);
      expect(await getConnectionStats(tx, { id }, descriptor)).toMatchObject({
        since,
        review: { created: 1, open: 2 },
      });
    });
  });

  it('returns honest empty values, nullable history for non-history kinds and tenant-scoped not-found', async () => {
    const ws = await seedWorkspace(t.system);
    const source = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'enrichment');
      expect(await getConnectionStats(tx, { id }, descriptor)).toMatchObject({
        accounts: 0,
        linked: { accounts: 0, share: null },
        review: { open: 0, created: 0, workspaceOpen: 0 },
        contributions30d: null,
        historyEnabled: null,
      });
      expect(await listConnectionRuns(tx, { id })).toEqual({ runs: [] });
      return id;
    });
    const other = await seedWorkspace(t.system);
    await expect(
      t.db.tenant(other, (tx) => getConnectionStats(tx, { id: source }, descriptor)),
    ).rejects.toMatchObject({ name: 'ConnectionNotFoundError' });
    await expect(
      t.db.tenant(other, (tx) => listConnectionRuns(tx, { id: source })),
    ).rejects.toMatchObject({ name: 'ConnectionNotFoundError' });
  });

  it('keeps a missing-file cause without exposing the stored diagnostic path', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await tx.insert(schema.ingestRuns).values({
        connectionId: id,
        kind: 'import',
        status: 'failed',
        finishedAt: new Date(),
        error: 'The source refused or failed; check the connection and retry. (ENOENT)',
      });
      const result = ConnectionRunsOutput.parse(await listConnectionRuns(tx, { id }));
      expect(result.runs[0]?.error).toContain('file or folder is missing');
    });
  });

  it('folds complete walks and UTC webhook days before paging; keeps failed, running and standalone runs', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      const run = async (
        day: number,
        kind: 'backfill' | 'poll' | 'webhook' | 'import' | 'push',
        options: {
          queued?: boolean;
          walkId?: string;
          complete?: boolean;
          status?: 'succeeded' | 'failed' | 'running';
        } = {},
      ) => {
        const at = new Date(Date.UTC(2000, 9, day));
        const [row] = await tx
          .insert(schema.ingestRuns)
          .values({
            connectionId: id,
            kind,
            status: options.status ?? 'succeeded',
            startedAt: at,
            finishedAt: options.status === 'running' ? null : at,
            queuedPageId: options.queued ? randomUUID() : null,
            walkId: options.walkId,
            completedIngest: options.complete ?? false,
            pageCheckpoint: options.queued
              ? {
                  nextCursor: options.complete ? null : { private: 'never-return-this' },
                  activityIds: [],
                  identityIds: [],
                }
              : null,
            error: options.status === 'failed' ? 'Stored failure' : null,
            counts: { identitiesRead: 10, identitiesCreated: 2, activities: 3, privateCounter: 42 },
          })
          .returning();
        if (!row) throw new Error('Missing run');
        return row.id;
      };
      const walkId = randomUUID();
      const first = await run(1, 'backfill', { queued: true, walkId });
      await run(2, 'backfill', { queued: true, complete: true, walkId });
      await run(3, 'backfill', { queued: true, complete: true });
      await run(4, 'backfill'); // An unrelated terminal walk never joins.
      const failed = await run(5, 'poll', { queued: true, status: 'failed' });
      const running = await run(6, 'poll', { queued: true, status: 'running' });
      await run(7, 'webhook');
      await run(7, 'import'); // A webhook day's group survives interleaving.
      await run(7, 'webhook');
      await run(8, 'webhook');
      await run(9, 'push');
      await tx.insert(schema.presenceSources).values({
        connectionId: id,
        mode: 'push',
        lastSuccessAt: new Date('2000-10-10T00:00:00Z'),
        lastError: 'A later failure has no recorded timestamp',
      });
      const full = ConnectionRunsOutput.parse(await listConnectionRuns(tx, { id }));
      expect(full.runs).toHaveLength(10);
      expect(full.runs[0]).toMatchObject({ id, kind: 'presence', status: 'succeeded', counts: {} });
      expect(full.runs[0]).not.toHaveProperty('finishedAt');
      expect(full.runs[0]).not.toHaveProperty('error');
      expect(full.runs.find((r) => r.id === first)).toMatchObject({
        pages: 2,
        counts: { identitiesRead: 20, identitiesCreated: 4, activities: 6 },
      });
      expect(full.runs.find((r) => r.id === failed)).toMatchObject({
        pages: 1,
        status: 'failed',
        error: 'The import failed. Verify the connection and retry the import.',
      });
      expect(full.runs.find((r) => r.id === running)).toMatchObject({
        pages: 1,
        status: 'running',
      });
      expect(full.runs.filter((r) => r.kind === 'webhook').map((r) => r.pages)).toEqual([1, 2]);
      expect(JSON.stringify(full)).not.toMatch(/never-return-this|privateCounter|pageCheckpoint/);
      const paged = [];
      let cursor: string | undefined;
      do {
        const page = await listConnectionRuns(tx, { id, limit: 1, ...(cursor ? { cursor } : {}) });
        paged.push(...page.runs);
        cursor = page.nextCursor;
      } while (cursor);
      expect(paged).toEqual(full.runs);
      const page = await listConnectionRuns(tx, { id, limit: 1 });
      const another = await seedConnection(tx);
      await expect(
        listConnectionRuns(tx, { id: another, cursor: page.nextCursor }),
      ).rejects.toMatchObject({ name: 'InvalidCursorError' });
      await expect(listConnectionRuns(tx, { id, cursor: 'garbage' })).rejects.toMatchObject({
        name: 'InvalidCursorError',
      });
    });
  });

  it('preserves sub-millisecond keyset ordering and omits unavailable counters', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await tx.execute(sql`insert into ingest_runs (connection_id, kind, status, started_at, counts)
        values (${id}::uuid, 'import', 'succeeded', '2000-10-01T00:00:00.000002Z', '{"fragments":7}'),
               (${id}::uuid, 'import', 'succeeded', '2000-10-01T00:00:00.000001Z', '{}')`);
      const first = await listConnectionRuns(tx, { id, limit: 1 });
      const second = await listConnectionRuns(tx, { id, limit: 1, cursor: first.nextCursor });
      expect(first.runs[0]?.startedAt).toBe('2000-10-01T00:00:00.000002Z');
      expect(second.runs[0]?.startedAt).toBe('2000-10-01T00:00:00.000001Z');
      expect(first.runs[0]?.counts).toEqual({});
      expect(second.nextCursor).toBeUndefined();
    });
  });

  describe('pages in a single walk', () => {
    const walk = async (
      tx: TenantTx,
      rows: {
        status: 'succeeded' | 'failed' | 'deferred';
        minute: number;
        pages?: number;
        error?: string;
      }[],
    ) => {
      const id = await seedConnection(tx);
      const walkId = randomUUID();
      for (const { status, minute, pages, error } of rows) {
        const at = new Date(Date.UTC(2000, 9, 1, 0, minute));
        await tx.insert(schema.ingestRuns).values({
          connectionId: id,
          kind: 'backfill',
          status,
          startedAt: at,
          finishedAt: at,
          queuedPageId: randomUUID(),
          walkId,
          pageCheckpoint: { nextCursor: { page: minute }, activityIds: [], identityIds: [] },
          error: status === 'failed' ? (error ?? 'Stored failure') : null,
          counts: pages === undefined ? {} : { pages },
        });
      }
      return (await listConnectionRuns(tx, { id })).runs;
    };

    it('shows the current failure after a retry recovered a missing file', async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const runs = await walk(tx, [
          { status: 'failed', minute: 1, error: MISSING_IMPORT_FILE },
          { status: 'succeeded', minute: 2 },
          { status: 'failed', minute: 3, error: 'Restart with --cursor null' },
        ]);
        expect(runs).toMatchObject([{ status: 'failed', error: IMPORT_RESTART_REQUIRED }]);
      });
    });

    it('adds the pages read across resumptions and skips deferred and empty closes', async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const runs = await walk(tx, [
          { status: 'succeeded', minute: 1, pages: 3 },
          { status: 'deferred', minute: 2, pages: 0 },
          { status: 'succeeded', minute: 3, pages: 2 },
          { status: 'succeeded', minute: 4, pages: 0 },
        ]);
        expect(runs).toMatchObject([{ status: 'succeeded', pages: 5 }]);
      });
    });

    it('is not failed once a retry under the same job has succeeded', async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const runs = await walk(tx, [
          { status: 'failed', minute: 1 },
          { status: 'succeeded', minute: 2 },
        ]);
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ status: 'succeeded', pages: 2 });
        expect(runs[0]).not.toHaveProperty('error');
      });
    });

    it('stays failed when the failure is the newest thing that happened', async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const runs = await walk(tx, [
          { status: 'succeeded', minute: 1 },
          { status: 'failed', minute: 2 },
        ]);
        expect(runs[0]).toMatchObject({ status: 'failed', error: expect.any(String) });
      });
    });

    it('stays failed when only a zero-page close came after it', async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const runs = await walk(tx, [
          { status: 'failed', minute: 1 },
          { status: 'succeeded', minute: 2, pages: 0 },
        ]);
        expect(runs[0]).toMatchObject({ status: 'failed' });
      });
    });
  });

  it('keeps a webhook day failed when an unrelated delivery later succeeded', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      const at = (minute: number) => new Date(Date.UTC(2000, 9, 1, 0, minute));
      await tx.insert(schema.ingestRuns).values([
        {
          connectionId: id,
          kind: 'webhook',
          status: 'failed',
          error: MISSING_IMPORT_FILE,
          startedAt: at(1),
          finishedAt: at(1),
          counts: {},
        },
        {
          connectionId: id,
          kind: 'webhook',
          status: 'succeeded',
          startedAt: at(2),
          finishedAt: at(2),
          counts: {},
        },
      ]);
      expect((await listConnectionRuns(tx, { id })).runs).toMatchObject([
        { status: 'failed', error: MISSING_IMPORT_FILE, pages: 2 },
      ]);
    });
  });

  it('does not present a partial grouped counter as a complete total', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await tx.insert(schema.ingestRuns).values([
        {
          connectionId: id,
          kind: 'webhook',
          status: 'succeeded',
          counts: { identitiesRead: 10, activities: 3 },
        },
        { connectionId: id, kind: 'webhook', status: 'failed', counts: { activities: 0 } },
      ]);
      expect((await listConnectionRuns(tx, { id })).runs).toMatchObject([
        { kind: 'webhook', status: 'failed', pages: 2, counts: { activities: 3 } },
      ]);
      expect((await listConnectionRuns(tx, { id })).runs[0]?.counts).not.toHaveProperty(
        'identitiesRead',
      );
    });
  });
});
