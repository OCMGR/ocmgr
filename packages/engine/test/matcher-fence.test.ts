import { heldGraphFence, link, lockMatcher, lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runTenantJob } from '../../jobs/src/deferral.js';
import { type IngestInput, ingest } from '../src/ingest.js';
import { lockIdentityMembers } from '../src/ingest-member-locks.js';
import { ingestTransaction } from '../src/ingest-transaction.js';
import { rebuildKeys } from '../src/keys.js';
import { matchIdentities } from '../src/match.js';
import { MATCHER_BUSY_DEFERRALS } from '../src/matcher-busy.js';
import { type MatchIdentityPayload, pipelineJobs } from '../src/pipeline-jobs.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Interleave immediately before the actual member row lock, after scoring. */
function beforeMemberLock(tx: TenantTx, mode: string, hook: () => Promise<void>): TenantTx {
  let called = false;
  return new Proxy(tx, {
    get(target, property, receiver) {
      if (property !== 'select') return Reflect.get(target, property, receiver);
      return (...args: unknown[]) => {
        const builder = Reflect.apply(target.select, target, args);
        const from = builder.from.bind(builder);
        builder.from = (...tables: unknown[]) => {
          const query = Reflect.apply(from, builder, tables) as {
            for: (...options: unknown[]) => unknown;
          };
          const lock = query.for.bind(query);
          query.for = (...options: unknown[]) => {
            const result = Reflect.apply(lock, query, options);
            if (called || options[0] !== mode) return result;
            called = true;
            return hook().then(() => result);
          };
          return query;
        };
        return builder;
      };
    },
  });
}

