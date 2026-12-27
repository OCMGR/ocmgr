import { createHmac } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { runExploration } from '../src/explore/continuation.js';
import { exploreDispatch } from '../src/tools/explore.js';

describe.skipIf(databaseUrl() === null)('explore recovery over tenant activity reads', () => {
  let t: TestDatabase;
  let workspaceId: string;
  beforeAll(async () => {
    t = await freshDatabase();
    workspaceId = await seedWorkspace(t.system);
    await t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId);
      await tx.insert(schema.activityEvents).values(
        Array.from({ length: 61 }, (_, n) => ({
          connectionId,
          identityId: identity.id,
          externalId: `recovery-${n}`,
          type: 'reply',
          occurredAt: new Date(n === 60 ? '2026-10-20T00:00:00Z' : '2026-10-18T00:00:00Z'),
        })),
      );
    });
  });
  afterAll(async () => t?.close());
  it('resumes busy threads across long source references, including passive-only threads', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const references = ['a'.repeat(2200), 'b'.repeat(10000), 'c'];
    await t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId);
      await tx.insert(schema.activityEvents).values(
        references.map((threadRef, i) => ({
          connectionId,
          identityId: identity.id,
          externalId: `long-ref-${i}`,
          type: i === 1 ? 'reaction' : 'issue',
          occurredAt: new Date('2026-10-18T00:00:00Z'),
          threadRef,
        })),
      );
    });
    const ctx = directContext({ db: t.db, workspaceId });
    let cursor: string | undefined;
    for (const threadRef of references) {
      const page = (await exploreDispatch(ctx, {
        id: 1,
        op: 'call',
        name: 'list_busy_threads',
        args: { limit: 1, filters: { initiated_by_member: false }, cursor },
      })) as { threads: { threadRef: string }[]; nextCursor?: string };
      expect(page).not.toHaveProperty('error');
      expect(page.threads.map((thread) => thread.threadRef)).toEqual([threadRef]);
      cursor = page.nextCursor;
    }
    expect(cursor).toBeUndefined();
  });
  it('keeps the activity position when adding or dropping local daily counts', async () => {
    const ctx = directContext({ db: t.db, workspaceId });
    const page = (args: Record<string, unknown>) =>
      exploreDispatch(ctx, {
        id: 1,
        op: 'call',
        name: 'list_activity',
        args,
      }) as Promise<{ events: { id: string }[]; nextCursor?: string; daily?: unknown[] }>;
    const first = await page({ limit: 1 });
    expect(first.nextCursor).toBeDefined();
    const chart = await page({
      cursor: first.nextCursor,
      limit: 2,
      sort: 'newest',
      include: ['daily'],
      tz: 'Europe/London',
      days: 7,
    });
    expect(chart.daily).toHaveLength(7);
    expect(chart.nextCursor).toBeDefined();
    const last = await page({ cursor: chart.nextCursor, limit: 1 });
    expect(last.daily).toBeUndefined();
    expect([...first.events, ...chart.events, ...last.events]).toEqual(
      (await page({ limit: 4 })).events,
    );
    for (const change of [{ sort: 'oldest' }, { filters: { type: 'message' } }]) {
      expect(await page({ cursor: chart.nextCursor, ...change })).toMatchObject({
        error: { code: 'USAGE' },
      });
    }
  });
  it.each(['calls', 'time', 'bytes'] as const)(
    'resumes after %s without missing or duplicating fixture rows',
    async (mode) => {
      const code = (limit: number) => `let {cursor,rows=[]}=ocmgr.resume() || {};
      for(;;){const p=await ocmgr.call('list_activity',{cursor,limit:${limit},until:ocmgr.cutoff()},{pick:['events.id','nextCursor']});
        if(p.error) return p; rows.push(...p.events.map(e=>e.id)); cursor=p.nextCursor;
        if(!cursor) return {rows,cutoff:ocmgr.cutoff()}; if(rows.length%2===0) ocmgr.checkpoint({cursor,rows});}`;
      const ctx = directContext({
        db: t.db,
        workspaceId,
        actor: { type: 'user', id: 'recovery-person' },
      });
      const options = {
        workspaceId,
        principal: 'recovery-person',
        privacy: 'standard' as const,
        now: Date.parse('2026-10-19T12:00:00Z'),
        sign: async (value: string) =>
          createHmac('sha256', 'recovery-test-key').update(value).digest('base64url'),
      };
      const reference = await runExploration(code(200), (r) => exploreDispatch(ctx, r), options);
      expect(reference.error).toBeUndefined();
      expect((reference.value as { rows: string[] }).rows).toHaveLength(60);
      let continuation: string | undefined;
      let result: Awaited<ReturnType<typeof runExploration>>;
      let stops = 0;
      let dispatched = 0;
      const pending = new Set<Promise<unknown>>();
      const dispatch = (request: Parameters<typeof exploreDispatch>[1]) => {
        const task = (async () => {
          // Keep one read alive beyond the sandbox deadline, after its first
          // checkpoint. Recovery must wait for that read, not guess how long
          // PostgreSQL or the scheduler will take to finish it.
          if (mode === 'time' && ++dispatched === 3)
            await new Promise((resolve) => setTimeout(resolve, 2000));
          if (mode === 'time') await new Promise((resolve) => setTimeout(resolve, 30));
          return exploreDispatch(ctx, request);
        })();
        pending.add(task);
        void task.then(
          () => pending.delete(task),
          () => pending.delete(task),
        );
        return task;
      };
      do {
        try {
          result = await runExploration(code(1), dispatch, {
            ...options,
            continuation,
            ...(mode === 'time' ? { timeoutMs: 1200 } : {}),
            ...(mode === 'bytes' ? { resultBytes: 4000 } : {}),
          });
        } finally {
          // The killed guest cannot cancel its reads. The production runner
          // intentionally keeps admission until their completion callbacks run.
          await Promise.allSettled([...pending]);
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        continuation = result.continuation;
        if (continuation) {
          stops++;
          expect(result.reason).toBe(
            mode === 'calls' ? 'LIMIT' : mode === 'time' ? 'TIMEOUT' : 'RESULT_TOO_LARGE',
          );
        }
        expect(stops).toBeLessThan(15);
      } while (continuation);
      expect(stops).toBeGreaterThan(0);
      expect(result.error).toBeUndefined();
      expect(result.value).toEqual(reference.value);
      expect(new Set((result.value as { rows: string[] }).rows).size).toBe(60);
    },
  );
});
