import { Resolver } from 'node:dns/promises';
import type { Connector } from '@ocmgr/core';
import { lockWorkspace, schema } from '@ocmgr/db';
import { configureEgress } from '@ocmgr/egress';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { updateConnection } from '../src/connections.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const connector = {
  name: 'github',
  source: 'github',
  configSchema: z.object({ baseUrl: z.url() }),
  setup: { inputs: [] },
} as unknown as Connector;

describe.skipIf(databaseUrl() === null)('connection DNS validation outside the graph fence', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    configureEgress('allow');
  });

  it.each([false, true])(
    'allows graph work during DNS and rejects a changed stored URL: %s',
    async (changed) => {
      const ws = await seedWorkspace(t.system);
      const id = await t.db.tenant(ws, async (tx) => {
        const id = await seedConnection(tx);
        await tx
          .update(schema.connections)
          .set({ config: { baseUrl: 'https://old.example' } })
          .where(eq(schema.connections.id, id));
        return id;
      });
      const entered = gate();
      const release = gate();
      configureEgress('deny');
      vi.spyOn(Resolver.prototype, 'resolve4').mockImplementation(async () => {
        entered.release();
        await release.promise;
        return ['8.8.8.8'];
      });
      vi.spyOn(Resolver.prototype, 'resolve6').mockResolvedValue([]);
      const update = t.db
        .tenant(ws, (tx) =>
          updateConnection(tx, {
            connectionId: id,
            config: {},
            connectorFor: () => connector,
          }),
        )
        .then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        );
      await entered.promise;
      try {
        await t.db.tenant(ws, async (tx) => {
          // Bound the failure without using timing to orchestrate it.
          await tx.execute(sql`set local lock_timeout = '1s'`);
          await lockWorkspace(tx);
          if (changed)
            await tx
              .update(schema.connections)
              .set({ config: { baseUrl: 'https://changed.example' } })
              .where(eq(schema.connections.id, id));
        });
      } finally {
        release.release();
        vi.restoreAllMocks();
        configureEgress('allow');
        await update;
      }
      const result = await update;
      if (changed) {
        expect(result.error?.name).toBe('ConnectionConfigChangedError');
        const [row] = await t.db.tenant(ws, (tx) =>
          tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
        );
        expect(row?.config.baseUrl).toBe('https://changed.example');
      } else {
        expect(result.error).toBeUndefined();
        expect(result.value?.config.baseUrl).toBe('https://old.example');
      }
    },
  );
});
