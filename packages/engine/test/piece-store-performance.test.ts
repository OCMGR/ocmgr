import { writeFileSync } from 'node:fs';
import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { readPieceStore, writePieceStore } from '../src/piece-store.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

it.skipIf(databaseUrl() === null)(
  'batches small and supported-bound connector snapshots, including retained tombstones',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const report: unknown[] = [];
    try {
      await t.superuser.query('alter table piece_store set(autovacuum_enabled=false)');
      for (const state of ['healthy', 'unseen']) {
        for (const count of [1, 6, 1000]) {
          const ws = await seedWorkspace(t.system);
          const connection = await db.tenant(ws, (tx) => seedConnection(tx));
          let revision = 0;
          const store = Object.fromEntries(
            Array.from({ length: count }, (_, n) => [`key-${n}`, { cursor: n }]),
          );
          await db.tenant(ws, (tx) => writePieceStore(tx, connection, revision++, store));
          if (state === 'healthy') await t.superuser.query('analyze');
          for (const mode of ['replay', 'update', 'shrink']) {
            const current =
              mode === 'shrink'
                ? { 'key-0': { cursor: 0 } }
                : mode === 'update'
                  ? Object.fromEntries(
                      Object.keys(store).map((key, n) => [key, { cursor: n + 1000 }]),
                    )
                  : store;
            measured.statements.length = 0;
            const start = performance.now();
            await db.tenant(ws, async (tx) => {
              if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
              await writePieceStore(tx, connection, revision++, current);
              expect((await readPieceStore(tx, connection)).store).toEqual(current);
            });
            const writes = measured.statements.filter((s) =>
              s.text.startsWith('insert into "piece_store"'),
            );
            expect(writes).toHaveLength(Math.ceil(count / 500));
            expect(writes.reduce((sum, s) => sum + s.rows, 0)).toBe(count);
            report.push({
              state,
              count,
              mode,
              elapsed: performance.now() - start,
              statements: measured.statements.length,
              writes: writes.length,
            });
          }
        }
      }
    } finally {
      writeFileSync(
        '/tmp/commonfolk-piece-store-performance.json',
        JSON.stringify(report, null, 2),
      );
      await t.close();
    }
  },
  60_000,
);

it.skipIf(databaseUrl() === null)(
  'preserves revision fences, nulls and invalid-snapshot rollback',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const other = await seedWorkspace(t.system);
      const connection = await t.db.tenant(ws, (tx) => seedConnection(tx));
      const emptyConnection = await t.db.tenant(other, (tx) => seedConnection(tx));
      await t.db.tenant(other, (tx) => writePieceStore(tx, emptyConnection, 0, {}));
      expect(await t.db.tenant(other, (tx) => readPieceStore(tx, emptyConnection))).toMatchObject({
        revision: 1,
        store: {},
      });
      await t.db.tenant(ws, (tx) =>
        writePieceStore(tx, connection, 0, { live: { cursor: 1 }, empty: null }),
      );
      const read = () => t.db.tenant(ws, (tx) => readPieceStore(tx, connection));
      expect(await read()).toMatchObject({ revision: 1, store: { live: { cursor: 1 } } });
      expect((await t.db.tenant(other, (tx) => readPieceStore(tx, connection))).store).toEqual({});
      await expect(
        t.db.tenant(ws, (tx) => writePieceStore(tx, connection, 0, { live: 'stale' })),
      ).rejects.toThrow('changed');
      const firstBatch = Object.fromEntries(Array.from({ length: 501 }, (_, n) => [`new-${n}`, n]));
      for (const invalid of [
        { ...firstBatch, ['x'.repeat(1025)]: 'invalid' },
        { ...firstBatch, constructor: 'invalid' },
        { ...firstBatch, undefined: undefined },
        Object.fromEntries(Array.from({ length: 1001 }, (_, n) => [`large-${n}`, n])),
        { large: 'x'.repeat(1024 * 1024) },
      ]) {
        await expect(
          t.db.tenant(ws, (tx) => writePieceStore(tx, connection, 1, invalid)),
        ).rejects.toThrow();
        expect(await read()).toMatchObject({ revision: 1, store: { live: { cursor: 1 } } });
        expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.pieceStore))).toHaveLength(2);
      }
      await t.db.tenant(ws, (tx) => writePieceStore(tx, connection, 1, {}));
      expect(await read()).toMatchObject({ revision: 2, store: {} });
      const tombstones = await t.db.tenant(ws, (tx) => tx.select().from(schema.pieceStore));
      expect(tombstones).toHaveLength(2);
      expect(tombstones.every((row) => row.value === null)).toBe(true);
      await t.db.tenant(ws, (tx) =>
        writePieceStore(tx, connection, 2, { live: false, zero: 0, text: '' }),
      );
      expect(await read()).toMatchObject({
        revision: 3,
        store: { live: false, zero: 0, text: '' },
      });
    } finally {
      await t.close();
    }
  },
);
