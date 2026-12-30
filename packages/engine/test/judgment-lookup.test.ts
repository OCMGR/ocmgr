/**
 * The stored-answer lookups: the newest live answer
 * per pair in one statement, and the newest answer per provider on an index.
 */
import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { judgmentsForPairs, loadReviewQueue, setWorkspaceSettings } from '../src/index.js';
import {
  activitySummaries,
  currentJudgmentModel,
  newestJudgment,
  newestJudgmentSql,
} from '../src/judgment.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

/** Counts the statements a function issues through the transaction it is handed. */
function counting(tx: TenantTx): { tx: TenantTx; statements: () => number } {
  let n = 0;
  const entry = new Set([
    'select',
    'selectDistinct',
    'selectDistinctOn',
    'execute',
    'insert',
    'update',
    'delete',
  ]);
  const proxy = new Proxy(tx, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (!entry.has(String(prop))) return value.bind(target);
      return (...args: unknown[]) => {
        n += 1;
        return value.apply(target, args);
      };
    },
  });
  return { tx: proxy, statements: () => n };
}

describe.skipIf(databaseUrl() === null)('judgment lookups', () => {
  let t: TestDatabase;
  let ws: string;
  let x: string;
  let y: string;
  let z: string;

  it('keeps priority ranks across offsets and provider sorts, and hides disabled answers', async () => {
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.reviewItems).values(
        (
          [
            [y, z],
            [x, y],
            [x, z],
          ] as const
        ).map(([a, b], index) => ({
          aIdentityId: a,
          bIdentityId: b,
          score: 0.8 - index / 10,
          logit: 1,
          breakdown: { signals: [] },
        })),
      );
      const queue = await loadReviewQueue(tx);
      const page = await loadReviewQueue(tx, { offset: 1, limit: 2, sort: 'jev' });
      expect(page.items.map((item) => item.rank)).toEqual([3, 2]);
      for (const item of page.items) {
        const lookup = await loadReviewQueue(tx, { offset: item.rank - 1, limit: 1 });
        expect(lookup.items[0]?.id).toBe(item.id);
      }
      await setWorkspaceSettings(tx, { judgmentEnabled: false });
      const disabled = await loadReviewQueue(tx, { sort: 'jev' });
      expect(disabled.items.map((i) => i.id)).toEqual(queue.items.map((i) => i.id));
      expect(disabled.items.some((i) => i.judgment)).toBe(false);
      await setWorkspaceSettings(tx, { judgmentEnabled: true });
    });
  });
  it('aggregates colliding activity labels without cutting surrogate pairs', async () => {
    const space = await seedWorkspace(t.system);
    await t.db.tenant(space, async (tx) => {
      const connectionId = await seedConnection(tx);
      const { id } = await seedIdentity(tx, connectionId);
      const key = 'x'.repeat(64),
        prefix = 'y'.repeat(63);
      const types = [key, `${key}1`, `${key}2`, `${prefix}🌱`, `${prefix}a`];
      await tx.insert(schema.activityEvents).values(
        types.map((type, i) => ({
          type,
          connectionId,
          identityId: id,
          externalId: String(i),
          occurredAt: new Date(),
        })),
      );
      expect((await activitySummaries(tx, [id])).get(id)).toEqual({
        [key]: 3,
        [prefix]: 1,
        [`${prefix}a`]: 1,
      });
    });
  });
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      const out: string[] = [];
      for (let i = 0; i < 3; i += 1) out.push((await seedIdentity(tx, connection)).id);
      return out.sort();
    });
    [x, y, z] = ids as [string, string, string];
    const row = (
      a: string,
      b: string,
      probability: number,
      createdAt: string,
      extra: Partial<typeof schema.judgments.$inferInsert> = {},
    ): typeof schema.judgments.$inferInsert => ({
      aIdentityId: a,
      bIdentityId: b,
      provider: 'jev',
      model: 'jev-1.13.0',
      question: 'same_person',
      probability,
      stateHash: `h-${probability}`,
      createdAt: new Date(createdAt),
      ...extra,
    });
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.judgments).values([
        // Three answers about one pair; the newest live one is the third.
        row(x, y, 0.1, '2026-09-01T00:00:00.000Z'),
        row(x, y, 0.3, '2026-09-03T00:00:00.000Z'),
        row(x, y, 0.2, '2026-09-02T00:00:00.000Z'),
        // Newer, but an answer to another question: not the pair question's.
        row(x, y, 0.9, '2026-09-04T00:00:00.000Z', { question: 'same_employer' }),
        // Newer still, but erased: not live.
        row(x, y, 0.8, '2026-09-05T00:00:00.000Z', {
          stateHash: null,
          redactedAt: new Date('2026-09-06T00:00:00.000Z'),
        }),
        // A second pair, one answer.
        row(x, z, 0.6, '2026-09-02T00:00:00.000Z'),
      ]),
    );
  }, 300_000);

  afterAll(async () => {
    await t?.close();
  });

  it('returns the newest live answer to the pair question when older ones exist', async () => {
    const found = await t.db.tenant(ws, (tx) =>
      // Asked in the other order, and twice: a pair is one key either way.
      judgmentsForPairs(tx, [
        { a: y, b: x },
        { a: x, b: y },
        { a: x, b: z },
        { a: y, b: z },
      ]),
    );
    expect([...found.keys()].sort()).toEqual([`${x}|${y}`, `${x}|${z}`].sort());
    expect(found.get(`${x}|${y}`)).toMatchObject({
      probability: 0.3,
      question: 'same_person',
      stateHash: 'h-0.3',
      createdAt: '2026-09-03T00:00:00.000Z',
    });
    expect(found.get(`${x}|${z}`)?.probability).toBe(0.6);
  });

  it('answers a shadow window of six hundred pairs in one statement', async () => {
    // Two pairs have answers and 598 have none: the lookup must use one
    // statement returning at most one row per pair, regardless of history.
    const pairs = [
      { a: x, b: y },
      { a: z, b: x },
      ...Array.from({ length: 598 }, () => ({ a: randomUUID(), b: randomUUID() })),
    ];
    const { found, statements } = await t.db.tenant(ws, async (tx) => {
      const probe = counting(tx);
      const found = await judgmentsForPairs(probe.tx, pairs);
      return { found, statements: probe.statements() };
    });
    expect(statements).toBe(1);
    expect(found.size).toBe(2);
    expect(found.get(`${x}|${y}`)?.probability).toBe(0.3);
  });

  it('issues no statement for no pairs', async () => {
    const statements = await t.db.tenant(ws, async (tx) => {
      const probe = counting(tx);
      await judgmentsForPairs(probe.tx, []);
      return probe.statements();
    });
    expect(statements).toBe(0);
  });

  it('indexes the newest answer per provider, question and requested model', async () => {
    const result = await t.superuser.query<{ indexname: string; indexdef: string }>(
      "select indexname, indexdef from pg_indexes where tablename = 'judgments' and indexname like 'judgments_%newest_idx' order by indexname",
    );
    expect(result.rows.map((r) => r.indexname)).toEqual([
      'judgments_requested_newest_idx',
      'judgments_unrequested_newest_idx',
    ]);
    expect(result.rows[0]?.indexdef).toContain(
      '(workspace_id, provider, question, requested_model, created_at DESC NULLS LAST) WHERE (requested_model IS NOT NULL)',
    );
    expect(result.rows[1]?.indexdef).toContain(
      '(workspace_id, provider, question, created_at DESC NULLS LAST) WHERE (requested_model IS NULL)',
    );
  });

  /**
   * An index that exists is not an index the query uses. Drizzle builds
   * `created_at DESC NULLS LAST`, whereas `order by created_at desc` is
   * `NULLS FIRST`. That mismatch would require reading and sorting every
   * answer. Exercise `currentJudgmentModel`’s query under RLS, with scans
   * that could hide the mismatch switched off, and inspect its plan.
   */
  it('reads each half of the newest answer off its own index, with no sort under it', async () => {
    if (benchmark) {
      const plan = await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local enable_seqscan = off`);
        await tx.execute(sql`set local enable_bitmapscan = off`);
        const rows = await tx.execute<{ 'QUERY PLAN': string }>(
          sql`explain ${newestJudgmentSql('jev', 'jev-latest')}`,
        );
        return rows.rows.map((r) => r['QUERY PLAN']).join('\n');
      });
      expect(plan).toContain('judgments_requested_newest_idx');
      expect(plan).toContain('judgments_unrequested_newest_idx');
      // No Sort node anywhere: each half is an ordered seek that stops at one row,
      // and the two are merged in order (a Merge Append's `Sort Key` is not one).
      expect(plan).not.toMatch(/(^|->)\s*Sort\s+\(/m);
    }
    // And it is still the newest pair-question answer.
    const row = await t.db.tenant(ws, (tx) => newestJudgment(tx, 'jev', 'jev-latest'));
    expect(row?.createdAt.toISOString()).toBe('2026-09-05T00:00:00.000Z');
  });

  /*
   * A workspace that switches from a pin to an alias can have pinned history
   * newer than any alias answer. Without `requested_model` in the index key,
   * the lookup would fetch and discard those rows before reaching the alias.
   * The executed plan must show no rows removed by the filter.
   */
  it('seeks past a pinned history rather than walking it', async () => {
    const pinWs = await seedWorkspace(t.system);
    await t.db.tenant(pinWs, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      const [a, b] = [
        (await seedIdentity(tx, connection)).id,
        (await seedIdentity(tx, connection)).id,
      ].sort() as [string, string];
      const base = {
        aIdentityId: a,
        bIdentityId: b,
        provider: 'jev' as const,
        question: 'same_person',
        probability: 0.5,
        stateHash: 'h',
      };
      await tx.insert(schema.judgments).values([
        {
          ...base,
          model: 'jev-1.13.0',
          requestedModel: 'jev-latest',
          createdAt: new Date('2026-08-01T00:00:00.000Z'),
        },
        ...Array.from({ length: 200 }, (_, n) => ({
          ...base,
          model: 'jev-1.12.4',
          requestedModel: 'jev-1.12',
          createdAt: new Date(Date.parse('2026-09-01T00:00:00.000Z') + n * 60_000),
        })),
      ]);
    });
    if (benchmark) {
      const plan = await t.db.tenant(pinWs, async (tx) => {
        await tx.execute(sql`set local enable_seqscan = off`);
        await tx.execute(sql`set local enable_bitmapscan = off`);
        const rows = await tx.execute<{ 'QUERY PLAN': string }>(
          sql`explain (analyze, costs off, timing off, summary off) ${newestJudgmentSql('jev', 'jev-latest')}`,
        );
        return rows.rows.map((r) => r['QUERY PLAN']).join('\n');
      });
      const removed = [...plan.matchAll(/Rows Removed by Filter: (\d+)/g)].map((m) => Number(m[1]));
      expect(
        removed.reduce((x, y) => x + y, 0),
        plan,
      ).toBe(0);
    }
    expect(await t.db.tenant(pinWs, (tx) => newestJudgment(tx, 'jev', 'jev-latest'))).toMatchObject(
      { model: 'jev-1.13.0' },
    );
  });

  /**
   * Under an alias, the newest answer says what the alias meant when asked.
   * A newer answer requested under a pin says nothing about the alias. Only
   * rows requested under this alias, or predating `requested_model`, count.
   */
  it('reads what the alias meant from rows asked under it, never under a pin', async () => {
    const pinWs = await seedWorkspace(t.system);
    await t.db.tenant(pinWs, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      const [a, b] = [
        (await seedIdentity(tx, connection)).id,
        (await seedIdentity(tx, connection)).id,
      ].sort() as [string, string];
      const base = {
        aIdentityId: a,
        bIdentityId: b,
        provider: 'jev' as const,
        question: 'same_person',
        probability: 0.5,
        stateHash: 'h',
      };
      await tx.insert(schema.judgments).values([
        // Asked under the alias on the 1st: the alias meant 1.13.0.
        {
          ...base,
          model: 'jev-1.13.0',
          requestedModel: 'jev-latest',
          createdAt: new Date('2026-09-01T00:00:00.000Z'),
        },
        // Asked under a pin on the 3rd: the pin means 1.12.4, the alias nothing.
        {
          ...base,
          model: 'jev-1.12.4',
          requestedModel: 'jev-1.12',
          createdAt: new Date('2026-09-03T00:00:00.000Z'),
        },
      ]);
    });
    const now = new Date('2026-09-04T00:00:00.000Z');
    const current = await t.db.tenant(pinWs, (tx) =>
      currentJudgmentModel(tx, 'jev', 'jev-latest', now),
    );
    expect(current).toMatchObject({ model: 'jev-1.13.0', pinned: null });
    // Aged from the alias's own answer, not the pin's: three days is not a week.
    expect(current.probe).toBe(false);
    // A row from before the column existed still counts as the alias's.
    await t.db.tenant(pinWs, async (tx) => {
      const [row] = await tx.select().from(schema.judgments).limit(1);
      if (row === undefined) throw new Error('no judgment');
      await tx.insert(schema.judgments).values({
        aIdentityId: row.aIdentityId,
        bIdentityId: row.bIdentityId,
        provider: 'jev',
        model: 'jev-1.14.0',
        requestedModel: null,
        question: 'same_person',
        probability: 0.5,
        stateHash: 'h',
        createdAt: new Date('2026-09-02T00:00:00.000Z'),
      });
    });
    expect(
      await t.db.tenant(pinWs, (tx) => currentJudgmentModel(tx, 'jev', 'jev-latest', now)),
    ).toMatchObject({ model: 'jev-1.14.0' });
  });
});
