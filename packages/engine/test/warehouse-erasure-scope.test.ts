import { scopeOverlaps } from '@ocmgr/db';
import { expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
} from '../../db/test/harness.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import { warehouseErasureScope } from '../src/sinks/warehouse-erasure-scope.js';

it.skipIf(databaseUrl() === null)(
  'closes each mixed holder’s warehouse copies at its twin’s first erasure',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const makeHolder = async (externalId: string) =>
        t.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx, 'github');
          const twin = await seedIdentity(tx, connection, { externalId });
          const live = await seedIdentity(tx, connection);
          await mergeMembers(tx, { memberId: live.memberId, otherMemberId: twin.memberId });
          return { id: await memberOf(tx, live.id), twin: twin.id };
        });
      const original = await t.db.tenant(ws, async (tx) =>
        seedIdentity(tx, await seedConnection(tx, 'github'), { externalId: '70101' }),
      );
      const early = await makeHolder('70101');
      const before = new Date();
      await redactMember(t.db, ws, { memberId: original.memberId, reason: 'First erasure' });
      const afterFirst = new Date(Date.now() + 60_000);
      const read = (ids: string[]) =>
        t.db.tenant(ws, (tx) => warehouseErasureScope(tx, original.memberId, ids));
      const first = await read([original.id, early.twin]);
      expect(scopeOverlaps(first, early.id, before, before)).toBe(true);
      expect(scopeOverlaps(first, early.id, before, afterFirst)).toBe(true);
      expect(scopeOverlaps(first, early.id, afterFirst, afterFirst)).toBe(false);

      // A newly discovered copy is erased later. Replaying the earlier erasure
      // still names its valueless twin, which remains on the first live holder.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(afterFirst);
      const later = await makeHolder('70101');
      const mixed = new Date(afterFirst.getTime() + 60_000);
      vi.setSystemTime(new Date(mixed.getTime() + 60_000));
      await redactMember(t.db, ws, { memberId: original.memberId, reason: 'New source copy' });
      const second = await read([original.id, early.twin, later.twin]);
      expect(second.accounts).toEqual(expect.arrayContaining([early.twin, later.twin]));
      expect(scopeOverlaps(second, early.id, mixed, mixed)).toBe(false);
      expect(scopeOverlaps(second, later.id, mixed, mixed)).toBe(true);
    } finally {
      vi.useRealTimers();
      await t.close();
    }
  },
);
