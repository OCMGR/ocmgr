import { randomUUID } from 'node:crypto';
import type { JobContext } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { liveInboundIds, sendInbound } from '../../jobs/src/inbound-singleton.js';
import { pendingInboundPage, recordInbound } from '../src/inbound.js';
import { inboundJobs } from '../src/inbound-jobs.js';

/**
 * Gate cell g2 (2026-12-11): a Slack-export import left 13,685 receipts queued
 * in one serial group. Every minute the sweep re-offered the oldest 1,000 of
 * them (all already queued, so every send was a no-op) and never reached 35
 * webhooks whose post-commit enqueue was lost in a web brownout.
 */
describe.skipIf(databaseUrl() === null)('inbound recovery behind a queued backlog', () => {
  let t: TestDatabase;
  let ws: string;
  let backlog: Set<string>;
  let lost: string;
  let connection: string;
  let boss: PgBoss;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    connection = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic'));
    // Older than the lost receipt, and more of them than one recovery page.
    const rows = await t.db.tenant(ws, (tx) =>
      tx.execute<{
        id: string;
      }>(sql`insert into inbound_events(connection_id,provider_event_id,verified,status,received_at)
        select ${connection}::uuid, 'backlog-' || n, true, 'received'::inbound_status,
               now() - interval '2 hours' + n * interval '1 millisecond'
        from generate_series(1, 2500) n returning id`),
    );
    backlog = new Set(rows.rows.map((row) => row.id));
    lost = (
      await t.db.tenant(ws, (tx) =>
        recordInbound(tx, {
          connectionId: connection,
          raw: Buffer.from('{"lost":true}'),
          verified: true,
        }),
      )
    ).inbound_event_id;
  });
  afterAll(async () => {
    await boss?.stop();
    await t?.close();
  });
  const sweepWith = async (queuedInbound?: JobContext['queuedInbound']) => {
    const sent: string[] = [];
    const ctx: JobContext = {
      db: t.db,
      jobId: randomUUID(),
      jobName: 'inbound.sweep',
      now: () => new Date(Date.now() + 1000),
      log: () => {},
      enqueue: async (_job, payload) => {
        sent.push((payload as { id: string }).id);
        return randomUUID();
      },
      ...(queuedInbound ? { queuedInbound } : {}),
    };
    await inboundJobs({ dispatch: async () => {} }).sweep.run({}, ctx);
    return sent;
  };

  it('pages past receipts that already have a queued job to reach one that lost its job', async () => {
    const probed: number[] = [];
    const sent = await sweepWith(async (ids) => {
      probed.push(ids.length);
      return new Set(ids.filter((id) => backlog.has(id)));
    });
    expect(sent).toEqual([lost]);
    // Three pages of 1,000: the third holds the last 500 queued and the lost one.
    expect(probed).toEqual([1000, 1000, 501]);
  });

  it('without a queue probe keeps the single oldest page, as before', async () => {
    const sent = await sweepWith();
    expect(sent).toHaveLength(1000);
    expect(sent).not.toContain(lost);
  });

  it('recovers missing and terminal-only jobs, including overdue retries, using native short admission', async () => {
    boss = new PgBoss({ connectionString: t.url, supervise: false, schedule: false });
    await boss.start();
    for (const name of ['ingest.inbound', 'piece.inbound'])
      await boss.createQueue(name, { policy: 'short' });
    await boss.insert(
      'ingest.inbound',
      [...backlog, lost].map((id) => ({ singletonKey: id, data: { workspaceId: ws, id } })),
    );
    const states = ['created', 'retry', 'active', 'completed', 'failed', 'cancelled', 'missing'];
    const ids = new Map<string, string>();
    for (const state of states) {
      const id = (
        await t.db.tenant(ws, (tx) =>
          recordInbound(tx, {
            connectionId: connection,
            providerEventId: `state-${state}`,
            raw: Buffer.from('{}'),
            verified: true,
          }),
        )
      ).inbound_event_id;
      ids.set(state, id);
      // The owner may rewrite received_at but still needs the tenant's RLS scope.
      // Restore the login role only for this transaction; no pool role can leak.
      const backdated = await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local role none`);
        return tx.execute<{ backdated: boolean; overdue: boolean | null; error: string | null }>(
          sql`update inbound_events set received_at = now() - interval '4 hours',
          next_attempt_at = case when ${state} = 'completed'
            then now() - interval '56 minutes' else null end,
          error = case when ${state} = 'completed' then 'database busy; attempt 1 of 6' else null end
          where id = ${id}::uuid
          returning received_at = now() - interval '4 hours' as backdated,
            next_attempt_at = now() - interval '56 minutes' as overdue, error`,
        );
      });
      expect(backdated.rows).toEqual([
        {
          backdated: true,
          overdue: state === 'completed' ? true : null,
          error: state === 'completed' ? 'database busy; attempt 1 of 6' : null,
        },
      ]);
      if (state === 'missing') continue;
      // Both queues must suppress recovery, including active jobs with no group.
      const name = state === 'active' || state === 'failed' ? 'piece.inbound' : 'ingest.inbound';
      const jobId = await boss.send(name, { workspaceId: ws, id }, { singletonKey: id });
      await t.pool.query('update pgboss.job set state = $1::pgboss.job_state where id = $2', [
        state,
        jobId,
      ]);
    }
    expect(await liveInboundIds(boss, 'pgboss', [...ids.values()])).toEqual(
      new Set(['created', 'retry', 'active'].map((state) => ids.get(state))),
    );
    const ctx: JobContext = {
      db: t.db,
      jobId: randomUUID(),
      jobName: 'inbound.sweep',
      // Avoid hourly retention in this recovery regression.
      now: () => {
        const now = new Date(Date.now() + 60_000);
        if (now.getUTCMinutes() === 0) now.setUTCMinutes(1);
        return now;
      },
      log: () => {},
      queuedInbound: (ids) => liveInboundIds(boss, 'pgboss', ids),
      enqueue: (job, payload, options) =>
        sendInbound(boss, 'pgboss', job.name, payload as object, {
          ...job.sendOptions?.(payload as never),
          ...options,
        }),
    };
    await inboundJobs({ dispatch: async () => {} }).sweep.run({}, ctx);
    for (const [state, id] of ids) {
      const rows = (
        await t.pool.query('select state from pgboss.job where singleton_key = $1 order by state', [
          id,
        ])
      ).rows.map((row) => row.state);
      expect(rows).toEqual(
        state === 'missing'
          ? ['created']
          : ['completed', 'failed', 'cancelled'].includes(state)
            ? ['created', state]
            : [state],
      );
    }
  });

  it('keeps microsecond keyset boundaries exact and excludes future attempts', async () => {
    const rows = await t.db.tenant(ws, (tx) =>
      tx.execute<{ id: string }>(sql`insert into inbound_events
        (connection_id, provider_event_id, verified, status, received_at, next_attempt_at)
        values
          (${connection}::uuid, 'precise-null', true, 'received', '2000-01-01 00:00:00.000001+00', null),
          (${connection}::uuid, 'precise-due', true, 'received', '2000-01-01 00:00:00+00', '2000-01-01 00:00:00.000002+00'),
          (${connection}::uuid, 'precise-future', true, 'received', '2000-01-01 00:00:00+00', '2001-01-01 00:00:00+00')
        returning id`),
    );
    const now = new Date('2000-01-02T00:00:00Z');
    const first = await t.db.sweeper((tx) => pendingInboundPage(tx, 1, now));
    expect(first.map((row) => row.id)).toEqual([rows.rows[0]?.id]);
    expect(first[0]?.eligibleAt).toContain('.000001');
    const next = await t.db.sweeper((tx) => pendingInboundPage(tx, 10, now, first[0]));
    expect(next.map((row) => row.id)).toEqual([rows.rows[1]?.id]);
    expect(next[0]?.eligibleAt).toContain('.000002');
  });
});
