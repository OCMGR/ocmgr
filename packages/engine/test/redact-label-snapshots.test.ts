/**
 * Erasure of the label copies the audit log keeps.
 *
 * A split records the tag, segment and field names it did not carry; a batch
 * merge records every move's conflicting values on one row. Erasing one
 * person blanks what is theirs and leaves everybody else's entries alone.
 */
import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('erasure of audit label snapshots', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('blanks labels_not_carried rows naming the erased member on either side', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      const splitOff = randomUUID();
      const rows = await tx
        .insert(schema.auditEvents)
        .values([
          {
            action: 'member.labels_not_carried',
            actorType: 'system',
            subjects: { memberId: splitOff, from: member.memberId },
            after: { tags: ['Private tag'], segments: ['Private segment'], customFields: ['x'] },
            reason: 'a split does not divide labels',
          },
          {
            action: 'member.labels_not_carried',
            actorType: 'system',
            subjects: { memberId: member.memberId, from: randomUUID() },
            after: { tags: ['Other private tag'], segments: [], customFields: [] },
            reason: 'a split does not divide labels',
          },
          {
            action: 'member.labels_not_carried',
            actorType: 'system',
            subjects: { memberId: randomUUID(), from: randomUUID() },
            after: { tags: ['Bystander tag'], segments: [], customFields: [] },
            reason: 'a split does not divide labels',
          },
        ])
        .returning();
      return { memberId: member.memberId, rows };
    });

    await redactMember(t.db, ws, { memberId: seeded.memberId, reason: 'Erase' });

    const audit = await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
    const byId = new Map(audit.map((row) => [row.id, row]));
    for (const original of seeded.rows.slice(0, 2)) {
      expect(byId.get(original.id)).toMatchObject({
        before: null,
        after: null,
        reason: null,
        subjects: original.subjects,
      });
    }
    const bystander = seeded.rows[2];
    expect(byId.get(bystander?.id ?? '')).toMatchObject({
      after: bystander?.after,
      reason: bystander?.reason,
    });
  });

  it("removes only the erased member's moves from a multi-move labels_adopted row", async () => {
    const ws = await seedWorkspace(t.system);
    const otherFrom = randomUUID();
    const otherTo = randomUUID();
    const segmentId = randomUUID();
    const fieldId = randomUUID();
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      const loser = randomUUID();
      await tx.insert(schema.members).values({
        id: loser,
        status: 'tombstone',
        mergedInto: member.memberId,
      });
      const [row] = await tx
        .insert(schema.auditEvents)
        .values({
          action: 'member.labels_adopted',
          actorType: 'system',
          subjects: {
            moves: [
              { from: loser, to: member.memberId },
              { from: otherFrom, to: otherTo },
            ],
          },
          after: {
            tags: 3,
            segments: 1,
            customValues: 2,
            statusesKept: [
              {
                from: loser,
                to: member.memberId,
                segment_id: segmentId,
                survivor: 'A',
                loser: 'B',
              },
              {
                from: otherFrom,
                to: otherTo,
                segment_id: segmentId,
                survivor: 'Keep',
                loser: 'Me',
              },
              // Written before entries named their move: whose it is cannot be told.
              { segment_id: segmentId, survivor: 'Legacy', loser: 'Unattributed' },
            ],
            kept: [
              { from: loser, to: member.memberId, fieldId, survivor: 'Private', loser: 'Gone' },
              { from: otherFrom, to: otherTo, fieldId, survivor: 'Other', loser: 'Stays' },
            ],
          },
          reason: 'labels follow the member that kept the identities',
        })
        .returning();
      return { memberId: member.memberId, row };
    });

    await redactMember(t.db, ws, { memberId: seeded.memberId, reason: 'Erase' });
    // Idempotent: a retry finds nothing further to remove.
    await redactMember(t.db, ws, { memberId: seeded.memberId, reason: 'Retry' });

    const audit = await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
    const row = audit.find((r) => r.id === seeded.row?.id);
    expect(row?.subjects).toEqual(seeded.row?.subjects);
    expect(row?.reason).toBe('labels follow the member that kept the identities');
    expect(row?.after).toEqual({
      tags: 3,
      segments: 1,
      customValues: 2,
      statusesKept: [
        { from: otherFrom, to: otherTo, segment_id: segmentId, survivor: 'Keep', loser: 'Me' },
      ],
      kept: [{ from: otherFrom, to: otherTo, fieldId, survivor: 'Other', loser: 'Stays' }],
    });
  });
});
