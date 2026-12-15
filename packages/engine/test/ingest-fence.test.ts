import { randomBytes } from 'node:crypto';
import { lockWorkspace, schema, type TenantDb } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  finishInboundDispatch,
  pendingInbound,
  processInbound,
  pushSourceData,
} from '../src/inbound.js';
import { IngestFenceBusyError } from '../src/ingest-transaction.js';
import { createSegment } from '../src/segments.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe.skipIf(databaseUrl() === null)('inbound exclusive fence contention', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `fence:${randomBytes(32).toString('base64')}`);
    h = await freshDatabase();
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  async function setup() {
    const ws = await seedWorkspace(h.system);
    const receipt = await h.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const segment = await createSegment(tx, {
        name: 'Coworkers',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
      });
      await tx
        .update(schema.segments)
        .set({ announceLeftAt: new Date('2026-01-01') })
        .where(eq(schema.segments.id, segment.id));
      return pushSourceData(tx, {
        id: connectionId,
        payload: { users: [{ id: 'ada', email: 'ada@acme.io' }] },
      });
    });
    return { ws, id: receipt.inbound_event_id };
  }
  function observeTries() {
    let tries = 0;
    const db: TenantDb = {
      ...h.db,
      tenant: (ws, run) =>
        h.db.tenant(ws, async (tx) => {
          const execute = tx.execute.bind(tx);
          tx.execute = (async (...args: Parameters<typeof execute>) => {
            const query = args[0];
            const text = new PgDialect().sqlToQuery(
              typeof query === 'string' ? sql.raw(query) : query.getSQL(),
            ).sql;
            const result = await execute(...args);
            if (text.includes('pg_try_advisory_xact_lock(20260906')) tries++;
            return result;
          }) as typeof tx.execute;
          return run(tx);
        }),
    };
    return { db, tries: () => tries };
  }

  it('lets new shared transactions pass an escalating receipt while a long shared holder remains', async () => {
    const p = await setup();
    const held = gate(),
      release = gate();
    const holder = h.db.tenant(p.ws, async (tx) => {
      await lockWorkspace(tx, 'shared', 'backfill.page');
      held.release();
      await release.promise;
    });
    const observed = observeTries();
    let work: ReturnType<typeof processInbound> | undefined;
    try {
      await held.promise;
      work = processInbound(observed.db, p.ws, p.id);
      await vi.waitFor(() => expect(observed.tries()).toBeGreaterThan(0), { timeout: 5000 });
      await h.db.tenant(p.ws, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '1s'`);
        await lockWorkspace(tx, 'shared', 'sink.deliver');
        const waiting = await tx.execute(
          sql`select 1 from pg_locks where locktype = 'advisory' and classid = 20260906 and not granted`,
        );
        expect(waiting.rows).toHaveLength(0);
      });
    } finally {
      release.release();
      await Promise.allSettled([holder, ...(work ? [work] : [])]);
    }
    expect(await work).not.toBeNull();
  });

  it('rolls back graph and receipt writes when the job attempt stops before commit', async () => {
    const p = await setup();
    const controller = new AbortController();
    await expect(
      processInbound(
        h.db,
        p.ws,
        p.id,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        controller.signal,
        {
          inspectDispatch: async () => {
            controller.abort();
            return { derivedDirty: true, routes: false };
          },
        },
      ),
    ).rejects.toBeInstanceOf(IngestFenceBusyError);
    await h.db.tenant(p.ws, async (tx) => {
      const [receipt] = await tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, p.id));
      expect(receipt).toMatchObject({
        status: 'received',
        processedAt: null,
        dispatchedAt: null,
        effects: null,
      });
      expect(await tx.select().from(schema.identities)).toHaveLength(0);
    });
    expect(await processInbound(h.db, p.ws, p.id)).not.toBeNull();
  });

  it('leaves an exhausted receipt runnable, then commits and dispatches it once on retry', async () => {
    const p = await setup();
    const held = gate(),
      release = gate();
    const holder = h.db.tenant(p.ws, async (tx) => {
      await lockWorkspace(tx, 'shared', 'backfill.page');
      held.release();
      await release.promise;
    });
    try {
      await held.promise;
      await expect(processInbound(h.db, p.ws, p.id)).rejects.toBeInstanceOf(IngestFenceBusyError);
      await h.db.tenant(p.ws, async (tx) => {
        const [receipt] = await tx
          .select()
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, p.id));
        expect(receipt).toMatchObject({
          status: 'received',
          processedAt: null,
          dispatchedAt: null,
          effects: null,
          nextAttemptAt: null,
        });
        expect(await tx.select().from(schema.identities)).toHaveLength(0);
        expect(await tx.select().from(schema.members)).toHaveLength(0);
        expect((await pendingInbound(tx)).some((row) => row.id === p.id)).toBe(true);
      });
    } finally {
      release.release();
      await holder;
    }
    const effects = await processInbound(h.db, p.ws, p.id);
    expect(effects).not.toBeNull();
    expect(await processInbound(h.db, p.ws, p.id)).toEqual(effects);
    await h.db.tenant(p.ws, (tx) => finishInboundDispatch(tx, p.id, undefined, new Date()));
    expect(await processInbound(h.db, p.ws, p.id)).toBeNull();
    await h.db.tenant(p.ws, async (tx) => {
      expect(await tx.select().from(schema.identities)).toHaveLength(1);
      expect(await tx.select().from(schema.members)).toHaveLength(1);
    });
  });
});
