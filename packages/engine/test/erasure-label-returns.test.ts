/**
 * An erasure after a merge was undone: what a merge carried, kept behind another
 * label or gave back is still found, and nobody else's goes with it.
 */
import { randomUUID } from 'node:crypto';
import { SKEW_MS, schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  addNote,
  addToSegment,
  createSegment,
  mergeMembers,
  recomputeProfiles,
  redactMember,
  removeFromSegment,
  setCustomField,
  setSegmentMemberStatus,
  tagMember,
  unmergeLink,
  updateNote,
  updateSegment,
} from '../src/index.js';

const by = { type: 'user' as const, id: 'tester' };
/** Wide enough for the attribution margins: see `erasure-adversarial.test.ts`. */
const tick = () => new Promise((r) => setTimeout(r, 2 * SKEW_MS + 50));

describe.skipIf(databaseUrl() === null)('an erasure after an undone merge', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  /** One member for each name. The first is the oldest, so it keeps its id. */
  async function people(...names: string[]) {
    const ws = await seedWorkspace(t.system);
    const run = <T>(f: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, f);
    const accounts = new Map<string, string>();
    await run(async (tx) => {
      const connection = await seedConnection(tx);
      const ingestRunId = await seedIngestRun(tx, connection);
      for (const [i, name] of names.entries()) {
        const who = await seedIdentity(tx, connection, {
          memberCreatedAt: new Date(Date.now() - (names.length - i) * 86_400_000),
        });
        accounts.set(name, who.id);
        await tx.insert(schema.observations).values({
          identityId: who.id,
          ingestRunId,
          field: 'name',
          value: `person ${name}`,
          valueNorm: `person ${name}`,
          verified: true,
          observedAt: new Date(),
        });
        await recomputeProfiles(tx, [who.memberId], { membershipChanged: true });
      }
      await createSegment(tx, { name: 'Beta' });
    });
    await tick();
    const id = (name: string) => run((tx) => memberOf(tx, accounts.get(name) as string));
    const on = async (name: string, f: (tx: TenantTx, memberId: string) => Promise<unknown>) => {
      const memberId = await id(name);
      await run((tx) => f(tx, memberId));
      await tick();
    };
    const merge = async (a: string, b: string) => {
      const [memberId, otherMemberId] = [await id(a), await id(b)];
      const { linkId } = await run((tx) =>
        mergeMembers(tx, { memberId, otherMemberId, reason: 'same', actor: by }),
      );
      await tick();
      return linkId as string;
    };
    const undo = async (linkId: string) => {
      await run((tx) =>
        unmergeLink(tx, linkId, { by, reason: 'two', allowPinned: true, allowRelink: true }),
      );
      await tick();
    };
    const erase = async (name: string) =>
      redactMember(t.db, ws, { memberId: await id(name), actor: by, reason: 'request' });
    /** Every copy of a label that the database has, as text. */
    const everywhere = () =>
      run(async (tx) => {
        const { rows } = await tx.execute<{ v: string }>(sql`
          select to_jsonb(x)::text as v from audit_events x
          union all select to_jsonb(x)::text from label_duplicates x
          union all select to_jsonb(x)::text from member_custom_values x
          union all select to_jsonb(x)::text from segment_members x
          union all select to_jsonb(x)::text from segment_memberships x
          union all select to_jsonb(x)::text from notes x
          union all select to_jsonb(x)::text from note_revisions x`);
        return rows.map((r) => r.v).join('\n');
      });
    return { run, id, on, merge, undo, erase, everywhere };
  }
  const city = (value: string) => (tx: TenantTx, memberId: string) =>
    setCustomField(tx, { memberId, field: 'city', value });
  const status = (value: string) => (tx: TenantTx, memberId: string) =>
    setSegmentMemberStatus(tx, { segment: 'Beta', memberId, status: value }, by);

  it('leaves no copy of a value that waited, came back and was erased', async () => {
    const p = await people('ann', 'bea', 'cy');
    await p.on('ann', city('London'));
    await p.on('bea', city('Paris'));
    await p.on('cy', city('Rome'));
    const first = await p.merge('ann', 'bea');
    await p.merge('ann', 'cy');
    expect(await p.everywhere()).toContain('Paris');
    await p.undo(first);
    await p.erase('bea');
    const left = await p.everywhere();
    expect(left).not.toContain('Paris');
    // Cy's still waits behind Ann's.
    expect(left).toContain('London');
    expect(left).toContain('Rome');
  });

  it.each(['bea', 'cy'] as const)(
    'erases only the one of two people whose labels waited in one member: %s',
    async (name) => {
      const other = name === 'bea' ? 'cy' : 'bea';
      const p = await people('ann', 'bea', 'cy');
      const note = (body: string) => (tx: TenantTx, targetId: string) =>
        addNote(tx, { targetType: 'member', targetId, body, requestId: randomUUID() }, by);
      for (const who of ['bea', 'cy']) {
        await p.on(who, city(`${who} city`));
        await p.on(who, status(`${who} status`));
        await p.on(who, note(`${who} note`));
      }
      const first = await p.merge('ann', 'bea');
      const second = await p.merge('ann', 'cy');
      await p.undo(first);
      // Whoever goes must not be Ann's member, which would take everything on it.
      if (name === 'cy') await p.undo(second);
      await p.erase(name);
      const left = await p.everywhere();
      for (const what of ['city', 'status', 'note']) {
        expect(left).not.toContain(`${name} ${what}`);
        expect(left).toContain(`${other} ${what}`);
      }
    },
  );

  it('erases a value that showed only because an earlier erasure uncovered it', async () => {
    const p = await people('ann', 'bea', 'cy', 'dan');
    const wrong = await p.merge('ann', 'cy');
    await p.on('ann', city('window'));
    await p.undo(wrong);
    // Dan's accounts were on Bea's member when somebody wrote this.
    const second = await p.merge('bea', 'dan');
    await p.on('bea', city('Paris'));
    await p.undo(second);
    await p.merge('ann', 'bea');
    const [ann, since] = [await p.id('ann'), new Date()];
    await p.erase('cy');
    expect(await p.everywhere()).toContain('Paris');
    const updates = await p.run((tx) =>
      tx.execute<{ payload: unknown }>(sql`select payload from outbound_events
        where topic = 'member.updated' and created_at >= ${since} and payload ->> 'member_id' = ${ann}`),
    );
    expect(updates.rows).toContainEqual({
      payload: expect.objectContaining({ changed: ['custom_fields'], custom_fields: ['city'] }),
    });
    await p.erase('dan');
    expect(await p.everywhere()).not.toContain('Paris');
  });

  it('finds what was written during the wrong merge behind a later one', async () => {
    const p = await people('ann', 'bea', 'cy');
    await p.on('ann', city('London'));
    await p.on('bea', (tx, memberId) => tagMember(tx, { memberId, tag: 'x', actor: by }));
    // The older id is Ann's: Bea and Cy are one, wrongly.
    const wrong = await p.merge('bea', 'cy');
    await p.on('bea', city('window'));
    await p.undo(wrong);
    await p.merge('ann', 'bea');
    expect(await p.everywhere()).toContain('window');
    await p.erase('cy');
    const left = await p.everywhere();
    expect(left).not.toContain('window');
    expect(left).toContain('London');
  });

  it('shows the label that waited when the one in front of it was a copy', async () => {
    const p = await people('ann', 'bea', 'cy');
    const wrong = await p.merge('ann', 'cy');
    await p.on('ann', city('window'));
    await p.undo(wrong);
    await p.on('bea', city('Paris'));
    const merged = await p.merge('ann', 'bea');
    await p.erase('cy');
    const shown = await p.run(async (tx) =>
      tx.select({ value: schema.memberCustomValues.value }).from(schema.memberCustomValues),
    );
    expect(shown).toEqual([{ value: 'Paris' }]);
    expect(await p.everywhere()).not.toContain('window');
    await p.undo(merged);
    const [mine] = await p.run(async (tx) => tx.select().from(schema.memberCustomValues));
    expect(mine).toMatchObject({ value: 'Paris', memberId: await p.id('bea') });
  });

  it('erases a note that was edited during the wrong merge, and looks at its holder again', async () => {
    const p = await people('ann', 'bea', 'cy');
    await p.run((tx) =>
      createSegment(tx, {
        name: 'Noted',
        definition: { filter: { field: 'contact.has_notes', op: 'is', value: true } },
      }),
    );
    let note = '';
    await p.on('bea', async (tx, memberId) => {
      note = (
        await addNote(
          tx,
          { targetType: 'member', targetId: memberId, body: 'draft', requestId: randomUUID() },
          by,
        )
      ).id;
    });
    const wrong = await p.merge('bea', 'cy');
    await p.on('bea', (tx) => updateNote(tx, { note_id: note, body: 'about both' }, by));
    await p.undo(wrong);
    await p.merge('ann', 'bea');
    const inside = async () => {
      const ann = await p.id('ann');
      const { rows } = await p.run((tx) =>
        tx.execute(sql`select 1 from segment_memberships m join segments s on s.id = m.segment_id
          where s.name = 'Noted' and m.member_id = ${ann}::uuid and m.left_at is null`),
      );
      return rows.length;
    };
    expect(await inside()).toBe(1);
    await p.erase('cy');
    expect(await p.everywhere()).not.toMatch(/draft|about both/);
    expect(await inside()).toBe(0);
  });

  it.each(['status', 'snooze'] as const)(
    'erases a status that a later edit of the %s quotes',
    async (edit) => {
      const p = await people('ann', 'bea');
      await p.on('ann', (tx, memberId) =>
        addToSegment(tx, { segment: 'Beta', memberIds: [memberId] }),
      );
      await p.on('ann', status('before'));
      const wrong = await p.merge('ann', 'bea');
      await p.on('ann', status('window'));
      await p.undo(wrong);
      if (edit === 'snooze')
        await p.on('ann', (tx, memberId) =>
          setSegmentMemberStatus(
            tx,
            {
              segment: 'Beta',
              memberId,
              snooze_until: new Date(Date.now() + 86_400_000).toISOString(),
            },
            by,
          ),
        );
      await p.on('ann', status('after'));
      await p.on('ann', status('last'));
      await p.erase('bea');
      const audit = await p.run((tx) =>
        tx
          .select({ before: schema.auditEvents.before, after: schema.auditEvents.after })
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'segment.member_status_changed'))
          .orderBy(schema.auditEvents.createdAt),
      );
      expect(JSON.stringify(audit)).not.toContain('window');
      expect(audit[0]?.after).toMatchObject({ status: 'before' });
      expect(audit.at(-1)).toMatchObject({
        before: { status: 'after' },
        after: { status: 'last' },
      });
    },
  );

  it.each(['returned', 'promoted', 'snoozed'] as const)(
    'erases a status that stayed in the history of a segment: %s',
    async (how) => {
      const p = await people('ann', 'bea', 'cy');
      const leave = (tx: TenantTx, memberId: string) =>
        removeFromSegment(tx, { segment: 'Beta', memberIds: [memberId] });
      if (how === 'returned') {
        // Set on Bea while Cy's accounts were there. It goes to Ann and back.
        const wrong = await p.merge('bea', 'cy');
        await p.on('bea', status('window'));
        await p.undo(wrong);
        const merged = await p.merge('ann', 'bea');
        await p.undo(merged);
        await p.on('bea', leave);
      } else if (how === 'snoozed') {
        const wrong = await p.merge('bea', 'cy');
        await p.on('bea', status('window'));
        await p.undo(wrong);
        await p.on('bea', (tx, memberId) =>
          setSegmentMemberStatus(
            tx,
            {
              segment: 'Beta',
              memberId,
              snooze_until: new Date(Date.now() + 86_400_000).toISOString(),
            },
            by,
          ),
        );
        await p.on('bea', leave);
      } else {
        // In by the filter, and added by hand later.
        await p.on('bea', (tx, memberId) => tagMember(tx, { memberId, tag: 'bea', actor: by }));
        await p.run((tx) =>
          updateSegment(tx, {
            segment: 'Beta',
            definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['bea'] } },
          }),
        );
        const wrong = await p.merge('bea', 'cy');
        await p.on('bea', status('window'));
        await p.undo(wrong);
        await p.on('bea', (tx, memberId) =>
          addToSegment(tx, { segment: 'Beta', memberIds: [memberId] }),
        );
        await p.on('bea', leave);
      }
      await p.erase('cy');
      expect(await p.everywhere()).not.toContain('window');
    },
  );

  it('erases a status that a snooze kept on another person', async () => {
    const p = await people('ann', 'bea', 'cy');
    const wrong = await p.merge('bea', 'cy');
    await p.on('bea', status('window'));
    await p.undo(wrong);
    const merged = await p.merge('ann', 'bea');
    await p.on('ann', (tx, memberId) =>
      setSegmentMemberStatus(
        tx,
        {
          segment: 'Beta',
          memberId,
          snooze_until: new Date(Date.now() + 86_400_000).toISOString(),
        },
        by,
      ),
    );
    await p.undo(merged);
    await p.erase('cy');
    expect(await p.everywhere()).not.toContain('window');
  });

  const join = (tx: TenantTx, memberId: string) =>
    addToSegment(tx, { segment: 'Beta', memberIds: [memberId] });
  const snooze = (tx: TenantTx, memberId: string) =>
    setSegmentMemberStatus(
      tx,
      {
        segment: 'Beta',
        memberId,
        snooze_until: new Date(Date.now() + 86_400_000).toISOString(),
      },
      by,
    );
  const inBeta = (p: Awaited<ReturnType<typeof people>>) =>
    p.run((tx) =>
      tx
        .select({ memberId: schema.segmentMembers.memberId, status: schema.segmentMembers.status })
        .from(schema.segmentMembers),
    );

  it("keeps another person's status when a second membership showed at the same undo", async () => {
    const p = await people('ann', 'bea', 'cy');
    await p.on('bea', join);
    await p.on('cy', status('about cy'));
    const wrong = await p.merge('ann', 'cy');
    await p.merge('ann', 'bea');
    await p.undo(wrong);
    const cy = await p.id('cy');
    // What a closed membership and the audit log quote is Cy's as well.
    await p.on('cy', (tx, memberId) =>
      removeFromSegment(tx, { segment: 'Beta', memberIds: [memberId] }),
    );
    await p.on('cy', status('still cy'));
    await p.erase('ann');
    expect(await inBeta(p)).toEqual([{ memberId: cy, status: 'still cy' }]);
    const closed = await p.run((tx) =>
      tx
        .select({ status: schema.segmentMemberships.status })
        .from(schema.segmentMemberships)
        .where(
          sql`${schema.segmentMemberships.memberId} = ${cy}::uuid and ${schema.segmentMemberships.leftAt} is not null`,
        ),
    );
    expect(closed).toEqual([{ status: 'about cy' }]);
  });

  it('keeps a membership from after the merge that somebody only snoozed', async () => {
    const p = await people('ann', 'bea');
    await p.undo(await p.merge('ann', 'bea'));
    await p.on('ann', join);
    await p.on('ann', snooze);
    await p.erase('bea');
    expect(await inBeta(p)).toEqual([{ memberId: await p.id('ann'), status: null }]);
  });

  it.each(['shows', 'waits'] as const)(
    'takes only the status off a membership that is newer than it, which %s',
    async (how) => {
      const p = await people('ann', 'bea', 'cy');
      await p.on('bea', (tx, memberId) => tagMember(tx, { memberId, tag: 'bea', actor: by }));
      await p.run((tx) =>
        updateSegment(tx, {
          segment: 'Beta',
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['bea'] } },
        }),
      );
      const wrong = await p.merge('bea', 'cy');
      await p.on('bea', status('window'));
      await p.undo(wrong);
      // In by the filter with that status, and added by hand now.
      await p.on('bea', join);
      if (how === 'waits') {
        await p.on('ann', join);
        await p.merge('ann', 'bea');
      }
      await p.erase('cy');
      expect(await p.everywhere()).not.toContain('window');
      expect(await inBeta(p)).toEqual([{ memberId: await p.id('bea'), status: null }]);
      const { rows } = await p.run((tx) => tx.execute(sql`select 1 from label_duplicates`));
      expect(rows).toHaveLength(how === 'waits' ? 1 : 0);
    },
  );

  it.each([false, true])(
    "keeps a member's own status after somebody else's membership was there: uncovered %s",
    async (uncovered) => {
      const p = await people('ann', 'bea', 'cy', 'dan');
      await p.on('ann', (tx, memberId) => tagMember(tx, { memberId, tag: 'in', actor: by }));
      await p.run((tx) =>
        updateSegment(tx, {
          segment: 'Beta',
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['in'] } },
        }),
      );
      await p.on('ann', status('about ann'));
      if (uncovered) {
        const wrong = await p.merge('bea', 'dan');
        await p.on('bea', join);
        await p.undo(wrong);
      }
      await p.on('cy', status('about cy'));
      if (uncovered) await p.merge('ann', 'bea');
      const second = await p.merge('ann', 'cy');
      if (uncovered) await p.erase('dan');
      await p.undo(second);
      await p.erase('cy');
      const left = await p.everywhere();
      expect(left).not.toContain('about cy');
      const ann = await p.id('ann');
      const [open] = await p.run((tx) =>
        tx
          .select({ status: schema.segmentMemberships.status })
          .from(schema.segmentMemberships)
          .where(
            sql`${schema.segmentMemberships.memberId} = ${ann}::uuid and ${schema.segmentMemberships.leftAt} is null`,
          ),
      );
      expect(open).toEqual({ status: 'about ann' });
    },
  );

  it('erases a status on a member whose own membership hides another one', async () => {
    const p = await people('ann', 'bea', 'cy');
    await p.on('ann', (tx, memberId) => tagMember(tx, { memberId, tag: 'in', actor: by }));
    await p.run((tx) =>
      updateSegment(tx, {
        segment: 'Beta',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['in'] } },
      }),
    );
    await p.on('ann', status('about ann'));
    await p.on('bea', status('about bea'));
    await p.on('cy', join);
    const wrong = await p.merge('ann', 'bea');
    // The status stays, on the membership that Ann has through the filter.
    await p.on('ann', (tx, memberId) =>
      removeFromSegment(tx, { segment: 'Beta', memberIds: [memberId] }),
    );
    await p.undo(wrong);
    await p.on('ann', join);
    await p.merge('ann', 'cy');
    await p.erase('bea');
    expect(await p.everywhere()).not.toContain('about bea');
  });

  it('erases a status that came with a member whose other account joined later', async () => {
    const p = await people('ann', 'bea', 'cy');
    await p.on('ann', (tx, memberId) => tagMember(tx, { memberId, tag: 'in', actor: by }));
    await p.run((tx) =>
      updateSegment(tx, {
        segment: 'Beta',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['in'] } },
      }),
    );
    await p.on('ann', status('about ann'));
    await p.on('bea', status('about bea'));
    const first = await p.merge('bea', 'cy');
    const second = await p.merge('ann', 'bea');
    await p.on('ann', (tx, memberId) =>
      removeFromSegment(tx, { segment: 'Beta', memberIds: [memberId] }),
    );
    await p.undo(second);
    await p.undo(first);
    await p.on('cy', join);
    await p.merge('ann', 'cy');
    await p.erase('bea');
    expect(await p.everywhere()).not.toContain('about bea');
  });

  it('erases a closed status that an earlier erasure brought into view', async () => {
    const p = await people('ann', 'bea', 'cy', 'dan');
    // Dan's accounts were on Bea's member when somebody wrote this.
    const second = await p.merge('bea', 'dan');
    await p.on('bea', status('window'));
    await p.undo(second);
    const wrong = await p.merge('ann', 'cy');
    await p.on('ann', status('about cy'));
    await p.undo(wrong);
    await p.merge('ann', 'bea');
    await p.erase('cy');
    expect(await inBeta(p)).toEqual([{ memberId: await p.id('ann'), status: 'window' }]);
    await p.on('ann', (tx, memberId) =>
      removeFromSegment(tx, { segment: 'Beta', memberIds: [memberId] }),
    );
    expect(await p.everywhere()).toContain('window');
    await p.erase('dan');
    expect(await p.everywhere()).not.toContain('window');
  });

  it('says nothing about the person who left in the events of the undo', async () => {
    const p = await people('ann', 'bea');
    await p.on('bea', (tx, memberId) => tagMember(tx, { memberId, tag: 'vip', actor: by }));
    const linkId = await p.merge('ann', 'bea');
    const [ann, since] = [await p.id('ann'), new Date()];
    await p.undo(linkId);
    const events = await p.run((tx) =>
      tx.select().from(schema.outboundEvents).where(sql`created_at >= ${since}`),
    );
    const about = events.filter(
      (e) => (e.payload as { member_id?: string }).member_id === ann && e.topic !== 'member.merged',
    );
    expect(about.map((e) => e.topic)).toContain('member.untagged');
    expect(JSON.stringify(about)).not.toContain('person bea');
  });

  /*
   * What somebody writes on a member is about everybody whose accounts are there
   * at that time. An erasure of one of them takes it, and leaves what is only
   * about others. ERASURE_SEEDS=1-200 searches for longer.
   */
  const [first, last = first] = (process.env.ERASURE_SEEDS ?? '1-6').split('-').map(Number);
  it.concurrent.each(
    Array.from({ length: (last ?? 1) - (first ?? 1) + 1 }, (_, i) => (first ?? 1) + i),
  )('takes what is about the person, and nothing else (seed %i)', async (seed) => {
    let state = seed * 2654435761 + 11;
    const random = (n: number) => {
      state = (Math.imul(state ^ (state >>> 15), 2246822519) + 1) >>> 0;
      return (state >>> 8) % n;
    };
    const names = ['ann', 'bea', 'cy', 'dan'];
    const p = await people(...names);
    const holders = () => Promise.all(names.map(p.id));
    const together = async (name: string) => {
      const at = await p.id(name);
      return names.filter((_, i) => now[i] === at);
    };
    let now = await holders();
    const about = new Map<string, { kind: string; people: string[] }>();
    const log: string[] = [];
    const links: string[] = [];
    for (let step = 0; step < 14; step++) {
      const [name, other] = [names[random(4)] as string, names[random(4)] as string];
      const op = random(10);
      const text = `text-${step}-`;
      if (op < 5) {
        const kind = (['value', 'note', 'status', 'status', 'value'] as const)[op] as string;
        about.set(text, { kind, people: await together(name) });
        await p.on(
          name,
          kind === 'value'
            ? city(text)
            : kind === 'status'
              ? status(text)
              : (tx, targetId) =>
                  addNote(
                    tx,
                    { targetType: 'member', targetId, body: text, requestId: randomUUID() },
                    by,
                  ),
        );
        log.push(`${kind} ${text} on ${name}`);
      } else if (op < 8) {
        if ((await p.id(name)) === (await p.id(other))) continue;
        links.push(await p.merge(name, other));
        log.push(`merge ${name} ${other}`);
      } else {
        const [link] = links.splice(random(links.length || 1), 1);
        if (link === undefined) continue;
        await p.undo(link);
        log.push('undo');
      }
      now = await holders();
    }
    const live = () =>
      p.run(async (tx) => {
        const { rows } = await tx.execute<{ text: string; member: string }>(sql`
          select value as text, member_id as member from member_custom_values
          union all select status, member_id from segment_members where status is not null
          union all select body, member_id from notes
          union all select coalesce(label ->> 'value', label ->> 'status'), member_id
            from label_duplicates where coalesce(label ->> 'value', label ->> 'status') is not null`);
        return rows;
      });
    const before = await live();
    const name = names[random(4)] as string;
    const gone = await together(name);
    const at = await p.id(name);
    await p.erase(name);
    log.push(`erase ${gone.join('+')}`);
    const left = await p.everywhere();
    const touched = (people: readonly string[]) => people.some((who) => gone.includes(who));
    for (const [text, { people }] of about)
      if (touched(people)) expect(left, `${text} after ${log.join(', ')}`).not.toContain(text);
    const after = new Set((await live()).map((r) => r.text));
    for (const { text, member } of before) {
      const row = about.get(text);
      if (!row || touched(row.people) || member === at) continue;
      // A membership that was made while the person was there goes as a whole.
      const shared = [...about.values()].some(
        (o) =>
          o.kind === 'status' &&
          row.kind === 'status' &&
          touched(o.people) &&
          o.people.some((who) => row.people.includes(who)),
      );
      if (!shared) expect(after, `${text} after ${log.join(', ')}`).toContain(text);
    }
  });
});
