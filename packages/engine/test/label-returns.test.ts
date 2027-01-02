/**
 * Undoing a merge gives back what the merge carried (`label-returns.ts`).
 *
 * `models/Labels.tla` describes the rule. The last test runs orders that a
 * seed decides against the real code: LABEL_SEEDS=1-200 searches for longer.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  link,
  MIGRATIONS_FOLDER,
  returnMemberLabels,
  schema,
  type TenantTx,
  unlink,
} from '@ocmgr/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  memberOf,
  seedConnection,
  seedIdentity,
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
  deleteTag,
  evaluateSegmentsFor,
  getSegment,
  getSegmentMemberStatus,
  memberLabels,
  mergeMembers,
  recomputeProfiles,
  redactMember,
  removeFromSegment,
  segmentHistory,
  sendLabelsHome,
  setCustomField,
  setSegmentMemberStatus,
  tagMember,
  undoGroup,
  unmergeLink,
  untagMember,
  updateSegment,
} from '../src/index.js';
import { splitMemberIdentity } from '../src/unmerge.js';

const by = userActor;
/** A status that a rule sets on everybody with the tag. */
const qualified = {
  key: 'qualified',
  label: 'Qualified',
  tone: 'accent' as const,
  filter: { field: 'contact.tags', op: 'any_of', value: ['gold'] },
};