describe.skipIf(databaseUrl() === null)('ADR 0053 shared matcher', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterAll(async () => {
    await h?.close();
  });

  async function setup(bothEmails = true) {
    const ws = await seedWorkspace(h.system);
    const data = await h.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connectionId);
      const a = await seedIdentity(tx, connectionId, {
        externalId: 'a',
        memberCreatedAt: new Date('2020-01-01'),
      });
      const b = await seedIdentity(tx, connectionId, {
        externalId: 'b',
        memberCreatedAt: new Date('2021-01-01'),
      });
      for (const identity of [a, b]) {
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          field: 'name',
          value: 'Ada Example',
          valueNorm: 'ada example',
          observedAt: new Date('2026-01-01'),
          ingestRunId: runId,
        });
        if (identity === a || bothEmails)
          await tx.insert(schema.observations).values({
            identityId: identity.id,
            field: 'email',
            value: 'ada@example.org',
            valueNorm: 'ada@example.org',
            verified: true,
            observedAt: new Date('2026-01-01'),
            ingestRunId: runId,
          });
      }
      await rebuildKeys(tx, 'all');
      return { connectionId, runId, a, b };
    });
    return { ws, ...data };
  }
  function page(p: Awaited<ReturnType<typeof setup>>, externalId = 'b'): IngestInput {
    return {
      connectionId: p.connectionId,
      ingestRunId: p.runId,
      fragments: [
        {
          source: 'github' as const,
          connectionId: p.connectionId,
          ingestRunId: p.runId,
          externalId,
          field: 'email' as const,
          value: 'ada@example.org',
          verified: true,
          observedAt: '2026-11-01T00:00:00Z',
        },
        {
          source: 'github' as const,
          connectionId: p.connectionId,
          ingestRunId: p.runId,
          externalId,
          field: 'location_city' as const,
          value: 'London',
          verified: false,
          observedAt: '2026-11-01T00:00:00Z',
        },
      ],
      activities: [
        {
          source: 'github' as const,
          connectionId: p.connectionId,
          externalId: 'new-message',
          identityExternalId: externalId,
          type: 'message',
          payload: {},
          occurredAt: '2026-11-01T00:00:00Z',
        },
      ],
    };
  }
  async function deliver(p: Awaited<ReturnType<typeof setup>>, externalId = 'b') {
    return ingestTransaction(h.db, p.ws, async (tx, mode) => {
      await lockVault(tx, 'shared');
      await lockWorkspace(tx, mode);
      return ingest(tx, page(p, externalId));
    });
  }

  it('serializes matchers while ingest on an unrelated member shares the graph fence', async () => {
    const p = await setup();
    const held = gate(),
      release = gate(),
      started = gate();
    let pid = 0;
    const first = h.db.tenant(p.ws, async (tx) => {
      await matchIdentities(tx, 'all');
      expect(await heldGraphFence(tx)).toBe('shared');
      held.release();
      await release.promise;
    });
    let second: Promise<void> | undefined;
    try {
      await held.promise;
      second = h.db.tenant(p.ws, async (tx) => {
        pid =
          (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
          0;
        started.release();
        await lockMatcher(tx);
      });
      await started.promise;
      await vi.waitFor(async () => {
        const result = await h.superuser.query(
          'select classid from pg_locks where pid=$1 and not granted',
          [pid],
        );
        expect(result.rows).toEqual([{ classid: 20261130 }]);
      });
      // This completes before either matcher releases its mutex.
      await deliver(p, 'unrelated');
    } finally {
      release.release();
      await Promise.all([first, second]);
    }
  });

  it('defers a batch without retaining fences and coalesces new arrivals later', async () => {
    const p = await setup();
    const { matchIdentity } = pipelineJobs();
    const held = gate(),
      release = gate();
    const holder = h.db.tenant(p.ws, async (tx) => {
      await lockMatcher(tx);
      held.release();
      await release.promise;
    });
    const queued: MatchIdentityPayload[] = [];
    let pid = 0;
    const ctx: JobContext = {
      jobId: 'matcher-test',
      jobName: matchIdentity.name,
      db: h.db,
      now: () => new Date(),
      log: vi.fn(),
      enqueue: async (job, payload, options) => {
        if (job.name === 'match.identity') {
          // The runner must have rolled back before sending any continuation.
          const locks = await h.superuser.query(
            "select classid from pg_locks where pid = $1 and locktype = 'advisory'",
            [pid],
          );
          expect(locks.rows).toEqual([]);
          expect(options?.startAfter).toBeGreaterThanOrEqual(0.05);
          expect(options?.startAfter).toBeLessThanOrEqual(0.25);
          queued.push(payload as MatchIdentityPayload);
        }
        return 'queued';
      },
    };
    const payloads = [p.a, p.b].map((i) => ({ workspaceId: p.ws, identityId: i.id }));
    let attempt: Promise<unknown> | undefined;
    let arrival: string | undefined;
    try {
      await held.promise;
      let outcome: string | undefined;
      attempt = runTenantJob(h.db, p.ws, async (tx) => {
        pid =
          (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
          0;
        await matchIdentity.runBatch?.(tx, payloads, ctx);
      }).then((value) => {
        outcome = value;
      });
      // A blocking regression cannot finish until finally releases the first pass.
      await vi.waitFor(() => expect(outcome).toBe('deferred'), { timeout: 5000 });
      expect(queued).toEqual(payloads.map((payload) => ({ ...payload, busyDeferrals: 1 })));
      await h.db.tenant(p.ws, async (tx) => {
        expect(await tx.select().from(schema.links)).toHaveLength(0);
        const rows = await tx.select().from(schema.identities);
        expect(rows.every((i) => i.initialMatchedAt === null)).toBe(true);
        arrival = (await seedIdentity(tx, p.connectionId, { externalId: 'during-hold' })).id;
      });
    } finally {
      release.release();
      await Promise.all([holder, attempt]);
    }
    expect(arrival).toBeDefined();
    // Queue continuations are ordinary jobs: the next fetch may coalesce arrivals.
    const next = [...queued, { workspaceId: p.ws, identityId: arrival as string }];
    expect(
      await runTenantJob(h.db, p.ws, async (tx) => {
        await matchIdentity.runBatch?.(tx, next, ctx);
      }),
    ).toBe('completed');
    await h.db.tenant(p.ws, async (tx) => {
      expect(await tx.select().from(schema.links)).toHaveLength(1);
      const rows = await tx.select().from(schema.identities);
      expect(rows.every((i) => i.initialMatchedAt !== null)).toBe(true);
      expect(rows.find((i) => i.id === p.a.id)?.memberId).toBe(
        rows.find((i) => i.id === p.b.id)?.memberId,
      );
    });
    expect(ctx.log).toHaveBeenCalledWith(
      'pipeline: match pass timing',
      expect.objectContaining({
        identities_in_scope: 3,
        links: 1,
        phases_ms: expect.objectContaining({
          matcher_lock_wait: expect.any(Number),
          scoped_load: expect.any(Number),
          candidate_scoring: expect.any(Number),
          member_locking: expect.any(Number),
          auto_link: expect.any(Number),
          review_items: expect.any(Number),
          outbound_events: expect.any(Number),
          post_match: expect.any(Number),
        }),
      }),
    );
  });

  it('waits and completes after eight consecutive mutex misses', async () => {
    const p = await setup();
    const { matchIdentity } = pipelineJobs();
    const held = gate(),
      release = gate(),
      started = gate();
    const holder = h.db.tenant(p.ws, async (tx) => {
      await lockMatcher(tx);
      held.release();
      await release.promise;
    });
    let payloads: MatchIdentityPayload[] = [p.a, p.b].map((i) => ({
      workspaceId: p.ws,
      identityId: i.id,
    }));
    let queued: MatchIdentityPayload[] = [];
    const ctx: JobContext = {
      jobId: 'matcher-test',
      jobName: matchIdentity.name,
      db: h.db,
      now: () => new Date(),
      log: vi.fn(),
      enqueue: async (job, payload) => {
        if (job.name === 'match.identity') queued.push(payload as MatchIdentityPayload);
        return 'queued';
      },
    };
    let waiting: Promise<unknown> | undefined;
    let pid = 0;
    try {
      await held.promise;
      for (let n = 1; n <= MATCHER_BUSY_DEFERRALS; n++) {
        queued = [];
        expect(
          await runTenantJob(h.db, p.ws, async (tx) => {
            // Fail a regression promptly rather than holding the test open.
            await tx.execute(sql`set local statement_timeout = '5s'`);
            await matchIdentity.runBatch?.(tx, payloads, ctx);
          }),
        ).toBe('deferred');
        expect(queued.map((q) => q.busyDeferrals)).toEqual([n, n]);
        payloads = queued;
      }
      queued = [];
      waiting = runTenantJob(h.db, p.ws, async (tx) => {
        pid =
          (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
          0;
        started.release();
        await matchIdentity.runBatch?.(tx, payloads, ctx);
      });
      await started.promise;
      await vi.waitFor(async () => {
        const result = await h.superuser.query(
          'select classid from pg_locks where pid = $1 and not granted',
          [pid],
        );
        expect(result.rows).toEqual([{ classid: 20261130 }]);
      });
      expect(queued).toEqual([]);
    } finally {
      release.release();
      await holder;
      if (waiting) expect(await waiting).toBe('completed');
    }
    await h.db.tenant(p.ws, async (tx) => {
      expect(await tx.select().from(schema.links)).toHaveLength(1);
      expect(
        (await tx.select().from(schema.identities)).every((i) => i.initialMatchedAt !== null),
      ).toBe(true);
    });
  });

  it('a people merge excludes both the matcher and ingest', async () => {
    const p = await setup();
    const held = gate(),
      release = gate();
    const merge = h.db.tenant(p.ws, async (tx) => {
      await link(tx, p.a.id, p.b.id, {
        confidence: 1,
        method: 'manual',
        createdBy: { type: 'system' },
      });
      held.release();
      await release.promise;
    });
    const pids: number[] = [];
    const waiting: Promise<unknown>[] = [];
    try {
      await held.promise;
      for (const matcher of [true, false]) {
        waiting.push(
          h.db.tenant(p.ws, async (tx) => {
            pids.push(
              (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]
                ?.pid ?? 0,
            );
            if (matcher) return matchIdentities(tx, 'all');
            await lockVault(tx, 'shared');
            await lockWorkspace(tx, 'shared');
            return ingest(tx, page(p));
          }),
        );
      }
      await vi.waitFor(
        async () => {
          expect(pids).toHaveLength(2);
          const result = await h.superuser.query(
            'select classid from pg_locks where pid = any($1::int[]) and not granted',
            [pids],
          );
          expect(result.rows).toEqual([{ classid: 20260906 }, { classid: 20260906 }]);
        },
        { timeout: 5000 },
      );
    } finally {
      release.release();
      await Promise.all([merge, ...waiting]);
    }
  });

  it('retries ingest ownership read before a matcher merge and emits the surviving member', async () => {
    const p = await setup();
    let attempts = 0;
    await ingestTransaction(h.db, p.ws, async (tx, mode) => {
      attempts++;
      await lockVault(tx, 'shared');
      await lockWorkspace(tx, mode);
      const observed =
        attempts === 1
          ? beforeMemberLock(tx, 'no key update', async () => {
              await h.db.tenant(p.ws, (matcher) => matchIdentities(matcher, 'all'));
            })
          : tx;
      await lockIdentityMembers(observed, [p.b.id]);
      await ingest(tx, page(p));
    });
    expect(attempts).toBe(2);
    await h.db.tenant(p.ws, async (tx) => {
      const [identity] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, p.b.id));
      const events = await tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'activity.created'));
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({ member_id: identity?.memberId });
      expect(await tx.select().from(schema.observations)).toHaveLength(5);
    });
  });

  it('evidence an ingest commits between decision and row lock converges through its re-match', async () => {
    const raced = await setup(false),
      serial = await setup(false);
    let delivered: Awaited<ReturnType<typeof deliver>> | undefined;
    // The pass decides on what it read. Only moved ownership makes it rescore;
    // new evidence on an existing account is the delivery's own re-match job.
    const concurrent = await h.db.tenant(raced.ws, (tx) =>
      matchIdentities(
        beforeMemberLock(tx, 'update', async () => {
          delivered = await deliver(raced);
        }),
        'all',
      ),
    );
    // A pass with nothing to write takes no member lock, so the hook never
    // fires and the delivery simply lands after it: the same convergence case.
    if (!delivered) {
      expect(concurrent.scored.auto + concurrent.scored.review).toBe(0);
      delivered = await deliver(raced);
    }
    expect(delivered.rematchIdentityIds.length).toBeGreaterThan(0);
    const rematch = await h.db.tenant(raced.ws, (tx) =>
      matchIdentities(tx, delivered?.rematchIdentityIds ?? []),
    );
    await deliver(serial);
    const expected = await h.db.tenant(serial.ws, (tx) => matchIdentities(tx, 'all'));
    expect(expected.links.total).toBe(1);
    expect(concurrent.links.total + rematch.links.total).toBe(expected.links.total);
    const grouping = (ws: string) =>
      h.db.tenant(ws, async (tx) => {
        const rows = await tx
          .select({
            externalId: schema.identities.externalId,
            memberId: schema.identities.memberId,
          })
          .from(schema.identities);
        return new Set(rows.map((row) => row.memberId)).size;
      });
    expect(await grouping(raced.ws)).toBe(await grouping(serial.ws));
    await h.db.tenant(raced.ws, async (tx) => {
      const events = await tx.select().from(schema.outboundEvents);
      const activity = events.find((event) => event.topic === 'activity.created');
      const merged = events.find((event) => event.topic === 'member.merged');
      expect(activity).toBeDefined();
      // The activity committed first; the subsequent merge event covers it.
      expect(merged).toBeDefined();
      const activityPayload = activity?.payload as { member_id: string };
      const mergePayload = merged?.payload as { member_id: string; merged_member_ids: string[] };
      expect([mergePayload.member_id, ...mergePayload.merged_member_ids]).toContain(
        activityPayload.member_id,
      );
      expect(await tx.select().from(schema.observations)).toHaveLength(5);
    });
  });
});
