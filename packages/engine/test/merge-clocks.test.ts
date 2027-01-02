import { lockWorkspace, schema, type TenantTx, unlink } from '@ocmgr/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  addNote,
  addToSegment,
  applyLabelAssertions,
  bulkUnmerge,
  createSegment,
  createTag,
  getSegmentMemberStatus,
  listAudit,
  listSegments,
  mergeMembers,
  recomputeProfiles,
  redactMember,
  removeFromSegment,
  resolveReviewItem,
  resolveReviewItems,
  segmentStatus,
  sendLabelsHome,
  setCustomField,
  setSegmentMemberStatus,
  splitMemberIdentity,
  tagMember,
  tagMembers,
  undoGroup,
  unmergeLink,
  untagMember,
  updateNote,
} from '../src/index.js';

/**
 * The app and Postgres usually run on two machines, so their clocks differ.
 * A merge and an undo take their time from the database, as the memberships
 * and labels around them do. These tests move the app's clock and check that
 * nothing changes.
 */

const by = userActor;
const RealDate = Date;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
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

    const mergeIn = (tx: TenantTx, other = b.memberId, overrideAssertion = false) =>
      mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: other,
        actor: by,
        reason: 'same person',
        overrideAssertion,
      });
    const merge = (other?: string, override?: boolean) => run((tx) => mergeIn(tx, other, override));
    const undo = (id: string, allowRelink = true) =>
      run((tx) => unmergeLink(tx, id, { ...undoOptions, allowRelink }));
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
    /** Each membership that ended did so after it began. */
    const inOrder = async (memberId: string, count = 1) => {
      const ended = (await memberships()).filter((r) => r.memberId === memberId && r.leftAt);
      expect(ended).toHaveLength(count);
      for (const row of ended)
        expect(row.leftAt?.getTime()).toBeGreaterThanOrEqual(row.enteredAt.getTime());
    };
    const status = (memberId: string) =>
      run((tx) => getSegmentMemberStatus(tx, { segment: 'Beta', memberId }));
    const setStatus = (memberId: string, status: string) =>
      run((tx) => setSegmentMemberStatus(tx, { segment: 'Beta', memberId, status }, by));
    const tag = (memberId: string) => run((tx) => tagMember(tx, { memberId, tag: 'attended' }));
    const eventTime = async (topic: string) => {
      const rows = await run((tx) =>
        tx.select().from(schema.outboundEvents).where(eq(schema.outboundEvents.topic, topic)),
      );
      expect(rows).toHaveLength(1);
      return rows[0]?.occurredAt.getTime() as number;
    };
    return {
      ws,
      run,
      a,
      b,
      connection,
      merge,
      mergeIn,
      undo,
      split,
      bulk,
      home,
      memberships,
      open,
      inOrder,
      status,
      setStatus,
      tag,
      eventTime,
    };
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

  it('erases a status written while the other person was part of the member', async () => {
    clock(3_000);
    const p = await pair();
    await filter(p);
    await p.tag(p.a.memberId);
    await pause(200);
    const merged = await p.merge();
    await pause(150);
    await p.setStatus(p.a.memberId, 'written while together');
    await pause(150);
    await p.undo(merged.linkId as string);
    expect((await p.status(p.a.memberId)).status).toBe('written while together');

    await erase(p, await p.home());

    const edits = await p.run((tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'segment.member_status_changed')),
    );
    expect(edits.map((e) => e.after)).toEqual([null]);
    expect(await p.status(p.a.memberId)).toMatchObject({ member: true, status: null });
  });

  it('keeps a status written before the other person came, on their erasure', async () => {
    clock(-3_000);
    const p = await pair();
    await filter(p);
    await p.tag(p.a.memberId);
    await pause(150);
    await p.setStatus(p.a.memberId, 'mine');
    await pause(150);
    const merged = await p.merge();
    await pause(150);
    await p.undo(merged.linkId as string);
    await erase(p, await p.home());
    expect(await p.status(p.a.memberId)).toMatchObject({ status: 'mine' });
  });

  it('keeps a note edited before the other person came, on their erasure', async () => {
    clock(2_000);
    const p = await pair();
    const note = await p.run((tx) =>
      addNote(
        tx,
        {
          targetType: 'member',
          targetId: p.a.memberId,
          requestId: 'before-merge',
          body: 'Only about A',
        },
        by,
      ),
    );
    await p.run((tx) => updateNote(tx, { note_id: note.id, body: 'Still only about A' }, by));
    await pause(250);
    const merged = await p.merge();
    await pause(2_250);
    await p.undo(merged.linkId as string);
    await erase(p, await p.home());

    const [kept] = await p.run((tx) =>
      tx.select().from(schema.notes).where(eq(schema.notes.id, note.id)),
    );
    const revisions = await p.run((tx) =>
      tx.select().from(schema.noteRevisions).where(eq(schema.noteRevisions.noteId, note.id)),
    );
    expect(kept).toMatchObject({ body: 'Still only about A', redactedAt: null });
    expect(revisions.map((r) => r.body)).toEqual(['Only about A']);
  });

  it('takes back an automatic status that only the merged member had earned', async () => {
    clock(3_000);
    const p = await pair();
    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.a.memberId, tag: 'attended' });
      await createSegment(tx, {
        name: 'Beta',
        statuses: [{ key: 'earned', label: 'Earned', tone: 'accent', filter: tagged.filter }],
      });
      await addToSegment(tx, { segment: 'Beta', memberIds: [p.b.memberId] });
    });
    const merged = await p.merge();
    expect((await p.status(p.a.memberId)).status).toBe('earned');
    await p.undo(merged.linkId as string);
    expect(await p.status(await p.home())).toMatchObject({ member: true, status: null });
  });

  it.each(['hand', 'import', 'bulk tag'] as const)(
    'closes a membership that began by %s just before the merge in order',
    async (how) => {
      clock(3_000);
      const p = await pair();
      if (how === 'bulk tag') {
        await filter(p);
        await p.run((tx) => tagMembers(tx, { memberIds: [p.b.memberId], tag: 'attended' }));
      } else
        await p.run(async (tx) => {
          await createSegment(tx, { name: 'Beta' });
          if (how === 'hand')
            await addToSegment(tx, { segment: 'Beta', memberIds: [p.b.memberId] });
          else
            await applyLabelAssertions(
              tx,
              [{ kind: 'segment', externalId: 'b', key: 'Beta' }],
              new Map([['b', p.b.id]]),
            );
        });
      await p.merge();
      await p.inOrder(p.b.memberId);
    },
  );

  it('takes somebody off a segment after the merge that put them there', async () => {
    clock(-3_000);
    const p = await pair();
    await p.run(async (tx) => {
      await createSegment(tx, { name: 'Beta' });
      await addToSegment(tx, { segment: 'Beta', memberIds: [p.b.memberId] });
    });
    await p.merge();
    await p.run((tx) => removeFromSegment(tx, { segment: 'Beta', memberIds: [p.a.memberId] }));
    await p.inOrder(p.a.memberId);
  });

  it.each(['repair', 'erasure'] as const)(
    'closes a membership that a label %s gave back in order',
    async (how) => {
      const p = await pair();
      await p.run(async (tx) => {
        await createSegment(tx, { name: 'Beta' });
        await addToSegment(tx, { segment: 'Beta', memberIds: [p.b.memberId] });
      });
      await pause(200);
      const merged = await p.merge();
      // What an older release left: the labels stayed on the member that was merged.
      await p.run((tx) => unlink(tx, merged.linkId as string, { by, reason: 'different people' }));
      const other = await p.home();
      const third = await p.run(async (tx) => {
        const row = await seedIdentity(tx, p.connection, {
          externalId: 'z',
          memberCreatedAt: new Date('2019-01-01T00:00:00Z'),
        });
        await recomputeProfiles(tx, [row.memberId]);
        return row.memberId;
      });

      clock(3_000);
      if (how === 'repair') expect(await p.run((tx) => sendLabelsHome(tx))).toBe(2);
      else await erase(p, p.a.memberId);
      expect((await p.status(other)).member).toBe(true);
      const again = await p.run((tx) =>
        mergeMembers(tx, {
          memberId: third,
          otherMemberId: other,
          actor: by,
          reason: 'same person',
        }),
      );
      expect(again.memberId).toBe(third);
      await p.inOrder(other);
    },
  );

  it('ends a "not the same person" decision after it was made', async () => {
    clock(3_000);
    const p = await pair();
    await p.undo((await p.merge()).linkId as string, false);
    await p.merge(await p.home(), true);
    const rows = await p.run((tx) => tx.select().from(schema.negativeAssertions));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revokedAt?.getTime()).toBeGreaterThanOrEqual(
      rows[0]?.createdAt.getTime() as number,
    );
  });

  const reviewItem = async (tx: TenantTx, x: string, y: string) => {
    const [a, b] = [x, y].sort() as [string, string];
    const [item] = await tx
      .insert(schema.reviewItems)
      .values({
        aIdentityId: a,
        bIdentityId: b,
        score: 0.7,
        logit: 0.85,
        breakdown: { tier: 'probabilistic', p: 0.7, signals: [] },
        evidence: [],
      })
      .returning({ id: schema.reviewItems.id });
    return item?.id as string;
  };

  it.each([false, true])(
    'dates the undo of an accepted review after the acceptance (may be linked again: %s)',
    async (allowRelink) => {
      clock(-3_000);
      const p = await pair();
      const id = await p.run((tx) => reviewItem(tx, p.a.id, p.b.id));
      const read = async () => {
        const [row] = await p.run((tx) =>
          tx.select().from(schema.reviewItems).where(eq(schema.reviewItems.id, id)),
        );
        return row as typeof schema.reviewItems.$inferSelect;
      };
      const accepted = await p.run((tx) =>
        resolveReviewItem(tx, { reviewItemId: id, decision: 'merge', actor: by }),
      );
      const before = await read();
      await p.undo(accepted.linkId as string, allowRelink);
      const after = await read();
      expect(after.status).toBe(allowRelink ? 'open' : 'rejected');
      expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(before.updatedAt.getTime());
      if (allowRelink) return;
      const history = await p.run((tx) => listAudit(tx, { action: 'review.decided' }));
      expect(history.events.map((e) => e.subjects.decision)).toEqual(['not_same', 'merge']);
    },
  );

  it('announces an undo, and an erasure, after the merge', async () => {
    clock(-3_000);
    const p = await pair();
    await p.undo((await p.merge()).linkId as string);
    const mergedAt = await p.eventTime('member.merged');
    expect(await p.eventTime('member.split')).toBeGreaterThanOrEqual(mergedAt);
    await erase(p, p.a.memberId);
    expect(await p.eventTime('member.redacted')).toBeGreaterThanOrEqual(mergedAt);
  });

  it('closes what one merge of a batch opened after it began', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(f: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, f);
    const { first, ids } = await run(async (tx) => {
      const connection = await seedConnection(tx);
      const ingestRunId = await seedIngestRun(tx, connection);
      const people: { id: string; memberId: string }[] = [];
      for (const n of [0, 1, 2, 3]) {
        const identity = await seedIdentity(tx, connection, {
          memberCreatedAt: new Date(`${2020 + n}-01-01T00:00:00Z`),
        });
        const email = `person${n}@coworkers.example`;
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId,
          field: 'email',
          value: email,
          valueNorm: email,
          verified: true,
          observedAt: new Date(),
        });
        people.push(identity);
      }
      const id = (n: number) => people[n]?.id as string;
      await recomputeProfiles(
        tx,
        people.map((i) => i.memberId),
      );
      await createSegment(tx, {
        name: 'Three coworkers',
        definition: { filter: { field: 'organisation.member_count', op: 'eq', value: 3 } },
      });
      return {
        first: people[0]?.memberId as string,
        ids: [await reviewItem(tx, id(0), id(1)), await reviewItem(tx, id(2), id(3))],
      };
    });

    const batch = await run(async (tx) => {
      // The transaction starts well before the merges.
      await tx.execute(sql`select pg_sleep(0.02)`);
      return resolveReviewItems(tx, { ids, decision: 'merge', actor: by });
    });
    expect(batch.decided).toHaveLength(2);

    const rows = await run((tx) => tx.select().from(sm).where(eq(sm.memberId, first)));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.leftAt?.getTime()).toBeGreaterThanOrEqual(
      rows[0]?.enteredAt.getTime() as number,
    );
  });

  it('dates a change after the merge that it waited for', async () => {
    const p = await pair();
    await filter(p);
    await p.tag(p.b.memberId);
    const gate = () => {
      let resolve = () => {};
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    const held = gate();
    const started = gate();
    const merging = p.run(async (tx) => {
      await lockWorkspace(tx, 'exclusive');
      held.resolve();
      await started.promise;
      await tx.execute(sql`select pg_sleep(0.02)`);
      return p.mergeIn(tx);
    });
    await held.promise;
    const removing = p.run(async (tx) => {
      await tx.execute(sql`select now()`);
      started.resolve();
      return untagMember(tx, { memberId: p.a.memberId, tag: 'attended' });
    });
    await merging;
    expect((await removing).removed).toBe(true);
    await p.inOrder(p.a.memberId);
  });

  it('dates a status after the membership that it created', async () => {
    const p = await pair();
    await p.run((tx) => createSegment(tx, { name: 'Beta' }));
    await p.setStatus(p.a.memberId, 'new');
    const [membership] = await p.open(p.a.memberId);
    const [edit] = await p.run((tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'segment.member_status_changed')),
    );
    expect(edit?.createdAt.getTime()).toBeGreaterThanOrEqual(
      membership?.enteredAt.getTime() as number,
    );
  });

  it.each([-3_000, 3_000])(
    'keeps the last value when a push and an import each send one (%i ms)',
    async (off) => {
      clock(off);
      const p = await pair();
      const send = (value: string, receivedAt?: Date) =>
        p.run((tx) =>
          applyLabelAssertions(
            tx,
            [{ kind: 'custom', externalId: 'a', key: 'city', value }],
            new Map([['a', p.a.id]]),
            receivedAt ? { receivedAt } : {},
          ),
        );
      const value = async () =>
        (await p.run((tx) => tx.select().from(schema.memberCustomValues))).map((r) => r.value);
      await send('Paris', new Date());
      await pause(5);
      await send('Rome');
      expect(await value()).toEqual(['Rome']);
      await pause(5);
      await send('Oslo', new Date());
      expect(await value()).toEqual(['Oslo']);
    },
  );

  it('counts the last seven days by the clock that dated the moves', async () => {
    const p = await pair();
    await filter(p);
    await p.tag(p.a.memberId);
    await p.tag(p.b.memberId);
    await p.run((tx) => untagMember(tx, { memberId: p.b.memberId, tag: 'attended' }));
    clock(7 * 86_400_000 + 60_000);
    const counts = { enteredLast7d: 2, leftLast7d: 1 };
    expect(await p.run((tx) => segmentStatus(tx, 'Beta'))).toMatchObject(counts);
    expect((await p.run((tx) => listSegments(tx))).segments).toMatchObject([counts]);
  });

  it('keeps the events from after an undo, on erasure', async () => {
    const p = await pair();
    clock(-400);
    const merged = await p.merge();
    await pause(600);
    await p.undo(merged.linkId as string);
    const before = new Set(
      (await p.run((tx) => tx.select().from(schema.outboundEvents))).map((r) => r.id),
    );
    await pause(200);
    await p.run(async (tx) => {
      await setCustomField(tx, { memberId: p.a.memberId, field: 'plan', value: 'team' });
      await applyLabelAssertions(
        tx,
        [{ kind: 'tag', externalId: 'a', key: 'imported' }],
        new Map([['a', p.a.id]]),
      );
    });
    await erase(p, await p.home());
    const events = (await p.run((tx) => tx.select().from(schema.outboundEvents))).filter(
      (r) => !before.has(r.id) && r.payload.member_id === p.a.memberId,
    );
    expect(events.map((r) => r.topic).sort()).toEqual([
      'member.tagged',
      'member.updated',
      'member.updated',
    ]);
    expect(events.filter((r) => r.redactedAt !== null)).toEqual([]);
  });

  it('announces the new record after the merge that made it', async () => {
    const p = await pair();
    await p.run(async (tx) => {
      const ingestRunId = await seedIngestRun(tx, p.connection);
      await tx.insert(schema.observations).values({
        identityId: p.b.id,
        ingestRunId,
        field: 'title',
        value: 'Engineer',
        valueNorm: 'engineer',
        observedAt: new Date(),
      });
      await recomputeProfiles(tx, [p.b.memberId]);
    });
    await p.merge();
    const events = await p.run((tx) => tx.select().from(schema.outboundEvents));
    const merged = events.find((r) => r.topic === 'member.merged');
    const updated = events.find(
      (r) =>
        r.topic === 'member.updated' &&
        r.payload.member_id === p.a.memberId &&
        (r.payload.changed as string[] | undefined)?.[0] === 'profile',
    );
    expect(updated?.occurredAt.getTime()).toBeGreaterThan(merged?.occurredAt.getTime() as number);
  });

  it('puts a status set by hand after the one that a rule gave just before it', async () => {
    const p = await pair();
    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.a.memberId, tag: 'attended' });
      await createSegment(tx, {
        name: 'Beta',
        statuses: [
          { key: 'earned', label: 'Earned', tone: 'accent', filter: tagged.filter },
          { key: 'chosen', label: 'Chosen', tone: 'accent' },
        ],
      });
    });
    for (let i = 0; i < 10; i++) {
      await p.setStatus(p.a.memberId, 'chosen');
      await p.run((tx) => removeFromSegment(tx, { segment: 'Beta', memberIds: [p.a.memberId] }));
    }
    const { rows } = await p.run((tx) =>
      tx.execute<{ status: string }>(sql`select after->>'status' as status from audit_events
        where action = 'segment.member_status_changed' and after->>'status' is not null
        order by created_at`),
    );
    expect(rows.map((r) => r.status)).toEqual(
      Array.from({ length: 10 }, () => ['earned', 'chosen']).flat(),
    );
  });
});
