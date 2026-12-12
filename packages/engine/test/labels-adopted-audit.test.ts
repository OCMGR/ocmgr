/**
 * `member.labels_adopted` records every effect of a label move.
 *
 * A merge whose only effect on labels is a custom-value clash deletes the
 * loser's value and keeps the survivor's. That is a change somebody may want
 * to undo, so it is written down like any other: the audit row names the
 * field and the pair, and (for a merge) quotes the kept and discarded values.
 * An erasure's restoration writes ids and counts only.
 */
import { adoptMemberLabels, schema } from '@ocmgr/db';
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
import { setCustomField } from '../src/labels.js';

describe.skipIf(databaseUrl() === null)('member.labels_adopted for a clash alone', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  async function clashing() {
    const ws = await seedWorkspace(t.system);
    const pair = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const a = await seedIdentity(tx, c);
      const b = await seedIdentity(tx, c);
      await setCustomField(tx, { memberId: a.memberId, field: 'city', value: 'London' });
      await setCustomField(tx, { memberId: b.memberId, field: 'city', value: 'Paris' });
      return { from: a.memberId, to: b.memberId };
    });
    return { ws, ...pair };
  }

  const adopted = (ws: string) =>
    t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.labels_adopted')),
    );

  it('a merge whose only effect is a discarded value writes the audit row', async () => {
    const f = await clashing();
    const result = await t.db.tenant(f.ws, (tx) =>
      adoptMemberLabels(tx, [{ from: f.from, to: f.to }], new Date()),
    );
    expect(result).toMatchObject({ tags: 0, segments: 0, customValues: 0 });
    expect(result.customValuesKept).toHaveLength(1);
    const rows = await adopted(f.ws);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.subjects).toMatchObject({ moves: [{ from: f.from, to: f.to }] });
    expect(rows[0]?.after).toMatchObject({
      tags: 0,
      segments: 0,
      customValues: 0,
      kept: [{ from: f.from, to: f.to, survivor: 'Paris', loser: 'London' }],
    });
    // The loser's value is gone, and that is the only place it is recorded.
    await t.db.tenant(f.ws, async (tx) => {
      const left = await tx
        .select({ value: schema.memberCustomValues.value })
        .from(schema.memberCustomValues)
        .where(eq(schema.memberCustomValues.memberId, f.from));
      expect(left).toEqual([]);
    });
  });

  it('an erasure-style move records the clash by ids and counts only', async () => {
    const f = await clashing();
    await t.db.tenant(f.ws, async (tx) => {
      const [field] = await tx
        .select({ id: schema.customFields.id })
        .from(schema.customFields)
        .where(eq(schema.customFields.key, 'city'));
      await adoptMemberLabels(
        tx,
        [
          {
            from: f.from,
            to: f.to,
            only: { tags: [], segments: [], customFields: [field?.id as string], notes: [] },
          },
        ],
        new Date(),
        { quoteClashes: false },
      );
    });
    const rows = await adopted(f.ws);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]?.after)).not.toContain('London');
    expect(JSON.stringify(rows[0]?.after)).not.toContain('Paris');
    expect((rows[0]?.after as { kept?: unknown[] } | undefined)?.kept).toHaveLength(1);
  });
});
