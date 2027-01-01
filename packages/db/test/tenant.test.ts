import { installRegistry, withJobQueue } from '@ocmgr/telemetry';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../src/schema/index.js';
import { createWorkspace } from '../src/system.js';
import { createDb, type Tx, toneLeaseSlots } from '../src/tenant.js';
import { databaseUrl, freshDatabase, type TestDatabase } from './harness.js';

const workspaceId = 'abcdef01-2345-4678-9abc-def012345678';
const spellings = [workspaceId, workspaceId.toUpperCase(), 'AbCdEf01-2345-4678-9aBc-DeF012345678'];

describe.skipIf(databaseUrl() === null)('canonical tenant workspace IDs', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase();
    await createWorkspace(t.system, { id: workspaceId, name: 'Canonical', slug: 'canonical' });
    await createWorkspace(t.system, {
      id: 'fedcba98-7654-4321-8abc-def012345678',
      name: 'Other',
      slug: 'other',
    });
    for (const id of [workspaceId, 'fedcba98-7654-4321-8abc-def012345678']) {
      await t.db.tenant(id, (tx) => tx.insert(schema.members).values({}));
    }
  });
  afterAll(async () => t?.close());

  it('erases as the redactor and finishes as the app role, in one transaction', async () => {
    const db = createDb(t.pool);
    const at = async (tx: Tx) =>
      (
        await tx.execute<{ role: string; xact: string; workspace: string; timeout: string }>(sql`
          select current_user as role, pg_current_xact_id()::text as xact,
            current_setting('app.workspace_id') as workspace,
            current_setting('statement_timeout') as timeout`)
      ).rows[0];
    const [first, last] = await db.erasure(workspaceId, at, async (tx, redacted) => [
      redacted,
      await at(tx),
    ]);
    expect(first).toMatchObject({ role: 'ocmgr_redactor', workspace: workspaceId });
    expect(last).toEqual({ ...first, role: 'ocmgr_app' });
  });

  it('keeps transaction setup bounded and resets role and settings on pooled reuse', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 1, application_name: 'ocmgr-worker' });
    const stopMetrics = installRegistry({ record() {}, observe: () => () => {} });
    const client = await pool.connect();
    // A self-hosted server can default to any zone or date style; every scope
    // must use UTC and ISO, and keep the server's day and month order.
    await client.query(`set timezone = 'Australia/Sydney'; set datestyle = 'SQL, DMY'`);
    const query = vi.spyOn(client, 'query');
    client.release();
    const db = createDb(pool);
    try {
      for (const scope of ['tenant', 'redactor', 'analyst', 'sweeper', 'keyResolution'] as const) {
        query.mockClear();
        const inspect = async (tx: Tx) =>
          (
            await tx.execute<{
              application: string;
              role: string;
              timeout: string;
              readonly: string;
              defaultReadonly: string;
              workMem: string;
              searchPath: string;
              timezone: string;
              datestyle: string;
              workspace: string;
            }>(sql`
            select current_setting('application_name') as application, current_user as role, current_setting('statement_timeout') as timeout,
              current_setting('transaction_read_only') as readonly,
              current_setting('default_transaction_read_only') as "defaultReadonly",
              current_setting('work_mem') as "workMem",
              current_setting('search_path') as "searchPath",
              current_setting('TimeZone') as timezone,
              current_setting('DateStyle') as datestyle,
              current_setting('app.workspace_id', true) as workspace
          `)
          ).rows[0];
        const row = await withJobQueue('events.publish_drain', async () =>
          scope === 'sweeper' || scope === 'keyResolution'
            ? await db[scope](inspect)
            : await db[scope](workspaceId, inspect),
        );
        expect(row?.application).toBe('ocmgr-jobs:events.publish_drain');
        expect(row?.role).toBe(
          {
            tenant: 'ocmgr_app',
            redactor: 'ocmgr_redactor',
            analyst: 'ocmgr_analyst',
            sweeper: 'ocmgr_sweeper',
            keyResolution: 'ocmgr_key_resolver',
          }[scope],
        );
        expect(row?.timeout).toBe(
          scope === 'redactor' ? '5min' : scope === 'tenant' ? '30s' : '5s',
        );
        expect(row?.readonly).toBe(scope === 'analyst' ? 'on' : 'off');
        // Batching must preserve all analyst settings, and every scoped
        // transaction must name its workspace before any read.
        if (scope === 'analyst')
          expect(row).toMatchObject({
            defaultReadonly: 'on',
            workMem: '16MB',
            searchPath: 'analytics',
          });
        expect(row?.timezone).toBe('UTC');
        expect(row?.datestyle).toBe('ISO, DMY');
        expect(row?.workspace ?? '').toBe(
          scope === 'sweeper' || scope === 'keyResolution' ? '' : workspaceId,
        );
        // BEGIN, one setup statement (role, timeout and workspace together),
        // the inspected query, COMMIT; the analyst adds its read-only batch.
        expect(query.mock.calls).toHaveLength(scope === 'analyst' ? 5 : 4);
        const reset =
          await pool.query(`select current_setting('application_name') as application, current_user as role,
          current_setting('transaction_read_only') as readonly,
          current_setting('TimeZone') as timezone,
          current_setting('DateStyle') as datestyle,
          current_setting('app.workspace_id', true) as workspace`);
        expect(reset.rows[0]).toEqual({
          application: 'ocmgr-worker',
          role: 'ocmgr_migrator',
          readonly: 'off',
          timezone: 'Australia/Sydney',
          datestyle: 'SQL, DMY',
          workspace: '',
        });
      }
      // A rolled-back savepoint keeps UTC; a rolled-back transaction leaves the
      // pooled session as it was.
      const zone = sql`select current_setting('TimeZone') as zone`;
      await expect(
        db.tenant(workspaceId, async (tx) => {
          await expect(
            tx.transaction(async (savepoint) => {
              await savepoint.execute(sql`select 1 / 0`);
            }),
          ).rejects.toThrow();
          expect((await tx.execute(zone)).rows).toEqual([{ zone: 'UTC' }]);
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      expect((await pool.query(`select current_setting('TimeZone') as zone`)).rows).toEqual([
        { zone: 'Australia/Sydney' },
      ]);
    } finally {
      stopMetrics();
      query.mockRestore();
      await pool.end();
    }
  });

  it('leases tone events without holding a transaction or requiring a second pool slot', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 1 });
    const db = createDb(pool);
    const eventId = '11111111-2222-4333-8444-555555555555';
    try {
      await expect(
        db.toneLease?.(workspaceId, [eventId], async (leased, ids) => {
          expect(ids).toEqual([eventId]);
          await leased.tenant(workspaceId, async (tx) => {
            expect(await tx.select().from(schema.members)).toHaveLength(1);
          });
          const session = await t.superuser.query<{ state: string }>(
            "select state from pg_stat_activity where datname=$1 and pid in (select pid from pg_locks where locktype='advisory')",
            [t.name],
          );
          expect(session.rows.map((row) => row.state)).toEqual(['idle']);
          const competing = vi.fn();
          await t.db.toneLease?.(workspaceId.toUpperCase(), [eventId], competing);
          expect(competing).not.toHaveBeenCalled();
          throw new Error('lease callback failed');
        }),
      ).rejects.toThrow('lease callback failed');
      const retry = vi.fn();
      await t.db.toneLease?.(workspaceId, [eventId], retry);
      expect(retry).toHaveBeenCalledOnce();
    } finally {
      await pool.end();
    }
  });

  it('batches lock and unlock round trips and canonicalises duplicate event IDs', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 1 });
    const client = await pool.connect();
    const query = vi.spyOn(client, 'query');
    client.release();
    const ids = Array.from(
      { length: 500 },
      (_, n) => `abcdef01-2222-4333-8444-${String(n).padStart(12, '0')}`,
    );
    const db = createDb(pool);
    try {
      await db.toneLease?.(
        workspaceId,
        [...ids, (ids[0] as string).toUpperCase()],
        async (_db, held) => {
          expect(held).toEqual(ids);
          const competing = vi.fn();
          await t.db.toneLease?.(workspaceId, ids, competing);
          expect(competing).not.toHaveBeenCalled();
        },
      );
      expect(query.mock.calls).toHaveLength(2);
      const reclaimed = vi.fn();
      await t.db.toneLease?.(workspaceId, ids, reclaimed);
      expect(reclaimed.mock.calls[0]?.[1]).toEqual(ids);
    } finally {
      query.mockRestore();
      await pool.end();
    }
  });

  it('parks at most a quarter of the pool on tone leases; the rest wait holding no connection', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 4 });
    const db = createDb(pool);
    expect(toneLeaseSlots(pool)).toBe(1);
    const first = '21111111-2222-4333-8444-555555555555';
    const second = '31111111-2222-4333-8444-555555555555';
    let release!: () => void;
    const hanging = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const began = new Promise<void>((resolve) => {
      entered = resolve;
    });
    try {
      const running = db.toneLease?.(workspaceId, [first], async () => {
        entered();
        await hanging;
      });
      await began;
      const order: string[] = [];
      const waiting = db.toneLease?.(workspaceId, [second], async () => {
        order.push('second');
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(order).toEqual([]);
      // The waiter holds no pooled connection while the provider is slow.
      expect(pool.totalCount).toBe(1);
      release();
      await running;
      await waiting;
      expect(order).toEqual(['second']);
    } finally {
      await pool.end();
    }
  });

  it('shares gateway and tone admission across handles and preserves a checkout for another tenant', async () => {
    const pool = new pg.Pool({ connectionString: t.url, connectionTimeoutMillis: 2500 });
    const db = createDb(pool);
    const worker = createDb(pool);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = vi.fn(() => held);
    const calls = Array.from({ length: 4 }, () => db.gatewayGuard?.(workspaceId, holding));
    try {
      await expect.poll(() => holding.mock.calls.length).toBe(4);
      calls.push(worker.toneLease?.(workspaceId, [workspaceId], holding));
      await expect.poll(() => holding.mock.calls.length).toBe(5);
      const other = 'fedcba98-7654-4321-8abc-def012345678';
      const connect = vi.spyOn(pool, 'connect');
      try {
        calls.push(worker.toneLease?.(workspaceId, [other], holding));
        const rows = await db.tenant(other, (tx) =>
          tx.select({ workspace: schema.members.workspaceId }).from(schema.members),
        );
        expect(rows).toEqual([{ workspace: other }]);
        expect(connect).toHaveBeenCalledTimes(1);
        expect(holding).toHaveBeenCalledTimes(5);
      } finally {
        connect.mockRestore();
      }
    } finally {
      release();
      await Promise.all(calls);
      await pool.end();
    }
    expect(holding).toHaveBeenCalledTimes(6);
  });

  for (const scope of ['tenant', 'redactor'] as const) {
    it.each(spellings)(
      `${scope} canonicalises %s for downstream consumers and the GUC`,
      async (id) => {
        await t.db[scope](id, async (tx) => {
          const result = await tx.execute<{
            guc: string;
            canonical: string;
            downstream_hash: number;
            lock_hash: number;
          }>(sql`select current_setting('app.workspace_id') as guc,
          current_setting('app.workspace_id')::uuid::text as canonical,
          pg_catalog.hashtext(${tx.workspaceId}) as downstream_hash,
          pg_catalog.hashtext((${id}::uuid)::text) as lock_hash`);
          const row = result.rows[0];
          expect(row).toBeDefined();
          expect(tx.workspaceId).toBe(workspaceId);
          expect(row?.guc).toBe(tx.workspaceId);
          expect(row?.canonical).toBe(tx.workspaceId);
          // DB lock_workspace and the vault use hashtext(uuid::text).
          expect(row?.downstream_hash).toBe(row?.lock_hash);
          const members = await tx
            .select({ workspaceId: schema.members.workspaceId })
            .from(schema.members);
          expect(members).toEqual([{ workspaceId: tx.workspaceId }]);
        });
      },
    );

    it.each(['', 'not-a-uuid', `{${workspaceId}}`, workspaceId.replaceAll('-', '')])(
      `${scope} still rejects invalid workspace spelling %j before opening a transaction`,
      async (id) => {
        const connect = vi.spyOn(t.pool, 'connect');
        const callback = vi.fn();
        try {
          await expect(t.db[scope](id, callback)).rejects.toThrow(TypeError);
          expect(callback).not.toHaveBeenCalled();
          expect(connect).not.toHaveBeenCalled();
        } finally {
          connect.mockRestore();
        }
      },
    );
  }
});
