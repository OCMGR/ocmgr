/**
 * The event log's page reads use their indexes.
 *
 * A position is a row comparison `(seq, occurred_at, id) > (…)`, which the
 * planner cannot turn into a bound on `event_commits_workspace_seq_key`: every
 * read after a position could scan every workspace's `outbound_events` or
 * walk every commit up to the position. History pages must also avoid sorting
 * every historical row. These run EXPLAIN on what `listEvents` runs, as the
 * app role under row security, over a seeded log with fresh statistics.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { eventPageTiers, listEvents } from '../src/index.js';
import {
  claimPublishBatch,
  countPendingEvents,
  decodePosition,
  newestEventPosition,
  pendingEventIds,
  pendingReplayQuery,
  releaseUnattemptedDrain,
} from '../src/log.js';
import { seedDeliveryWorkspace } from './workspace.js';

const COMMITS = 4000;
const PER_COMMIT = 5;
const HISTORY = 20000;

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
};

function nodes(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

describe.skipIf(databaseUrl() === null)('event log page plans', () => {
  let t: TestDatabase;
  let ws: string;
  let middle: string;
  let historyMiddle: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedDeliveryWorkspace(t);
    // Several workspaces, so a plan that reads every tenant's rows is a slow one.
    const others = [await seedDeliveryWorkspace(t), await seedDeliveryWorkspace(t)];
    const payload = `'{"member_id":"018f0000-0000-7000-8000-000000000010","merged_member_ids":[],"method":"review"}'::jsonb`;
    const s = t.superuser;
    // Bulk, as the owner, with the commit triggers off: thousands of commits
    // without thousands of transactions. Rows with no commit are history.
    await s.query('alter table outbound_events disable trigger outbound_events_commit_token');
    await s.query('alter table outbound_events disable trigger outbound_events_commit_order');
    try {
      for (const w of [ws, ...others]) {
        await s.query(
          `insert into event_commits (id, workspace_id)
           select gen_random_uuid(), $1::uuid from generate_series(1, ${COMMITS})`,
          [w],
        );
        await s.query(
          `insert into outbound_events (workspace_id, topic, payload, occurred_at, commit_id)
           select c.workspace_id, 'member.merged', ${payload},
                  now() - make_interval(secs => (random() * 1e6)::int), c.id
           from event_commits c, generate_series(1, ${PER_COMMIT})
           where c.workspace_id = $1::uuid`,
          [w],
        );
        await s.query(
          `insert into outbound_events (workspace_id, topic, payload, occurred_at)
           select $1::uuid, 'member.merged', ${payload},
                  timestamptz '2025-01-01' + make_interval(secs => n)
           from generate_series(1, ${HISTORY}) n`,
          [w],
        );
      }
    } finally {
      await s.query('alter table outbound_events enable trigger outbound_events_commit_token');
      await s.query('alter table outbound_events enable trigger outbound_events_commit_order');
    }
    await s.query('analyze event_commits');
    await s.query('analyze outbound_events');
    await s.query('analyze outbound_publications');
    const half = (rows: { position: string }[]) => rows.at(-1)?.position ?? '';
    middle = half((await t.db.tenant(ws, (tx) => listEvents(tx, { limit: 500 }))).events);
    // A position inside the history tier: the first page from the start.
    historyMiddle = half((await t.db.tenant(ws, (tx) => listEvents(tx, { after: '0' }))).events);
  });
  afterAll(async () => {
    await t?.close();
  });

  it.skipIf(
    process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1' ||
      process.env.OCMGR_DB_PREPARED_STATEMENTS === 'off',
  )('reuses claim and release plans for small and full publish batches', async () => {
    const owner = randomUUID();
    // Prepared plans belong to the session. Warm the real UPDATEs and read
    // their counters on the same connection, under the tenant's RLS policy.
    await t.db.tenant(ws, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(
        sql`select id from outbound_events limit 25`,
      );
      const genericExecutions = async () => {
        const result = await tx.execute<{ n: number }>(sql`
            select coalesce(sum(generic_plans), 0)::int as n from pg_prepared_statements
            where starts_with(statement, 'update "outbound_publications" set "publish_job_id"')`);
        return result.rows[0]?.n ?? 0;
      };
      for (const size of [1, 2, 4, 16, 25]) {
        const ids = rows.slice(0, size).map((row) => row.id);
        const publish = async () => {
          await claimPublishBatch(tx, ids, owner);
          await releaseUnattemptedDrain(tx, ids, owner);
        };
        // First name the texts, then let Postgres compare custom and generic plans.
        for (let warm = 0; warm < 15; warm++) await publish();
        const before = await genericExecutions();
        await publish();
        expect(await genericExecutions(), `batch of ${size}`).toBe(before + 2);
      }
    });
  });

  it('treats historical events as one commit at zero', async () => {
    await t.db.tenant(ws, async (tx) => {
      const since = '2000-01-01T00:00:00Z';
      expect(decodePosition(historyMiddle).seq).toBe('0');
      expect(await countPendingEvents(tx, since, '0')).toBe(HISTORY);
      expect(await pendingEventIds(tx, 5, since, { throughSeq: '0' })).toHaveLength(5);
    });
  });

  async function plan(options: Parameters<typeof eventPageTiers>[0], tier = 0) {
    const query = eventPageTiers(options)[tier];
    if (query === undefined) throw new Error('no such tier');
    const rows = await t.db.tenant(ws, (tx) =>
      tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(sql`explain (format json) ${query(51)}`),
    );
    const root = rows.rows[0]?.['QUERY PLAN'][0]?.Plan;
    if (root === undefined) throw new Error('no plan');
    return nodes(root);
  }

  const noFullScan = (all: PlanNode[]) =>
    expect(all.filter((n) => n['Node Type'] === 'Seq Scan').map((n) => n['Relation Name'])).toEqual(
      [],
    );
  const seqBound = (all: PlanNode[]) =>
    expect(
      all.some(
        (n) =>
          n['Index Name'] === 'event_commits_workspace_seq_key' &&
          /seq (=|[<>]=?) /.test(n['Index Cond'] ?? ''),
      ),
    ).toBe(true);

  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1').each(['member.', 'segment.'])(
    'bounds prefix %s pages under RLS in both directions',
    async (topic_prefix) => {
      for (const options of [
        { topic_prefix },
        { topic_prefix, after: '0' },
        { topic_prefix, cursor: middle },
        { topic_prefix, after: middle },
        { topic_prefix, cursor: historyMiddle },
        { topic_prefix, after: historyMiddle },
      ]) {
        for (const tier of eventPageTiers(options)) {
          const result = await t.db.tenant(ws, (tx) =>
            tx.execute<{
              'QUERY PLAN': {
                Plan: PlanNode & { 'Shared Hit Blocks': number; 'Shared Read Blocks': number };
              }[];
            }>(sql`explain (analyze, buffers, format json) ${tier(6)}`),
          );
          const root = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
          if (!root) throw new Error('no plan');
          noFullScan(nodes(root));
          // A common prefix should stop after a page; an absent one should use
          // topic index probes, not walk every workspace event or commit.
          expect(
            root['Shared Hit Blocks'] + root['Shared Read Blocks'],
            JSON.stringify(options),
          ).toBeLessThan(250);
        }
      }
    },
  );

  it('reads oldest first after a position through the seq index', async () => {
    const all = await plan({ after: middle });
    seqBound(all);
    noFullScan(all);
  });

  it('reads newest first before a position through the seq index', async () => {
    const all = await plan({ cursor: middle });
    seqBound(all);
    noFullScan(all);
  });

  it('reads the pre-0161 history in order from its own index, without a sort', async () => {
    const all = await plan({ after: historyMiddle }, 0);
    noFullScan(all);
    expect(all.some((n) => n['Node Type'] === 'Sort')).toBe(false);
    expect(all.some((n) => n['Index Name'] === 'outbound_events_history_idx')).toBe(true);
    const newest = await plan({}, 1);
    noFullScan(newest);
    expect(newest.some((n) => n['Node Type'] === 'Sort')).toBe(false);
  });
});

/*
 * A position inside one large commit. The seq bound finds the commit by index,
 * but filtering the row comparison would scan the commit up to the position
 * on every read. The page reads the rest of the position's own commit as an
 * index range of its own.
 */
