import { schema } from '@ocmgr/db';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { connectionRequestCounter } from '../src/connection-request-counter.js';

describe.skipIf(databaseUrl() === null)('the connection request counter', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  const counter = async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({ kind: 'circle', name: 'circle', config: {} })
        .returning();
      if (!row) throw new Error('fixture');
      return row.id;
    });
    return connectionRequestCounter(t.db, ws, connection);
  };

  it('has nothing on record until something is added, and starts at the floor', async () => {
    const requests = await counter();
    expect(await requests.read()).toBeUndefined();
    expect(await requests.add('2026-11', 10, 2)).toBe(12);
    expect(await requests.read()).toEqual({ period: '2026-11', attempts: 12 });
  });

  it('adds within a period, using a floor only when it is ahead of the count', async () => {
    const requests = await counter();
    await requests.add('2026-11', 0, 5);
    expect(await requests.add('2026-11', 3, 1)).toBe(6);
    expect(await requests.add('2026-11', 20, 1)).toBe(21);
  });

  it("starts again in a new period, from that period's floor", async () => {
    const requests = await counter();
    await requests.add('2026-11', 0, 40);
    expect(await requests.add('2026-12', 0, 1)).toBe(1);
    expect(await requests.read()).toEqual({ period: '2026-12', attempts: 1 });
    expect(await requests.add('2027-01', 7, 2)).toBe(9);
    expect(await requests.read()).toEqual({ period: '2027-01', attempts: 9 });
  });

  it('waits for no vault lock and no credential row lock', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({ kind: 'circle', name: 'circle', config: {} })
        .returning();
      if (!row) throw new Error('fixture');
      return row.id;
    });
    const requests = connectionRequestCounter(t.db, ws, connection);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = () => {};
    const locked = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const writer = t.db.tenant(ws, async (tx) => {
      await lockVault(tx);
      await tx
        .select({ id: schema.connections.id })
        .from(schema.connections)
        .where(eq(schema.connections.id, connection))
        .for('no key update');
      holding();
      await held;
    });
    await locked;
    try {
      const add = requests.add('2026-11', 0, 1);
      await expect(
        Promise.race([
          add,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('the counter waited for a lock')), 2000),
          ),
        ]),
      ).resolves.toBe(1);
    } finally {
      release();
      await writer;
    }
  });

  it('leaves the row as it is when a clock behind it adds to an older period', async () => {
    const requests = await counter();
    await requests.add('2026-12', 0, 3);
    expect(await requests.add('2026-11', 50, 4)).toBe(3);
    expect(await requests.read()).toEqual({ period: '2026-12', attempts: 3 });
  });
});
