import type { TenantDb, TenantTx } from '@ocmgr/db';
import { expect, it } from 'vitest';
import { describeAnalytics } from '../src/analytics.js';
import { ANALYTICS_VIEWS } from '../src/analytics-guard.js';

it('finishes each schema query before using the transaction client again', async () => {
  let active = 0;
  let calls = 0;
  const tx = {
    execute: async () => {
      expect(++active).toBe(1);
      calls++;
      await Promise.resolve();
      active--;
      return { rows: [], fields: [] };
    },
  } as unknown as TenantTx;
  const db = {
    tenant: async () => false,
    analyst: async (_ws: string, fn: (tx: TenantTx) => Promise<unknown>) => fn(tx),
  } as unknown as TenantDb;
  const result = await describeAnalytics(db, 'workspace');
  expect(calls).toBe(ANALYTICS_VIEWS.length);
  expect(result.views.map((v) => v.name)).toEqual(ANALYTICS_VIEWS.map((v) => `analytics.${v}`));
});

it('reads the type catalogue once for every view, not once per view', async () => {
  // One `select * from analytics.<view> limit 0` per view and one pg_type read.
  // The views share their handful of OIDs, so one `= any(...)` resolves
  // all of them without a separate type lookup per view.
  const statements: string[] = [];
  const tx = {
    execute: async (query: unknown) => {
      statements.push(JSON.stringify(query));
      if (statements.at(-1)?.includes('pg_type')) {
        return { rows: [{ oid: 25, type: 'text' }], fields: [] };
      }
      return { rows: [], fields: [{ name: 'member_id', dataTypeID: 25 }] };
    },
  } as unknown as TenantTx;
  const db = {
    tenant: async () => true,
    analyst: async (_ws: string, fn: (tx: TenantTx) => Promise<unknown>) => fn(tx),
  } as unknown as TenantDb;
  const result = await describeAnalytics(db, 'workspace');
  expect(statements.length).toBe(ANALYTICS_VIEWS.length + 1);
  expect(statements.filter((s) => s.includes('pg_type')).length).toBe(1);
  expect(result.views).toHaveLength(ANALYTICS_VIEWS.length);
  for (const view of result.views)
    expect(view.columns).toEqual([
      {
        name: 'member_id',
        type: 'text',
        definition: 'Canonical active person; erased members are excluded.',
      },
    ]);
});
