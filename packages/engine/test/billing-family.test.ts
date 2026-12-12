import { createBillingWriter, readUsageLimit } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedBillingChild,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getWorkspaceSettings, setWorkspaceSettings } from '../src/team.js';
import { getUsage } from '../src/usage.js';
import { notifyUsageThresholds } from '../src/usage-alerts.js';

const now = new Date('2026-12-04T12:00:00Z');
describe.skipIf(databaseUrl() === null)('family usage', () => {
  let t: TestDatabase;
  let parent: string, alpha: string, zebra: string, other: string;
  beforeAll(async () => {
    t = await freshDatabase();
    parent = await seedWorkspace(t.system, 'parent', 'Parent');
    zebra = await seedBillingChild(t, parent, 'Zebra');
    alpha = await seedBillingChild(t, parent, 'Alpha');
    other = await seedWorkspace(t.system);
    await createBillingWriter(t.pool, { mode: 'polar' }).writePlan(parent, {
      tier: 'pro',
      status: 'active',
      includedEvents: 100,
    });
    await t.superuser.query(
      'update workspace_settings set usage_cap_events=20, usage_alert_fraction=0.5 where workspace_id=$1',
      [parent],
    );
    await t.superuser.query(
      'update workspace_settings set usage_cap_events=999, usage_alert_fraction=0.9, plan_included_events=null where workspace_id=$1',
      [alpha],
    );
    for (const [id, incoming, outgoing] of [
      [parent, 40, 0],
      [alpha, 30, 10],
      [zebra, 20, 20],
      [other, 999, 999],
    ]) {
      await t.superuser.query(
        "insert into usage_days(workspace_id,day,metric,count) values ($1,'2026-12-03','events_in',$2), ($1,'2026-12-03','events_out',$3), ($1,'2026-11-30','events_in',1000), ($1,'2026-12-03','events_in_backfill',5000)",
        [id, incoming, outgoing],
      );
    }
  });
  afterAll(async () => {
    await t?.close();
  });
  it.each(['parent', 'child'])(
    '%s sees the month’s ordered family split, with its own top-level counts',
    async (view) => {
      const ws = view === 'parent' ? parent : alpha;
      const usage = await t.db.tenant(ws, (tx) => getUsage(tx, 'polar', now));
      expect(usage.family).toEqual({
        billingWorkspaceId: parent,
        billingWorkspaceName: 'Parent',
        eventsIn: 90,
        eventsOut: 30,
        workspaces: [
          {
            id: parent,
            name: 'Parent',
            holdsPlan: true,
            current: ws === parent,
            eventsIn: 40,
            eventsOut: 0,
          },
          {
            id: alpha,
            name: 'Alpha',
            holdsPlan: false,
            current: ws === alpha,
            eventsIn: 30,
            eventsOut: 10,
          },
          {
            id: zebra,
            name: 'Zebra',
            holdsPlan: false,
            current: false,
            eventsIn: 20,
            eventsOut: 20,
          },
        ],
      });
      expect(usage.months[0]?.totals.events_in).toBe(ws === parent ? 40 : 30);
      expect(usage).toMatchObject({
        state: 'capped',
        included_events: 100,
        cap_events: 20,
        alert_fraction: 0.5,
        allowance: 'known',
        tier: 'pro',
        months: [{ estimated_billable_events: 20 }, { estimated_billable_events: 2900 }],
      });
      expect(usage.allowance_note).toBeUndefined();
      expect(await t.db.tenant(ws, (tx) => readUsageLimit(tx, 'polar', now))).toMatchObject({
        used: 120,
        included: 100,
        cap: 20,
        state: 'capped',
      });
    },
  );
  it('reports the effective usage policy in child settings, including a cleared cap', async () => {
    const settings = () => t.db.tenant(alpha, (tx) => getWorkspaceSettings(tx, 'polar'));
    expect(await settings()).toMatchObject({ usageCapEvents: 20, usageAlertFraction: 0.5 });
    await t.db.tenant(parent, (tx) => setWorkspaceSettings(tx, { usageCapEvents: null }, 'polar'));
    try {
      expect(await settings()).toMatchObject({ usageCapEvents: null, usageAlertFraction: 0.5 });
    } finally {
      await t.db.tenant(parent, (tx) => setWorkspaceSettings(tx, { usageCapEvents: 20 }, 'polar'));
    }
  });

  it('claims alerts once for the root, even when children trigger concurrent evaluations', async () => {
    const notify = vi.fn();
    const counts = await Promise.all(
      [parent, alpha, zebra].map((ws) => notifyUsageThresholds(t.db, ws, 'polar', notify, now)),
    );
    expect(counts.reduce((a, b) => a + b, 0)).toBe(2);
    expect(notify.mock.calls.map(([alert]) => alert)).toEqual(
      expect.arrayContaining([
        { workspaceId: parent, month: '2026-12', threshold: 'warning', cap: 20, overage: 20 },
        { workspaceId: parent, month: '2026-12', threshold: 'cap', cap: 20, overage: 20 },
      ]),
    );
    expect(
      (await t.superuser.query("select workspace_id from audit_events where action='usage.alert'"))
        .rows,
    ).toEqual([{ workspace_id: parent }, { workspace_id: parent }]);
  });
  it('leaves monthly threshold alerts available after a lapsed plan resumes', async () => {
    // This unrelated workspace already has usage well beyond its positive cap.
    await createBillingWriter(t.pool, { mode: 'polar' }).writePlan(other, {
      tier: 'pro',
      status: 'canceled',
      includedEvents: 100,
      endsAt: new Date('2026-10-01T00:00:00Z'),
    });
    await t.superuser.query(
      'update workspace_settings set usage_cap_events=20 where workspace_id=$1',
      [other],
    );
    const notify = vi.fn();
    expect(await t.db.tenant(other, (tx) => readUsageLimit(tx, 'polar', now))).toMatchObject({
      pausedBy: 'plan_lapsed',
      cap: 20,
      used: 1998,
    });
    expect(await notifyUsageThresholds(t.db, other, 'polar', notify, now)).toBe(0);
    expect(notify).not.toHaveBeenCalled();
    await t.superuser.query(
      "update workspace_settings set plan_status='active', plan_ends_at=null where workspace_id=$1",
      [other],
    );
    expect(await notifyUsageThresholds(t.db, other, 'polar', notify, now)).toBe(2);
  });
  it('self-host reports counts only and an unrelated root has no family', async () => {
    const usage = await t.db.tenant(alpha, (tx) => getUsage(tx, 'off', now));
    expect(usage.family).toBeNull();
    expect(usage.state).toBeUndefined();
    expect(usage.months[0]?.totals.events_in).toBe(30);
    expect(await t.db.tenant(alpha, (tx) => readUsageLimit(tx, 'off', now))).toBeNull();
    expect(await notifyUsageThresholds(t.db, alpha, 'off', vi.fn(), now)).toBe(0);
    expect((await t.db.tenant(other, (tx) => getUsage(tx, 'polar', now))).family).toBeNull();
  });
  it.each([{ usageCapEvents: 10 }, { usageCapEvents: null }, { usageAlertFraction: 0.7 }])(
    'refuses a child policy edit %j at the shared engine boundary',
    async (input) => {
      await expect(
        t.db.tenant(alpha, (tx) => setWorkspaceSettings(tx, input, 'polar')),
      ).rejects.toMatchObject({ code: 'CONFLICT', message: 'Usage limits are set on Parent.' });
    },
  );
  it('uses the root’s unknown-allowance note even when the child has an allowance', async () => {
    await t.superuser.query(
      'update workspace_settings set plan_included_events=null where workspace_id=$1',
      [parent],
    );
    await t.superuser.query(
      'update workspace_settings set plan_included_events=999 where workspace_id=$1',
      [alpha],
    );
    try {
      const usage = await t.db.tenant(alpha, (tx) => getUsage(tx, 'polar', now));
      expect(usage).toMatchObject({
        included_events: null,
        cap_events: 20,
        allowance: 'unknown',
        state: 'open',
        allowance_note: expect.stringContaining('not been read from Polar'),
        months: [{ estimated_billable_events: null }, { estimated_billable_events: null }],
      });
    } finally {
      await t.superuser.query(
        'update workspace_settings set plan_included_events=100 where workspace_id=$1',
        [parent],
      );
    }
  });
  it('still allows the root to change its policy', async () => {
    await t.db.tenant(parent, (tx) =>
      setWorkspaceSettings(tx, { usageCapEvents: 25, usageAlertFraction: 0.7 }, 'polar'),
    );
    expect(await t.db.tenant(alpha, (tx) => getUsage(tx, 'polar', now))).toMatchObject({
      cap_events: 25,
      alert_fraction: 0.7,
      state: 'open',
    });
  });
});
