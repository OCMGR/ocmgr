import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  addToSegment,
  applyLabelAssertions,
  bulkUnmerge,
  createSegment,
  createTag,
  mergeMembers,
  recomputeProfiles,
  redactMember,
  setCustomField,
  splitMemberIdentity,
  tagMember,
  undoGroup,
  unmergeLink,
} from '../src/index.js';

/**
 * The app and Postgres usually run on two machines, so their clocks differ.
 * A merge and an undo take their time from the database, as the memberships
 * and labels around them do. These tests move the app's clock and check that
 * nothing changes.
 */

const by = userActor;
const RealDate = Date;
const sm = schema.segmentMemberships;
const undoOptions = {
  by,
  allowPinned: true,
  allowRelink: true,
  reason: 'different people',
};

/** `step` moves the app's clock on at every reading, so two readings differ. */
function clock(off: number, step = 0) {
  let extra = 0;
  const read = () => {
    extra += step;
    return RealDate.now() + off + extra;
  };
  vi.stubGlobal(
    'Date',
    class extends RealDate {
      constructor(...args: unknown[]) {
        super(...((args.length ? args : [read()]) as [number]));
      }
      static override now() {
        return read();
      }
    },
  );
  onTestFinished(() => void vi.unstubAllGlobals());
}

const tagged = {
  filter: { field: 'contact.tags' as const, op: 'any_of' as const, value: ['attended'] },
};
const single = {
  filter: { field: 'contact.identity_count' as const, op: 'eq' as const, value: 1 },
};

