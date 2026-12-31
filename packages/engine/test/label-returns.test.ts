/**
 * Undoing a merge gives back what the merge carried (`label-returns.ts`).
 *
 * `models/Labels.tla` describes the rule. The last test runs orders that a
 * seed decides against the real code: LABEL_SEEDS=1-200 searches for longer.
 */
import { link, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  bulkUnmerge,
  createSegment,
  memberLabels,
  recomputeProfiles,
  redactMember,
  removeFromSegment,
  setCustomField,
  setSegmentMemberStatus,
  tagMember,
  undoGroup,
  unmergeLink,
  untagMember,
} from '../src/index.js';
import { splitMemberIdentity } from '../src/unmerge.js';

const by = userActor;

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
            memberCreatedAt: new Date(Date.UTC(2026, 0, i + 1)),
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
      expect(returned).toBeGreaterThan(0);
    },
  );

  // The rules `TagWithItsPeople` and `ValueWithItsPerson` of the model.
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
      /** People who must have the tag, who can have it, and who lost it. */
      const had = new Set<number>();
      const may = new Set<number>();
      const took = new Set<number>();
      const own = new Map<number, string>();
      let written = 0;
      for (let step = 0; step < 24; step++) {
        const [a, b] = [random(count), random(count)];
        const op = random(8);
        const before = await Promise.all(all.map(p.holder));
        const memberId = before[a] as string;
        const there = all.filter((i) => before[i] === memberId);
        const [row] = await p.run((tx) =>
          tx.select().from(schema.members).where(eq(schema.members.id, memberId)),
        );
        const person =
          row?.anchorIdentityId == null
            ? a
            : p.accounts.findIndex((x) => x.id === row.anchorIdentityId);
        const shown = (await p.held(a)).values.city as string | undefined;
        if (op === 0) {
          if (there.some((i) => may.has(i))) continue;
          await p.run(async (tx) => {
            await tagMember(tx, { memberId, tag: 'shared', actor: by });
            await addToSegment(tx, { segment: 'Shared', memberIds: [memberId] });
          });
          had.add(person);
          for (const i of there) if (i === person || took.has(i)) may.add(i);
          log.push(`tag ${a}`);
        } else if (op === 1) {
          if (random(2) || !there.some((i) => may.has(i))) continue;
          await p.run(async (tx) => {
            await untagMember(tx, { memberId, tag: 'shared' });
            await removeFromSegment(tx, { segment: 'Shared', memberIds: [memberId] });
          });
          for (const i of there) {
            if (may.has(i)) took.add(i);
            may.delete(i);
            had.delete(i);
          }
          log.push(`untag ${a}`);
        } else if (op === 2) {
          const value = `value ${written++}`;
          await p.run((tx) => setCustomField(tx, { memberId, field: 'city', value }));
          for (const i of there) if (own.get(i) === shown) own.delete(i);
          own.set(person, value);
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
        const told = `after ${log.join(', ')}`;
        for (const i of all) {
          const now = await p.held(i);
          const beside = all.filter((x) => holders[x] === holders[i]);
          for (const has of [
            now.tags.includes('shared'),
            now.segments.includes('Shared:explicit'),
          ]) {
            if (had.has(i)) expect(has, `${i} has it ${told}`).toBe(true);
            if (has)
              expect(
                beside.some((x) => may.has(x)),
                `${i} can have it ${told}`,
              ).toBe(true);
          }
          const value = now.values.city;
          if (own.has(i)) expect(value, `${i} has a value ${told}`).toBeDefined();
          if (own.has(i) && beside.length === 1) expect(value, `${i} ${told}`).toBe(own.get(i));
          if (value !== undefined)
            expect(
              beside.some((x) => own.get(x) === value),
              `${i} shows ${value} ${told}`,
            ).toBe(true);
        }
      }
    },
  );
});
