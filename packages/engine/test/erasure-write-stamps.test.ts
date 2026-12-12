/**
 * A row written after waiting behind a merge is dated after it.
 *
 * The erasure rule (ADR 0016, `erasureSubjects`) attributes a row on member
 * id X to the erased person when X held one of their accounts at the write.
 * A merge opens the survivor's window at its `member.merged` stamp: the
 * application clock, read under the graph lock — immediately for a review
 * decision or `match.identity`, after the load for `match --all`.
 *
 * Label, note and value writes take the same lock. Using `now()` (transaction
 * start) or a caller's request time would date a queued write before the
 * merge window, leaving it behind after undo and erasure. These tests cover
 * both a match job queued behind ingest and a `match --all` holding the lock
 * while it loads.
 */
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import {
  addToSegment,
  applyLabelAssertions,
  createTag,
  setCustomField,
  tagMember,
} from '../src/labels.js';
import { linkManualActor, manualConnection } from '../src/manual-activity.js';
import { mergeMembers } from '../src/merge-members.js';
import { addNote } from '../src/notes.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { createSegment } from '../src/segments.js';
import { unmergeLink } from '../src/unmerge.js';

const by = { type: 'user' as const, id: 'tester' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** How long the lock is held ahead of the merge's stamp, in both queues. */
const HELD_MS = 300;

describe.skipIf(databaseUrl() === null)('erasure write stamps behind a merge', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /**
   * Ada (one account, less activity) and Bea, two segments, and a tag on Bea
   * written well before anything else: Bea's own, which Ada's erasure must
   * leave alone.
   */
  async function people() {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const ada = await seedIdentity(tx, connection, { activity: 1, externalId: 'ada' });
      const bea = await seedIdentity(tx, connection, { activity: 5, externalId: 'bea' });
      await createSegment(tx, { name: 'Hand-picked' });
      await createTag(tx, { name: 'pushed' });
      const pushed = await createSegment(tx, {
        name: 'Pushed',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['pushed'] } },
        statuses: [
          {
            key: 'hot',
            label: 'Hot',
            tone: 'healthy',
            filter: { field: 'contact.tags', op: 'any_of', value: ['pushed'] },
          },
        ],
      });
      await tagMember(tx, { memberId: bea.memberId, tag: 'before' });
      return { ada, bea, pushedSegment: pushed.id };
    });
    await sleep(150);
    return { ws, ...seeded };
  }
  type People = Awaited<ReturnType<typeof people>>;

  /** Merge Ada into Bea, stamped as soon as it holds the graph lock. */
  const merge = (tx: TenantTx, p: People) =>
    mergeMembers(tx, {
      memberId: p.ada.memberId,
      otherMemberId: p.bea.memberId,
      reason: 'looked the same',
      actor: by,
    });

  /**
   * Every kind of write the rule dates by a stamp of its own, naming Ada's id
   * (each resolves it to the survivor under the lock), in one transaction. The
   * push reads its clock before the transaction begins, as a push does.
   */
  function write(p: People) {
    const requested = new Date();
    return t.db.tenant(p.ws, async (tx) => {
      const [begun] = (await tx.execute<{ start: Date }>(sql`select now() as start`)).rows;
      await tagMember(tx, { memberId: p.ada.memberId, tag: 'vip' });
      await setCustomField(tx, { memberId: p.ada.memberId, field: 'plan', value: 'gold' });
      await addToSegment(tx, { segment: 'Hand-picked', memberIds: [p.ada.memberId] });
      await addNote(tx, {
        targetType: 'member',
        targetId: p.ada.memberId,
        body: 'met Ada at the meetup',
        requestId: 'note-1',
      });
      await applyLabelAssertions(
        tx,
        [{ externalId: 'ada', kind: 'tag', key: 'pushed' }],
        new Map([['ada', p.ada.id]]),
        { actor: { type: 'api' }, now: requested },
      );
      const [ended] = (await tx.execute<{ at: Date }>(sql`select clock_timestamp() as at`)).rows;
      return {
        began: new Date((begun as { start: Date }).start),
        ended: new Date((ended as { at: Date }).at),
      };
    });
  }

  /** The merge's stamp, and the tag the waiting write put on Bea's id. */
  const stamps = (p: People) =>
    t.db.tenant(p.ws, async (tx) => {
      const [m] = await tx
        .select({ at: schema.auditEvents.createdAt })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.merged'));
      const [tag] = (
        await tx.execute<{ created_at: Date }>(sql`
          select mt.created_at from member_tags mt join tags t on t.id = mt.tag_id
          where mt.member_id = ${p.bea.memberId}::uuid and t.name = 'vip'`)
      ).rows;
      return { merge: new Date(m?.at as Date), tag: new Date(tag?.created_at as Date) };
    });

  /** Undo the merge, erase Ada, and read what is left on Bea's id. */
  async function eraseAdaAfterUndo(
    p: People,
    linkId: string,
    during: { began: Date; ended: Date },
  ) {
    await t.db.tenant(p.ws, (tx) =>
      unmergeLink(tx, linkId, { by, reason: 'two people', allowPinned: true }),
    );
    const adaNow = await t.db.tenant(p.ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, p.ada.id));
      await recomputeProfiles(tx, [row?.memberId as string, p.bea.memberId]);
      return row?.memberId as string;
    });
    expect(adaNow).not.toBe(p.bea.memberId);
    await redactMember(t.db, p.ws, { memberId: adaNow, reason: 'erasure request' });
    const bea = p.bea.memberId;
    return t.db.tenant(p.ws, async (tx) => ({
      tags: (
        await tx.execute<{ name: string }>(sql`
          select t.name from member_tags mt join tags t on t.id = mt.tag_id
          where mt.member_id = ${bea}::uuid order by t.name`)
      ).rows.map((r) => r.name),
      values: await tx
        .select({ value: schema.memberCustomValues.value })
        .from(schema.memberCustomValues)
        .where(eq(schema.memberCustomValues.memberId, bea)),
      explicit: await tx
        .select({ segmentId: schema.segmentMembers.segmentId })
        .from(schema.segmentMembers)
        .where(eq(schema.segmentMembers.memberId, bea)),
      notes: (await tx.select({ body: schema.notes.body }).from(schema.notes)).filter(
        (n) => n.body !== null,
      ),
      statuses: (
        await tx
          .select({ status: schema.segmentMemberships.status })
          .from(schema.segmentMemberships)
          .where(
            and(
              eq(schema.segmentMemberships.memberId, bea),
              eq(schema.segmentMemberships.segmentId, p.pushedSegment),
            ),
          )
      ).filter((s) => s.status !== null),
      events: (
        await tx.execute<{ redacted: boolean; written: boolean; own: boolean }>(sql`
          select e.redacted_at is not null as redacted,
                 e.created_at between ${during.began.toISOString()}::timestamptz
                   and ${during.ended.toISOString()}::timestamptz as written,
                 e.created_at < ${during.began.toISOString()}::timestamptz - interval '100 ms' as own
          from outbound_events e
          where e.topic = 'member.updated' and e.payload ->> 'member_id' = ${bea}`)
      ).rows,
    }));
  }

  function expectErased(left: Awaited<ReturnType<typeof eraseAdaAfterUndo>>) {
    // Bea's own tag, written before the merge, stays; everything written behind it goes.
    expect(left.tags).toEqual(['before']);
    expect(left.values).toEqual([]);
    expect(left.explicit).toEqual([]);
    expect(left.notes).toEqual([]);
    expect(left.statuses).toEqual([]);
    expect(left.events.filter((e) => e.written && !e.redacted)).toEqual([]);
    // Bea's own event, from before any of it, stays too.
    const own = left.events.filter((e) => e.own);
    expect(own.length).toBeGreaterThan(0);
    expect(own.filter((e) => e.redacted)).toEqual([]);
  }

  /** Wait only for this holder's graph lock, not other suites/databases/workspaces. */
  async function queued(holderPid: number, n: number) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const { rows } = await t.superuser.query<{ n: number }>(
        `select count(distinct waiting.pid)::int as n
         from pg_locks held join pg_locks waiting
           on waiting.locktype = held.locktype and waiting.database = held.database
          and waiting.classid = held.classid and waiting.objid = held.objid
          and waiting.objsubid = held.objsubid
         where held.pid = $1 and held.locktype = 'advisory' and held.granted
           and held.database = (select oid from pg_database where datname = current_database())
           and not waiting.granted`,
        [holderPid],
      );
      if ((rows[0]?.n ?? 0) >= n) return;
      await sleep(5);
    }
    throw new Error(`fewer than ${n} transactions queued on the graph lock held by ${holderPid}`);
  }

  /** Keep the fence until the coordinator observed its waiters, then date the write gap. */
  async function withHeldLock<T, R>(
    ws: string,
    then: (tx: TenantTx) => Promise<T>,
    run: (held: {
      pid: number;
      done: Promise<T>;
      release: () => void;
      track: <V>(promise: Promise<V>) => Promise<V>;
    }) => Promise<R>,
  ): Promise<R> {
    let locked!: (pid: number) => void;
    let failed!: (error: unknown) => void;
    const holding = new Promise<number>((resolve, reject) => {
      locked = resolve;
      failed = reject;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending: Promise<unknown>[] = [];
    const track = <V>(promise: Promise<V>): Promise<V> => {
      pending.push(promise);
      // Observation can fail before the coordinator awaits its transactions.
      // Drain all of them below, without an unhandled rejection in between.
      void promise.catch(() => {});
      return promise;
    };
    const done = track(
      t.db.tenant(ws, async (tx) => {
        await lockWorkspace(tx);
        const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        const holder = rows[0];
        if (!holder) throw new Error('lock holder has no backend pid');
        locked(holder.pid);
        await released;
        // This is a semantic separation after the writer began, not a deadline
        // for the event loop to manage to start all the waiting transactions.
        await sleep(HELD_MS);
        return then(tx);
      }),
    );
    void done.catch(failed);
    try {
      return await run({ pid: await holding, done, release, track });
    } finally {
      release();
      await Promise.allSettled(pending);
    }
  }

  it('behind a match.identity merge queued behind an ingest page', async () => {
    const p = await people();
    const [merged, wrote] = await withHeldLock(
      p.ws,
      async () => undefined,
      async ({ pid, done, release, track }) => {
        // The ingest page holds the fence; the earlier page's match job queues first.
        const job = track(t.db.tenant(p.ws, (tx) => merge(tx, p)));
        await queued(pid, 1);
        // Delay the writer to exercise coordination independently of a fixed timer.
        await sleep(HELD_MS + 100);
        const writing = track(write(p));
        await queued(pid, 2);
        release();
        const [, merged, wrote] = await Promise.all([done, job, writing]);
        return [merged, wrote] as const;
      },
    );
    expect(merged.memberId).toBe(p.bea.memberId);

    const s = await stamps(p);
    // The write began well before the merge's window opened…
    expect(wrote.began.getTime()).toBeLessThan(s.merge.getTime() - 100);
    // …and is dated no earlier than that window.
    expect(s.tag.getTime()).toBeGreaterThanOrEqual(s.merge.getTime() - 100);
    expectErased(await eraseAdaAfterUndo(p, merged.linkId as string, wrote));
  });

  /*
   * A value carried by a later merge is dated by its `created_at` on the member
   * it was written on (`erasure-labels.ts`): the carry rewrites `updated_at`
   * with its own instant, so the creation stamp is the only record of when the
   * content was written. It is a write stamp like any other.
   */
  it('a value written behind a merge and carried on by a later one', async () => {
    const ws = await seedWorkspace(t.system);
    const { ada, bea, cat } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      return {
        ada: await seedIdentity(tx, connection, { activity: 1, externalId: 'ada' }),
        bea: await seedIdentity(tx, connection, { activity: 5, externalId: 'bea' }),
        cat: await seedIdentity(tx, connection, { activity: 10, externalId: 'cat' }),
      };
    });
    await sleep(150);
    // Ada merges into Bea while a value written on Ada's id waits behind it…
    const [merged, wrote] = await withHeldLock(
      ws,
      (tx) =>
        mergeMembers(tx, {
          memberId: ada.memberId,
          otherMemberId: bea.memberId,
          reason: 'looked the same',
          actor: by,
        }),
      async ({ pid, done, release, track }) => {
        const writing = track(
          t.db.tenant(ws, (tx) =>
            setCustomField(tx, { memberId: ada.memberId, field: 'plan', value: 'gold' }),
          ),
        );
        await queued(pid, 1);
        release();
        return Promise.all([done, writing]);
      },
    );
    expect(wrote.memberId).toBe(bea.memberId);
    // …the merge is undone (a split carries no labels back, so the value stays
    // on Bea's id)…
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
    );
    await sleep(150);
    // …and Bea merges into Cat, which carries the value on.
    const carried = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: bea.memberId,
        otherMemberId: cat.memberId,
        reason: 'same person',
        actor: by,
      }),
    );
    expect(carried.memberId).toBe(cat.memberId);
    const adaNow = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, ada.id));
      return row?.memberId as string;
    });
    expect(adaNow).not.toBe(bea.memberId);
    await redactMember(t.db, ws, { memberId: adaNow, reason: 'erasure request' });
    // Written on Bea's id while it held Ada's account: a copy of Ada.
    const left = await t.db.tenant(ws, (tx) =>
      tx
        .select({ value: schema.memberCustomValues.value })
        .from(schema.memberCustomValues)
        .where(eq(schema.memberCustomValues.memberId, cat.memberId)),
    );
    expect(left).toEqual([]);
  });

  it('behind a match --all that loads before it stamps', async () => {
    const p = await people();
    const [merged, wrote] = await withHeldLock(
      p.ws,
      (tx) => merge(tx, p),
      async ({ pid, done, release, track }) => {
        const writing = track(write(p));
        await queued(pid, 1);
        release();
        return Promise.all([done, writing]);
      },
    );
    expect(merged.memberId).toBe(p.bea.memberId);

    const s = await stamps(p);
    expect(wrote.began.getTime()).toBeLessThan(s.merge.getTime() - 100);
    expect(s.tag.getTime()).toBeGreaterThanOrEqual(s.merge.getTime() - 100);
    expectErased(await eraseAdaAfterUndo(p, merged.linkId as string, wrote));
  });
  /*
   * An account first created on an older member — a manual activity's
   * actor — opens its window at its own `created_at`. That must be a write
   * stamp under the graph lock: using transaction start would attribute
   * rows written by another lock-holder while the new account waits to
   * exist, and erase them with the wrong person.
   */
  it('an account created on an older member is dated after the wait for the lock', async () => {
    const ws = await seedWorkspace(t.system);
    const { bea, manual } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      return {
        bea: await seedIdentity(tx, connection, { activity: 5, externalId: 'bea' }),
        manual: await manualConnection(tx),
      };
    });
    await sleep(150);
    // Somebody holds the lock and, while the manual activity waits behind
    // them, tags Bea: about Bea, before the new account exists.
    const [, attached] = await withHeldLock(
      ws,
      async (tx) => {
        await tagMember(tx, { memberId: bea.memberId, tag: 'during-the-wait' });
        await sleep(HELD_MS);
      },
      async ({ pid, done, release, track }) => {
        const attaching = track(
          t.db.tenant(ws, async (tx) => {
            const [begun] = (await tx.execute<{ start: Date }>(sql`select now() as start`)).rows;
            const actor = await linkManualActor(
              tx,
              {
                member_id: bea.memberId,
                id: 'm-1',
                type: 'meetup',
                title: 'Spoke at the meetup',
                occurred_at: new Date().toISOString(),
              },
              manual,
              by,
            );
            return { actor, began: new Date((begun as { start: Date }).start) };
          }),
        );
        await queued(pid, 1);
        release();
        return Promise.all([done, attaching]);
      },
    );

    const stamped = await t.db.tenant(ws, async (tx) => {
      const [identity] = await tx
        .select({ createdAt: schema.identities.createdAt })
        .from(schema.identities)
        .where(eq(schema.identities.id, attached.actor.id));
      const [tag] = (
        await tx.execute<{ created_at: Date }>(sql`
          select mt.created_at from member_tags mt join tags t on t.id = mt.tag_id
          where t.name = 'during-the-wait'`)
      ).rows;
      return { account: identity?.createdAt as Date, tag: new Date(tag?.created_at as Date) };
    });
    // The transaction began before the tag; the account is dated after it.
    expect(attached.began.getTime()).toBeLessThan(stamped.tag.getTime() - 100);
    expect(stamped.account.getTime()).toBeGreaterThan(stamped.tag.getTime() + 100);

    // The account turns out to be somebody else: split off, then erased.
    const other = await t.db.tenant(ws, async (tx) => {
      const [joined] = await tx
        .select({ id: schema.links.id })
        .from(schema.links)
        .where(
          and(
            isNull(schema.links.removedAt),
            or(
              eq(schema.links.aIdentityId, attached.actor.id),
              eq(schema.links.bIdentityId, attached.actor.id),
            ),
          ),
        );
      await unmergeLink(tx, joined?.id as string, { by, reason: 'two people', allowPinned: true });
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, attached.actor.id));
      return row?.memberId as string;
    });
    expect(other).not.toBe(bea.memberId);
    await redactMember(t.db, ws, { memberId: other, reason: 'erasure request' });
    const tags = await t.db.tenant(ws, async (tx) =>
      (
        await tx.execute<{ name: string }>(sql`
          select t.name from member_tags mt join tags t on t.id = mt.tag_id
          where mt.member_id = ${bea.memberId}::uuid`)
      ).rows.map((r) => r.name),
    );
    expect(tags).toEqual(['during-the-wait']);
  });

  it('an account ingest creates with its member still has its member’s creation time', async () => {
    const ws = await seedWorkspace(t.system);
    const pair = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const result = await ingest(tx, {
        connectionId,
        ingestRunId,
        activities: [],
        fragments: [
          {
            source: 'github',
            connectionId,
            externalId: 'fresh',
            field: 'name',
            value: 'Fresh Person',
            verified: false,
            observedAt: new Date().toISOString(),
            ingestRunId,
          },
        ],
      });
      const id = result.touchedIdentityIds[0] as string;
      const [row] = (
        await tx.execute<{ identity: string; member: string }>(sql`
          select i.created_at::text as identity, m.created_at::text as member
          from identities i join members m on m.id = i.member_id where i.id = ${id}::uuid`)
      ).rows;
      return row;
    });
    expect(pair?.identity).toBe(pair?.member);
  });
});
