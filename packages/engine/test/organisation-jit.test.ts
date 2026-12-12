import { schema, type TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listOrganisations } from '../src/organisations.js';

describe.skipIf(databaseUrl() === null)('bounded organisation page JIT settings', () => {
  let t: TestDatabase;
  let ws: string;
  let initialJit: string;
  beforeAll(async () => {
    t = await freshDatabase();
    initialJit = (await t.pool.query('show jit')).rows[0].jit;
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) =>
      tx
        .insert(schema.organisations)
        .values({ key: 'domain:selected.example', kind: 'email_domain', name: 'Selected' }),
    );
  });
  afterAll(async () => await t?.close());
  it.each(['on', 'off'])('preserves caller jit=%s after a successful bounded page', async (jit) => {
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`select set_config('jit', ${jit}, true)`);
      const statements = vi.spyOn(tx, 'execute');
      const result = await listOrganisations(tx, { query: 'Selected', team: false });
      const settings = statements.mock.calls.filter(([query]) => {
        const text =
          typeof query === 'string' ? query : new PgDialect().sqlToQuery(query.getSQL()).sql;
        return text.includes("set_config('jit',");
      });
      statements.mockRestore();
      expect(settings).toHaveLength(jit === 'off' ? 0 : 2);
      expect(result.organisations.map((o) => o.name)).toEqual(['Selected']);
      expect((await tx.execute(sql`select current_setting('jit') as jit`)).rows).toEqual([{ jit }]);
    });
  });
  it('preserves the original SQL failure and restores settings when its savepoint rolls back', async () => {
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local jit=on`);
      await expect(
        tx.transaction(async (inner) => {
          const tenant = Object.assign(inner, { workspaceId: ws }) as TenantTx;
          const broken = new Proxy(tenant, {
            get(target, property, receiver) {
              if (property === 'execute')
                return (query: string | SQLWrapper) => {
                  const text =
                    typeof query === 'string'
                      ? query
                      : new PgDialect().sqlToQuery(query.getSQL()).sql;
                  return target.execute(text.includes('select o.*') ? sql`select 1/0` : query);
                };
              return Reflect.get(target, property, receiver);
            },
          });
          await listOrganisations(broken, { query: 'Selected', team: false });
        }),
      ).rejects.toMatchObject({ cause: { code: '22012' } });
      expect((await tx.execute(sql`select current_setting('jit') as jit`)).rows).toEqual([
        { jit: 'on' },
      ]);
    });
    expect((await t.pool.query("select current_setting('jit') as jit")).rows).toEqual([
      { jit: initialJit },
    ]);
  });
});
