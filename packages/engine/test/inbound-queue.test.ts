/**
 * One created job per stored delivery; retries require real pg-boss failures.
 * The minute recovery sweep must reuse created jobs, or a worker falling
 * behind would drain duplicate copies before reaching new deliveries.
 */
import { MembersBusyError } from '@ocmgr/db';
import { createWorker, type JobContext, type JobDefinition, type Worker } from '@ocmgr/jobs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { inboundJobGroups, recordInbound } from '../src/inbound.js';
import { identityJobGroup, memberJobGroup } from '../src/inbound-job-group.js';
import { inboundJobs, MEMBER_BUSY_EXCLUSIVE } from '../src/inbound-jobs.js';

describe.skipIf(databaseUrl() === null)('the inbound queue', () => {
  let t: TestDatabase;
  let worker: Worker;
  const jobs = inboundJobs({ dispatch: async () => {} });
  beforeAll(async () => {
    t = await freshDatabase();
    worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [jobs.process, jobs.sweep] as unknown as JobDefinition<never>[],
      work: false,
    });
    await worker.start();
  }, 180_000);
  afterAll(async () => {
    await worker?.stop();
    await t?.close();
  });

  async function receipt() {
    const workspaceId = await seedWorkspace(t.system);
    const id = await t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      return (await recordInbound(tx, { connectionId, raw: Buffer.from('{}'), verified: true }))
        .inbound_event_id;
    });
    return { workspaceId, id };
  }

  function context(): JobContext {
    return {
      db: t.db,
      jobId: 'test',
      jobName: jobs.process.name,
      // Make a newly recorded receipt eligible without sleeping.
      now: () => new Date(Date.now() + 60_000),
      log: () => {},
      enqueue: worker.enqueue,
      ...(worker.enqueueBatch ? { enqueueBatch: worker.enqueueBatch } : {}),
    };
  }

  async function queued(id: string) {
    return (
      await t.superuser.query(
        `select id, state, data, group_id, start_after from pgboss.job
         where name = $1 and data->>'id' = $2 and state in ('created', 'retry')`,
        [jobs.process.name, id],
      )
    ).rows;
  }

  it('coalesces the receipt and every sweep into one queued job per delivery, leaving subjectless deliveries ungrouped', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const ids = await t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const out: string[] = [];
      for (const n of [1, 2, 3]) {
        const receipt = await recordInbound(tx, {
          connectionId,
          providerEventId: `delivery-${n}`,
          raw: Buffer.from(JSON.stringify({ n })),
          verified: true,
        });
        out.push(receipt.inbound_event_id);
      }
      return out;
    });
    // The receipt path's own send, as `serve` makes it.
    for (const id of ids) await worker.enqueue(jobs.process, { workspaceId, id });
    const ctx = {
      db: t.db,
      jobId: 'sweep',
      jobName: jobs.sweep.name,
      now: () => new Date(Date.now() + 1000),
      log: () => {},
      enqueue: worker.enqueue,
      enqueueBatch: worker.enqueueBatch,
    } as unknown as JobContext;
    // Five minutes of sweeps with no worker draining the queue.
    for (let minute = 0; minute < 5; minute++) await jobs.sweep.run({}, ctx);
    const queued = await t.superuser.query<{ id: string; group_id: string | null; n: number }>(
      `select data->>'id' as id, group_id, count(*)::int as n from pgboss.job
        where name = $1 group by 1, 2 order by 1`,
      [jobs.process.name],
    );
    expect(queued.rows).toEqual([...ids].sort().map((id) => ({ id, group_id: null, n: 1 })));
    expect(jobs.process.name).toBe('ingest.inbound');
    expect(jobs.process.work?.groupConcurrency).toBe(1);
    expect(jobs.process.work?.localConcurrency).toBe(8);
  });

  it('holds a hot identity before processing while a different identity runs, including batch fetches', async () => {
    const workspaceId = await seedWorkspace(t.system);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const running = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let dispatched = 0;
    const grouped = inboundJobs({
      name: 'ingest.inbound.groups',
      dispatch: async () => {
        if (++dispatched === 1) {
          entered();
          await gate;
        }
      },
    });
    await worker.boss.createQueue(grouped.process.name, grouped.process.queue);
    const payloads = await t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const ids: string[] = [];
      for (const [n, subject] of ['hot', 'hot', 'other', 'hot'].entries()) {
        const receipt = await recordInbound(tx, {
          connectionId,
          providerEventId: `group-${n}`,
          verified: true,
          raw: Buffer.from(JSON.stringify({ users: [{ id: subject, name: `Name ${n}` }] })),
        });
        ids.push(receipt.inbound_event_id);
      }
      return inboundJobGroups(tx, ids);
    });
    const first = payloads[0];
    if (!first) throw new Error('Missing first delivery');
    expect(first.groupId).toBeTruthy();
    expect(payloads[1]?.groupId).toBe(first.groupId);
    expect(payloads[2]?.groupId).not.toBe(first.groupId);
    // Exercise native send as well as the sweep's insert path.
    const groups = new Map(payloads.map((p) => [p.id, p.groupId]));
    const optionsFor = ({ id }: { id: string }) => {
      const groupId = groups.get(id);
      return groupId ? { group: { id: groupId } } : {};
    };
    await worker.enqueue(grouped.process, { workspaceId, id: first.id }, optionsFor(first));
    if (!worker.enqueueBatch) throw new Error('Missing batch enqueuer');
    await worker.enqueueBatch(
      grouped.process,
      payloads.slice(1).map(({ id }) => ({ workspaceId, id })),
      undefined,
      optionsFor,
    );
    const groupConcurrency = grouped.process.work?.groupConcurrency;
    if (groupConcurrency !== 1) throw new Error('Missing group cap');
    const fetch = () =>
      worker.boss.fetch<{ id: string; workspaceId: string }>(grouped.process.name, {
        batchSize: 10,
        groupConcurrency,
      });
    const batch = await fetch();
    expect(batch).toHaveLength(2);
    for (const row of batch) expect(row.data).toEqual({ workspaceId, id: row.data.id });
    expect(new Set(batch.map((row) => row.groupId)).size).toBe(2);
    const hot = batch.find((row) => row.groupId === first.groupId);
    const other = batch.find((row) => row.groupId !== first.groupId);
    if (!hot || !other) throw new Error('Missing independent groups');
    // Group admission does not promise which eligible receipt in the group wins.
    const hotIds = payloads.filter((payload) => payload.groupId === first.groupId).map((p) => p.id);
    expect(hotIds).toContain(hot.data.id);
    expect(other.data.id).toBe(payloads[2]?.id);
    const ctx = (jobId: string) =>
      ({
        db: t.db,
        jobId,
        jobName: grouped.process.name,
        now: () => new Date(),
        log: () => {},
        enqueue: worker.enqueue,
        enqueueBatch: worker.enqueueBatch,
      }) as JobContext;
    const hotRun = grouped.process.run(hot.data, ctx(hot.id));
    try {
      await Promise.race([
        running,
        hotRun.then(() => {
          throw new Error('Hot delivery returned before the dispatch gate');
        }),
      ]);
      // One handler is held open. Its siblings must not enter processing,
      // even through a second fetch, while another identity can finish.
      expect(await fetch()).toEqual([]);
      await grouped.process.run(other.data, ctx(other.id));
      await worker.boss.complete(grouped.process.name, other.id);
      expect(dispatched).toBe(2);
      expect(await fetch()).toEqual([]);
    } finally {
      release();
      await hotRun;
      await worker.boss.complete(grouped.process.name, hot.id);
    }
    const next = await fetch();
    expect(next).toHaveLength(1); // two ready siblings, one group in this batch
    expect(next[0]?.groupId).toBe(first.groupId);
    for (const row of next) await worker.boss.complete(grouped.process.name, row.id);
    const last = await fetch();
    expect(last).toHaveLength(1);
    expect(last[0]?.groupId).toBe(first.groupId);
    expect([hot, ...next, ...last].map((row) => row.data.id).sort()).toEqual(hotIds.sort());
    for (const row of last) await worker.boss.complete(grouped.process.name, row.id);
    expect(await fetch()).toEqual([]);
  });

  it('passes the stored group to a running inbound worker with a legacy-shaped body', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const receipt = await t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      return recordInbound(tx, {
        connectionId,
        verified: true,
        raw: Buffer.from(JSON.stringify({ users: [{ id: 'actor', name: 'Actor' }] })),
      });
    });
    const dispatch = vi.fn(async (_ctx: JobContext) => {});
    const job = inboundJobs({ name: 'ingest.inbound.metadata', dispatch }).process;
    const consumer = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as JobDefinition<never>[],
    });
    try {
      await consumer.start();
      const payload = { workspaceId, id: receipt.inbound_event_id };
      await consumer.enqueue(job, payload, { group: { id: 'stored-group' } });
      await vi.waitFor(() => expect(dispatch.mock.calls[0]?.[0].groupId).toBe('stored-group'), {
        timeout: 10000,
      });
    } finally {
      await consumer.stop();
    }
  });

  it('recovers receipts even when a workspace group lookup fails', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const id = await t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const row = await recordInbound(tx, {
        connectionId,
        verified: true,
        raw: Buffer.from(JSON.stringify({ users: [{ id: 'hot' }] })),
      });
      return row.inbound_event_id;
    });
    const db: typeof t.db = {
      ...t.db,
      tenant: (ws, run) => {
        if (ws === workspaceId) throw new Error('Group lookup unavailable');
        return t.db.tenant(ws, run);
      },
    };
    await jobs.sweep.run(
      {},
      {
        db,
        now: () => new Date('2099-01-01T00:01:00Z'),
        log: () => {},
        jobName: jobs.sweep.name,
        jobId: 'test',
        enqueue: worker.enqueue,
      },
    );
    const rows = await t.superuser.query(
      'select group_id, data from pgboss.job where name = $1 and singleton_key = $2',
      [jobs.process.name, id],
    );
    expect(rows.rows).toEqual([{ group_id: null, data: { workspaceId, id } }]);
  });

  it('groups deliveries for one known member across sources, and new accounts by account', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const { payloads, member, forum } = await t.db.tenant(workspaceId, async (tx) => {
      const forum = await seedConnection(tx, 'generic');
      const chat = await seedConnection(tx, 'generic');
      // The standard generic mapping stores a pushed user's id as `id:<id>`.
      const a = await seedIdentity(tx, forum, { externalId: 'id:ada-forum' });
      const b = await seedIdentity(tx, chat, { externalId: 'id:ada-chat' });
      await linkPair(tx, a.id, b.id);
      const member = await memberOf(tx, a.id);
      expect(await memberOf(tx, b.id)).toBe(member);
      const ids: string[] = [];
      const sends: [string, string][] = [
        [forum, 'ada-forum'],
        [chat, 'ada-chat'],
        [forum, 'newcomer'],
      ];
      for (const [n, [connectionId, subject]] of sends.entries()) {
        const receipt = await recordInbound(tx, {
          connectionId,
          providerEventId: `member-${n}`,
          verified: true,
          raw: Buffer.from(JSON.stringify({ users: [{ id: subject, name: `Name ${n}` }] })),
        });
        ids.push(receipt.inbound_event_id);
      }
      return { payloads: await inboundJobGroups(tx, ids), member, forum };
    });
    expect(payloads.map((p) => p.groupId)).toEqual([
      memberJobGroup(member),
      memberJobGroup(member),
      identityJobGroup(forum, 'id:newcomer'),
    ]);
    // Queue metadata names neither the member nor the account.
    for (const { groupId } of payloads) {
      expect(groupId).not.toContain(member);
      expect(groupId).not.toContain('newcomer');
    }
  });

  it('recomputes the same groups for recovery batches and keeps receipt coalescing', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const payloads = await t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const ids: string[] = [];
      for (const n of [1, 2]) {
        const receipt = await recordInbound(tx, {
          connectionId,
          providerEventId: `recovery-${n}`,
          verified: true,
          raw: Buffer.from(JSON.stringify({ users: [{ id: 'hot', name: `Name ${n}` }] })),
        });
        ids.push(receipt.inbound_event_id);
      }
      return inboundJobGroups(tx, ids);
    });
    await jobs.sweep.run({}, {
      db: t.db,
      now: () => new Date('2099-01-01T00:01:00Z'),
      log: () => {},
      enqueue: worker.enqueue,
      enqueueBatch: worker.enqueueBatch,
    } as unknown as JobContext);
    // A second intake send with the legacy payload coalesces with the grouped job.
    for (const { id } of payloads) await worker.enqueue(jobs.process, { workspaceId, id });
    const rows = await t.superuser.query<{ id: string; group_id: string; n: number }>(
      `select data->>'id' id, group_id, count(*)::int n from pgboss.job
        where name = $1 and data->>'workspaceId' = $2 and not (data ? 'groupId') group by 1, 2 order by 1`,
      [jobs.process.name, workspaceId],
    );
    expect(rows.rows).toEqual(
      payloads
        .map((p) => ({ id: p.id, group_id: p.groupId, n: 1 }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
  });

  it('coalesces concurrent busy/cap deferrals and a sweep without losing their counters or delay', async () => {
    const p = await receipt();
    // Exercise the sweep's native batch insert even when this test runs alone.
    await receipt();
    const ctx = context();
    let entered!: () => void;
    const preparing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const busyJobs = inboundJobs({
      prepare: async () => {
        if (++calls === 2) entered();
        await gate;
        throw new MembersBusyError();
      },
      dispatch: async () => {},
    });
    // Both attempts have read an eligible receipt before either defers it.
    const running = Promise.all([
      busyJobs.process.run({ ...p, busyDeferrals: 7 }, ctx),
      busyJobs.process.run({ ...p, busyDeferrals: 15 }, ctx),
    ]);
    await preparing;
    try {
      // The sweep wins the slot while both handlers are still preparing.
      await jobs.sweep.run({}, ctx);
    } finally {
      release();
      await running;
    }
    // startAfter is relative to the database clock; allow for skew against this process.
    const capDeadline = Date.now() + 59_000;
    await Promise.all([
      worker.enqueue(jobs.process, { ...p, capDeferrals: 3 }, { startAfter: 60 }),
      worker.enqueue(jobs.process, { ...p, busyDeferrals: 2 }, { startAfter: 1 }),
      jobs.sweep.run({}, ctx),
    ]);
    const rows = await queued(p.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({
      ...p,
      busyDeferrals: MEMBER_BUSY_EXCLUSIVE,
      capDeferrals: 3,
    });
    expect(rows[0].start_after.getTime()).toBeGreaterThanOrEqual(capDeadline);
    expect(rows[0].group_id).toBeNull();
    // The receipt delay has expired, but even repeated recovery cannot add a copy.
    ctx.now = () => new Date(Date.now() + 120_000);
    await jobs.sweep.run({}, ctx);
    expect(await queued(p.id)).toEqual(rows);
  });

  it('admits a created copy beside a retry and promotes both without adding further copies', async () => {
    const p = await receipt();
    const ctx = context();
    const first = await worker.enqueue(jobs.process, p, { group: { id: p.workspaceId } });
    if (!first) throw new Error('missing initial job');
    await t.superuser.query("update pgboss.job set state = 'active' where name = $1 and id = $2", [
      jobs.process.name,
      first,
    ]);
    await worker.boss.fail(jobs.process.name, first);
    expect((await queued(p.id))[0].state).toBe('retry');
    await Promise.all([
      jobs.sweep.run({}, ctx),
      worker.enqueue(jobs.process, { ...p, busyDeferrals: 16 }, { startAfter: 5 }),
    ]);
    const rows = await queued(p.id);
    expect(rows.map((row) => row.state).sort()).toEqual(['created', 'retry']);
    expect(rows.find((row) => row.id === first)).toMatchObject({
      state: 'retry',
      group_id: p.workspaceId,
      data: { ...p, busyDeferrals: 16 },
    });
    await t.superuser.query("update pgboss.job set state = 'active' where name = $1 and id = $2", [
      jobs.process.name,
      first,
    ]);
    // Promote the successor before its active predecessor fails again. Short
    // permits the resulting retry alongside the one created copy.
    await worker.enqueue(jobs.process, { ...p, busyDeferrals: 64 }, { startAfter: 5 });
    await worker.boss.fail(jobs.process.name, first);
    expect((await queued(p.id)).map((row) => row.state).sort()).toEqual(['created', 'retry']);
    await Promise.all([
      jobs.sweep.run({}, ctx),
      worker.enqueue(jobs.process, { ...p, busyDeferrals: 64 }, { startAfter: 5 }),
    ]);
    expect(await queued(p.id)).toHaveLength(2);
    expect((await queued(p.id)).every((row) => row.data.busyDeferrals === 64)).toBe(true);
  });

  it('fills a missing group during deferral promotion without replacing an existing group or tier', async () => {
    const p = await receipt();
    const first = await worker.enqueue(jobs.process, p);
    if (!first) throw new Error('missing initial job');
    await t.superuser.query("update pgboss.job set state = 'active' where name = $1 and id = $2", [
      jobs.process.name,
      first,
    ]);
    await worker.boss.fail(jobs.process.name, first);
    await worker.enqueue(jobs.process, p);
    await worker.enqueue(
      jobs.process,
      { ...p, busyDeferrals: 16 },
      {
        startAfter: 5,
        group: { id: 'member-group', tier: 'normal' },
      },
    );
    await worker.enqueue(
      jobs.process,
      { ...p, capDeferrals: 3 },
      {
        group: { id: 'different-group', tier: 'different-tier' },
      },
    );
    await worker.enqueue(jobs.process, { ...p, busyDeferrals: 17 });
    const { rows } = await t.superuser.query(
      `select state, data, group_id, group_tier from pgboss.job
       where name = $1 and data->>'id' = $2 and state in ('created', 'retry')`,
      [jobs.process.name, p.id],
    );
    expect(rows.map((row) => row.state).sort()).toEqual(['created', 'retry']);
    for (const row of rows)
      expect(row).toMatchObject({
        data: { ...p, busyDeferrals: 17, capDeferrals: 3 },
        group_id: 'member-group',
        group_tier: 'normal',
      });
  });

  it('recovers a lost busy enqueue only after the receipt becomes eligible', async () => {
    const p = await receipt();
    const ctx = context();
    const now = ctx.now();
    ctx.now = () => now;
    const busyJobs = inboundJobs({
      prepare: async () => {
        throw new MembersBusyError();
      },
      dispatch: async () => {},
    });
    await expect(
      busyJobs.process.run(p, {
        ...ctx,
        enqueue: vi.fn(async () => {
          throw new Error('lost enqueue');
        }),
      }),
    ).rejects.toThrow('lost enqueue');
    await jobs.sweep.run({}, ctx);
    expect(await queued(p.id)).toHaveLength(0);
    ctx.now = () => new Date(now.getTime() + 10_000);
    await jobs.sweep.run({}, ctx);
    expect(await queued(p.id)).toHaveLength(1);
    expect((await queued(p.id))[0].data).toMatchObject(p);
    await jobs.sweep.run({}, ctx);
    expect(await queued(p.id)).toHaveLength(1);
  });

  it('keeps the native short policy, with no inbound pending index', async () => {
    expect((await worker.boss.getQueue(jobs.process.name))?.policy).toBe('short');
    expect(
      (
        await t.superuser.query(
          "select indexname from pg_indexes where schemaname = 'pgboss' and indexname = 'job_inbound_pending'",
        )
      ).rows,
    ).toEqual([]);
  });
});
