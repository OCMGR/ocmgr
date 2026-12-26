import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedChildWorkspace,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getUsage } from '../src/usage.js';

const now = new Date('2026-12-04T12:00:00Z');
describe.skipIf(databaseUrl() === null)('family usage', () => {
  let t: TestDatabase;
  let parent: string, alpha: string, zebra: string, other: string;
  beforeAll(async () => {
    t = await freshDatabase();
    parent = await seedWorkspace(t.system, 'parent', 'Parent');
    zebra = await seedChildWorkspace(t, parent, 'Zebra');
    alpha = await seedChildWorkspace(t, parent, 'Alpha');
    other = await seedWorkspace(t.system);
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
      const usage = await t.db.tenant(ws, (tx) => getUsage(tx, true, now));
      const row = (id: string, name: string, eventsIn: number, eventsOut: number) => ({
        id,
        name,
        current: id === ws,
        eventsIn,
        eventsOut,
      });
      expect(usage.family).toEqual({
        eventsIn: 90,
        eventsOut: 30,
        workspaces: [
          row(parent, 'Parent', 40, 0),
          row(alpha, 'Alpha', 30, 10),
          row(zebra, 'Zebra', 20, 20),
        ],
      });
      expect(usage.months[0]?.totals).toMatchObject({
        events_in: ws === parent ? 40 : 30,
        events_in_backfill: 5000,
      });
      expect(usage.months[1]?.totals.events_in).toBe(1000);
    },
  );

  it('gives no family split to a self-hosted instance or a workspace on its own', async () => {
    const usage = await t.db.tenant(alpha, (tx) => getUsage(tx, false, now));
    expect(usage.family).toBeNull();
    expect(usage.months[0]?.totals.events_in).toBe(30);
    expect((await t.db.tenant(other, (tx) => getUsage(tx, true, now))).family).toBeNull();
  });
});
