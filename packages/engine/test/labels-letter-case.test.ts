/**
 * Postgres decides which label names are the same, through the unique index on
 * lower(name). JavaScript lower-cases some letters differently: "İ" becomes two
 * characters, and a capital sigma that ends a word becomes "ς". A lookup that
 * asked JavaScript missed the existing row, and createTag then retried without
 * end inside a transaction that holds the workspace's exclusive fence.
 */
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
import {
  applyLabelAssertions,
  createSegment,
  createTag,
  getSegment,
  getTag,
  listMembers,
  liveTagNames,
  previewSegment,
  setCustomField,
  tagMember,
} from '../src/index.js';

describe.skipIf(databaseUrl() === null)('label names in letters that lower-case oddly', () => {
  let t: TestDatabase;
  let ws: string;
  let memberId: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    memberId = await t.db.tenant(
      ws,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx, 'github'))).memberId,
    );
  });

  afterAll(async () => {
    await t?.close();
  });

  it.each(['İstanbul', 'ΟΔΟΣ', 'ÉQUIPE, 2026'])('finds and reuses %s', async (name) => {
    const made = await t.db.tenant(ws, (tx) => createTag(tx, { name }));
    const again = await t.db.tenant(ws, async (tx) => {
      // The old retry loop would otherwise hang the test run.
      await tx.execute(`set local transaction_timeout = '5s'`);
      return createTag(tx, { name });
    });
    expect(again).toMatchObject({ id: made.id, created: false });

    const segment = await t.db.tenant(ws, (tx) => createSegment(tx, { name }));
    await t.db.tenant(ws, async (tx) => {
      expect((await getTag(tx, name)).id).toBe(made.id);
      expect((await getSegment(tx, name)).id).toBe(segment.id);
      expect(await liveTagNames(tx, [name, 'nobody'])).toEqual(new Set([name]));
      await tagMember(tx, { memberId, tag: name });
      expect((await listMembers(tx, { tags: [name] })).members.map((m) => m.memberId)).toEqual([
        memberId,
      ]);
      const field = name.replace(/\W+\d+$/u, '');
      await setCustomField(tx, { memberId, field, value: 'yes' });
      expect(
        (
          await previewSegment(tx, {
            filter: { all: [{ field: `contact.custom.${field}`, op: 'is', value: 'yes' }] },
          })
        ).count,
      ).toBe(1);
    });
    expect(
      (await t.db.tenant(ws, (tx) => tx.select().from(schema.tags))).filter((r) => r.name === name),
    ).toHaveLength(1);
  });

  it('saves a filter with the tag and the segment that Postgres finds by name', async () => {
    await t.db.tenant(ws, async (tx) => {
      // One name to JavaScript and two to the unique index.
      const names = ['İzmir', 'i\u0307zmir'];
      const { rows } = await tx.execute<{ n: number }>(
        `select count(distinct lower(n))::int as n from unnest(array['${names.join("','")}']) n`,
      );
      const ids: string[] = [];
      for (const name of names) ids.push((await createTag(tx, { name })).id);
      expect(new Set(ids).size).toBe(rows[0]?.n);
      for (const [index, name] of names.entries()) {
        const saved = await createSegment(tx, {
          name: `Filter ${index}`,
          definition: { filter: { all: [{ field: 'contact.tags', op: 'any_of', value: [name] }] } },
        });
        expect(JSON.stringify(saved.definition)).toContain(ids[index]);
      }
    });
  });

  it('imports each label to its own segment and tag', async () => {
    await t.db.tenant(ws, async (tx) => {
      const names = ['İmport', 'i\u0307mport'];
      const connectionId = await seedConnection(tx, 'csv');
      const people = [await seedIdentity(tx, connectionId), await seedIdentity(tx, connectionId)];
      await applyLabelAssertions(
        tx,
        people.flatMap((_, i) =>
          (['tag', 'segment'] as const).map((kind) => ({
            externalId: `p${i}`,
            kind,
            key: names[i] as string,
          })),
        ),
        new Map(people.map((p, i) => [`p${i}`, p.id])),
      );
      for (const [i, name] of names.entries()) {
        const { members } = await listMembers(tx, { tags: [name] });
        expect(members.map((m) => m.memberId)).toContain(people[i]?.memberId);
        const { rows } = await tx.execute<{ name: string }>(
          `select s.name from segment_members sm join segments s on s.id = sm.segment_id
            where sm.member_id = '${people[i]?.memberId}'`,
        );
        const found = await getSegment(tx, name);
        expect(rows.map((r) => r.name)).toEqual([found.name]);
      }
    });
  });
});