describe.skipIf(databaseUrl() === null)('event log page plans inside one large commit', () => {
  let t: TestDatabase;
  let ws: string;
  const BIG = 30000;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedDeliveryWorkspace(t);
    const s = t.superuser;
    await s.query('alter table outbound_events disable trigger outbound_events_commit_token');
    await s.query('alter table outbound_events disable trigger outbound_events_commit_order');
    try {
      await s.query(
        `insert into event_commits (id, workspace_id)
         select gen_random_uuid(), $1::uuid from generate_series(1, 200)`,
        [ws],
      );
      // One import-sized commit, last in the log.
      await s.query(
        `with big as (insert into event_commits (id, workspace_id)
           values (gen_random_uuid(), $1::uuid) returning id)
         insert into outbound_events (workspace_id, topic, payload, occurred_at, commit_id)
         select $1::uuid, 'member.merged', '{}'::jsonb,
                timestamptz '2026-01-01' + make_interval(secs => n), big.id
         from big, generate_series(1, ${BIG}) n`,
        [ws],
      );
      await s.query(
        `insert into outbound_events (workspace_id, topic, payload, occurred_at, commit_id)
         select c.workspace_id, 'member.merged', '{}'::jsonb, now(), c.id
         from event_commits c
         where c.workspace_id = $1::uuid
           and not exists (select 1 from outbound_events e where e.commit_id = c.id)`,
        [ws],
      );
    } finally {
      await s.query('alter table outbound_events enable trigger outbound_events_commit_token');
      await s.query('alter table outbound_events enable trigger outbound_events_commit_order');
    }
    await s.query('analyze event_commits');
    await s.query('analyze outbound_events');
    await s.query('analyze outbound_publications');
  });
  afterAll(async () => {
    await t?.close();
  });

  type Analyzed = PlanNode & {
    'Actual Rows'?: number;
    'Actual Loops'?: number;
    'Rows Removed by Filter'?: number;
  };
  /** Rows the page read from `outbound_events`, by EXPLAIN ANALYZE. */
  async function read(options: Parameters<typeof eventPageTiers>[0]) {
    const query = eventPageTiers(options)[0];
    if (query === undefined) throw new Error('no tier');
    const rows = await t.db.tenant(ws, (tx) =>
      tx.execute<{ 'QUERY PLAN': { Plan: Analyzed }[] }>(
        sql`explain (analyze, format json) ${query(51)}`,
      ),
    );
    const root = rows.rows[0]?.['QUERY PLAN'][0]?.Plan;
    if (root === undefined) throw new Error('no plan');
    return (nodes(root) as Analyzed[])
      .filter((n) => n['Relation Name'] === 'outbound_events')
      .reduce(
        (sum, n) =>
          sum +
          ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0)) * (n['Actual Loops'] ?? 1),
        0,
      );
  }

  it('reads only a page of the commit a position sits in, in both directions', async () => {
    const newest = await t.db.tenant(ws, (tx) => listEvents(tx, { limit: 500 }));
    const all = newest.events;
    // The big commit is the newest; its last event is where a tail poller rests.
    const tail = all[0]?.position ?? '';
    const middle = (
      await t.db.tenant(ws, (tx) =>
        listEvents(tx, { limit: 1, cursor: all.at(-1)?.position ?? '' }),
      )
    ).events[0]?.position;
    if (!middle) throw new Error('no middle');
    for (const [label, options] of [
      ['tail', { after: tail }],
      ['after', { after: middle }],
      ['cursor', { cursor: middle }],
    ] as const)
      expect(await read(options), label).toBeLessThanOrEqual(104);
  });
});

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'bounded replay under RLS',
  () => {
    let t: TestDatabase;
    beforeEach(async () => {
      t = await freshDatabase();
    });
    afterEach(async () => {
      await t?.close();
    });
    it.each([
      { delivered: 0, waiting: 5, newer: 100_000 },
      { delivered: 300_000, waiting: 200, newer: 1 },
    ])(
      'bounds replay pages and counts with $delivered delivered, $waiting waiting and $newer newer events',
      async ({ delivered, waiting, newer }) => {
        const tenant = await seedDeliveryWorkspace(t);
        const insert = (n: number) =>
          t.superuser.query(
            `
        insert into outbound_events (workspace_id,topic,payload,occurred_at)
        select $1::uuid, 'member.created', '{}'::jsonb, now() - make_interval(secs=>i)
        from generate_series(1, ${n}) i`,
            [tenant],
          );
        if (delivered) {
          // Separate transactions give the history many commits, like a busy ledger.
          for (let i = 0; i < delivered; i += 1000) await insert(1000);
          await t.superuser.query(
            'update outbound_publications set published_at = now() where workspace_id = $1',
            [tenant],
          );
        }
        await insert(waiting);
        const position = await t.db.tenant(tenant, newestEventPosition);
        if (!position) throw new Error('missing position');
        const { seq } = position;
        await insert(newer);
        for (const table of ['event_commits', 'outbound_events', 'outbound_publications'])
          await t.superuser.query(`vacuum analyze ${table}`);
        await t.db.tenant(tenant, async (tx) => {
          type Analyzed = PlanNode & {
            'Actual Rows': number;
            'Actual Loops': number;
            'Rows Removed by Filter'?: number;
            'Shared Hit Blocks': number;
            'Shared Read Blocks': number;
          };
          for (const since of [undefined, '2000-01-01T00:00:00Z']) {
            expect(await countPendingEvents(tx, since, seq)).toBe(waiting);
            expect(
              await pendingEventIds(tx, 100, since, { throughSeq: seq, erasuresFirst: true }),
            ).toHaveLength(Math.min(100, waiting));
            for (const limit of [undefined, 100]) {
              const query = pendingReplayQuery(tx, since, seq, limit);
              const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Analyzed }[] }>(
                sql`explain (analyze,buffers,format json) ${query}`,
              );
              const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
              if (!root) throw new Error('no plan');
              const scans = (nodes(root) as Analyzed[]).filter((n) => n['Actual Loops'] > 0);
              // Count visits, including rejected rows and repeated index probes.
              // An anti-join may read all waiting rows plus the newer commits.
              const tail = waiting + newer;
              for (const scan of scans.filter((n) => n['Relation Name']?.startsWith('outbound_')))
                expect(
                  (scan['Actual Rows'] + (scan['Rows Removed by Filter'] ?? 0)) *
                    scan['Actual Loops'],
                ).toBeLessThan(2 * tail + 100);
              expect(root['Shared Hit Blocks'] + root['Shared Read Blocks']).toBeLessThan(
                10 * tail + 1000,
              );
            }
          }
        });
      },
      120_000,
    );
  },
);
