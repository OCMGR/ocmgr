import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  addToSegment,
  createSegment,
  listSegments,
  tagMember,
  updateSegment,
} from '../src/labels.js';

describe.skipIf(databaseUrl() === null)('Home segment pins', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });
  it('caps pins at six, can unpin, and leaves staff out of count and movement', async () => {
    const ids = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection);
      const staff = await seedIdentity(tx, connection);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      const ids: string[] = [];
      for (let i = 0; i < 7; i++) ids.push((await createSegment(tx, { name: `Audience ${i}` })).id);
      await addToSegment(tx, {
        segment: ids[0] as string,
        memberIds: [person.memberId, staff.memberId],
      });
      for (const id of ids.slice(0, 6)) await updateSegment(tx, { segment: id, pinned: true });
      const pins = await listSegments(tx, { pinned: true });
      expect(pins.total).toBe(6);
      expect(pins.segments[0]).toMatchObject({
        pinned: true,
        memberCount: 1,
        explicitCount: 1,
        enteredLast7d: 1,
      });
      return ids;
    });
    await expect(
      t.db.tenant(ws, (tx) => updateSegment(tx, { segment: ids[6] as string, pinned: true })),
    ).rejects.toThrow(/six/);
    await t.db.tenant(ws, async (tx) => {
      await updateSegment(tx, { segment: ids[0] as string, pinned: false });
      await updateSegment(tx, { segment: ids[6] as string, pinned: true });
      expect((await listSegments(tx, { pinned: true })).total).toBe(6);
    });
  });
});
