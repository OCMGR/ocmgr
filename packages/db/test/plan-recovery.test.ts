/**
 * The shared stale-statistics helper (ADR 0039): a near-empty estimate is
 * believed until a bounded witness disproves it, and a genuinely tiny tenant
 * never passes for a stale one.
 */
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  anyEstimateDisproved,
  disproves,
  estimateDisproved,
  NEAR_EMPTY_ESTIMATE,
  NEVER_ANALYSED_ESTIMATE,
  planRowEstimate,
  witnessRows,
} from '../src/plan-recovery.js';
import type { TenantTx } from '../src/tenant.js';
import { usageRollupTenant } from '../src/usage.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

const members = { select: sql`select id from members`, label: 'member_sample' };
const connections = { select: sql`select id from connections`, label: 'connection_sample' };
const tags = { select: sql`select id from tags`, label: 'tag_sample' };

describe.skipIf(databaseUrl() === null)('stale tenant statistics', () => {
  let t: TestDatabase;
  let analysed: string;
  let unseen: string;
  let tiny: string;
  /** Fifty members: an analysed estimate between ten and the never-analysed ceiling. */
  let middling: string;
  /** Tenants of `tags`, which no ANALYZE or VACUUM ever reaches here. */
  let freshLarge: string;
  let freshTiny: string;
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      'alter table members set (autovacuum_enabled=false); alter table connections set (autovacuum_enabled=false); alter table tags set (autovacuum_enabled=false)',
    );
    const seed = async (n: number) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        await seedConnection(tx);
        await tx.execute(
          sql`insert into members(id) select gen_random_uuid() from generate_series(1, ${n})`,
        );
      });
      return ws;
    };
    // Statistics describe an established tenant and a tiny one; the next
    // tenant is ingested after them, so its workspace id is in no MCV list.
    analysed = await seed(3000);
    tiny = await seed(2);
    middling = await seed(50);
    await t.superuser.query('analyze members; analyze connections');
    unseen = await seed(3000);
    const tagged = async (n: number) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`insert into tags(name) select 'tag-' || g from generate_series(1, ${n}) g`),
      );
      return ws;
    };
    freshLarge = await tagged(6000);
    freshTiny = await tagged(2);
  }, 120_000);
  afterAll(async () => {
    await t?.close();
  });

  const inTenant = <T>(ws: string, fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);

  it('reads an estimate without running the query and caps the witness', async () => {
    await inTenant(unseen, async (tx) => {
      const estimate = await planRowEstimate(tx, members.select);
      expect(estimate).toBeGreaterThan(0);
      expect(await witnessRows(tx, members.select, 80, members.label)).toBe(80);
      await expect(witnessRows(tx, members.select, 1, 'bad label; drop')).rejects.toThrow(
        /invalid witness label/,
      );
    });
  });

  it('disproves an unseen tenant, and believes a tiny one and current statistics', async () => {
    expect(await inTenant(unseen, (tx) => estimateDisproved(tx, members))).toBe(true);
    expect(await inTenant(tiny, (tx) => estimateDisproved(tx, members))).toBe(false);
    expect(await inTenant(analysed, (tx) => estimateDisproved(tx, members))).toBe(false);
    expect(await inTenant(unseen, (tx) => anyEstimateDisproved(tx, [connections, members]))).toBe(
      true,
    );
    expect(await inTenant(unseen, (tx) => anyEstimateDisproved(tx, [connections]))).toBe(false);
  });

  /*
   * With no statistics at all, Postgres prices a tenant at its default equality
   * selectivity, half a percent of the relation: a tenant holding every row of
   * a never-analysed relation can be estimated at a couple of dozen, above the
   * ten-row ceiling. Such an estimate is witnessed below a higher ceiling;
   * an analysed relation's is not, and a tiny tenant never passes.
   */
  it('witnesses an estimate on a never-analysed relation, and believes an analysed one', async () => {
    const reltuples = await t.superuser.query<{ n: number }>(
      "select reltuples::float8 as n from pg_class where oid = 'tags'::regclass",
    );
    expect(reltuples.rows[0]?.n).toBe(-1);
    const witnessed = async (ws: string, probe: typeof tags) =>
      inTenant(ws, async (tx) => {
        const calls = vi.spyOn(tx, 'execute');
        const estimate = (await planRowEstimate(tx, probe.select)) as number;
        const disproved = await estimateDisproved(tx, probe);
        const witnesses = calls.mock.calls.filter(([q]) =>
          new PgDialect().sqlToQuery((q as SQLWrapper).getSQL()).sql.includes(probe.label),
        ).length;
        calls.mockRestore();
        return { estimate, disproved, witnesses };
      });
    // Never analysed and large: estimated above ten, witnessed, disproved.
    const large = await witnessed(freshLarge, tags);
    expect(large.estimate).toBeGreaterThanOrEqual(NEAR_EMPTY_ESTIMATE);
    expect(large.estimate).toBeLessThan(NEVER_ANALYSED_ESTIMATE);
    expect(large).toMatchObject({ disproved: true, witnesses: 1 });
    // Never analysed and tiny: the same estimate, and the witness finds two.
    const small = await witnessed(freshTiny, tags);
    expect(small.estimate).toBe(large.estimate);
    expect(small).toMatchObject({ disproved: false, witnesses: 1 });
    // Analysed, between the two ceilings: a statistic, believed unwitnessed.
    const middle = await witnessed(middling, members);
    expect(middle.estimate).toBeGreaterThanOrEqual(NEAR_EMPTY_ESTIMATE);
    expect(middle.estimate).toBeLessThan(NEVER_ANALYSED_ESTIMATE);
    expect(middle).toMatchObject({ disproved: false, witnesses: 0 });
    // Analysed-large, analysed-small and stale keep their verdicts.
    expect(await witnessed(analysed, members)).toMatchObject({ disproved: false, witnesses: 0 });
    expect(await witnessed(tiny, members)).toMatchObject({ disproved: false, witnesses: 1 });
    expect(await witnessed(unseen, members)).toMatchObject({ disproved: true, witnesses: 1 });
    // A caller's own count answers for the witness on a never-analysed relation too.
    expect(await inTenant(freshLarge, (tx) => estimateDisproved(tx, tags, 6000))).toBe(true);
    expect(await inTenant(freshLarge, (tx) => estimateDisproved(tx, tags, 20))).toBe(false);
    expect(disproves(20, 160)).toBe(false);
    expect(disproves(20, 160, NEVER_ANALYSED_ESTIMATE)).toBe(true);
    expect(disproves(20, 159, NEVER_ANALYSED_ESTIMATE)).toBe(false);
    expect(disproves(NEVER_ANALYSED_ESTIMATE, 5000, NEVER_ANALYSED_ESTIMATE)).toBe(false);
  });

  it('uses a count the caller already has instead of a witness query', async () => {
    await inTenant(unseen, async (tx) => {
      const calls = vi.spyOn(tx, 'execute');
      expect(await estimateDisproved(tx, members, 3000)).toBe(true);
      expect(await estimateDisproved(tx, members, 1)).toBe(false);
      // One EXPLAIN, shared by both calls in this transaction,
      // and no witness: each caller's own count answers for it.
      expect(calls).toHaveBeenCalledTimes(1);
      calls.mockRestore();
    });
    expect(disproves(undefined, 1000)).toBe(false);
    expect(disproves(10, 1000)).toBe(false);
    expect(disproves(2, 15)).toBe(false);
    expect(disproves(2, 16)).toBe(true);
  });

  /*
   * Several reads in one transaction asking the same question share one
   * EXPLAIN and a disproved verdict; a witness that fell short is
   * asked again, because the same transaction may have written the rows that
   * disprove it since. Nothing is shared across transactions.
   */
  it('shares one estimate per transaction, and nothing across transactions', async () => {
    const statements = (calls: { mock: { calls: unknown[][] } }) => {
      const texts = calls.mock.calls.map(([q]): string =>
        typeof q === 'string' ? q : new PgDialect().sqlToQuery((q as SQLWrapper).getSQL()).sql,
      );
      return {
        explains: texts.filter((q) => /^\s*explain/i.test(q)).length,
        witnesses: texts.filter((q) => q.includes(members.label)).length,
      };
    };
    const thrice = async (ws: string, expected: boolean) =>
      inTenant(ws, async (tx) => {
        const calls = vi.spyOn(tx, 'execute');
        for (let i = 0; i < 3; i++) expect(await estimateDisproved(tx, members)).toBe(expected);
        const seen = statements(calls);
        calls.mockRestore();
        return seen;
      });
    // Stale: one EXPLAIN and one witness, then the verdict is remembered.
    expect(await thrice(unseen, true)).toEqual({ explains: 1, witnesses: 1 });
    // A new transaction asks again: statistics may have moved in between.
    expect(await thrice(unseen, true)).toEqual({ explains: 1, witnesses: 1 });
    // Current statistics: the estimate is believed, once.
    expect(await thrice(analysed, false)).toEqual({ explains: 1, witnesses: 0 });
    // Tiny: the estimate is shared, the short witness is not.
    const tinyStatements = await thrice(tiny, false);
    expect(tinyStatements.explains).toBe(1);
    expect(tinyStatements.witnesses).toBe(3);
    // A different question is not answered by the memo: connections are
    // estimated separately in the same transaction.
    await inTenant(unseen, async (tx) => {
      const calls = vi.spyOn(tx, 'execute');
      await estimateDisproved(tx, members);
      await estimateDisproved(tx, connections);
      expect(statements(calls).explains).toBe(2);
      calls.mockRestore();
    });
    // Rows this transaction writes after a short witness are seen by the next
    // probe in it. Rolled back so the fixture stays as the other tests expect.
    const rolledBack = new Error('roll back');
    await expect(
      inTenant(tiny, async (tx) => {
        expect(await estimateDisproved(tx, members)).toBe(false);
        await tx.execute(
          sql`insert into members(id) select gen_random_uuid() from generate_series(1, 200)`,
        );
        expect(await estimateDisproved(tx, members)).toBe(true);
        throw rolledBack;
      }),
    ).rejects.toBe(rolledBack);
  });
  /*
   * The memo key must include the workspace as well as SQL and parameters.
   * The usage rollup's adapter assigns `workspaceId` onto an owner transaction;
   * without it in the key, a second workspace would inherit the first one's
   * estimate and disproved verdict. Bigint parameters must also be supported.
   */
  it('never shares an answer between two workspaces in one transaction', async () => {
    const seen = await t.system.transaction(async (tx) => {
      await tx.execute(sql`set local role ocmgr_app`);
      const as = async (ws: string) => {
        await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
        const scoped = Object.assign(tx, { workspaceId: ws }) as TenantTx;
        const calls = vi.spyOn(scoped, 'execute');
        const disproved = await estimateDisproved(scoped, members);
        const explains = calls.mock.calls.filter(([q]) =>
          /^\s*explain/i.test(new PgDialect().sqlToQuery((q as SQLWrapper).getSQL()).sql),
        ).length;
        calls.mockRestore();
        return { disproved, explains };
      };
      return [await as(unseen), await as(tiny), await as(unseen)];
    });
    expect(seen).toEqual([
      { disproved: true, explains: 1 },
      // Its own EXPLAIN, and its own (short) witness: not the stale tenant's.
      { disproved: false, explains: 1 },
      // The first workspace's answer is still its own.
      { disproved: true, explains: 0 },
    ]);
  });

  /*
   * The memo key must include the role: row-level security depends on it.
   * The usage rollup's adapter runs `ocmgr_app` inside an owner transaction
   * and hands the owner back the same object, `workspaceId` still on it.
   * Without the role in the key, the owner would reuse the app role's answer.
   */
  it('never shares an answer between two roles in one transaction', async () => {
    const seen = await t.system.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${unseen}, true)`);
      const owner = Object.assign(tx, { workspaceId: unseen }) as TenantTx;
      const probe = async (handle: TenantTx) => {
        const calls = vi.spyOn(handle, 'execute');
        const disproved = await estimateDisproved(handle, members);
        const explains = calls.mock.calls
          .map(([q]) => new PgDialect().sqlToQuery((q as SQLWrapper).getSQL()).sql)
          .filter((q) => /^\s*explain/i.test(q));
        calls.mockRestore();
        return { disproved, explains };
      };
      const asApp = () => usageRollupTenant(tx, unseen).tenant(unseen, probe);
      const role = async () =>
        (await tx.execute<{ role: string }>(sql`select current_setting('role') as role`)).rows[0]
          ?.role;
      return {
        before: await role(),
        seen: [await asApp(), await probe(owner), await asApp(), await probe(owner)],
        after: await role(),
      };
    });
    expect(seen.after).toBe(seen.before);
    expect(seen.seen.map((s) => s.explains.length)).toEqual([
      1,
      // The owner asks for itself, not from the app role's answer.
      1,
      // Each role's answer is still its own, for the rest of the transaction.
      0, 0,
    ]);
    // The same SQL must have separate memo entries for each role.
    expect(seen.seen[1]?.explains).toEqual(seen.seen[0]?.explains);
  });

  it('keys a bigint parameter instead of throwing', async () => {
    await inTenant(unseen, async (tx) => {
      const select = sql`select id from members where ${5n}::bigint > 0`;
      expect(await planRowEstimate(tx, select)).toBeGreaterThan(0);
      const calls = vi.spyOn(tx, 'execute');
      await planRowEstimate(tx, sql`select id from members where ${5n}::bigint > 0`);
      expect(calls).not.toHaveBeenCalled();
      await planRowEstimate(tx, sql`select id from members where ${6n}::bigint > 0`);
      expect(calls).toHaveBeenCalledTimes(1);
      calls.mockRestore();
    });
  });
});
