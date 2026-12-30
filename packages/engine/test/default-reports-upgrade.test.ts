import { heldGraphFence, lockWorkspace, schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  ALL_ACTIVITY_HOME_REPORTS,
  COALESCE_BOUND_HOME_REPORTS,
  FIRST_SHARED_HOME_REPORTS,
  LATERAL_START_HOME_REPORTS,
  LIVE_ACTIVITY_HOME_REPORTS,
  MONTH_START_HOME_REPORTS,
  NUMERIC_TEXT_HOME_REPORTS,
  PRE_SHARED_HOME_REPORTS,
  UNBOUNDED_START_HOME_REPORTS,
} from '../src/default-report-versions.js';
import { DEFAULT_REPORTS, upgradeDefaultReports } from '../src/default-reports.js';

describe.skipIf(databaseUrl() === null)('automatic default report upgrades', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  const versions = [
    PRE_SHARED_HOME_REPORTS,
    FIRST_SHARED_HOME_REPORTS,
    MONTH_START_HOME_REPORTS,
    NUMERIC_TEXT_HOME_REPORTS,
    COALESCE_BOUND_HOME_REPORTS,
    LIVE_ACTIVITY_HOME_REPORTS,
    UNBOUNDED_START_HOME_REPORTS,
    ALL_ACTIVITY_HOME_REPORTS,
    LATERAL_START_HOME_REPORTS,
  ].flatMap((versions) =>
    Object.entries(versions).flatMap(([key, entries]) => entries.map((old) => ({ key, old }))),
  );
  const stock = (key: string, old: { sql: string; description: string }) => ({
    defaultKey: key,
    name: 'My title',
    ...old,
    params: { 1: '2026-08-15', 2: '2026-10-01' },
    chart: { data: { name: 'rows' }, mark: 'point' },
    pinned: key === 'responsiveness',
    createdBy: 'system',
    updatedAt: new Date('2026-08-01T00:00:00Z'),
  });

  it.each(versions)(
    'upgrades shipped $key once, preserving presentation and bounds',
    async ({ key, old }) => {
      const ws = await seedWorkspace(t.system);
      const current = DEFAULT_REPORTS.find((r) => r.key === key);
      if (!current) throw new Error('missing default');
      const [before, custom] = await t.db.tenant(ws, (tx) =>
        tx
          .insert(schema.reports)
          .values([stock(key, old), { ...stock(key, old), defaultKey: null, name: 'Custom copy' }])
          .returning(),
      );
      if (!before || !custom) throw new Error('missing saved reports');
      expect(await t.db.tenant(ws, upgradeDefaultReports)).toBe(1);
      const after = await t.db.tenant(ws, (tx) => tx.select().from(schema.reports));
      // No missing defaults were added, and every other stored field is identical.
      expect(after).toHaveLength(2);
      expect(after).toEqual(
        expect.arrayContaining([
          { ...before, sql: current.sql, description: current.description },
          custom,
        ]),
      );
      const audit = await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actorType: 'system',
        actorId: null,
        action: 'report.updated',
        subjects: { reportId: before.id },
        before: { defaultVersion: 'superseded' },
        after: { defaultVersion: 'current' },
      });
      await t.db.tenant(ws, async (tx) => {
        expect(await upgradeDefaultReports(tx)).toBe(0);
        expect(await heldGraphFence(tx)).toBeUndefined();
        expect(await tx.select().from(schema.reports)).toEqual(after);
        expect(await tx.select().from(schema.auditEvents)).toEqual(audit);
      });
    },
  );

  it('leaves edited, custom, deleted, mismatched and current reports alone without a fence', async () => {
    const ws = await seedWorkspace(t.system);
    const old = PRE_SHARED_HOME_REPORTS['active-weekly'][0];
    const responsiveness = PRE_SHARED_HOME_REPORTS.responsiveness[0];
    const retention = PRE_SHARED_HOME_REPORTS['retention-cohorts'][0];
    if (!old || !responsiveness || !retention) throw new Error('missing old default');
    await t.db.tenant(ws, async (tx) => {
      const current = DEFAULT_REPORTS.find((r) => r.key === 'contributor-funnel');
      if (!current) throw new Error('missing current default');
      await tx.insert(schema.reports).values([
        { ...stock('active-weekly', old), sql: `${old.sql} ` },
        {
          ...stock('responsiveness', responsiveness),
          description: 'My explanation',
        },
        {
          ...stock('retention-cohorts', retention),
          deletedAt: new Date(),
        },
        // A stock copy is still custom; another key must not vouch for its SQL.
        { ...stock('active-weekly', old), defaultKey: null },
        stock('source-mix', old),
        stock(current.key, current),
      ]);
      const before = await tx.select().from(schema.reports);
      expect(await upgradeDefaultReports(tx)).toBe(0);
      expect(await heldGraphFence(tx)).toBeUndefined();
      expect(await tx.select().from(schema.reports)).toEqual(before);
      expect(await tx.select().from(schema.auditEvents)).toEqual([]);
    });
    const empty = await seedWorkspace(t.system);
    await t.db.tenant(empty, async (tx) => {
      expect(await upgradeDefaultReports(tx)).toBe(0);
      expect(await heldGraphFence(tx)).toBeUndefined();
      expect(await tx.select().from(schema.reports)).toEqual([]);
    });
  });

  it('defers a busy workspace and concurrent retries produce one update and audit', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const old = PRE_SHARED_HOME_REPORTS['active-weekly'][0];
    if (!old) throw new Error('missing old default');
    for (const id of [ws, other])
      await t.db.tenant(id, (tx) => tx.insert(schema.reports).values(stock('active-weekly', old)));
    await t.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx, 'shared');
      expect(await t.db.tenant(ws, upgradeDefaultReports)).toBe(0);
      expect((await tx.select().from(schema.reports))[0]?.sql).toBe(old.sql);
      expect(await tx.select().from(schema.auditEvents)).toEqual([]);
    });
    const results = await Promise.all([
      t.db.tenant(ws, upgradeDefaultReports),
      t.db.tenant(ws, upgradeDefaultReports),
    ]);
    expect(results.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await t.db.tenant(ws, upgradeDefaultReports)).toBe(0);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents))).toHaveLength(1);
    await t.db.tenant(other, async (tx) => {
      expect((await tx.select().from(schema.reports))[0]?.sql).toBe(old.sql);
      expect(await tx.select().from(schema.auditEvents)).toEqual([]);
    });
  });
});
