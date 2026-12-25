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
import { directContext } from '../src/context.js';
import { resolve_review_item, resolve_review_items } from '../src/tools/identity.js';

it('refuses a review item repeated with another UUID spelling at the tool boundary', () => {
  const id = 'abcdefab-1234-4123-8123-abcdefabcdef';
  expect(
    resolve_review_items.input.safeParse({ ids: [id, id.toUpperCase()], decision: 'merge' })
      .success,
  ).toBe(false);
});

describe.skipIf(databaseUrl() === null)('batch review tools', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('relabels once for the union after commit and never for previews or a retry', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const ids = await t.db.tenant(workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      const people = [
        await seedIdentity(tx, connection),
        await seedIdentity(tx, connection),
        await seedIdentity(tx, connection),
      ];
      const ids: string[] = [];
      for (const b of people.slice(1)) {
        const [aId, bId] = [people[0]?.id as string, b.id].sort() as [string, string];
        const [row] = await tx
          .insert(schema.reviewItems)
          .values({
            aIdentityId: aId,
            bIdentityId: bId,
            score: 0.96,
            logit: 2,
            breakdown: { tier: 'probabilistic', signals: [], anchors: [] },
          })
          .returning({ id: schema.reviewItems.id });
        ids.push(row?.id as string);
      }
      return ids;
    });
    const relabelled: string[][] = [];
    const ctx = directContext({
      db: t.db,
      workspaceId,
      writeEnabled: true,
      relabel: async (ids) => {
        // A separate transaction can see the committed graph by the callback.
        const active = await t.db.tenant(workspaceId, (tx) =>
          tx.select({ status: schema.members.status }).from(schema.members),
        );
        expect(active.filter((row) => row.status === 'active')).toHaveLength(1);
        relabelled.push([...ids]);
      },
    });
    await resolve_review_item.handler(ctx, {
      id: ids[0] as string,
      decision: 'merge',
      dry_run: true,
    });
    const dry = resolve_review_items.output.parse(
      await resolve_review_items.handler(ctx, { ids, decision: 'merge', dry_run: true }),
    );
    expect(dry.preview).toHaveLength(2);
    expect(dry.groupId).toBeUndefined();
    expect(relabelled).toEqual([]);
    const live = resolve_review_items.output.parse(
      await resolve_review_items.handler(ctx, { ids, decision: 'merge' }),
    );
    expect(live.decided).toHaveLength(2);
    expect(live.refused).toEqual([]);
    expect(live.memberIdsChanged).toHaveLength(3);
    expect(relabelled).toEqual([live.memberIdsChanged]);
    const repeat = resolve_review_items.output.parse(
      await resolve_review_items.handler(ctx, { ids, decision: 'merge' }),
    );
    expect(repeat.decided.every((row) => row.alreadyDecided)).toBe(true);
    expect(relabelled).toHaveLength(1);
  });
});
