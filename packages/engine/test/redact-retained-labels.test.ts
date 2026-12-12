import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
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

describe.skipIf(databaseUrl() === null)('erasure of retained personal label copies', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('clears retired overrides and audit snapshots across merge aliases, preserving other history', async () => {
    const ws = await seedWorkspace(t.system);
    const otherWs = await seedWorkspace(t.system);
    const retiredAt = new Date('2026-08-01T00:00:00Z');
    const alias = randomUUID();
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      const bystander = await seedIdentity(tx, connection);
      await tx.insert(schema.members).values({
        id: alias,
        status: 'tombstone',
        mergedInto: member.memberId,
      });
      await tx.insert(schema.memberProfiles).values(
        [member.memberId, alias, bystander.memberId].map((memberId) => ({
          memberId,
          attrs: { email: 'golden-private@example.com' },
          why: { email: { value: 'golden-private@example.com' } },
        })),
      );
      await tx.insert(schema.profileOverrides).values(
        [member.memberId, alias, bystander.memberId].map((memberId) => ({
          memberId,
          field: 'email' as const,
          value: 'retired-private@example.com',
          actorType: 'user' as const,
          removedAt: retiredAt,
        })),
      );
      const rows = await tx
        .insert(schema.auditEvents)
        .values([
          {
            action: 'segment.member_status_changed',
            actorType: 'user',
            subjects: { memberId: alias, segmentId: randomUUID() },
            before: { status: 'Private old status' },
            after: { status: 'Private new status' },
            reason: 'Private explanation',
          },
          {
            action: 'member.labels_adopted',
            actorType: 'system',
            subjects: { moves: [{ from: alias, to: member.memberId }] },
            after: { kept: [{ survivor: 'Private value', loser: 'Private discarded value' }] },
          },
          {
            action: 'segment.member_status_changed',
            actorType: 'user',
            subjects: { memberId: bystander.memberId },
            after: { status: 'Keep bystander status' },
          },
          {
            action: 'member.merged',
            actorType: 'user',
            subjects: { memberId: member.memberId },
            before: { members: [alias, member.memberId] },
            after: { memberId: member.memberId },
          },
        ])
        .returning();
      return { memberId: member.memberId, bystanderId: bystander.memberId, rows };
    });
    await t.db.tenant(otherWs, (tx) =>
      tx.insert(schema.auditEvents).values({
        action: 'segment.member_status_changed',
        actorType: 'user',
        subjects: { memberId: alias },
        after: { status: 'Keep other workspace status' },
      }),
    );

    const result = await redactMember(t.db, ws, { memberId: seeded.memberId, reason: 'Erase' });
    expect(result.profileOverrides).toBe(2);
    const profiles = await t.db.tenant(ws, (tx) => tx.select().from(schema.memberProfiles));
    for (const row of profiles) {
      if (row.memberId === seeded.bystanderId) {
        expect(row.attrs).toEqual({ email: 'golden-private@example.com' });
      } else {
        expect(row.attrs).toEqual({});
        expect(row.why).toEqual({});
      }
    }
    const overrides = await t.db.tenant(ws, (tx) => tx.select().from(schema.profileOverrides));
    for (const row of overrides) {
      expect(row.value).toBe(
        row.memberId === seeded.bystanderId ? 'retired-private@example.com' : '',
      );
      expect(row.removedAt).toEqual(retiredAt);
    }
    const audit = await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
    for (const original of seeded.rows.slice(0, 2)) {
      const erased = audit.find((row) => row.id === original.id);
      expect(erased).toMatchObject({
        before: null,
        after: null,
        reason: null,
        subjects: original.subjects,
      });
    }
    for (const original of seeded.rows.slice(2)) {
      const retained = audit.find((row) => row.id === original.id);
      expect(retained).toMatchObject({
        before: original.before,
        after: original.after,
        subjects: original.subjects,
      });
    }
    expect(
      (await t.db.tenant(otherWs, (tx) => tx.select().from(schema.auditEvents)))[0]?.after,
    ).toEqual({
      status: 'Keep other workspace status',
    });
    expect(
      (await redactMember(t.db, ws, { memberId: seeded.memberId, reason: 'Retry' }))
        .profileOverrides,
    ).toBe(0);
    expect(
      await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.members).where(eq(schema.members.id, alias)),
      ),
    ).toHaveLength(1);
  });
});