describe.skipIf(databaseUrl() === null)('merges and undos when the clocks differ', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase();
  });

  afterAll(async () => {
    await t?.close();
  });

  async function pair(recent = false) {
    const ws = await seedWorkspace(t.system);
    const run = <T>(f: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, f);
    const { a, b, connection } = await run(async (tx) => {
      const connection = await seedConnection(tx);
      const options = recent ? {} : { memberCreatedAt: new Date('2020-01-01T00:00:00Z') };
      const x = await seedIdentity(tx, connection, { ...options, externalId: 'x' });
      const y = await seedIdentity(tx, connection, { ...options, externalId: 'y' });
      const [a, b] = x.memberId < y.memberId ? [x, y] : [y, x];
      await recomputeProfiles(tx, [a.memberId, b.memberId]);
      return { a, b, connection };
    });

    const merge = () =>
      run((tx) =>
        mergeMembers(tx, {
          memberId: a.memberId,
          otherMemberId: b.memberId,
          actor: by,
          reason: 'same person',
        }),
      );
    const undo = (id: string) => run((tx) => unmergeLink(tx, id, undoOptions));
    const split = () =>
      run((tx) =>
        splitMemberIdentity(tx, b.id, { by, allowPinned: true, reason: 'different people' }),
      );
    const bulk = () =>
      run((tx) => bulkUnmerge(tx, { ...undoOptions, filter: { connectionId: connection } }));
    const home = () => run((tx) => memberOf(tx, b.id));
    const memberships = () => run((tx) => tx.select().from(sm));
    const open = async (memberId: string) =>
      (await memberships()).filter((r) => r.memberId === memberId && r.leftAt === null);
    return { ws, run, a, b, connection, merge, undo, split, bulk, home, memberships, open };
  }

  type Pair = Awaited<ReturnType<typeof pair>>;

  async function filter(p: Pair) {
    await p.run(async (tx) => {
      await createTag(tx, { name: 'attended' });
      await createSegment(tx, { name: 'Beta', definition: tagged });
    });
  }

  /** The second person is in one segment by hand and in one by its filter. */
  async function bothReasons(p: Pair) {
    await filter(p);
    await p.run(async (tx) => {
      await createSegment(tx, { name: 'Manual' });
      await addToSegment(tx, { segment: 'Manual', memberIds: [p.b.memberId] });
      await tagMember(tx, { memberId: p.b.memberId, tag: 'attended' });
    });
  }

  const erase = (p: Pair, memberId: string) =>
    redactMember(t.db, p.ws, { memberId, actor: by, reason: 'erasure request' });

  it('closes a filter membership after it opened, on erasure', async () => {
    clock(3_000);
    const p = await pair();
    await filter(p);
    await p.run((tx) => tagMember(tx, { memberId: p.b.memberId, tag: 'attended' }));

    await erase(p, p.b.memberId);

    const [row, ...rest] = await p.memberships();
    expect(rest).toEqual([]);
    expect(row?.leftReason).toMatchObject({ by: 'redacted' });
    expect(row?.leftAt?.getTime()).toBeGreaterThanOrEqual(row?.enteredAt.getTime() as number);
  });

  it('erases labels written while the other person was part of the member', async () => {
    clock(3_000);
    const p = await pair();
    await p.run((tx) => createSegment(tx, { name: 'Manual' }));
    const merged = await p.merge();
    expect(merged.memberId).toBe(p.a.memberId);

    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.b.memberId, tag: 'during' });
      await addToSegment(tx, { segment: 'Manual', memberIds: [p.b.memberId] });
      await setCustomField(tx, { memberId: p.b.memberId, field: 'plan', value: 'during' });
      await applyLabelAssertions(
        tx,
        [{ kind: 'tag', externalId: 'b', key: 'imported' }],
        new Map([['b', p.b.id]]),
      );
    });

    await p.undo(merged.linkId as string);
    const other = await p.home();
    expect(other).not.toBe(p.a.memberId);
    await erase(p, other);

    const left = await p.run(async (tx) => ({
      tags: await tx
        .select({ id: schema.memberTags.tagId })
        .from(schema.memberTags)
        .where(eq(schema.memberTags.memberId, p.a.memberId)),
      segments: await tx
        .select({ id: schema.segmentMembers.segmentId })
        .from(schema.segmentMembers)
        .where(eq(schema.segmentMembers.memberId, p.a.memberId)),
      values: await tx
        .select({ value: schema.memberCustomValues.value })
        .from(schema.memberCustomValues)
        .where(eq(schema.memberCustomValues.memberId, p.a.memberId)),
    }));
    expect(left).toEqual({ tags: [], segments: [], values: [] });
  });

  /**
   * Waits after the undo has chosen its time and before it stores the removal.
   * It sends no extra query on the transaction's connection.
   */
  function slowRemoval(tx: TenantTx): TenantTx {
    let paused = false;
    return new Proxy(tx, {
      get(target, property, receiver) {
        if (property !== 'update') return Reflect.get(target, property, receiver);
        return (table: unknown) => {
          if (!paused && table === schema.links) {
            paused = true;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
          }
          return Reflect.apply(target.update, target, [table]);
        };
      },
    });
  }

  it.each(['undo', 'split'] as const)(
    'erases what a slow %s wrote about the other person',
    async (how) => {
      const p = await pair();
      const merged = await p.merge();
      const segment = await p.run((tx) =>
        createSegment(tx, { name: 'Single', definition: single }),
      );

      await p.run(async (tx) => {
        const slow = slowRemoval(tx);
        if (how === 'undo') await unmergeLink(slow, merged.linkId as string, undoOptions);
        else
          await splitMemberIdentity(slow, p.b.id, {
            by,
            reason: 'different people',
            allowPinned: true,
          });
      });

      const change = async () => {
        const rows = await p.run((tx) =>
          tx
            .select({ change: sm.change })
            .from(sm)
            .where(
              and(eq(sm.memberId, p.a.memberId), eq(sm.segmentId, segment.id), isNull(sm.leftAt)),
            ),
        );
        expect(rows).toHaveLength(1);
        return rows[0]?.change;
      };
      expect(await change()).toMatchObject({ field: 'contact.identity_count', from: 2, to: 1 });
      await erase(p, await p.home());
      expect(await change()).toBeNull();
    },
  );

  it('keeps the member that was there first when a bulk undo is reversed', async () => {
    clock(-3_000);
    const p = await pair(true);
    const merged = await p.merge();
    expect(merged.memberId).toBe(p.a.memberId);

    const undone = await p.bulk();
    expect(undone.removed).toBe(1);
    expect(await p.home()).not.toBe(p.a.memberId);

    const restored = await p.run((tx) =>
      undoGroup(tx, undone.groupId as string, { by, reason: 'restore' }),
    );
    expect(restored.relinked).toBe(1);
    expect(await p.home()).toBe(p.a.memberId);
  });

  it('shows a merge made just before in the preview of a bulk undo', async () => {
    clock(3_000);
    const p = await pair();
    await p.merge();

    const preview = await p.run((tx) =>
      bulkUnmerge(tx, { ...undoOptions, filter: { connectionId: p.connection }, dryRun: true }),
    );
    expect(preview.selected).toBe(1);
    expect(preview.preview).toHaveLength(1);
  });

  it('gives a merge and the memberships it moves one time', async () => {
    clock(-3_000, 5);
    const p = await pair();
    await bothReasons(p);
    const merged = await p.merge();

    const [edge] = await p.run((tx) =>
      tx
        .select()
        .from(schema.links)
        .where(eq(schema.links.id, merged.linkId as string)),
    );
    const arrived = await p.open(p.a.memberId);
    expect(arrived).toHaveLength(2);
    for (const row of arrived) expect(row.enteredAt).toEqual(edge?.createdAt);
  });

  it.each(['undo', 'split'] as const)(
    'gives the memberships that go back on %s one time',
    async (how) => {
      clock(3_000, 5);
      const p = await pair();
      await bothReasons(p);
      const merged = await p.merge();
      if (how === 'undo') await p.undo(merged.linkId as string);
      else await p.split();

      const arrived = await p.open(await p.home());
      expect(arrived.map((r) => r.kind).sort()).toEqual(['explicit', 'filter']);
      expect(arrived[0]?.enteredAt).toEqual(arrived[1]?.enteredAt);

      const departed = (await p.memberships()).filter(
        (r) => r.memberId === p.a.memberId && r.leftAt !== null,
      );
      expect(departed).toHaveLength(2);
      for (const row of departed) expect(row.leftAt).toEqual(arrived[0]?.enteredAt);
    },
  );

  it('gives a bulk undo one time, and its reversal one time', async () => {
    clock(3_000, 5);
    const p = await pair();
    await bothReasons(p);
    const merged = await p.merge();
    const undone = await p.bulk();

    const [original] = await p.run((tx) =>
      tx
        .select()
        .from(schema.links)
        .where(eq(schema.links.id, merged.linkId as string)),
    );
    const returned = await p.open(await p.home());
    expect(returned).toHaveLength(2);
    for (const row of returned) expect(row.enteredAt).toEqual(original?.removedAt);

    await p.run((tx) => undoGroup(tx, undone.groupId as string, { by, reason: 'restore' }));
    const [replacement] = await p.run((tx) =>
      tx.select().from(schema.links).where(isNull(schema.links.removedAt)),
    );
    const arrived = await p.open(p.a.memberId);
    expect(arrived).toHaveLength(2);
    for (const row of arrived) expect(row.enteredAt).toEqual(replacement?.createdAt);
  });
});
