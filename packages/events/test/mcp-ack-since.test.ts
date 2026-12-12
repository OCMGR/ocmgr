/**
 * `mcpAcknowledgementSince` reads only what lies after the cursor.
 *
 * It is the oldest creation time of any event after a position, and it runs
 * once per principal on every MCP subscription reconcile. It used to be one
 * row comparison over `(coalesce(c.seq, 0), occurred_at, id)` on a join of the
 * whole event log, which no index can bound. It is now split the way
 * `listEvents` pages (the rest of the position's commit, later commits by
 * seq, and pre-0161 history only from a seq-0 position). This checks the
 * split against the single comparison for positions in every tier, with
 * other workspaces' rows present and creation times out of commit order.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { listEvents } from '../src/index.js';
import { decodePosition, InvalidEventCursorError } from '../src/log.js';
import { mcpAcknowledgementSince } from '../src/mcp-replay.js';
import { seedDeliveryWorkspace } from './workspace.js';

const COMMITS = 200;
const PER_COMMIT = 4;
const HISTORY = 300;

describe.skipIf(databaseUrl() === null)('MCP acknowledgement lower bound', () => {
  let t: TestDatabase;
  let ws: string;
  const now = new Date();
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedDeliveryWorkspace(t);
    const other = await seedDeliveryWorkspace(t);
    const payload = `'{"member_id":"018f0000-0000-7000-8000-000000000010","merged_member_ids":[],"method":"review"}'::jsonb`;
    const s = t.superuser;
    // Keep publication initialization enabled; only commit assignment/order must
    // be bypassed to seed explicit commits and pre-0161 history.
    await s.query('alter table outbound_events disable trigger outbound_events_commit_token');
    await s.query('alter table outbound_events disable trigger outbound_events_commit_order');
    try {
      for (const w of [ws, other]) {
        await s.query(
          `insert into event_commits (id, workspace_id)
           select gen_random_uuid(), $1::uuid from generate_series(1, ${COMMITS})`,
          [w],
        );
        // Creation times within the last ten days, unrelated to commit order:
        // a late-committing transaction holds older rows than the cursor.
        await s.query(
          `insert into outbound_events (workspace_id, topic, payload, occurred_at, created_at, commit_id)
           select c.workspace_id, 'member.merged', ${payload},
                  now() - make_interval(secs => (random() * 1e6)::int),
                  now() - make_interval(secs => (random() * 864000)::int), c.id
           from event_commits c, generate_series(1, ${PER_COMMIT})
           where c.workspace_id = $1::uuid`,
          [w],
        );
        await s.query(
          `insert into outbound_events (workspace_id, topic, payload, occurred_at, created_at)
           select $1::uuid, 'member.merged', ${payload},
                  timestamptz '2025-01-01' + make_interval(secs => n),
                  now() - make_interval(secs => (random() * 864000)::int)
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
  });
  afterAll(async () => {
    await t?.close();
  });

  const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);

  /** The previous single comparison, kept here as the reference. */
  async function reference(cursor: string, runner = run) {
    const p = decodePosition(cursor);
    const result = await runner((tx) =>
      tx.execute<{ since: string | null }>(sql`
        select min(e.created_at)::text as since from outbound_events e
        left join event_commits c on c.workspace_id = e.workspace_id and c.id = e.commit_id
        where (coalesce(c.seq, 0), e.occurred_at, e.id) >
          (${p.seq}::bigint, ${p.at}::timestamptz, ${p.id}::uuid)`),
    );
    const oldest = result.rows[0]?.since;
    return new Date(
      Math.max(now.getTime() - 30 * 86400_000, oldest ? new Date(oldest).getTime() : now.getTime()),
    );
  }

  it.each(['history', 'commit'] as const)(
    'uses strict timestamp/UUID boundaries in the %s tier',
    async (tier) => {
      const workspace = await seedDeliveryWorkspace(t);
      const runner: typeof run = (fn) => t.db.tenant(workspace, fn);
      const daysAgo = (days: number) => new Date(now.getTime() - days * 86400_000);
      const id = (n: number) =>
        `${tier === 'history' ? '018f' : '028f'}0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
      const at = '2025-01-01T00:00:00.000001Z';
      const nextAt = '2025-01-01T00:00:00.000002Z';
      const s = t.superuser;
      const commits = await s.query<{ id: string; seq: string }>(
        `insert into event_commits (id, workspace_id)
         select gen_random_uuid(), $1::uuid from generate_series(1, 2)
         returning id, seq::text`,
        [workspace],
      );
      const [first, later] = commits.rows.sort((a, b) => Number(a.seq) - Number(b.seq));
      if (!first || !later) throw new Error('Missing fixture commits');
      const seq = tier === 'history' ? '0' : first.seq;
      const cursor = (timestamp: string, n: number, sequence = seq) =>
        Buffer.from(`p|${sequence}|${timestamp}|${id(n)}`).toString('base64url');
      await s.query('alter table outbound_events disable trigger outbound_events_commit_token');
      await s.query('alter table outbound_events disable trigger outbound_events_commit_order');
      try {
        // Before/equal rows are older than the eligible rows, so including
        // either one changes the answer. A later timestamp has a smaller UUID.
        for (const [n, timestamp, age, commit] of [
          [10, at, 40, tier === 'history' ? null : first.id],
          [20, at, 19, tier === 'history' ? null : first.id],
          [30, at, 10, tier === 'history' ? null : first.id],
          [5, nextAt, 5, tier === 'history' ? null : first.id],
          // Later commits qualify even when their occurrence time is earlier.
          [40, '2024-01-01T00:00:00Z', 2, later.id],
        ] as const) {
          await s.query(
            `insert into outbound_events
               (id, workspace_id, topic, payload, occurred_at, created_at, commit_id)
             values ($1, $2, 'member.merged', '{}'::jsonb, $3, $4, $5)`,
            [id(n), workspace, timestamp, daysAgo(age), commit],
          );
        }
      } finally {
        await s.query('alter table outbound_events enable trigger outbound_events_commit_token');
        await s.query('alter table outbound_events enable trigger outbound_events_commit_order');
      }
      // Acknowledgement reads the body ledger directly; also prove that these
      // same rows are visible through the publication-backed replay log, with
      // their microsecond/UUID order and explicit commit positions intact.
      const page = await runner((tx) => listEvents(tx, { after: '0', limit: 10 }));
      expect(page.events.map((event) => event.position)).toEqual([
        cursor(at, 10),
        cursor(at, 20),
        cursor(at, 30),
        cursor(nextAt, 5),
        cursor('2024-01-01T00:00:00.000000Z', 40, later.seq),
      ]);
      for (const [position, expected] of [
        ['0', daysAgo(30)], // The 40-day-old row is clamped to 30 days.
        [cursor(at, 10), daysAgo(19)],
        [cursor(at, 20), daysAgo(10)],
        [cursor(at, 30), daysAgo(5)],
        [cursor(nextAt, 5), daysAgo(2)],
        [cursor('2024-01-01T00:00:00Z', 40, later.seq), now],
      ] as const) {
        expect(await mcpAcknowledgementSince(runner, [position], now)).toEqual(expected);
        expect(await reference(position, runner)).toEqual(expected);
      }
      expect(await mcpAcknowledgementSince(runner, [], now)).toEqual(daysAgo(30));
      expect(await mcpAcknowledgementSince(runner, [cursor(at, 30), cursor(at, 20)], now)).toEqual(
        daysAgo(10),
      );
    },
  );

  it('rejects malformed cursors, including when mixed with the start cursor', async () => {
    for (const cursors of [['malformed'], ['0', 'malformed'], ['malformed', '0']]) {
      await expect(mcpAcknowledgementSince(run, cursors, now)).rejects.toBeInstanceOf(
        InvalidEventCursorError,
      );
    }
  });

  it('matches the single comparison from every tier of the log', async () => {
    // Every position, oldest first: history (seq 0), then each commit.
    const positions: string[] = [];
    let after = '0';
    for (;;) {
      const page = await run((tx) => listEvents(tx, { limit: 200, after }));
      positions.push(...page.events.map((e) => e.position));
      if (page.nextCursor === undefined) break;
      after = page.nextCursor;
    }
    expect(positions).toHaveLength(COMMITS * PER_COMMIT + HISTORY);
    const sample = [
      '0',
      ...positions.filter((_, i) => i % 37 === 0),
      ...positions.slice(HISTORY - 2, HISTORY + 2),
      ...positions.slice(-3),
    ];
    for (const cursor of sample) {
      expect(await mcpAcknowledgementSince(run, [cursor], now), cursor).toEqual(
        await reference(cursor),
      );
    }
    // Several cursors: the earliest one decides.
    const mixed = [
      positions.at(-1) ?? '0',
      positions[HISTORY + 5] ?? '0',
      positions.at(-50) ?? '0',
    ];
    expect(await mcpAcknowledgementSince(run, mixed, now)).toEqual(
      await reference(positions[HISTORY + 5] ?? '0'),
    );
  });
});
