import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TenantTx } from '../src/tenant.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';
import { Interleaver } from './interleave.js';

describe.skipIf(databaseUrl() === null)('seeded interleavings', () => {
  let t: TestDatabase;
  let i: Interleaver;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    i = new Interleaver(t.url, t.superuser);
    ws = await seedWorkspace(t.system);
    await t.superuser.query('create table counters (id int primary key, n int not null)');
    await t.superuser.query('grant all on counters to public');
  });
  afterAll(async () => {
    await i?.close();
    await t?.close();
  });

  const reset = () =>
    t.superuser.query(
      'insert into counters values (1, 0), (2, 0) on conflict (id) do update set n = 0',
    );
  const value = async (id = 1) =>
    (await t.superuser.query<{ n: number }>('select n from counters where id = $1', [id])).rows[0]
      ?.n;
  const read = async (tx: TenantTx, lock = '') =>
    (await tx.execute<{ n: number }>(sql.raw(`select n from counters where id = 1 ${lock}`)))
      .rows[0]?.n as number;
  /** The classic fault: read, then write what was read plus one. */
  const lostUpdate = () =>
    i.db.tenant(ws, async (tx) => {
      const n = await read(tx);
      await tx.execute(sql`update counters set n = ${n + 1} where id = 1`);
    });
  const lockedUpdate = () =>
    i.db.tenant(ws, async (tx) => {
      const n = await read(tx, 'for update');
      await tx.execute(sql`update counters set n = ${n + 1} where id = 1`);
    });

  it('finds a lost update, and the same seed finds it again in the same order', async () => {
    const lost: number[] = [];
    const traces = new Map<number, string[]>();
    for (let seed = 1; seed <= 20; seed++) {
      await reset();
      const { trace, results } = await i.run([lostUpdate, lostUpdate], { seed });
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      traces.set(seed, trace);
      if ((await value()) === 1) lost.push(seed);
    }
    expect(lost.length).toBeGreaterThan(0);
    expect(lost.length).toBeLessThan(20);
    for (const seed of lost.slice(0, 3)) {
      await reset();
      const again = await i.run([lostUpdate, lostUpdate], { seed });
      expect(again.trace).toEqual(traces.get(seed));
      expect(await value()).toBe(1);
    }
  });

  it('lets an operation wait for a lock while the others go on', async () => {
    for (let seed = 1; seed <= 20; seed++) {
      await reset();
      const { results } = await i.run([lockedUpdate, lockedUpdate, lockedUpdate], { seed });
      expect(results.map((r) => r.status)).toEqual(Array(3).fill('fulfilled'));
      expect(await value()).toBe(3);
    }
  });

  it('reaches a real deadlock and returns once Postgres breaks it', async () => {
    const both = (first: number, second: number) => () =>
      i.db.tenant(ws, async (tx) => {
        await tx.execute(sql`update counters set n = n + 1 where id = ${first}`);
        await tx.execute(sql`update counters set n = n + 1 where id = ${second}`);
      });
    const refused: number[] = [];
    for (let seed = 1; seed <= 12 && refused.length === 0; seed++) {
      await reset();
      const { results } = await i.run([both(1, 2), both(2, 1)], { seed, switchRate: 0.9 });
      const failed = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
      expect(await value()).toBe(2 - failed.length);
      for (const reason of failed)
        expect((reason.cause as { code?: string }).code ?? reason.code).toBe('40P01');
      if (failed.length) refused.push(seed);
    }
    expect(refused).toHaveLength(1);
  });

  it('leaves no session behind when a run does not finish in time', async () => {
    await reset();
    const never = () =>
      i.db.tenant(ws, async (tx) => {
        await tx.execute(sql`update counters set n = n + 1 where id = 1`);
        for (;;) await tx.execute(sql`select 1`);
      });
    await expect(i.run([never], { seed: 1, timeoutMs: 300 })).rejects.toThrow('did not finish');
    await reset();
    expect((await i.run([lockedUpdate], { seed: 1 })).results[0]?.status).toBe('fulfilled');
    expect(await value()).toBe(1);
  });

  it('stops an operation at any statement: its open transaction is gone, its commit is kept', async () => {
    await reset();
    const { statements } = await i.run([lockedUpdate], { seed: 1 });
    const count = statements[0] as number;
    expect(count).toBeGreaterThan(3);
    for (let statement = 0; statement < count; statement++)
      for (const when of ['before', 'after'] as const) {
        await reset();
        const run = await i.run([lockedUpdate, lockedUpdate], {
          seed: 7,
          crash: { op: 0, statement, when },
        });
        expect(run.crashed).toEqual([true, false]);
        expect(run.results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
        const saved = statement === count - 1 && when === 'after';
        expect(await value(), `${when} ${statement}`).toBe(saved ? 2 : 1);
      }
  });
});