describe.skipIf(databaseUrl() === null)('labels after an undone merge', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  /** Accounts on one member each. The first is the oldest, so it keeps its id. */
  async function people(count: number) {
    const ws = await seedWorkspace(t.system);
    const run = <T>(f: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, f);
    const accounts = await run(async (tx) => {
      const connection = await seedConnection(tx);
      const out = [];
      for (let i = 0; i < count; i++)
        out.push(
          await seedIdentity(tx, connection, {
            memberCreatedAt: new Date(Date.now() - (count - i) * 86_400_000),
          }),
        );
      await recomputeProfiles(
        tx,
        out.map((o) => o.memberId),
      );
      return out;
    });
    const merge = async (a: number, b: number) =>
      (
        await run((tx) =>
          link(tx, accounts[a]?.id as string, accounts[b]?.id as string, linkMeta()),
        )
      ).linkId;
    const holder = (i: number) => run((tx) => memberOf(tx, accounts[i]?.id as string));
    const undo = (linkId: string) =>
      run((tx) => unmergeLink(tx, linkId, { by, allowRelink: true }));
    const held = async (i: number) => {
      const id = await holder(i);
      return run(async (tx) => {
        const labels = (await memberLabels(tx, [id])).get(id);
        const notes = await tx.select().from(schema.notes).where(eq(schema.notes.memberId, id));
        const inside = await tx
          .select({ name: schema.segments.name, kind: schema.segmentMemberships.kind })
          .from(schema.segmentMemberships)
          .innerJoin(schema.segments, eq(schema.segments.id, schema.segmentMemberships.segmentId))
          .where(
            and(
              eq(schema.segmentMemberships.memberId, id),
              isNull(schema.segmentMemberships.leftAt),
            ),
          );
        return {
          tags: (labels?.tags ?? []).map((x) => x.name).sort(),
          values: Object.fromEntries((labels?.customFields ?? []).map((f) => [f.key, f.value])),
          notes: notes.map((n) => n.body).sort(),
          segments: inside.map((s) => `${s.name}:${s.kind}`).sort(),
        };
      });
    };
    const events = (since: Date, topics: string[]) =>
      run(async (tx) =>
        (
          await tx
            .select()
            .from(schema.outboundEvents)
            .where(
              and(
                inArray(schema.outboundEvents.topic, topics),
                sql`${schema.outboundEvents.createdAt} >= ${since}`,
              ),
            )
        ).map((e) => {
          const p = e.payload as Record<string, string>;
          return `${e.topic} ${p.member_id} ${p.tag_name ?? p.segment_name}`;
        }),
      );
    const id = (i: number) => accounts[i]?.memberId as string;
    const connection = accounts[0]?.connectionId as string;
    return { ws, run, accounts, connection, id, merge, undo, held, holder, events };
  }

  const note = (tx: TenantTx, memberId: string, body: string) =>
    addNote(tx, { targetType: 'member', targetId: memberId, body, requestId: body }, by);

  it('returns arrays with their account, including a value hidden by a scalar with identical text', async () => {
    const p = await people(2);
    const text = 'A, B, C';
    await p.run(async (tx) => {
      await setCustomField(tx, { memberId: p.id(0), field: 'shared', value: text });
      await applyLabelAssertions(
        tx,
        ['shared', 'solo'].map((key) => ({
          kind: 'custom',
          externalId: 'second',
          key,
          value: text,
          items: ['A, B', 'C'],
        })),
        new Map([['second', p.accounts[1]?.id as string]]),
      );
    });
    const arrays = async (i: number) => {
      const id = await p.holder(i);
      return p.run(async (tx) =>
        (await memberLabels(tx, [id]))
          .get(id)
          ?.customFields.filter((f) => f.items)
          .map((f) => f.key),
      );
    };
    const linkId = await p.merge(0, 1);
    expect(await arrays(0)).toEqual(['solo']);
    await p.undo(linkId);
    expect(await arrays(0)).toEqual([]);
    expect(await arrays(1)).toEqual(['shared', 'solo']);
  });

  it('gives back what the merge carried, and leaves what was written since', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      await createSegment(tx, { name: 'Advocates' });
      await createSegment(tx, { name: 'Beta' });
      await addToSegment(tx, { segment: 'Beta', memberIds: [p.id(0), p.id(1)] });
      await addToSegment(tx, { segment: 'Advocates', memberIds: [p.id(1)] });
      await setSegmentMemberStatus(tx, { segment: 'Beta', memberId: p.id(1), status: 'asked' });
      for (const [i, own] of [
        [0, 'keeper'],
        [1, 'loser'],
      ] as const) {
        await tagMember(tx, { memberId: p.id(i), tag: own, actor: by });
        await tagMember(tx, { memberId: p.id(i), tag: 'both', actor: by });
        await setCustomField(tx, { memberId: p.id(i), field: own, value: own });
        await setCustomField(tx, { memberId: p.id(i), field: 'city', value: `${own} city` });
        await note(tx, p.id(i), own);
      }
      await setCustomField(tx, { memberId: p.id(1), field: 'plan', value: 'free' });
    });
    const linkId = await p.merge(0, 1);
    expect(await p.holder(1)).toBe(p.id(0));
    expect((await p.held(0)).notes).toEqual(['keeper', 'loser']);
    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.id(0), tag: 'together', actor: by });
      await note(tx, p.id(0), 'together');
      await setCustomField(tx, { memberId: p.id(0), field: 'plan', value: 'pro' });
    });
    const since = new Date();
    await p.undo(linkId);
    const other = await p.holder(1);
    expect(other).not.toBe(p.id(0));
    expect(await p.held(0)).toEqual({
      tags: ['both', 'keeper', 'together'],
      values: { keeper: 'keeper', city: 'keeper city', plan: 'pro' },
      notes: ['keeper', 'together'],
      segments: ['Beta:explicit'],
    });
    expect(await p.held(1)).toEqual({
      tags: ['both', 'loser'],
      values: { loser: 'loser', city: 'loser city' },
      notes: ['loser'],
      segments: ['Advocates:explicit', 'Beta:explicit'],
    });
    const [status] = await p.run((tx) =>
      tx
        .select({ status: schema.segmentMembers.status })
        .from(schema.segmentMembers)
        .innerJoin(schema.segments, eq(schema.segments.id, schema.segmentMembers.segmentId))
        .where(and(eq(schema.segmentMembers.memberId, other), eq(schema.segments.name, 'Beta'))),
    );
    expect(status?.status).toBe('asked');
    expect((await p.events(since, ['member.tagged', 'member.untagged'])).sort()).toEqual(
      [
        `member.tagged ${other} both`,
        `member.tagged ${other} loser`,
        `member.untagged ${p.id(0)} loser`,
      ].sort(),
    );
    expect(
      (await p.events(since, ['segment.member_entered', 'segment.member_left'])).sort(),
    ).toEqual(
      [
        `segment.member_entered ${other} Advocates`,
        `segment.member_entered ${other} Beta`,
        `segment.member_left ${p.id(0)} Advocates`,
      ].sort(),
    );
    // The history names only what the other member did not get.
    const [left] = await p.run((tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.labels_not_carried')),
    );
    expect(left?.after).toMatchObject({ tags: expect.not.arrayContaining(['loser']) });
  });

  it('keeps a membership that the filter gives by itself', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.id(0), tag: 'keeper', actor: by });
      await createSegment(tx, {
        name: 'Tagged',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['keeper'] } },
      });
      await addToSegment(tx, { segment: 'Tagged', memberIds: [p.id(1)] });
    });
    const linkId = await p.merge(0, 1);
    expect((await p.held(0)).segments).toEqual(['Tagged:both']);
    const since = new Date();
    await p.undo(linkId);
    expect((await p.held(0)).segments).toEqual(['Tagged:filter']);
    expect((await p.held(1)).segments).toEqual(['Tagged:explicit']);
    expect(await p.events(since, ['segment.member_left'])).toEqual([]);
  });

  it('gives rows back through a second merge, a split and a bulk undo', async () => {
    const p = await people(4);
    for (let i = 0; i < 4; i++)
      await p.run(async (tx) => {
        await tagMember(tx, { memberId: p.id(i), tag: `tag ${i}`, actor: by });
        await note(tx, p.id(i), `note ${i}`);
      });
    const own = (i: number) => ({
      tags: [`tag ${i}`],
      notes: [`note ${i}`],
      values: {},
      segments: [],
    });
    // The rows of 3 and 2 reach the first member through the second.
    for (const [a, b] of [
      [2, 3],
      [1, 2],
      [0, 1],
    ] as const)
      await p.merge(a, b);
    expect((await p.held(0)).notes).toHaveLength(4);
    await p.run((tx) =>
      splitMemberIdentity(tx, p.accounts[3]?.id as string, { by, neverAgain: false }),
    );
    expect(await p.held(3)).toEqual(own(3));
    expect((await p.held(0)).notes).toEqual(['note 0', 'note 1', 'note 2']);

    const { groupId } = await p.run((tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId: p.connection },
        by,
        reason: 'wrong',
        allowRelink: true,
      }),
    );
    for (let i = 0; i < 4; i++) expect(await p.held(i)).toEqual(own(i));

    const again = await p.run((tx) => undoGroup(tx, groupId as string, { by }));
    expect((await p.held(0)).notes).toEqual(['note 0', 'note 1', 'note 2']);
    await p.run((tx) => undoGroup(tx, again.groupId, { by, allowRelink: true }));
    for (let i = 0; i < 4; i++) expect(await p.held(i)).toEqual(own(i));
  });

  it('does not bring back a tag that was taken off between two merges', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      for (const i of [0, 1]) await tagMember(tx, { memberId: p.id(i), tag: 'both', actor: by });
    });
    await p.undo(await p.merge(0, 1));
    const other = await p.holder(1);
    expect((await p.held(1)).tags).toEqual(['both']);
    await p.run((tx) => untagMember(tx, { memberId: other, tag: 'both' }));
    await p.undo(await p.merge(0, 1));
    expect((await p.held(1)).tags).toEqual([]);
    expect((await p.held(0)).tags).toEqual(['both']);
  });

  it.each([0, 1])('erases what was given back with its own person (%i)', async (erased) => {
    const p = await people(2);
    await p.run(async (tx) => {
      for (const i of [0, 1]) {
        await tagMember(tx, { memberId: p.id(i), tag: `tag ${i}`, actor: by });
        await setCustomField(tx, { memberId: p.id(i), field: 'city', value: `city ${i}` });
        await note(tx, p.id(i), `note ${i}`);
      }
    });
    await new Promise((r) => setTimeout(r, 150));
    await p.undo(await p.merge(0, 1));
    await new Promise((r) => setTimeout(r, 150));
    const kept = 1 - erased;
    await redactMember(t.db, p.ws, {
      memberId: await p.holder(erased),
      actor: by,
      reason: 'erasure request',
    });
    expect(await p.held(kept)).toEqual({
      tags: [`tag ${kept}`],
      values: { city: `city ${kept}` },
      notes: [`note ${kept}`],
      segments: [],
    });
    const bodies = await p.run((tx) => tx.select().from(schema.notes));
    expect(bodies.map((n) => n.body)).not.toContain(`note ${erased}`);
    const audit = await p.run((tx) => tx.select().from(schema.auditEvents));
    expect(JSON.stringify(audit)).not.toContain(`city ${erased}`);
  });

  /** The value that each person shows, or null. */
  const cities = async (p: Awaited<ReturnType<typeof people>>, count: number) => {
    const out = [];
    for (let i = 0; i < count; i++) out.push((await p.held(i)).values.city ?? null);
    return out;
  };
  const city = (p: Awaited<ReturnType<typeof people>>, i: number, value: string) =>
    p.run(async (tx) => setCustomField(tx, { memberId: await p.holder(i), field: 'city', value }));

  it('does not bring back a value that its person replaced on another id', async () => {
    const p = await people(3);
    await city(p, 1, 'Paris');
    await city(p, 2, 'Rome');
    const first = await p.merge(0, 1);
    await p.merge(1, 2);
    await p.undo(first);
    const pair = await p.holder(2);
    const [named] = await p.run((tx) =>
      tx
        .select({ anchor: schema.members.anchorIdentityId })
        .from(schema.members)
        .where(eq(schema.members.id, pair)),
    );
    expect((await p.held(2)).values.city).toBe('Paris');
    await city(p, 2, 'Milan');
    await p.merge(0, 2);
    await city(p, 0, 'London');
    await p.run(async (tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId: p.connection },
        by,
        reason: 'wrong',
        allowRelink: true,
      }),
    );
    // London replaced Milan, which had replaced Paris. Rome waited behind them,
    // unless Milan was about its person: the one that the pair's id names.
    const rome = named?.anchor === p.accounts[2]?.id ? null : 'Rome';
    expect(await cities(p, 3)).toEqual(['London', null, rome]);
  });

  it('does not give a tag back after somebody took it off, whoever has it later', async () => {
    const p = await people(3);
    const tag = (i: number) =>
      p.run(async (tx) => tagMember(tx, { memberId: await p.holder(i), tag: 'vip', actor: by }));
    await tag(1);
    const first = await p.merge(0, 1);
    await p.run((tx) => untagMember(tx, { memberId: p.id(0), tag: 'vip' }));
    await tag(2);
    const second = await p.merge(0, 2);
    await p.undo(first);
    expect((await p.held(1)).tags).toEqual([]);
    await p.undo(second);
    expect((await p.held(0)).tags).toEqual([]);
    expect((await p.held(2)).tags).toEqual(['vip']);
  });

  it('says nothing about a label that a member keeps through the split', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      await createSegment(tx, { name: 'Shared' });
      for (const i of [0, 1]) await tagMember(tx, { memberId: p.id(i), tag: 'both', actor: by });
      await addToSegment(tx, { segment: 'Shared', memberIds: [p.id(0), p.id(1)] });
    });
    const linkId = await p.merge(0, 1);
    const since = new Date();
    await p.undo(linkId);
    const other = await p.holder(1);
    expect(
      await p.events(since, [
        'member.tagged',
        'member.untagged',
        'segment.member_entered',
        'segment.member_left',
      ]),
    ).toEqual(
      expect.toSatisfy(
        (all: string[]) =>
          all.sort().join() ===
          [`member.tagged ${other} both`, `segment.member_entered ${other} Shared`].sort().join(),
      ),
    );
    const mine = await p.run((tx) =>
      tx
        .select()
        .from(schema.segmentMemberships)
        .where(eq(schema.segmentMemberships.memberId, p.id(0))),
    );
    expect(mine).toHaveLength(1);
  });

  it('keeps a membership open when the split makes the filter match again', async () => {
    const p = await people(2);
    await p.run((tx) =>
      createSegment(tx, {
        name: 'Single',
        definition: { filter: { field: 'contact.identity_count', op: 'eq', value: 1 } },
      }),
    );
    await p.run((tx) => addToSegment(tx, { segment: 'Single', memberIds: [p.id(1)] }));
    const linkId = await p.merge(0, 1);
    await p.run((tx) => recomputeProfiles(tx, [p.id(0)], { membershipChanged: true }));
    expect((await p.held(0)).segments).toEqual(['Single:explicit']);
    const since = new Date();
    await p.undo(linkId);
    expect((await p.held(0)).segments).toEqual(['Single:filter']);
    expect(await p.events(since, ['segment.member_left'])).toEqual([]);
  });

  const importCity =
    (p: Awaited<ReturnType<typeof people>>) => (i: number, value: string, receivedAt: Date) =>
      p.run((tx) =>
        applyLabelAssertions(
          tx,
          [{ kind: 'custom', externalId: 'x', key: 'city', value }],
          new Map([['x', p.accounts[i]?.id as string]]),
          { receivedAt },
        ),
      );

  it('a value that its source sends again is still its own person’s', async () => {
    const p = await people(2);
    const at = new Date(Date.now() - 60_000);
    const send = importCity(p);
    await send(1, 'Paris', at);
    const linkId = await p.merge(0, 1);
    await send(1, 'Paris', at); // a replay
    await send(1, 'Paris', new Date()); // the next sync
    await p.undo(linkId);
    expect(await cities(p, 2)).toEqual([null, 'Paris']);
    // Its time went with it, so an older delivery is still older, and a newer one newer.
    await send(1, 'Rome', new Date(at.getTime() + 1000));
    expect(await cities(p, 2)).toEqual([null, 'Paris']);
    await send(1, 'Milan', new Date());
    expect(await cities(p, 2)).toEqual([null, 'Milan']);
  });

  it.each([1, 2])(
    'replaying a saved city from account %i leaves the visible city and its events alone',
    async (sender) => {
      const p = await people(3);
      // Both accounts leave the same member together when it merges into the first.
      await p.merge(1, 2);
      const send = importCity(p);
      const at = Date.now() - 60_000;
      const original = new Date(at + 1000);
      await send(0, 'London', new Date(at));
      await send(sender, 'Paris', original);
      const linkId = await p.merge(0, 1);
      const updates = () => p.events(new Date(0), ['member.updated']);
      const before = await updates();
      await send(sender, 'Paris', original);
      expect((await p.held(0)).values.city).toBe('London');
      expect(await updates()).toHaveLength(before.length);
      await p.undo(linkId);
      expect(await cities(p, 2)).toEqual(['London', 'Paris']);
    },
  );

  it('a refresh of a shared city advances only the sender’s observation time', async () => {
    const p = await people(2);
    const send = importCity(p);
    const at = Date.now() - 60_000;
    await send(0, 'Paris', new Date(at));
    await send(1, 'Paris', new Date(at + 1000));
    const linkId = await p.merge(0, 1);
    await send(1, 'Paris', new Date(at + 3000));
    await p.undo(linkId);
    // Both deliveries arrived before the refresh but were processed after undo.
    await send(0, 'London', new Date(at + 2000));
    await send(1, 'Rome', new Date(at + 2000));
    expect(await cities(p, 2)).toEqual(['London', 'Paris']);
  });

  it('refreshes the sender’s own city before considering other accounts from the same merge', async () => {
    const p = await people(3);
    const send = importCity(p);
    const at = Date.now() - 60_000;
    await send(0, 'London', new Date(at));
    await send(1, 'Paris', new Date(at));
    await send(2, 'Paris', new Date(at));
    const pair = await p.merge(1, 2);
    const all = await p.merge(0, 1);
    await send(2, 'Paris', new Date(at + 2000));
    await p.undo(all);
    await p.undo(pair);
    await send(1, 'Rome', new Date(at + 1000));
    await send(2, 'Madrid', new Date(at + 1000));
    expect(await cities(p, 3)).toEqual(['London', 'Rome', 'Paris']);
  });

  it('allows a different value from the same receipt time as a waiting city', async () => {
    const p = await people(2);
    const send = importCity(p);
    const at = new Date(Date.now() - 60_000);
    await send(0, 'London', at);
    await send(1, 'Paris', at);
    await p.merge(0, 1);
    await send(1, 'Rome', at);
    expect((await p.held(0)).values.city).toBe('Rome');
  });

  it('shows a city that its source changes back while the accounts are together', async () => {
    const p = await people(2);
    const send = importCity(p);
    const at = Date.now() - 60_000;
    await send(0, 'London', new Date(at));
    await send(1, 'Paris', new Date(at));
    const linkId = await p.merge(0, 1);
    await send(1, 'Rome', new Date(at + 1000));
    await send(1, 'Paris', new Date(at)); // a replay
    expect((await p.held(0)).values.city).toBe('Rome');
    await send(1, 'Paris', new Date(at + 3000));
    expect((await p.held(0)).values.city).toBe('Paris');
    // The value that waits has the time of the last delivery as well.
    await p.undo(linkId);
    await send(1, 'Madrid', new Date(at + 2000));
    expect((await p.held(1)).values.city).toBe('Paris');
  });

  it('a value that waited does not become newer than a delivery that came since', async () => {
    const p = await people(2);
    const at = new Date(Date.now() - 60_000);
    const send = importCity(p);
    await send(0, 'London', at);
    await send(1, 'Paris', at);
    await p.undo(await p.merge(0, 1));
    await send(1, 'Rome', new Date(at.getTime() + 1000));
    expect(await cities(p, 2)).toEqual(['London', 'Rome']);
  });

  it('gives a status back as it was, with who set it and the snooze', async () => {
    const p = await people(2);
    const snooze = new Date(Date.now() + 86_400_000).toISOString();
    await p.run(async (tx) => {
      await createSegment(tx, { name: 'Beta' });
      await addToSegment(tx, { segment: 'Beta', memberIds: [p.id(0), p.id(1)] });
      await setSegmentMemberStatus(tx, { segment: 'Beta', memberId: p.id(0), status: 'mine' });
      await setSegmentMemberStatus(
        tx,
        { segment: 'Beta', memberId: p.id(1), status: 'theirs', snooze_until: snooze },
        by,
      );
    });
    const row = async (i: number) => {
      const id = await p.holder(i);
      const [found] = await p.run((tx) =>
        tx.select().from(schema.segmentMembers).where(eq(schema.segmentMembers.memberId, id)),
      );
      if (!found) throw new Error('not in the segment');
      const { status, setByType, setById, snoozedUntil, createdAt } = found;
      return { status, setByType, setById, snoozedUntil, createdAt };
    };
    const [mine, theirs] = [await row(0), await row(1)];
    expect(theirs).toMatchObject({ status: 'theirs', setByType: by.type, setById: by.id });
    await p.undo(await p.merge(0, 1));
    expect(await row(0)).toEqual(mine);
    expect(await row(1)).toEqual(theirs);
  });

  it('undoes a merge while the filter of a segment names a tag that is gone', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.id(0), tag: 'keeper', actor: by });
      await tagMember(tx, { memberId: p.id(1), tag: 'other', actor: by });
      for (const [name, tag] of [
        ['Tagged', 'keeper'],
        ['Not matched', 'other'],
      ] as const)
        await createSegment(tx, {
          name,
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: [tag] } },
        });
      await untagMember(tx, { memberId: p.id(1), tag: 'other' });
      for (const segment of ['Tagged', 'Not matched'])
        await addToSegment(tx, { segment, memberIds: [p.id(1)] });
    });
    const linkId = await p.merge(0, 1);
    await p.run(async (tx) => {
      for (const tag of ['keeper', 'other']) await deleteTag(tx, { tag, actor: by });
    });
    await p.undo(linkId);
    expect((await p.held(0)).segments).toEqual(['Tagged:filter']);
    expect((await p.held(1)).segments).toEqual(['Not matched:explicit', 'Tagged:explicit']);
  });

  it.each([
    ['by a filter', { status: 'mine' }],
    ['not at all', { status: 'mine' }],
    ['by a filter', { snooze_until: new Date(Date.now() + 86_400_000).toISOString() }],
  ] as const)(
    'keeps a status set while merged with the member that keeps its id, in the segment %s: %o',
    async (how, edit) => {
      const p = await people(3);
      await p.run(async (tx) => {
        await tagMember(tx, { memberId: p.id(0), tag: 'keeper', actor: by });
        await createSegment(tx, {
          name: 'Beta',
          ...(how === 'by a filter'
            ? { definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['keeper'] } } }
            : {}),
        });
        await addToSegment(tx, { segment: 'Beta', memberIds: [p.id(1), p.id(2)] });
        for (const i of [1, 2])
          await setSegmentMemberStatus(
            tx,
            { segment: 'Beta', memberId: p.id(i), status: `person ${i}` },
            by,
          );
      });
      const links = [await p.merge(0, 1), await p.merge(0, 2)];
      await p.run((tx) =>
        setSegmentMemberStatus(tx, { segment: 'Beta', memberId: p.id(0), ...edit }, by),
      );
      for (const linkId of links) await p.undo(linkId);
      const statuses = await p.run((tx) =>
        tx
          .select({ status: schema.segmentMembers.status, at: schema.segmentMembers.snoozedUntil })
          .from(schema.segmentMembers)
          .orderBy(schema.segmentMembers.status),
      );
      // A snooze is no word about the member: it goes with the membership.
      expect(statuses).toEqual(
        'status' in edit
          ? [
              { status: 'mine', at: null },
              { status: 'person 1', at: null },
              { status: 'person 2', at: null },
            ]
          : [
              { status: 'person 1', at: new Date(edit.snooze_until) },
              { status: 'person 2', at: null },
            ],
      );
      expect((await p.held(1)).segments).toEqual(['Beta:explicit']);
      expect((await p.held(2)).segments).toEqual(['Beta:explicit']);
    },
  );

  it.each([{}, { snooze_until: new Date(Date.now() + 86_400_000).toISOString() }])(
    "leaves the other person's status when somebody clears it while merged: %o",
    async (extra) => {
      const p = await people(2);
      await p.run(async (tx) => {
        await createSegment(tx, { name: 'Beta' });
        await setSegmentMemberStatus(
          tx,
          { segment: 'Beta', memberId: p.id(1), status: 'contacted' },
          by,
        );
      });
      const linkId = await p.merge(0, 1);
      const status = async (i: number) => {
        const memberId = await p.holder(i);
        return p.run(
          async (tx) => (await getSegmentMemberStatus(tx, { segment: 'Beta', memberId })).status,
        );
      };
      await p.run((tx) =>
        setSegmentMemberStatus(
          tx,
          { segment: 'Beta', memberId: p.id(0), status: null, ...extra },
          by,
        ),
      );
      expect(await status(0)).toBeNull();
      await p.undo(linkId);
      expect(await status(0)).toBeNull();
      expect(await status(1)).toBe('contacted');
    },
  );

  it.each([null, 'known'] as const)(
    'takes back a status that a rule set for the merged member, over %s',
    async (own) => {
      const p = await people(2);
      const rule = (key: string, tag: string) => ({
        key,
        label: key,
        tone: 'accent' as const,
        filter: { field: 'contact.tags', op: 'any_of', value: [tag] },
      });
      await p.run(async (tx) => {
        await tagMember(tx, { memberId: p.id(0), tag: 'gold', actor: by });
        await tagMember(tx, { memberId: p.id(1), tag: 'silver', actor: by });
        await createSegment(tx, {
          name: 'Beta',
          statuses: [rule('qualified', 'gold'), ...(own === null ? [] : [rule(own, 'silver')])],
        });
        await addToSegment(tx, { segment: 'Beta', memberIds: [p.id(1)] });
        await evaluateSegmentsFor(tx, [p.id(0), p.id(1)]);
      });
      const status = async (i: number) => {
        const memberId = await p.holder(i);
        return p.run(async (tx) => {
          await evaluateSegmentsFor(tx, [memberId]);
          return (await getSegmentMemberStatus(tx, { segment: 'Beta', memberId })).status;
        });
      };
      expect(await status(1)).toBe(own);
      const linkId = await p.merge(0, 1);
      expect(await status(0)).toBe('qualified');
      await p.undo(linkId);
      expect(await status(1)).toBe(own);
    },
  );

  it.each([null, 'by hand'] as const)(
    'takes back a status that a rule set, also when somebody then set %s',
    async (then) => {
      const p = await people(2);
      await p.run(async (tx) => {
        await tagMember(tx, { memberId: p.id(0), tag: 'gold', actor: by });
        await createSegment(tx, { name: 'Beta', statuses: [qualified] });
        await addToSegment(tx, { segment: 'Beta', memberIds: [p.id(1)] });
        await evaluateSegmentsFor(tx, [p.id(0), p.id(1)]);
      });
      const linkId = await p.merge(0, 1);
      await p.run(async (tx) => {
        await evaluateSegmentsFor(tx, [p.id(0)]);
        await updateSegment(tx, { segment: 'Beta', statuses: [] });
        await setSegmentMemberStatus(tx, { segment: 'Beta', memberId: p.id(0), status: then }, by);
      });
      await p.undo(linkId);
      const memberId = await p.holder(1);
      expect(
        await p.run((tx) => getSegmentMemberStatus(tx, { segment: 'Beta', memberId })),
      ).toMatchObject({ status: null });
    },
  );

  it('takes back a status that a rule set in the same transaction as the merge', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.id(0), tag: 'gold', actor: by });
      await createSegment(tx, { name: 'Beta', statuses: [qualified] });
      await addToSegment(tx, { segment: 'Beta', memberIds: [p.id(1)] });
      await evaluateSegmentsFor(tx, [p.id(0), p.id(1)]);
    });
    const linkId = await p.run(async (tx) => {
      // A merge can wait for its lock, and takes its time after that.
      await tx.execute(sql`select pg_sleep(0.15)`);
      const made = await link(
        tx,
        p.accounts[0]?.id as string,
        p.accounts[1]?.id as string,
        linkMeta(),
      );
      await evaluateSegmentsFor(tx, [p.id(0)]);
      return made.linkId;
    });
    const status = async (i: number) => {
      const memberId = await p.holder(i);
      return p.run(
        async (tx) => (await getSegmentMemberStatus(tx, { segment: 'Beta', memberId })).status,
      );
    };
    expect(await status(0)).toBe('qualified');
    await p.undo(linkId);
    expect(await status(1)).toBeNull();
  });

  it.each([false, true])(
    'takes back a status that a rule set on a member in between, latest merge undone first: %s',
    async (latest) => {
      const p = await people(3);
      await p.run(async (tx) => {
        await tagMember(tx, { memberId: p.id(1), tag: 'gold', actor: by });
        await createSegment(tx, { name: 'Beta', statuses: [qualified] });
        await addToSegment(tx, { segment: 'Beta', memberIds: [p.id(2)] });
        await evaluateSegmentsFor(tx, [p.id(1), p.id(2)]);
      });
      const first = await p.merge(1, 2);
      await p.run((tx) => evaluateSegmentsFor(tx, [p.id(1)]));
      await p.run((tx) => untagMember(tx, { memberId: p.id(1), tag: 'gold' }));
      const second = await p.merge(0, 1);
      for (const linkId of latest ? [second, first] : [first, second]) await p.undo(linkId);
      const memberId = await p.holder(2);
      expect(
        await p.run((tx) => getSegmentMemberStatus(tx, { segment: 'Beta', memberId })),
      ).toMatchObject({ status: null });
    },
  );

  it('keeps a status that a person got between two merges', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.id(0), tag: 'gold', actor: by });
      await createSegment(tx, { name: 'Beta', statuses: [qualified] });
      await addToSegment(tx, { segment: 'Beta', memberIds: [p.id(1)] });
      await evaluateSegmentsFor(tx, [p.id(0), p.id(1)]);
    });
    await p.undo(await p.merge(0, 1));
    const memberId = await p.holder(1);
    await p.run((tx) => tagMember(tx, { memberId, tag: 'gold', actor: by }));
    await p.run((tx) => evaluateSegmentsFor(tx, [memberId]));
    await p.run((tx) => untagMember(tx, { memberId, tag: 'gold' }));
    await p.undo(await p.merge(0, 1));
    const now = await p.holder(1);
    expect(
      await p.run((tx) => getSegmentMemberStatus(tx, { segment: 'Beta', memberId: now })),
    ).toMatchObject({ status: 'qualified' });
  });

  it('gives back a status that a rule set before the merge', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      for (const i of [0, 1]) await tagMember(tx, { memberId: p.id(i), tag: 'gold', actor: by });
      await tagMember(tx, { memberId: p.id(0), tag: 'in', actor: by });
      await createSegment(tx, {
        name: 'Beta',
        statuses: [qualified],
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['in'] } },
      });
      await addToSegment(tx, { segment: 'Beta', memberIds: [p.id(1)] });
      await evaluateSegmentsFor(tx, [p.id(0), p.id(1)]);
      await untagMember(tx, { memberId: p.id(1), tag: 'gold' });
      await evaluateSegmentsFor(tx, [p.id(1)]);
    });
    const status = async (i: number) => {
      const memberId = await p.holder(i);
      return p.run(
        async (tx) => (await getSegmentMemberStatus(tx, { segment: 'Beta', memberId })).status,
      );
    };
    expect([await status(0), await status(1)]).toEqual(['qualified', 'qualified']);
    const linkId = await p.merge(0, 1);
    await p.undo(linkId);
    expect([await status(0), await status(1)]).toEqual(['qualified', 'qualified']);
  });

  const seen = (p: Awaited<ReturnType<typeof people>>, i: number) =>
    p.holder(i).then((memberId) =>
      p.run(async (tx) => {
        const { member, kind, status, setById, snoozedUntil } = await getSegmentMemberStatus(tx, {
          segment: 'Beta',
          memberId,
        });
        return { member, kind, status, setById, snoozedUntil };
      }),
    );
  /** With the evaluation that follows a merge in the product. */
  const mergeNow = async (p: Awaited<ReturnType<typeof people>>, a: number, b: number) => {
    const [memberId, otherMemberId] = [await p.holder(a), await p.holder(b)];
    const { linkId } = await p.run((tx) =>
      mergeMembers(tx, { memberId, otherMemberId, actor: by, reason: 'same' }),
    );
    return linkId as string;
  };
  const undoPinned = (p: Awaited<ReturnType<typeof people>>, linkId: string) =>
    p.run((tx) =>
      unmergeLink(tx, linkId, { by, allowRelink: true, allowPinned: true, reason: 'wrong' }),
    );
  const later = new Date(Date.now() + 86_400_000).toISOString();

  it.each([false, true])(
    'gives each person their own status when one was in by the filter (edited while merged: %s)',
    async (edited) => {
      const p = await people(2);
      await p.run(async (tx) => {
        await tagMember(tx, { memberId: p.id(0), tag: 'keeper', actor: by });
        await createSegment(tx, {
          name: 'Beta',
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['keeper'] } },
        });
        await setSegmentMemberStatus(
          tx,
          { segment: 'Beta', memberId: p.id(0), status: 'reviewed', snooze_until: later },
          by,
        );
        await setSegmentMemberStatus(
          tx,
          { segment: 'Beta', memberId: p.id(1), status: 'contacted' },
          by,
        );
      });
      const [mine, theirs] = [await seen(p, 0), await seen(p, 1)];
      const linkId = await p.merge(0, 1);
      expect(await seen(p, 0)).toEqual({ ...mine, kind: 'both' });
      if (edited)
        await p.run((tx) =>
          setSegmentMemberStatus(tx, { segment: 'Beta', memberId: p.id(0), status: 'called' }, by),
        );
      await p.undo(linkId);
      expect(await seen(p, 0)).toEqual(edited ? { ...mine, status: 'called' } : mine);
      expect(await seen(p, 1)).toEqual(theirs);
      // Nobody added them by hand, so the filter alone decides.
      await p.run((tx) => untagMember(tx, { memberId: p.id(0), tag: 'keeper' }));
      expect((await seen(p, 0)).member).toBe(false);
      expect(
        await p.run((tx) =>
          tx.select({ id: schema.labelDuplicates.id }).from(schema.labelDuplicates),
        ),
      ).toEqual([]);
    },
  );

  it.each([
    ['latest first', [1, 0]],
    ['oldest first', [0, 1]],
  ] as const)('gives a filter status back through two merges, undone %s', async (_, order) => {
    const p = await people(3);
    await p.run(async (tx) => {
      for (const i of [0, 1]) await tagMember(tx, { memberId: p.id(i), tag: 'keeper', actor: by });
      await createSegment(tx, {
        name: 'Beta',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['keeper'] } },
      });
      for (const i of [0, 1, 2])
        await setSegmentMemberStatus(
          tx,
          { segment: 'Beta', memberId: p.id(i), status: `person ${i}` },
          by,
        );
    });
    const links = [await p.merge(1, 2), await p.merge(0, 1)];
    expect((await seen(p, 0)).status).toBe('person 0');
    for (const i of order) await p.undo(links[i] as string);
    expect(await seen(p, 0)).toMatchObject({ kind: 'filter', status: 'person 0' });
    expect(await seen(p, 2)).toMatchObject({ kind: 'explicit', status: 'person 2' });
    expect(await seen(p, 1)).toMatchObject({ member: true, kind: 'filter' });
  });

  it.each(['undo', 'split', 'bulk'] as const)(
    'takes follow-up that a merge carried to a filter match back to its person (%s)',
    async (how) => {
      const p = await people(2);
      await p.run(async (tx) => {
        await tagMember(tx, { memberId: p.id(1), tag: 'attended', actor: by });
        await createTag(tx, { name: 'vip' });
        await createSegment(tx, {
          name: 'Beta',
          definition: {
            filter: { field: 'contact.tags', op: 'any_of', value: ['attended', 'vip'] },
          },
        });
        await setSegmentMemberStatus(
          tx,
          { segment: 'Beta', memberId: p.id(1), status: 'contacted', snooze_until: later },
          by,
        );
      });
      const theirs = await seen(p, 1);
      const linkId = await mergeNow(p, 0, 1);
      expect(await seen(p, 0)).toEqual(theirs);
      // The first person matches by themselves now, and stays in the segment.
      await p.run((tx) => tagMember(tx, { memberId: p.id(0), tag: 'vip', actor: by }));
      if (how === 'undo') await undoPinned(p, linkId);
      else if (how === 'split')
        await p.run((tx) =>
          splitMemberIdentity(tx, p.accounts[1]?.id as string, {
            by,
            allowPinned: true,
            reason: 'wrong',
          }),
        );
      else
        await p.run((tx) =>
          bulkUnmerge(tx, {
            filter: { connectionId: p.connection },
            by,
            reason: 'wrong',
            allowRelink: true,
            allowPinned: true,
          }),
        );
      expect(await seen(p, 0)).toMatchObject({
        kind: 'filter',
        status: null,
        setById: null,
        snoozedUntil: null,
      });
      expect(await seen(p, 1)).toEqual(theirs);
      const { transitions } = await p.run(async (tx) =>
        segmentHistory(tx, (await getSegment(tx, 'Beta')).id),
      );
      expect(JSON.stringify(transitions)).not.toContain('follow_up');
    },
  );

  /** Everybody is in by the filter, and has a status of their own. */
  const matched = async (count: number) => {
    const p = await people(count);
    await p.run(async (tx) => {
      for (let i = 0; i < count; i++)
        await tagMember(tx, { memberId: p.id(i), tag: 'attended', actor: by });
      await createSegment(tx, {
        name: 'Beta',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['attended'] } },
      });
      for (let i = 0; i < count; i++)
        await setSegmentMemberStatus(
          tx,
          { segment: 'Beta', memberId: p.id(i), status: `person ${i}`, snooze_until: later },
          by,
        );
    });
    return p;
  };

  it.each(['undo', 'split', 'bulk'] as const)(
    'gives the second person their status back when the filter matched both (%s)',
    async (how) => {
      const p = await matched(2);
      const [mine, theirs] = [await seen(p, 0), await seen(p, 1)];
      expect(theirs).toMatchObject({ kind: 'filter', status: 'person 1' });
      for (const _ of [1, 2]) {
        const linkId = await mergeNow(p, 0, 1);
        expect(await seen(p, 0)).toEqual(mine);
        if (how === 'undo') await undoPinned(p, linkId);
        else if (how === 'split')
          await p.run((tx) =>
            splitMemberIdentity(tx, p.accounts[1]?.id as string, {
              by,
              allowPinned: true,
              reason: 'wrong',
            }),
          );
        else
          await p.run((tx) =>
            bulkUnmerge(tx, {
              filter: { connectionId: p.connection },
              by,
              reason: 'wrong',
              allowRelink: true,
              allowPinned: true,
            }),
          );
        expect(await seen(p, 0)).toEqual(mine);
        expect(await seen(p, 1)).toEqual(theirs);
      }
      const { transitions } = await p.run(async (tx) =>
        segmentHistory(tx, (await getSegment(tx, 'Beta')).id),
      );
      expect(JSON.stringify(transitions)).not.toContain('follow_up');
    },
  );

  it('does not bring back a status that its person cleared between two merges', async () => {
    const p = await matched(2);
    await undoPinned(p, await mergeNow(p, 0, 1));
    const memberId = await p.holder(1);
    await p.run((tx) =>
      setSegmentMemberStatus(
        tx,
        { segment: 'Beta', memberId, status: null, snooze_until: null },
        by,
      ),
    );
    await undoPinned(p, await mergeNow(p, 0, 1));
    expect(await seen(p, 1)).toMatchObject({ member: true, status: null, snoozedUntil: null });
  });

  it('starts fresh for a merged member that leaves the segment and comes back', async () => {
    const p = await matched(3);
    const linkId = await mergeNow(p, 0, 1);
    await mergeNow(p, 0, 2);
    await p.run((tx) => untagMember(tx, { memberId: p.id(0), tag: 'attended' }));
    expect((await seen(p, 0)).member).toBe(false);
    // Somebody else leaves the member: that says nothing about the second person.
    await p.run((tx) =>
      splitMemberIdentity(tx, p.accounts[2]?.id as string, { by, allowPinned: true, reason: 'x' }),
    );
    await p.run((tx) => tagMember(tx, { memberId: p.id(0), tag: 'attended', actor: by }));
    expect(await seen(p, 0)).toMatchObject({ member: true, status: null, snoozedUntil: null });
    await undoPinned(p, linkId);
    expect((await seen(p, 0)).status).toBeNull();
  });

  // Three people, in every order of merges and undos that leaves somebody apart.
  it.each(
    [
      [0, 1, 0, 2],
      [0, 1, 1, 2],
      [1, 2, 0, 1],
      [0, 2, 1, 2],
    ].flatMap((pairs) => [[pairs, [0, 1]] as const, [pairs, [1, 0]] as const]),
  )('gives three people their own statuses back (merges %j, undone %j)', async (pairs, order) => {
    const p = await matched(3);
    const own = await Promise.all([0, 1, 2].map((i) => seen(p, i)));
    const [a, b, c, d] = pairs as [number, number, number, number];
    const links = [await mergeNow(p, a, b), await mergeNow(p, c, d)];
    for (const i of order) {
      await undoPinned(p, links[i] as string);
      const holders = await Promise.all([0, 1, 2].map(p.holder));
      for (const person of [0, 1, 2])
        if (holders.filter((h) => h === holders[person]).length === 1)
          expect(await seen(p, person), `person ${person} after undo ${i}`).toEqual(own[person]);
    }
  });

  it('an erasure takes a status that came back to somebody else with an undo', async () => {
    const p = await matched(3);
    const first = await mergeNow(p, 1, 2);
    // Written while the member also holds the third person.
    await p.run((tx) =>
      setSegmentMemberStatus(
        tx,
        { segment: 'Beta', memberId: p.id(1), status: 'about both', snooze_until: later },
        by,
      ),
    );
    await undoPinned(p, first);
    await undoPinned(p, await mergeNow(p, 0, 1));
    expect((await seen(p, 1)).status).toBe('about both');
    const last = await mergeNow(p, 0, 1);
    await redactMember(t.db, p.ws, {
      memberId: await p.holder(2),
      reason: 'asked',
      actor: { type: 'user', id: 'owner' },
    });
    await undoPinned(p, last);
    expect(await seen(p, 1)).toMatchObject({ status: null, setById: null, snoozedUntil: null });
    expect((await seen(p, 0)).status).toBe('person 0');
  });

  it('gives each person one status when an undone group joins and separates at once', async () => {
    const p = await matched(3);
    await p.run((tx) => untagMember(tx, { memberId: p.id(0), tag: 'attended' }));
    expect((await seen(p, 0)).member).toBe(false);
    await mergeNow(p, 0, 2);
    expect((await seen(p, 0)).status).toBe('person 2');
    const { groupId } = await p.run((tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId: p.connection },
        by,
        reason: 'wrong',
        allowRelink: true,
        allowPinned: true,
      }),
    );
    await p.run((tx) =>
      link(tx, p.accounts[1]?.id as string, p.accounts[2]?.id as string, {
        ...linkMeta(),
        groupId: groupId as string,
      }),
    );
    expect((await seen(p, 1)).status).toBe('person 1');
    await p.run((tx) => undoGroup(tx, groupId as string, { by, allowRelink: true }));
    expect(await p.holder(0)).toBe(await p.holder(2));
    expect((await seen(p, 0)).status).toBe('person 2');
    expect((await seen(p, 1)).status).toBe('person 1');
  });

  it('gives one status back after a group was undone, taken back and undone again', async () => {
    const p = await matched(3);
    const own = await Promise.all([0, 1, 2].map((i) => seen(p, i)));
    await mergeNow(p, 0, 1);
    await mergeNow(p, 0, 2);
    for (const _ of [1, 2]) {
      const { groupId } = await p.run((tx) =>
        bulkUnmerge(tx, {
          filter: { connectionId: p.connection },
          by,
          reason: 'wrong',
          allowRelink: true,
          allowPinned: true,
        }),
      );
      expect(await Promise.all([0, 1, 2].map((i) => seen(p, i)))).toEqual(own);
      await p.run((tx) => undoGroup(tx, groupId as string, { by, allowRelink: true }));
      expect(await p.holder(2)).toBe(await p.holder(0));
      expect(await seen(p, 0)).toEqual(own[0]);
    }
  });

  it('an erasure keeps the same text that somebody wrote again for their own person', async () => {
    const p = await matched(3);
    await p.run((tx) => untagMember(tx, { memberId: p.id(0), tag: 'attended' }));
    const apart = () => new Promise((resolve) => setTimeout(resolve, 150));
    const write = async (status: string | null) =>
      p.run((tx) => setSegmentMemberStatus(tx, { segment: 'Beta', memberId: p.id(0), status }, by));
    const linkId = await mergeNow(p, 0, 1);
    expect((await seen(p, 0)).status).toBe('person 1');
    // The first person gets the same words, for themselves.
    await write('other');
    await write('person 1');
    await undoPinned(p, linkId);
    expect((await seen(p, 1)).status).toBe('person 1');
    await apart();
    await p.run((tx) => tagMember(tx, { memberId: p.id(0), tag: 'attended', actor: by }));
    await write('person 1 ');
    await write('person 1');
    await apart();
    await redactMember(t.db, p.ws, {
      memberId: await p.holder(1),
      reason: 'asked',
      actor: { type: 'user', id: 'owner' },
    });
    expect((await seen(p, 0)).status).toBe('person 1');
  });

  it('gives a status back when one pass joined three people', async () => {
    const p = await matched(3);
    await p.run((tx) => untagMember(tx, { memberId: p.id(1), tag: 'attended' }));
    const theirs = await seen(p, 2);
    // As the matcher does: the filter looks at the end.
    const linkId = await p.run(async (tx) => {
      const [a, b, c] = p.accounts.map((x) => x.id) as [string, string, string];
      await link(tx, b, c, linkMeta());
      const last = await link(tx, a, b, linkMeta());
      await recomputeProfiles(tx, [p.id(0)], { membershipChanged: true });
      return last.linkId;
    });
    expect((await seen(p, 0)).status).toBe('person 0');
    await p.undo(linkId);
    expect(await p.holder(1)).toBe(await p.holder(2));
    expect(await seen(p, 2)).toEqual(theirs);
    expect((await seen(p, 0)).status).toBe('person 0');
  });

  it('a change by an older release makes the status about the member that has it', async () => {
    const p = await matched(3);
    await p.run((tx) => untagMember(tx, { memberId: p.id(0), tag: 'attended' }));
    const linkId = await mergeNow(p, 0, 1);
    const followUp = async () =>
      (
        await p.run((tx) =>
          tx
            .select({ followUp: schema.segmentMemberships.followUp })
            .from(schema.segmentMemberships)
            .where(
              and(
                eq(schema.segmentMemberships.memberId, p.id(0)),
                isNull(schema.segmentMemberships.leftAt),
              ),
            ),
        )
      )[0]?.followUp;
    expect(Object.keys((await followUp()) ?? {}).sort()).toEqual(['snooze', 'status']);
    // It does not know the column that says whose they are.
    await p.run((tx) =>
      tx.execute(sql`update segment_memberships set status = 'person 1', set_by_id = 'other'
        where member_id = ${p.id(0)}::uuid and left_at is null`),
    );
    expect(Object.keys((await followUp()) ?? {})).toEqual(['snooze']);
    await undoPinned(p, linkId);
    expect((await seen(p, 1)).status).toBe('person 1');
  });

  it('a rule’s status does not change whose a snooze is', async () => {
    const p = await people(3);
    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.id(2), tag: 'attended', actor: by });
      await createTag(tx, { name: 'gold' });
      await createSegment(tx, {
        name: 'Beta',
        statuses: [qualified],
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['attended'] } },
      });
      await setSegmentMemberStatus(
        tx,
        { segment: 'Beta', memberId: p.id(2), snooze_until: later },
        by,
      );
      await tagMember(tx, { memberId: p.id(1), tag: 'gold', actor: by });
    });
    const theirs = await seen(p, 2);
    const first = await mergeNow(p, 1, 2);
    expect(await seen(p, 1)).toMatchObject({ status: 'qualified', snoozedUntil: later });
    await p.run((tx) => tagMember(tx, { memberId: p.id(1), tag: 'attended', actor: by }));
    const second = await mergeNow(p, 0, 1);
    await undoPinned(p, first);
    await undoPinned(p, second);
    expect((await seen(p, 1)).snoozedUntil).toBeNull();
    expect(await seen(p, 2)).toEqual(theirs);
  });

  it('gives a status back that nobody was matched to carry', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      await createSegment(tx, {
        name: 'Beta',
        definition: { filter: { field: 'contact.identity_count', op: 'eq', value: 1 } },
      });
      await evaluateSegmentsFor(tx, [p.id(0), p.id(1)]);
      for (const i of [0, 1])
        await setSegmentMemberStatus(
          tx,
          { segment: 'Beta', memberId: p.id(i), status: `person ${i}` },
          by,
        );
    });
    const linkId = await mergeNow(p, 0, 1);
    expect((await seen(p, 0)).member).toBe(false);
    await undoPinned(p, linkId);
    expect((await seen(p, 1)).status).toBe('person 1');
  });

  it('leaves a status that somebody set on the merged member with that member', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.id(1), tag: 'attended', actor: by });
      await createTag(tx, { name: 'vip' });
      await createSegment(tx, {
        name: 'Beta',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['attended', 'vip'] } },
      });
      await setSegmentMemberStatus(
        tx,
        { segment: 'Beta', memberId: p.id(1), status: 'contacted' },
        by,
      );
    });
    const linkId = await mergeNow(p, 0, 1);
    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.id(0), tag: 'vip', actor: by });
      await setSegmentMemberStatus(tx, { segment: 'Beta', memberId: p.id(0), status: 'won' }, by);
    });
    await undoPinned(p, linkId);
    expect((await seen(p, 0)).status).toBe('won');
    expect((await seen(p, 1)).status).toBe('contacted');
  });

  it.each([
    ['latest first', [1, 0]],
    ['oldest first', [0, 1]],
  ] as const)('takes carried follow-up back through two merges, undone %s', async (_, order) => {
    const p = await people(3);
    await p.run(async (tx) => {
      await tagMember(tx, { memberId: p.id(2), tag: 'attended', actor: by });
      await createSegment(tx, {
        name: 'Beta',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['attended'] } },
      });
      await setSegmentMemberStatus(
        tx,
        { segment: 'Beta', memberId: p.id(2), status: 'contacted' },
        by,
      );
    });
    const links = [await mergeNow(p, 1, 2), await mergeNow(p, 0, 1)];
    expect((await seen(p, 0)).status).toBe('contacted');
    for (const i of order) {
      await undoPinned(p, links[i] as string);
      expect(await seen(p, 2)).toMatchObject({ kind: 'filter', status: 'contacted' });
    }
    expect([(await seen(p, 0)).member, (await seen(p, 1)).member]).toEqual([false, false]);
  });

  it('gives a member one membership when its own waits behind one that shows', async () => {
    const p = await people(3);
    await p.run(async (tx) => {
      await createSegment(tx, { name: 'Beta' });
      for (const i of [0, 1, 2])
        await setSegmentMemberStatus(
          tx,
          { segment: 'Beta', memberId: p.id(i), status: `person ${i}` },
          by,
        );
    });
    const first = await p.merge(1, 0);
    await p.merge(1, 2);
    await p.undo(first);
    // Whichever of them kept the id, its member holds two people.
    const both = await p.holder(1);
    expect(await p.holder(2)).toBe(both);
    await p.run(async (tx) => {
      // The order in which an older undo or another merge can leave them.
      const anchor = p.accounts.find((a) => a.memberId === both)?.id ?? p.accounts[1]?.id;
      await tx.execute(sql`update members set anchor_identity_id =
        (select origin_identity_id from label_duplicates where member_id = ${both}::uuid limit 1)
        where id = ${both}::uuid and ${anchor}::text is not null`);
      await tx.execute(sql`update segment_members set origin_identity_id = i.id
        from identities i, members m, label_duplicates d
        where segment_members.member_id = ${both}::uuid and i.member_id = ${both}::uuid
          and m.id = ${both}::uuid and d.member_id = m.id
          and i.id <> m.anchor_identity_id and segment_members.origin_identity_id is null`);
      await setSegmentMemberStatus(tx, { segment: 'Beta', memberId: both, status: 'mine' }, by);
    });
    const rows = await p.run(async (tx) => {
      const shown = await tx
        .select({ status: schema.segmentMembers.status })
        .from(schema.segmentMembers)
        .where(eq(schema.segmentMembers.memberId, both));
      const { rows } = await tx.execute<{ status: string }>(
        sql`select label ->> 'status' as status from label_duplicates where member_id = ${both}::uuid`,
      );
      return { shown, waits: rows.map((r) => r.status) };
    });
    expect(rows.shown).toEqual([{ status: 'mine' }]);
    // Two people, so two memberships.
    expect(rows.waits).toHaveLength(1);
    expect(['person 1', 'person 2']).toContain(rows.waits[0]);
  });

  it('ends a membership that went home from a segment that is deleted since', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      await createTag(tx, { name: 'nobody' });
      await createSegment(tx, {
        name: 'Beta',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['nobody'] } },
      });
      await addToSegment(tx, { segment: 'Beta', memberIds: [p.id(1)] });
    });
    const linkId = await p.merge(0, 1);
    await p.run((tx) => tx.execute(sql`update segments set deleted_at = now()`));
    await p.undo(linkId);
    expect((await p.held(0)).segments).toEqual([]);
    expect((await p.held(1)).segments).toEqual(['Beta:explicit']);
  });

  it('sends labels home after an older release undid the merge, and changes nothing else', async () => {
    const p = await people(3);
    await p.run(async (tx) => {
      await createSegment(tx, { name: 'Beta' });
      await addToSegment(tx, { segment: 'Beta', memberIds: [p.id(1)] });
      for (const i of [0, 1]) {
        await setCustomField(tx, { memberId: p.id(i), field: 'city', value: `city ${i}` });
        await tagMember(tx, { memberId: p.id(i), tag: `tag ${i}`, actor: by });
        await note(tx, p.id(i), `note ${i}`);
      }
    });
    const before = [await p.held(0), await p.held(1)];
    const linkId = await p.merge(0, 1);
    // That release moves the accounts, and leaves the labels.
    await p.run((tx) => unlink(tx, linkId, { by, reason: 'two' }));
    expect((await p.held(1)).notes).toEqual([]);
    const since = new Date();
    expect(await p.run((tx) => sendLabelsHome(tx))).toBe(2);
    expect([await p.held(0), await p.held(1)]).toEqual(before);
    expect(await p.events(since, ['member.tagged', 'segment.member_entered'])).toHaveLength(2);
    expect(await p.run((tx) => sendLabelsHome(tx))).toBe(0);
  });

  it('names as not carried only what the new member does not have', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      for (const i of [0, 1]) {
        await tagMember(tx, { memberId: p.id(i), tag: 'both', actor: by });
        await setCustomField(tx, { memberId: p.id(i), field: 'city', value: `city ${i}` });
      }
      await tagMember(tx, { memberId: p.id(0), tag: 'mine', actor: by });
    });
    await p.undo(await p.merge(0, 1));
    const [left] = await p.run((tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.labels_not_carried')),
    );
    expect(left?.after).toMatchObject({ tags: ['mine'] });
    expect(JSON.stringify(left?.after)).not.toContain('city');
  });

  it('gives back a tag written while the matcher was deciding', async () => {
    const p = await people(2);
    const decided = new Date(Date.now() - 1000);
    await p.run((tx) => tagMember(tx, { memberId: p.id(1), tag: 'late', actor: by }));
    const { linkId } = await p.run((tx) =>
      link(
        tx,
        p.accounts[0]?.id as string,
        p.accounts[1]?.id as string,
        linkMeta({ now: decided }),
      ),
    );
    await p.undo(linkId);
    expect((await p.held(0)).tags).toEqual([]);
    expect((await p.held(1)).tags).toEqual(['late']);
  });

  it('asks the database as often for forty merges as for four', async () => {
    const count = async (pairs: number) => {
      const p = await people(pairs * 2);
      for (let i = 0; i < pairs; i++) {
        await p.run(async (tx) => {
          await tagMember(tx, { memberId: p.id(2 * i + 1), tag: 'one', actor: by });
          await setCustomField(tx, { memberId: p.id(2 * i + 1), field: 'city', value: `${i}` });
        });
        await p.merge(2 * i, 2 * i + 1);
      }
      const members = p.accounts.map((a) => a.memberId);
      return p.run(async (tx) => {
        const holders = [];
        for (const a of p.accounts.filter((_, i) => i % 2)) {
          const [created] = await tx.insert(schema.members).values({}).returning();
          await tx
            .update(schema.identities)
            .set({ memberId: created?.id as string })
            .where(eq(schema.identities.id, a.id));
          holders.push(created?.id as string);
        }
        let asked = 0;
        const execute = tx.execute.bind(tx);
        tx.execute = ((query: Parameters<typeof execute>[0]) => {
          asked++;
          return execute(query);
        }) as typeof tx.execute;
        const { tags } = await returnMemberLabels(tx, [...members, ...holders], new Date());
        expect(tags.arrived).toHaveLength(pairs);
        return asked;
      });
    };
    expect(await count(40)).toBe(await count(4));
  });

  const [first, last = first] = (process.env.LABEL_SEEDS ?? '1-12').split('-').map(Number);
  it.each(Array.from({ length: (last ?? 1) - (first ?? 1) + 1 }, (_, i) => (first ?? 1) + i))(
    'every row stays with the account it was written about (seed %i)',
    async (seed) => {
      let state = seed * 2654435761;
      const random = (n: number) => {
        state = (Math.imul(state ^ (state >>> 15), 2246822519) + 1) >>> 0;
        return (state >>> 8) % n;
      };
      const p = await people(5);
      const about = new Map<string, number>();
      const log: string[] = [];
      let written = 0;
      let returned = 0;
      for (let step = 0; step < 24; step++) {
        const [a, b] = [random(5), random(5)];
        const op = random(6);
        if (op < 2) {
          const memberId = await p.holder(a);
          // The id names one account: its anchor, or the only account it holds.
          const [row] = await p.run((tx) =>
            tx.select().from(schema.members).where(eq(schema.members.id, memberId)),
          );
          const person =
            row?.anchorIdentityId == null
              ? a
              : p.accounts.findIndex((x) => x.id === row.anchorIdentityId);
          const name = `row ${written++}`;
          about.set(name, person);
          await p.run(async (tx) => {
            await tagMember(tx, { memberId, tag: name, actor: by });
            await setCustomField(tx, { memberId, field: name.replace(' ', '_'), value: name });
            await note(tx, memberId, name);
          });
          log.push(`${name} on ${a} about ${person}`);
        } else if (op < 4) {
          if (a === b) continue;
          await p.merge(a, b);
          log.push(`merge ${a} ${b}`);
        } else {
          const open = await p.run((tx) =>
            tx
              .select({ id: schema.links.id })
              .from(schema.links)
              .where(isNull(schema.links.removedAt))
              .orderBy(schema.links.createdAt),
          );
          if (open.length === 0) continue;
          const pick = open[random(open.length)]?.id as string;
          if (op === 4) await p.undo(pick);
          else if (random(2))
            await p.run((tx) => splitMemberIdentity(tx, p.accounts[a]?.id as string, { by }));
          else
            await p.run((tx) =>
              bulkUnmerge(tx, {
                filter: { connectionId: p.connection },
                by,
                reason: 'wrong',
                allowRelink: true,
              }),
            );
          returned++;
          log.push(`undo ${op}`);
        }
        const holders = await Promise.all(p.accounts.map((_, i) => p.holder(i)));
        const expected = [...about].map(([name, i]) => `${name}: ${holders[i]}`).sort();
        const rows = await p.run(async (tx) => ({
          notes: await tx
            .select({ name: schema.notes.body, on: schema.notes.memberId })
            .from(schema.notes),
          tags: await tx
            .select({ name: schema.tags.name, on: schema.memberTags.memberId })
            .from(schema.memberTags)
            .innerJoin(schema.tags, eq(schema.tags.id, schema.memberTags.tagId)),
          values: await tx
            .select({
              name: schema.memberCustomValues.value,
              on: schema.memberCustomValues.memberId,
            })
            .from(schema.memberCustomValues),
        }));
        for (const [kind, found] of Object.entries(rows))
          expect(
            found.map((r) => `${r.name}: ${r.on}`).sort(),
            `${kind} after ${log.join(', ')}`,
          ).toEqual(expected);
      }
      // A longer search can have orders where nobody comes apart with a label.
      if (process.env.LABEL_SEEDS === undefined) expect(returned).toBeGreaterThan(0);
    },
  );

  it.each(Array.from({ length: (last ?? 1) - (first ?? 1) + 1 }, (_, i) => (first ?? 1) + i))(
    'a person who is alone again has their own segment status (seed %i)',
    async (seed) => {
      let state = seed * 2654435761 + 13;
      const random = (n: number) => {
        state = (Math.imul(state ^ (state >>> 15), 2246822519) + 1) >>> 0;
        return (state >>> 8) % n;
      };
      const count = 4;
      const all = Array.from({ length: count }, (_, i) => i);
      const p = await people(count);
      // Everybody matches by themselves, or only some, and a merged member as well.
      const inside = all.map((i) => i === 0 || random(4) > 0);
      const own: (string | null)[] = all.map(() => null);
      await p.run(async (tx) => {
        for (const i of all)
          if (inside[i]) await tagMember(tx, { memberId: p.id(i), tag: 'attended', actor: by });
        await createSegment(tx, {
          name: 'Beta',
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['attended'] } },
        });
      });
      let group: string | null = null;
      const log = [`inside ${inside.map(Number).join('')}`];
      for (let step = 0; step < 24; step++) {
        const [a, b] = [random(count), random(count)];
        const op = random(9);
        const holders = await Promise.all(all.map(p.holder));
        if (op < 2) {
          if (!inside[a] || holders.filter((h) => h === holders[a]).length > 1) continue;
          const status = random(4) ? `status ${step}` : null;
          await p.run((tx) =>
            setSegmentMemberStatus(
              tx,
              { segment: 'Beta', memberId: holders[a] as string, status },
              by,
            ),
          );
          own[a] = status;
          log.push(`${status} on ${a}`);
        } else if (op < 5) {
          if (holders[a] === holders[b]) continue;
          await mergeNow(p, a, b);
          log.push(`merge ${a} ${b}`);
        } else if (op > 6) {
          // Everybody apart in one go, or that taken back in one go.
          const last = group;
          log.push(last ? 'back together' : 'all apart');
          group = await p.run(async (tx) => {
            if (last) {
              await undoGroup(tx, last, { by, allowRelink: true });
              return null;
            }
            const undone = await bulkUnmerge(tx, {
              filter: { connectionId: p.connection },
              by,
              reason: 'wrong',
              allowRelink: true,
              allowPinned: true,
            });
            return undone.groupId ?? null;
          });
        } else {
          const open = await p.run((tx) =>
            tx
              .select()
              .from(schema.links)
              .where(isNull(schema.links.removedAt))
              .orderBy(schema.links.createdAt),
          );
          if (open.length === 0) continue;
          const pick = open[random(open.length)];
          const name = (id?: string) => p.accounts.findIndex((x) => x.id === id);
          if (op === 5) {
            await undoPinned(p, pick?.id as string);
            log.push(`undo ${name(pick?.aIdentityId)} ${name(pick?.bIdentityId)}`);
          } else {
            await p.run((tx) =>
              splitMemberIdentity(tx, p.accounts[a]?.id as string, {
                by,
                allowPinned: true,
                reason: 'wrong',
              }),
            );
            log.push(`split ${a}`);
          }
        }
        const now = await Promise.all(all.map(p.holder));
        for (const i of all) {
          if (now.filter((h) => h === now[i]).length > 1) continue;
          const { member, status } = await seen(p, i);
          expect({ member, status }, `${i} after ${log.join(', ')}`).toEqual({
            member: inside[i],
            status: inside[i] ? own[i] : null,
          });
        }
      }
    },
  );

  // Somebody that nobody has to tag to have in the segment, so no label moves with them.
  const everybody = { filter: { field: 'contact.identity_count', op: 'gte' as const, value: 1 } };
  /** The second person has a status and a snooze that were written while the third was with them. */
  async function aboutBoth() {
    const p = await people(3);
    await p.run(async (tx) => {
      await createSegment(tx, { name: 'Beta', definition: everybody });
      await evaluateSegmentsFor(tx, [0, 1, 2].map(p.id));
    });
    const first = await mergeNow(p, 1, 2);
    await p.run((tx) =>
      setSegmentMemberStatus(
        tx,
        { segment: 'Beta', memberId: p.id(1), status: 'about both', snooze_until: later },
        by,
      ),
    );
    await undoPinned(p, first);
    await undoPinned(p, await mergeNow(p, 0, 1));
    expect(await seen(p, 1)).toMatchObject({ status: 'about both', snoozedUntil: later });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const byHand = async () =>
      p.run(async (tx) => addToSegment(tx, { segment: 'Beta', memberIds: [await p.holder(1)] }));
    const change = async (status: string) =>
      p.run(async (tx) =>
        setSegmentMemberStatus(
          tx,
          { segment: 'Beta', memberId: await p.holder(1), status },
          { type: 'user', id: 'another' },
        ),
      );
    /** What is left of it after an erasure of the third person. */
    const left = async () => {
      await redactMember(t.db, p.ws, {
        memberId: await p.holder(2),
        reason: 'asked',
        actor: { type: 'user', id: 'owner' },
      });
      const year = later.slice(0, 4);
      return (await quotes(p)).filter(
        (q) =>
          q.text?.includes('about both') ||
          (!q.place.startsWith('audit') && q.text?.includes(year)),
      );
    };
    return { ...p, byHand, change, left };
  }

  it('an erasure takes a status from the edit that replaced it on another member', async () => {
    const p = await aboutBoth();
    await p.change('their own');
    expect(await p.left()).toEqual([]);
    expect((await seen(p, 1)).status).toBe('their own');
  });

  it('an erasure takes a snooze whose status somebody else has changed', async () => {
    const p = await aboutBoth();
    await p.byHand();
    await p.change('their own');
    expect((await seen(p, 1)).snoozedUntil).toBe(later);
    expect(await p.left()).toEqual([]);
    expect(await seen(p, 1)).toMatchObject({ status: 'their own', snoozedUntil: null });
  });

  it.each([false, true])(
    'an erasure takes a status that somebody took over by hand (in front: %s)',
    async (front) => {
      const p = await aboutBoth();
      await p.byHand();
      if (front)
        await p.run((tx) =>
          setSegmentMemberStatus(tx, { segment: 'Beta', memberId: p.id(0), status: 'first' }, by),
        );
      const linkId = await mergeNow(p, 0, 1);
      expect((await seen(p, 0)).status).toBe(front ? 'first' : 'about both');
      expect(await p.left()).toEqual([]);
      await undoPinned(p, linkId);
      expect(await seen(p, 1)).toMatchObject({ member: true, status: null, snoozedUntil: null });
      expect((await seen(p, 0)).status).toBe(front ? 'first' : null);
    },
  );

  it('gives a status back that somebody took over by hand for another member', async () => {
    for (const removed of [false, true]) {
      const p = await matched(3);
      await p.run((tx) => untagMember(tx, { memberId: p.id(1), tag: 'attended' }));
      await p.run((tx) => untagMember(tx, { memberId: p.id(0), tag: 'attended' }));
      const theirs = await seen(p, 2);
      const linkId = await mergeNow(p, 1, 2);
      await p.run((tx) => addToSegment(tx, { segment: 'Beta', memberIds: [p.id(1)] }));
      if (removed)
        await p.run((tx) => removeFromSegment(tx, { segment: 'Beta', memberIds: [p.id(1)] }));
      await mergeNow(p, 0, 1);
      expect((await seen(p, 0)).status).toBe('person 2');
      await undoPinned(p, linkId);
      expect(await seen(p, 2)).toEqual(theirs);
      expect((await seen(p, 0)).status).toBeNull();
      const shown = (await quotes(p)).filter(
        (q) => q.open && !q.waits && q.text?.includes('person 2'),
      );
      expect(shown.map((q) => q.member)).toEqual([await p.holder(2)]);
    }
  });

  it('an erasure finds the text that an edit of a membership by hand replaced', async () => {
    const p = await people(2);
    await p.run(async (tx) => {
      await createSegment(tx, { name: 'Beta', definition: everybody });
      await evaluateSegmentsFor(tx, [0, 1].map(p.id));
    });
    const linkId = await mergeNow(p, 0, 1);
    const apart = () => new Promise((resolve) => setTimeout(resolve, 150));
    const write = (status: string, snooze_until: string | null) =>
      p.run((tx) =>
        setSegmentMemberStatus(
          tx,
          { segment: 'Beta', memberId: p.id(0), status, snooze_until },
          by,
        ),
      );
    await write('about both', later);
    await undoPinned(p, linkId);
    await apart();
    await p.run((tx) => addToSegment(tx, { segment: 'Beta', memberIds: [p.id(0)] }));
    await write('their own', null);
    await redactMember(t.db, p.ws, {
      memberId: await p.holder(1),
      reason: 'asked',
      actor: { type: 'user', id: 'owner' },
    });
    const left = await quotes(p);
    expect(left.filter((q) => q.text?.includes('about both'))).toEqual([]);
    expect(
      left.filter((q) => q.text?.startsWith('snoozed 2') || / snoozed 2/.test(q.text)),
    ).toEqual([]);
    expect((await seen(p, 0)).status).toBe('their own');
  });

  it.each(['status', 'snooze'])(
    'an erasure leaves the half that an edit of a membership by hand did not change (%s changed)',
    async (half) => {
      const p = await people(2);
      await p.run(async (tx) => {
        await createSegment(tx, { name: 'Beta', definition: everybody });
        await evaluateSegmentsFor(tx, [0, 1].map(p.id));
      });
      const write = (status: string, snooze_until: string) =>
        p.run((tx) =>
          setSegmentMemberStatus(
            tx,
            { segment: 'Beta', memberId: p.id(0), status, snooze_until },
            by,
          ),
        );
      const apart = () => new Promise((resolve) => setTimeout(resolve, 150));
      await write('their own', later);
      await apart();
      const linkId = await mergeNow(p, 0, 1);
      await p.run((tx) => addToSegment(tx, { segment: 'Beta', memberIds: [p.id(0)] }));
      await undoPinned(p, linkId);
      await apart();
      if (half === 'status') await write('changed', later);
      else await write('their own', new Date(Date.now() + 9 * 86_400_000).toISOString());
      await redactMember(t.db, p.ws, {
        memberId: await p.holder(1),
        reason: 'asked',
        actor: { type: 'user', id: 'owner' },
      });
      expect(await seen(p, 0)).toMatchObject(
        half === 'status' ? { snoozedUntil: later } : { status: 'their own', setById: by.id },
      );
    },
  );

  it.each(['filter', 'hand'])('a snooze that somebody cleared on its person (%s)', async (row) => {
    // Which of the two the new member stands for is chance: until both were seen.
    const stood = new Set<boolean>();
    for (let i = 0; i < 30 && stood.size < 2; i++) {
      const p = await matched(3);
      await p.run((tx) => untagMember(tx, { memberId: p.id(0), tag: 'attended' }));
      await p.run((tx) => untagMember(tx, { memberId: p.id(1), tag: 'attended' }));
      if (row === 'hand')
        await p.run((tx) => addToSegment(tx, { segment: 'Beta', memberIds: [p.id(1)] }));
      const theirs = await seen(p, 2);
      const inner = await mergeNow(p, 1, 2);
      const snooze = (memberId: string, snooze_until: string | null) =>
        p.run((tx) => setSegmentMemberStatus(tx, { segment: 'Beta', memberId, snooze_until }, by));
      await snooze(p.id(1), new Date(Date.now() + 9 * 86_400_000).toISOString());
      const outer = await mergeNow(p, 0, 1);
      await undoPinned(p, outer);
      const both = await p.holder(2);
      const { rows } = await p.run((tx) =>
        tx.execute<{ theirs: boolean }>(sql`
          select i.id = m.anchor_identity_id as theirs from members m
          join identities i on i.id = ${p.accounts[2]?.id}::uuid where m.id = ${both}::uuid`),
      );
      const stands = rows[0]?.theirs as boolean;
      stood.add(stands);
      await snooze(both, null);
      await undoPinned(p, inner);
      expect(await seen(p, 2), `stands for them: ${stands}`).toEqual(
        // The snooze was the one of a membership by hand, which is somebody else's.
        stands && row === 'filter' ? { ...theirs, snoozedUntil: null } : theirs,
      );
    }
    expect(stood.size).toBe(2);
  });

  // The app and the database are two machines, and their clocks are never equal.
  it.each(
    [0, -3_000, 3_000].flatMap((off) => [
      { off, tag: 'none' },
      { off, tag: 'by hand' },
      { off, tag: 'imported' },
    ]),
  )(
    'gives back the status and the snooze when only the snooze was changed between two merges (app clock $off ms off, the tag of the one in the middle: $tag)',
    async ({ off, tag }) => {
      const RealDate = Date;
      vi.stubGlobal(
        'Date',
        class extends RealDate {
          constructor(...args: unknown[]) {
            super(...((args.length ? args : [RealDate.now() + off]) as [number]));
          }
          static override now() {
            return RealDate.now() + off;
          }
        },
      );
      onTestFinished(() => void vi.unstubAllGlobals());
      // Which of the two the new member stands for is chance: several times.
      for (const first of [0, 0, 0, 0, 0, 0, 1, 1]) {
        const p = await matched(3);
        await p.run((tx) => untagMember(tx, { memberId: p.id(0), tag: 'attended' }));
        if (tag !== 'by hand')
          await p.run((tx) => untagMember(tx, { memberId: p.id(1), tag: 'attended' }));
        if (tag === 'imported')
          await p.run((tx) =>
            applyLabelAssertions(
              tx,
              [{ kind: 'tag', key: 'attended', externalId: 'm' }],
              new Map([['m', p.accounts[1]?.id as string]]),
            ),
          );
        const theirs = await seen(p, 2);
        const inner = await mergeNow(p, 1, 2);
        const snooze_until = new Date(Date.now() + 9 * 86_400_000).toISOString();
        await p.run((tx) =>
          setSegmentMemberStatus(tx, { segment: 'Beta', memberId: p.id(1), snooze_until }, by),
        );
        const between = await seen(p, 1);
        expect(between).toMatchObject({ snoozedUntil: snooze_until });
        if (tag === 'none') expect(between).toMatchObject({ status: 'person 2' });
        const outer = await mergeNow(p, 0, 1);
        await undoPinned(p, first ? inner : outer);
        if (!first) expect(await seen(p, 1), 'after the outer undo').toEqual(between);
        await undoPinned(p, first ? outer : inner);
        expect(await seen(p, 2), `first ${first}`).toEqual(theirs);
      }
    },
  );

  /** As `people`, where the filter matches everybody. */
  async function everyoneIn(count: number) {
    const p = await people(count);
    await p.run(async (tx) => {
      await createSegment(tx, { name: 'Beta', definition: everybody });
      await evaluateSegmentsFor(
        tx,
        p.accounts.map((a) => a.memberId),
      );
    });
    const beta = async (i: number) => {
      const memberId = await p.holder(i);
      return {
        add: () => p.run((tx) => addToSegment(tx, { segment: 'Beta', memberIds: [memberId] })),
        remove: () =>
          p.run((tx) => removeFromSegment(tx, { segment: 'Beta', memberIds: [memberId] })),
        write: (fields: { status?: string | null; snooze_until?: string | null }) =>
          p.run((tx) => setSegmentMemberStatus(tx, { segment: 'Beta', memberId, ...fields }, by)),
      };
    };
    return { ...p, beta };
  }
  /** Of two people, the one that a new member with both of them stands for. */
  const anchorFirst = (p: { accounts: { id: string }[] }, a: number, b: number) =>
    (p.accounts[a]?.id as string) < (p.accounts[b]?.id as string) ? [a, b] : [b, a];

  it.each([false, true])(
    'gives a status back after somebody took the merged member off the segment (erased %s)',
    async (erased) => {
      const p = await everyoneIn(2);
      await (await p.beta(1)).write({ status: 'person 1', snooze_until: later });
      await (await p.beta(1)).add();
      const theirs = { status: 'person 1', snoozedUntil: later };
      const linkId = await mergeNow(p, 0, 1);
      expect(await seen(p, 0)).toMatchObject(theirs);
      await (await p.beta(0)).remove();
      expect(await seen(p, 0)).toMatchObject({ kind: 'filter', ...theirs });
      await undoPinned(p, linkId);
      expect(await seen(p, 0)).toMatchObject({ member: true, status: null, snoozedUntil: null });
      expect(await seen(p, 1)).toMatchObject({ member: true, ...theirs });
      if (!erased) return;
      await redactMember(t.db, p.ws, { memberId: await p.holder(1), reason: 'asked', actor: by });
      expect((await quotes(p)).filter((q) => q.text?.includes('person 1'))).toEqual([]);
    },
  );

  it('gives three people their own status back, also the one in the middle', async () => {
    const p = await matched(3);
    const before = await Promise.all([0, 1, 2].map((i) => seen(p, i)));
    await p.run((tx) => addToSegment(tx, { segment: 'Beta', memberIds: [p.id(2)] }));
    const inner = await mergeNow(p, 1, 2);
    const outer = await mergeNow(p, 0, 1);
    await undoPinned(p, inner);
    await undoPinned(p, outer);
    const after = await Promise.all([0, 1, 2].map((i) => seen(p, i)));
    expect(after.map((s) => [s.member, s.status, s.snoozedUntil])).toEqual(
      before.map((s) => [s.member, s.status, s.snoozedUntil]),
    );
  });

  it('gives the one in the middle their status also when they leave first', async () => {
    const p = await matched(3);
    await p.run((tx) => addToSegment(tx, { segment: 'Beta', memberIds: [p.id(2)] }));
    const theirs = await seen(p, 1);
    await mergeNow(p, 1, 2);
    await mergeNow(p, 0, 2);
    await p.run((tx) =>
      splitMemberIdentity(tx, p.accounts[1]?.id as string, { by, allowPinned: true, reason: 'no' }),
    );
    expect(await seen(p, 1)).toEqual(theirs);
    expect((await seen(p, 0)).status).toBe('person 0');
  });

  it('a snooze goes home when its person’s membership made room for another one', async () => {
    const p = await everyoneIn(3);
    const [c, b] = anchorFirst(p, 1, 2) as [number, number];
    for (const i of [b, c]) await (await p.beta(i)).add();
    await (await p.beta(c)).write({ status: 'of c' });
    await (await p.beta(b)).write({ status: 'of b', snooze_until: later });
    const outer = await p.merge(0, b);
    const inner = await p.merge(b, c);
    await p.undo(outer);
    await (await p.beta(c)).write({ status: 'mine' });
    await p.undo(inner);
    expect(await seen(p, b)).toMatchObject({ status: 'of b', snoozedUntil: later });
    expect(await seen(p, c)).toMatchObject({ status: 'mine', snoozedUntil: null });
  });

  it('a snooze changes whose status shows only with the status', async () => {
    const p = await everyoneIn(3);
    const [c, b] = anchorFirst(p, 1, 2) as [number, number];
    for (const i of [b, c])
      await (await p.beta(i)).write({ status: `person ${i}`, snooze_until: later });
    const theirs = await seen(p, c);
    await undoPinned(p, await mergeNow(p, 0, c));
    await (await p.beta(b)).add();
    const inner = await mergeNow(p, b, c);
    await undoPinned(p, await mergeNow(p, 0, b));
    const { status } = await seen(p, c);
    await (await p.beta(c)).write({ status, snooze_until: null });
    await undoPinned(p, inner);
    expect(await seen(p, c)).toEqual(theirs);
    expect(await seen(p, b)).toMatchObject({ status: `person ${b}`, snoozedUntil: null });
  });

  it('gives a snooze back to a person whose status was written again since', async () => {
    const p = await everyoneIn(3);
    const [c, b] = anchorFirst(p, 1, 2) as [number, number];
    await (await p.beta(c)).write({ status: 'old', snooze_until: later });
    await undoPinned(p, await mergeNow(p, 0, c));
    const inner = await mergeNow(p, b, c);
    const other = new Date(Date.now() + 9 * 86_400_000).toISOString();
    await (await p.beta(b)).write({ snooze_until: other });
    await undoPinned(p, await mergeNow(p, 0, b));
    await (await p.beta(c)).write({ status: 'new' });
    await undoPinned(p, inner);
    expect(await seen(p, c)).toMatchObject({ status: 'new', snoozedUntil: later });
  });

  it.each([0, 1])(
    'an erasure keeps a membership by hand whose status is older than it (person %i)',
    async (stays) => {
      const apart = () => new Promise((resolve) => setTimeout(resolve, 150));
      const p = await everyoneIn(2);
      await (await p.beta(stays)).write({ status: 'their own', snooze_until: later });
      await apart();
      await (await p.beta(stays)).add();
      await apart();
      const linkId = await mergeNow(p, 0, 1);
      await apart();
      await undoPinned(p, linkId);
      await apart();
      const before = await seen(p, stays);
      expect(before).toMatchObject({ kind: 'both', status: 'their own' });
      const memberId = await p.holder(1 - stays);
      await redactMember(t.db, p.ws, { memberId, reason: 'asked', actor: by });
      expect(await seen(p, stays)).toEqual(before);
    },
  );

  it.each(['as it was', 'changed', 'by hand'])(
    'gives a status back after a merge that 0.10.0 made (%s)',
    async (since) => {
      const p = await matched(3);
      await p.run((tx) => untagMember(tx, { memberId: p.id(0), tag: 'attended' }));
      const theirs = await seen(p, 1);
      await p.run(async (tx) => {
        await createTag(tx, { name: 'extra' });
        await updateSegment(tx, {
          segment: 'Beta',
          definition: {
            filter: { field: 'contact.tags', op: 'any_of', value: ['attended', 'extra'] },
          },
        });
      });
      const linkId = await mergeNow(p, 0, 1);
      // The first person stays in the segment by themselves.
      await p.run((tx) => tagMember(tx, { memberId: p.id(0), tag: 'extra', actor: by }));
      expect((await seen(p, 0)).status).toBe('person 1');
      const change = () =>
        p.run((tx) =>
          setSegmentMemberStatus(
            tx,
            { segment: 'Beta', memberId: p.id(0), status: 'of the first' },
            by,
          ),
        );
      if (since === 'changed') await change();
      if (since === 'by hand')
        await p.run((tx) => addToSegment(tx, { segment: 'Beta', memberIds: [p.id(0)] }));
      // What it left: two ids in the reasons, and none of the columns.
      // Inside the workspace: nothing outside it sees the rows.
      const blank = await p.run(async (tx) => {
        const named = await tx.execute(sql`
          update segment_memberships src
          set left_reason = src.left_reason || jsonb_build_object('follow_up_to', dst.id)
          from segment_memberships dst
          where dst.segment_id = src.segment_id and src.member_id = ${p.id(1)}::uuid
            and src.left_at is not null and dst.member_id = ${p.id(0)}::uuid and dst.left_at is null`);
        const rows = await tx.execute(
          sql`update segment_memberships set follow_up = null, waits_behind = null where follow_up is not null`,
        );
        const added = await tx.execute(
          sql`update segment_members set follow_up = null where follow_up is not null`,
        );
        return [named.rowCount, rows.rowCount, added.rowCount];
      });
      expect(blank).toEqual([1, 2, since === 'by hand' ? 1 : 0]);
      const file = readFileSync(
        join(MIGRATIONS_FOLDER, '0407_segment_follow_up.sql'),
        'utf8',
      ).split('--> statement-breakpoint');
      // A second run changes nothing: a stop can leave it half done.
      for (const _ of [1, 2]) await t.system.execute(sql.raw(file.at(-1) as string));
      await undoPinned(p, linkId);
      expect(await seen(p, 1)).toEqual(theirs);
      expect(await seen(p, 0)).toMatchObject({
        member: true,
        status: since === 'changed' ? 'of the first' : null,
      });
    },
  );

  /** Every place that keeps the text of a status, open or closed, and the audit log. */
  const quotes = (p: Awaited<ReturnType<typeof people>>) =>
    p.run(
      async (tx) =>
        (
          await tx.execute<{
            place: string;
            waits: boolean;
            member: string;
            open: boolean;
            text: string;
          }>(sql`
            select 'membership ' || id as place, waits_behind is not null as waits, member_id::text as member, left_at is null as open,
              concat_ws(' ', status, 'snoozed ' || to_char(snoozed_until at time zone 'UTC', 'YYYY')) as text
            from segment_memberships
            union all
            select 'explicit ' || member_id, false, member_id::text, true,
              concat_ws(' ', status, 'snoozed ' || to_char(snoozed_until at time zone 'UTC', 'YYYY'))
            from segment_members
            union all
            select 'waiting ' || id, true, member_id::text, true,
              concat_ws(' ', label ->> 'status', 'snoozed ' || left(label ->> 'snoozed_until', 4)) from label_duplicates
            union all
            select 'audit ' || id, false, subjects ->> 'memberId', false,
              concat_ws(' ', before ->> 'status', after ->> 'status', 'at ' || (after ->> 'snoozedUntil'))
            from audit_events where action = 'segment.member_status_changed'`)
        ).rows,
    );

  it.each(Array.from({ length: (last ?? 1) - (first ?? 1) + 1 }, (_, i) => (first ?? 1) + i))(
    'an erasure takes every copy of a person’s segment status and no other (seed %i)',
    async (seed) => {
      let state = seed * 2246822519 + 29;
      const random = (n: number) => {
        state = (Math.imul(state ^ (state >>> 15), 2246822519) + 1) >>> 0;
        return (state >>> 8) % n;
      };
      const count = 4;
      const all = Array.from({ length: count }, (_, i) => i);
      const p = await people(count);
      await p.run(async (tx) => {
        for (const i of all)
          if (i === 0 || random(4) > 0)
            await tagMember(tx, { memberId: p.id(i), tag: 'attended', actor: by });
        await createSegment(tx, {
          name: 'Beta',
          definition:
            seed % 2
              ? { filter: { field: 'contact.tags', op: 'any_of', value: ['attended'] } }
              : everybody,
        });
        await evaluateSegmentsFor(tx, all.map(p.id));
      });
      // An erasure takes what was written within a tenth of a second of a move.
      const apart = () => new Promise((resolve) => setTimeout(resolve, 120));
      /** Who was on the member when each status and each snooze was written. */
      const about = new Map<string, number[]>();
      const writes: { memberId: string; on: number[] }[] = [];
      const added: number[][] = [];
      const log: string[] = [];
      const write = async (memberId: string, on: number[], step: number) => {
        if (!(await seen(p, on[0] as number)).member) return;
        const [text, year] = [`text-${step}-`, String(2100 + step)];
        const what = random(3);
        await apart();
        await p.run((tx) =>
          setSegmentMemberStatus(
            tx,
            {
              segment: 'Beta',
              memberId,
              ...(what === 1 ? {} : { status: text }),
              ...(what === 0 ? {} : { snooze_until: `${year}-05-05T00:00:00.000Z` }),
            },
            by,
          ),
        );
        await apart();
        writes.push({ memberId, on });
        if (what !== 1) about.set(text, on);
        if (what !== 0) about.set(year, on);
        log.push(`${['status', 'snooze', 'both'][what]} ${step} on ${on.join('+')}`);
      };
      const together = async (i: number) => {
        const holders = await Promise.all(all.map(p.holder));
        return { memberId: holders[i] as string, on: all.filter((j) => holders[j] === holders[i]) };
      };
      for (let step = 0; step < 14; step++) {
        const [a, b] = [random(count), random(count)];
        const op = step < 3 ? 0 : random(7);
        const { memberId, on } = await together(a);
        await apart();
        if (op < 2) await write(memberId, on, step);
        else if (op < 4) {
          if (on.includes(b)) continue;
          await mergeNow(p, a, b);
          log.push(`merge ${a} ${b}`);
        } else if (op === 6) {
          const add = random(3) > 0;
          await p.run(async (tx) => {
            const input = { segment: 'Beta', memberIds: [memberId] };
            await (add ? addToSegment(tx, input) : removeFromSegment(tx, input));
          });
          if (add) added.push(on);
          log.push(`${add ? 'add' : 'remove'} ${a}`);
        } else if (on.length > 1) {
          await p.run((tx) =>
            splitMemberIdentity(tx, p.accounts[a]?.id as string, {
              by,
              allowPinned: true,
              reason: 'wrong',
            }),
          );
          log.push(`split ${a}`);
        }
      }
      await apart();
      const { memberId, on: erased } = await together(random(count));
      const before = await quotes(p);
      const live = await Promise.all(all.map(p.holder));
      const edited = new Set(
        writes.filter((w) => w.on.some((i) => erased.includes(i))).map((w) => w.memberId),
      );
      await redactMember(t.db, p.ws, {
        memberId,
        reason: 'asked',
        actor: { type: 'user', id: 'owner' },
      });
      log.push(`erase ${erased.join('+')}`);
      const after = new Map((await quotes(p)).map((q) => [q.place, q.text ?? '']));
      const words = (text: string | null) => (text ?? '').match(/text-\d+-|21\d\d/g) ?? [];
      const touches = (word: string) => about.get(word)?.some((i) => erased.includes(i)) === true;
      const wrong: string[] = [];
      // A date in the log says nothing about anybody.
      for (const [place, text] of after)
        for (const word of words(text))
          if (touches(word) && !(place.startsWith('audit') && word.startsWith('21')))
            wrong.push(`${word} is still on ${place}`);
      for (const q of before) {
        // Of the member itself and of one that is no more the history goes as a
        // whole, but not what waits there for somebody else.
        if (q.member === memberId || (!q.waits && !live.includes(q.member))) continue;
        // An edit about the person goes from the log as a whole, and takes what
        // the edits before it say on that member along.
        if (edited.has(q.member)) continue;
        // Somebody added the member by hand while the person was on it: that row
        // is about them too, and goes with what it took over from the filter's.
        if (
          /^(explicit|waiting)/.test(q.place) &&
          !after.has(q.place) &&
          added.some((on) => on.some((i) => erased.includes(i)))
        )
          continue;
        for (const word of words(q.text))
          if (!touches(word) && !after.get(q.place)?.includes(word))
            wrong.push(`${word} went from ${q.place}`);
      }
      expect(wrong, log.join(', ')).toEqual([]);
    },
    60_000,
  );

  // The rules `TagWithItsPeople` and `ValueWithItsPerson` of the model, exactly:
  // each member has a list of rows, one for each person, and shows the first.
  it.each(Array.from({ length: (last ?? 1) - (first ?? 1) + 1 }, (_, i) => (first ?? 1) + i))(
    'labels that several people have stay with each of them (seed %i)',
    async (seed) => {
      let state = seed * 2654435761 + 7;
      const random = (n: number) => {
        state = (Math.imul(state ^ (state >>> 15), 2246822519) + 1) >>> 0;
        return (state >>> 8) % n;
      };
      const count = 4;
      const p = await people(count);
      const all = Array.from({ length: count }, (_, i) => i);
      await p.run((tx) => createSegment(tx, { name: 'Shared' }));
      const log: string[] = [];
      type Row = { person: number; value: string };
      const tagged = new Map<string, Row[]>();
      const cities = new Map<string, Row[]>();
      let written = 0;
      for (let step = 0; step < 30; step++) {
        const [a, b] = [random(count), random(count)];
        const op = random(8);
        const before = await Promise.all(all.map(p.holder));
        const memberId = before[a] as string;
        const [row] = await p.run((tx) =>
          tx.select().from(schema.members).where(eq(schema.members.id, memberId)),
        );
        const person =
          row?.anchorIdentityId == null
            ? a
            : p.accounts.findIndex((x) => x.id === row.anchorIdentityId);
        const has = (tagged.get(memberId) ?? []).length > 0;
        if (op === 0) {
          await p.run(async (tx) => {
            await tagMember(tx, { memberId, tag: 'shared', actor: by });
            await addToSegment(tx, { segment: 'Shared', memberIds: [memberId] });
          });
          if (!has) tagged.set(memberId, [{ person, value: 'shared' }]);
          log.push(`tag ${a}`);
        } else if (op === 1) {
          if (random(2) || !has) continue;
          await p.run(async (tx) => {
            await untagMember(tx, { memberId, tag: 'shared' });
            await removeFromSegment(tx, { segment: 'Shared', memberIds: [memberId] });
          });
          tagged.delete(memberId);
          log.push(`untag ${a}`);
        } else if (op === 2) {
          const rows = cities.get(memberId) ?? [];
          // Now and then what shows already: that changes nothing.
          const again = rows.length > 0 && random(3) === 0;
          const value = again ? (rows[0] as Row).value : `value ${written++}`;
          await p.run((tx) => setCustomField(tx, { memberId, field: 'city', value }));
          if (!again)
            cities.set(memberId, [
              { person, value },
              ...rows.slice(1).filter((r) => r.person !== person),
            ]);
          log.push(`${value} on ${a} about ${person}`);
        } else if (op < 5) {
          if (memberId === before[b]) continue;
          await p.merge(a, b);
          log.push(`merge ${a} ${b}`);
        } else {
          const open = await p.run((tx) =>
            tx
              .select()
              .from(schema.links)
              .where(isNull(schema.links.removedAt))
              .orderBy(schema.links.createdAt),
          );
          if (open.length === 0) continue;
          const pick = open[random(open.length)];
          if (op < 7) await p.undo(pick?.id as string);
          else if (b % 2)
            await p.run((tx) => splitMemberIdentity(tx, p.accounts[a]?.id as string, { by }));
          else
            await p.run((tx) =>
              bulkUnmerge(tx, {
                filter: { connectionId: p.connection },
                by,
                reason: 'wrong',
                allowRelink: true,
              }),
            );
          const name = (id?: string) => p.accounts.findIndex((x) => x.id === id);
          log.push(
            op < 7
              ? `undo ${name(pick?.aIdentityId)} ${name(pick?.bIdentityId)}`
              : b % 2
                ? `split ${a}`
                : 'undo all',
          );
        }
        const holders = await Promise.all(all.map(p.holder));
        for (const lists of [tagged, cities]) {
          // A merge puts the rows of the member that went behind the other's. A
          // split gives each row to its own person, in the same order.
          const survivors = [...lists].sort(
            ([x], [y]) => Number(holders.includes(y)) - Number(holders.includes(x)),
          );
          const next = new Map<string, Row[]>();
          for (const [, rows] of survivors)
            for (const r of rows) {
              const to = holders[r.person] as string;
              next.set(to, [...(next.get(to) ?? []), r]);
            }
          lists.clear();
          for (const [to, rows] of next) lists.set(to, rows);
        }
        for (const i of all) {
          const now = await p.held(i);
          const on = holders[i] as string;
          const told = `${i} after ${log.join(', ')}`;
          const shared = (tagged.get(on) ?? []).length > 0;
          expect(now.tags, told).toEqual(shared ? ['shared'] : []);
          expect(now.segments, told).toEqual(shared ? ['Shared:explicit'] : []);
          expect(now.values.city, told).toBe(cities.get(on)?.[0]?.value);
        }
        const waiting = await p.run((tx) => tx.select().from(schema.labelDuplicates));
        const behind = (lists: Map<string, Row[]>) =>
          [...lists.values()].reduce((n, rows) => n + rows.length - 1, 0);
        expect(waiting.length, log.join(', ')).toBe(2 * behind(tagged) + behind(cities));
      }
    },
  );

  it('keeps the same snooze that two people chose, each for their own', async () => {
    const p = await everyoneIn(3);
    const [c, b] = anchorFirst(p, 1, 2) as [number, number];
    for (const i of [b, c]) {
      await (await p.beta(i)).add();
      await (await p.beta(i)).write({ status: `of ${i}`, snooze_until: later });
    }
    const outer = await p.merge(0, b);
    const inner = await p.merge(b, c);
    await p.undo(outer);
    await (await p.beta(c)).write({ status: 'mine' });
    await p.undo(inner);
    expect((await seen(p, b)).snoozedUntil).toBe(later);
    expect((await seen(p, c)).snoozedUntil).toBe(later);
  });

  it('does not bring back a snooze that somebody cleared, from a row that borrowed it', async () => {
    const p = await everyoneIn(4);
    const [c, b] = anchorFirst(p, 1, 2) as [number, number];
    await (await p.beta(c)).write({ status: 'C' });
    for (const i of [3, b]) await (await p.beta(i)).add();
    await (await p.beta(3)).write({ status: 'D' });
    await (await p.beta(b)).write({ status: 'B', snooze_until: later });
    const cd = await p.merge(c, 3);
    const ab = await p.merge(0, b);
    const bc = await p.merge(b, c);
    await p.undo(cd);
    await p.undo(ab);
    await (await p.beta(c)).write({ status: 'mine' });
    const again = await p.merge(0, b);
    await p.undo(bc);
    expect(await seen(p, 0)).toMatchObject({ status: 'B', snoozedUntil: later });
    await (await p.beta(0)).write({ snooze_until: null });
    await (await p.beta(0)).remove();
    await p.undo(again);
    expect((await seen(p, b)).snoozedUntil).toBeNull();
  });

  it.each(['status', 'snooze'] as const)(
    'an erasure takes a %s that was written on a member in between',
    async (half) => {
      const apart = () => new Promise((resolve) => setTimeout(resolve, 160));
      const p = await everyoneIn(4);
      const [c, b] = anchorFirst(p, 1, 2) as [number, number];
      const step = async (f: () => Promise<unknown>) => {
        await apart();
        await f();
      };
      await step(async () => (await p.beta(c)).add());
      await step(() => mergeNow(p, b, c));
      let outer = '';
      await step(async () => {
        outer = await mergeNow(p, 0, b);
      });
      await step(() => undoPinned(p, outer));
      expect(await p.holder(b)).toBe(await p.holder(c));
      await step(async () =>
        (await p.beta(c)).write(
          half === 'status' ? { status: 'secret' } : { snooze_until: '2177-01-01T00:00:00.000Z' },
        ),
      );
      await step(() => mergeNow(p, 3, c));
      await step(() =>
        p.run((tx) =>
          splitMemberIdentity(tx, p.accounts[b]?.id as string, {
            by,
            allowPinned: true,
            reason: 'wrong',
          }),
        ),
      );
      await step(async () => (await p.beta(c)).remove());
      await apart();
      await redactMember(t.db, p.ws, {
        memberId: await p.holder(b),
        reason: 'asked',
        actor: by,
      });
      const left = (await quotes(p)).filter(
        (q) =>
          /secret/.test(q.text ?? '') ||
          (!q.place.startsWith('audit') && /2177/.test(q.text ?? '')),
      );
      expect(left).toEqual([]);
    },
    30_000,
  );

  it.each(['status', 'snooze'] as const)(
    'an erasure leaves a %s that was the same as the erased person’s',
    async (half) => {
      const apart = () => new Promise((resolve) => setTimeout(resolve, 160));
      const p = await everyoneIn(3);
      const [c, b] = anchorFirst(p, 1, 2) as [number, number];
      const same =
        half === 'status' ? { status: 'called' } : { snooze_until: '2150-01-01T00:00:00.000Z' };
      await (await p.beta(0)).add();
      await (await p.beta(b)).add();
      await (await p.beta(b)).write(same);
      await apart();
      const first = await p.merge(0, b);
      await p.merge(b, c);
      await apart();
      // The membership of b waits while somebody writes the same about person 0.
      await (await p.beta(0)).write(same);
      await apart();
      await undoPinned(p, first);
      await apart();
      await (await p.beta(c)).remove();
      const before = await seen(p, b);
      expect(before.status ?? before.snoozedUntil).toBe(Object.values(same)[0]);
      await redactMember(t.db, p.ws, { memberId: await p.holder(0), reason: 'asked', actor: by });
      expect(await seen(p, b)).toEqual(before);
    },
    30_000,
  );

  it.each(['status', 'snooze'] as const)('returns the only copy of a borrowed %s', async (half) => {
    const p = await everyoneIn(4);
    for (const i of [0, 2, 3]) await (await p.beta(i)).add();
    if (half === 'status') await (await p.beta(2)).write({ status: 'B' });
    await p.merge(1, 2);
    if (half === 'snooze') await (await p.beta(1)).write({ snooze_until: later });
    await (await p.beta(1)).remove();
    await (await p.beta(1)).write(half === 'status' ? { snooze_until: later } : { status: 'A' });
    await p.merge(1, 3);
    await p.merge(0, 1);
    await p.run((tx) =>
      bulkUnmerge(tx, {
        filter: { connectionId: p.connection },
        by,
        reason: 'wrong',
        allowRelink: true,
        allowPinned: true,
      }),
    );
    expect(await seen(p, 2)).toMatchObject(
      half === 'status' ? { status: 'B' } : { snoozedUntil: later },
    );
  });

  it('does not take a borrowed snooze of the same day for its own', async () => {
    const p = await everyoneIn(4);
    // The account that is first stands for a merged member.
    const order = [1, 2, 3].sort((a, b) =>
      (p.accounts[a]?.id as string) < (p.accounts[b]?.id as string) ? -1 : 1,
    );
    const [c, x, b] = order as [number, number, number];
    await (await p.beta(x)).add();
    await (await p.beta(x)).write({ snooze_until: later });
    const ax = await p.merge(0, x);
    await p.merge(x, c);
    await p.undo(ax);
    await (await p.beta(c)).write({ status: 'first' });
    await (await p.beta(b)).add();
    const ab = await p.merge(0, b);
    const bc = await p.merge(b, c);
    await p.undo(ab);
    await (await p.beta(c)).write({ snooze_until: later });
    await (await p.beta(c)).write({ status: 'second' });
    await (await p.beta(c)).remove();
    await p.undo(bc);
    expect((await seen(p, b)).snoozedUntil).toBe(later);
  });

  it('an erasure takes a snooze that was written again while two were one', async () => {
    const apart = () => new Promise((resolve) => setTimeout(resolve, 160));
    const p = await everyoneIn(3);
    const date = '2150-01-01T00:00:00.000Z';
    await (await p.beta(1)).add();
    await (await p.beta(1)).write({ snooze_until: date });
    await (await p.beta(1)).write({ snooze_until: null });
    await apart();
    const link = await p.merge(0, 1);
    await apart();
    await (await p.beta(0)).write({ snooze_until: date });
    await apart();
    await (await p.beta(0)).remove();
    await apart();
    await undoPinned(p, link);
    await apart();
    await redactMember(t.db, p.ws, { memberId: await p.holder(0), reason: 'asked', actor: by });
    expect((await seen(p, 1)).snoozedUntil).toBeNull();
  }, 30_000);

  it('an erasure takes a snooze that was cleared and set again while two were one', async () => {
    const apart = () => new Promise((resolve) => setTimeout(resolve, 160));
    const p = await everyoneIn(3);
    const date = '2150-01-01T00:00:00.000Z';
    await (await p.beta(1)).add();
    await (await p.beta(1)).write({ snooze_until: date });
    await apart();
    const link = await p.merge(0, 1);
    await apart();
    await (await p.beta(0)).write({ snooze_until: null });
    await (await p.beta(0)).write({ snooze_until: date });
    await apart();
    await (await p.beta(0)).remove();
    await apart();
    await undoPinned(p, link);
    await apart();
    await redactMember(t.db, p.ws, { memberId: await p.holder(0), reason: 'asked', actor: by });
    expect((await seen(p, 1)).snoozedUntil).toBeNull();
  }, 30_000);

  it('an erasure takes a snooze whose day somebody else got as well', async () => {
    const apart = () => new Promise((resolve) => setTimeout(resolve, 160));
    const p = await everyoneIn(4);
    const date = '2150-01-01T00:00:00.000Z';
    /** Merge person 3 into this one, do something there, and undo it. */
    const during = async (i: number, f: () => Promise<unknown>) => {
      const link = await p.merge(i, 3);
      await apart();
      await f();
      await apart();
      await undoPinned(p, link);
      await apart();
    };
    await (await p.beta(3)).add();
    await during(1, async () => (await p.beta(1)).write({ snooze_until: date }));
    // The membership of person 3 waits here, behind the one of person 0.
    await (await p.beta(0)).add();
    await during(0, async () => (await p.beta(0)).write({ snooze_until: date }));
    await during(2, async () => (await p.beta(2)).remove());
    await redactMember(t.db, p.ws, { memberId: await p.holder(1), reason: 'asked', actor: by });
    expect((await seen(p, 3)).snoozedUntil).toBeNull();
    expect((await seen(p, 0)).snoozedUntil).toBe(date);
  }, 30_000);
});
