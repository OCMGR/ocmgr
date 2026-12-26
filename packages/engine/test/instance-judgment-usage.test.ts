import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { instanceJudgmentUsage } from '../src/ops.js';
import { setWorkspaceSettings } from '../src/team.js';
import { getUsage } from '../src/usage.js';

describe.skipIf(databaseUrl() === null)('instance judgment usage', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  it('sums both purposes across tenants, excludes fake/other months, and counts opt-outs', async () => {
    vi.stubEnv('TYPESAFE_API_KEY', 'stub-key');
    vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', '20000');
    const now = new Date();
    const month = now.toISOString().slice(0, 7);
    const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
      .toISOString()
      .slice(0, 7);
    const a = await seedWorkspace(t.system);
    const b = await seedWorkspace(t.system);
    await t.db.tenant(a, async (tx) => {
      await tx.insert(schema.judgmentUsage).values([
        { provider: 'jev', purpose: 'match', month, calls: 3, refunded: 2, cap: 20 },
        { provider: 'jev', purpose: 'tone', month, calls: 5, refunded: 1, cap: 20 },
        { provider: 'jev', purpose: 'tone', month: previous, calls: 17, refunded: 4, cap: 30 },
        { provider: 'fake', purpose: 'match', month, calls: 100, cap: 100 },
      ]);
    });
    await t.db.tenant(b, async (tx) => {
      await setWorkspaceSettings(tx, { judgmentEnabled: false });
      await tx
        .insert(schema.judgmentUsage)
        .values({ provider: 'jev', purpose: 'match', month, calls: 7, refunded: 3, cap: 20 });
    });
    expect(await instanceJudgmentUsage(t.db, now)).toEqual({
      month,
      calls: 15,
      refunded: 6,
      optedOutWorkspaces: 1,
      match: { calls: 10, refunded: 5 },
      tone: { calls: 5, refunded: 1 },
    });
    const usage = await t.db.tenant(a, (tx) => getUsage(tx, false, now));
    expect(usage.judgment).toMatchObject({ calls: 3, refunded: 2, cap: 20000 });
    expect(usage.tone).toMatchObject({ calls: 5, refunded: 1, cap: 20000 });
    expect(usage.months[1]?.tone).toMatchObject({
      month: previous,
      calls: 17,
      refunded: 4,
      cap: 30,
    });
    expect(usage.months[0]?.totals).toEqual({
      events_in: 0,
      events_out: 0,
      events_in_backfill: 0,
      events_out_backfill: 0,
    });
    expect(usage.days).toEqual([]);
  });
});
