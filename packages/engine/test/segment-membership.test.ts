/**
 * Materialised segment membership, against a real database (ADR 0025).
 *
 * A membership table is a cache with a memory, and both halves fail quietly.
 * The cache goes wrong by disagreeing with the filter — somebody who matches
 * and has no row, or a row for somebody who stopped matching a fortnight ago —
 * and nothing in the product notices, because every reader trusts the
 * table. The memory goes wrong by being rewritten: an `entered_at` that moves
 * every time the sweep runs is not history, it is a timestamp of the last
 * sweep, and a segment's own record of its shape is gone with no error
 * anywhere.
 *
 * So the assertions here are about the *pair* of them:
 *
 * - **Who is in it** is asserted as an exact set of handles after every kind of
 *   change that can move somebody — an ingest, a tag, a definition rewrite, an
 *   explicit add, an erasure — rather than as a count. "Ada is in it" is true
 *   of the right answer and of half a dozen wrong ones.
 * - **Since when** is asserted across a re-evaluation: running the same
 *   evaluation twice must move nobody and must not touch a single
 *   `entered_at`, which is the property that makes it safe for every hook in
 *   the pipeline to call this unconditionally.
 *
 * The seed runs the real pipeline — `ingest`, `rebuildKeys`,
 * `recomputeProfiles` — so the golden record a filter reads is the one the
 * product actually builds, and the hooks under test are the ones that really
 * fire.
 */
import type { IdentityFragment, ObservationField, SegmentFilter } from '@ocmgr/core';
import { adoptMemberLabels, schema, type TenantTx } from '@ocmgr/db';
import * as eventLog from '@ocmgr/events';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { InvalidCursorError } from '../src/errors.js';
import {
  addToSegment,
  createSegment,
  createTag,
  DEFERRED_FILTER_AT,
  evaluateSegmentsFor,
  getMember,
  getSegmentMemberStatus,
  INLINE_MEMBER_LIMIT,
  ingest,
  listSegments,
  rebuildKeys,
  recomputeProfiles,
  redactMember,
  refreshSegment,
  removeFromSegment,
  segmentHistory,
  segmentStatus,
  setSegmentMemberStatus,
  settleFilterlessSegments,
  staleSegments,
  tagMember,
  untagMember,
  updateSegment,
} from '../src/index.js';
import * as clearingLog from '../src/segment-clearing-events.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

const DAY = 86_400_000;
const NOW = Date.now();

/**
 * Six people, seeded so that each of the filters below cuts the community
 * somewhere different. Handles rather than ids everywhere an assertion reads.
 */
const PEOPLE = {
  ada: { source: 'github' as const, company: 'Acme Inc', email: 'ada@acme.dev' },
  bob: { source: 'github' as const, company: 'Beta Co', email: 'bob@beta.dev' },
  cleo: { source: 'slack' as const, company: 'Acme Inc', email: 'cleo@acme.dev' },
  dev: { source: 'slack' as const, company: 'Acme Inc', email: undefined },
  eve: { source: 'github' as const, company: undefined, email: undefined },
  fay: { source: 'slack' as const, company: 'Beta Co', email: undefined },
} as const;

type Who = keyof typeof PEOPLE;

const ACME: SegmentFilter = { field: 'contact.company', op: 'contains', value: 'Acme' };
const CHAMPIONS: SegmentFilter = { field: 'contact.tags', op: 'any_of', value: ['champion'] };

describe.skipIf(databaseUrl() === null)('materialised segment membership', () => {
  let t: TestDatabase;
  let ws: string;
  let acmeId: string;
  let championsId: string;
  let manualId: string;
  const memberOf = new Map<Who, string>();
  const handleOf = new Map<string, Who>();

  const who = (id: string): string => handleOf.get(id) ?? id;
  const id = (w: Who): string => memberOf.get(w) as string;

  /** The open rows of a segment, as handles, sorted — the readable answer. */
  async function openMembers(tx: TenantTx, segmentId: string): Promise<Who[]> {
    const rows = await tx
      .select({ memberId: schema.segmentMemberships.memberId })
      .from(schema.segmentMemberships)
      .where(
        and(
          eq(schema.segmentMemberships.segmentId, segmentId),
          isNull(schema.segmentMemberships.leftAt),
        ),
      );
    return rows.map((r) => who(r.memberId) as Who).sort();
  }

  /** Every row of a segment, open or closed, keyed by handle. */
  async function rowsOf(
    tx: TenantTx,
    segmentId: string,
  ): Promise<
    { who: string; kind: string; enteredAt: Date; leftAt: Date | null; leftReason: unknown }[]
  > {
    const rows = await tx
      .select({
        memberId: schema.segmentMemberships.memberId,
        kind: schema.segmentMemberships.kind,
        enteredAt: schema.segmentMemberships.enteredAt,
        leftAt: schema.segmentMemberships.leftAt,
        leftReason: schema.segmentMemberships.leftReason,
      })
      .from(schema.segmentMemberships)
      .where(eq(schema.segmentMemberships.segmentId, segmentId));
    return rows
      .map((r) => ({
        who: who(r.memberId),
        kind: r.kind,
        enteredAt: r.enteredAt,
        leftAt: r.leftAt,
        leftReason: r.leftReason,
      }))
      .sort((a, b) => a.who.localeCompare(b.who));
  }

  /** The topics recorded since a watermark, with the member each names. */
  async function eventsSince(
    tx: TenantTx,
    since: Date,
  ): Promise<{ topic: string; member: string; segment?: string }[]> {
    const rows = (
      await tx.execute<{ topic: string; payload: Record<string, unknown> }>(sql`
        select topic, payload from ${schema.outboundEvents}
        where created_at > ${since}::timestamptz
        order by created_at, topic
      `)
    ).rows;
    return rows.map((r) => {
      const data = (r.payload.data ?? r.payload) as Record<string, unknown>;
      const segmentId = data.segment_id as string | undefined;
      return {
        topic: r.topic,
        member: who(data.member_id as string),
        ...(segmentId !== undefined
          ? {
              segment:
                segmentId === acmeId ? 'acme' : segmentId === championsId ? 'champions' : segmentId,
            }
          : {}),
      };
    });
  }

  /** A watermark for `eventsSince`, taken from the database's own clock. */
  async function mark(tx: TenantTx): Promise<Date> {
    const [row] = (await tx.execute<{ now: Date }>(sql`select now() as now`)).rows;
    return new Date((row as { now: Date }).now);
  }

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connections = {
        github: await seedConnection(tx, 'github'),
        slack: await seedConnection(tx, 'slack'),
      };
      const runs = {
        github: await seedIngestRun(tx, connections.github),
        slack: await seedIngestRun(tx, connections.slack),
      };
      const fragments: IdentityFragment[] = [];
      for (const [handle, person] of Object.entries(PEOPLE) as [Who, (typeof PEOPLE)[Who]][]) {
        const push = (field: ObservationField, value: string, verified = false): void => {
          fragments.push({
            source: person.source,
            connectionId: connections[person.source],
            externalId: handle,
            field,
            value,
            verified,
            observedAt: new Date(NOW - 30 * DAY).toISOString(),
            ingestRunId: runs[person.source],
          });
        };
        push('name', handle);
        push('handle', handle);
        if (person.company !== undefined) push('company', person.company);
        if (person.email !== undefined) push('email', person.email, true);
      }
      for (const source of ['github', 'slack'] as const) {
        const result = await ingest(tx, {
          connectionId: connections[source],
          ingestRunId: runs[source],
          fragments: fragments.filter((f) => f.connectionId === connections[source]),
          activities: [],
        });
        await rebuildKeys(tx, result.touchedIdentityIds);
      }
      const rows = await tx
        .select({ memberId: schema.identities.memberId, externalId: schema.identities.externalId })
        .from(schema.identities);
      for (const row of rows) {
        memberOf.set(row.externalId as Who, row.memberId);
        handleOf.set(row.memberId, row.externalId as Who);
      }
      await recomputeProfiles(tx, [...memberOf.values()]);
      await createTag(tx, { name: 'champion', actor: userActor });
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  // -------------------------------------------------------------------------
  // Entering

  it('materialises the community the moment a filter segment is created', async () => {
    await t.db.tenant(ws, async (tx) => {
      const created = await createSegment(tx, {
        name: 'Acme',
        definition: { filter: ACME },
        actor: userActor,
      });
      acmeId = created.id;
      /*
       * Walked by the transaction that created it, not by the sweep an hour
       * later. A saved filter whose membership is empty until then is not a
       * stale cache — it is a wrong answer to the first question anybody asks
       * after saving one, which is "who is in it?".
       */
      expect(await openMembers(tx, acmeId)).toEqual(['ada', 'cleo', 'dev']);
      expect((await segmentStatus(tx, acmeId)).memberCount).toBe(3);

      // And the refresh the job runs finds nothing left to do.
      const result = await refreshSegment(tx, acmeId);
      expect(result.entered).toEqual([]);
      expect(result.left).toEqual([]);
      expect(result.memberCount).toBe(3);
    });
  });

  it('enters somebody the pipeline has just learned about', async () => {
    const before = await t.db.tenant(ws, (tx) => mark(tx));
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const result = await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: (['name', 'handle', 'company'] as ObservationField[]).map((field) => ({
          source: 'github' as const,
          connectionId,
          externalId: 'gil',
          field,
          value: field === 'company' ? 'Acme Inc' : 'gil',
          verified: false,
          observedAt: new Date(NOW - DAY).toISOString(),
          ingestRunId,
        })),
        activities: [],
      });
      await rebuildKeys(tx, result.touchedIdentityIds);
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'gil'));
      const gil = (row as { memberId: string }).memberId;
      memberOf.set('gil' as Who, gil);
      handleOf.set(gil, 'gil' as Who);
      /*
       * `recomputeProfiles` is where the golden record the filter reads is
       * built, and its own hook is what enters him — nothing in this test calls
       * `evaluateSegmentsFor`. That is the whole claim: the pipeline maintains
       * the membership without anybody remembering to.
       */
      await recomputeProfiles(tx, [gil]);
      expect(await openMembers(tx, acmeId)).toEqual(['ada', 'cleo', 'dev', 'gil']);
    });

    const events = await t.db.tenant(ws, (tx) => eventsSince(tx, before));
    expect(events).toContainEqual({
      topic: 'segment.member_entered',
      member: 'gil',
      segment: 'acme',
    });
    expect(events.filter((e) => e.topic === 'segment.member_entered')).toHaveLength(1);
    // The member also changed, once, and the two families answer different
    // questions: `segments` on the change, the segment on the transition.
    expect(
      events.filter((e) => e.topic === 'member.updated' && e.member === 'gil').length,
    ).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // Leaving

  it('leaves when the tag a filter names is taken away', async () => {
    await t.db.tenant(ws, async (tx) => {
      const created = await createSegment(tx, {
        name: 'Champions',
        definition: { filter: CHAMPIONS },
        actor: userActor,
      });
      championsId = created.id;
      // Nobody carries the tag yet, so the walk at creation finds nobody.
      expect(await openMembers(tx, championsId)).toEqual([]);
      await tagMember(tx, { memberId: id('bob'), tag: 'champion' });
      await tagMember(tx, { memberId: id('eve'), tag: 'champion' });
      // Tagging is a hook of its own — no refresh in between.
      expect(await openMembers(tx, championsId)).toEqual(['bob', 'eve']);
    });

    const before = await t.db.tenant(ws, (tx) => mark(tx));
    await t.db.tenant(ws, async (tx) => {
      await untagMember(tx, { memberId: id('eve'), tag: 'champion' });
      expect(await openMembers(tx, championsId)).toEqual(['bob']);
      const rows = await rowsOf(tx, championsId);
      const eve = rows.find((r) => r.who === 'eve');
      expect(eve?.leftAt).toBeInstanceOf(Date);
      expect(eve?.leftReason).toMatchObject({ by: 'tag.removed', definition_version: 1 });
    });

    const events = await t.db.tenant(ws, (tx) => eventsSince(tx, before));
    expect(events).toContainEqual({
      topic: 'segment.member_left',
      member: 'eve',
      segment: 'champions',
    });
  });

  it('closes a redacted member’s rows and never lets them back in', async () => {
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: id('fay'), tag: 'champion' }));
    expect(await t.db.tenant(ws, (tx) => openMembers(tx, championsId))).toEqual(['bob', 'fay']);
    // A status on her filter membership (ADR 0036) is somebody's words about her.
    await t.db.tenant(ws, (tx) =>
      setSegmentMemberStatus(tx, { segment: championsId, memberId: id('fay'), status: 'called' }),
    );

    await redactMember(t.db, ws, {
      memberId: id('fay'),
      reason: 'erasure request',
      actor: userActor,
    });

    await t.db.tenant(ws, async (tx) => {
      expect(await openMembers(tx, championsId)).toEqual(['bob']);
      const fay = (await rowsOf(tx, championsId)).find((r) => r.who === 'fay');
      // Closed, not deleted: a segment's history is the community's record of
      // its own shape, and erasure is owed the person's data rather than a hole
      // in the historical member count (ADR 0016).
      expect(fay?.leftAt).toBeInstanceOf(Date);
      expect(fay?.leftReason).toMatchObject({ by: 'redacted' });
      const statuses = await tx.execute<{ status: string | null }>(
        sql`select status from segment_memberships where member_id = ${id('fay')}::uuid`,
      );
      expect(statuses.rows.every((r) => r.status === null)).toBe(true);

      // And a refresh does not resurrect her: the tag went with the erasure, so
      // the filter no longer matches.
      const result = await refreshSegment(tx, championsId);
      expect(result.entered).toEqual([]);
      expect(await openMembers(tx, championsId)).toEqual(['bob']);
    });
  });

  // -------------------------------------------------------------------------
  // Refresh

  it('the count and the timestamp beside it are one answer after every operation', async () => {
    /*
     * Every count reads the open membership rows, including for deferred
     * segments, explicit adds and merges. The three readers must agree with
     * each other and with the table after each kind of change.
     *
     * On a segment of its own, closed at the end: the assertions further down
     * this file are about *this* workspace's segments and their exact rows.
     */
    const temp = await t.db.tenant(ws, async (tx) => {
      const created = await createSegment(tx, { name: 'Counted', definition: { filter: ACME } });
      return created.id;
    });

    const agrees = async (tx: TenantTx, segmentId: string): Promise<number> => {
      const open = (await openMembers(tx, segmentId)).length;
      const status = await segmentStatus(tx, segmentId);
      const listed = (await listSegments(tx, { limit: 100 })).segments.find(
        (row) => row.id === segmentId,
      );
      expect(status.memberCount, 'segmentStatus').toBe(open);
      expect(listed?.memberCount, 'listSegments').toBe(open);
      return open;
    };

    await t.db.tenant(ws, async (tx) => {
      const walked = await agrees(tx, temp);
      expect(walked).toBeGreaterThan(0);

      // Explicitly added, which no refresh has seen.
      await addToSegment(tx, { segment: temp, memberIds: [id('eve')], actor: userActor });
      expect(await agrees(tx, temp)).toBe(walked + 1);
      await removeFromSegment(tx, { segment: temp, memberIds: [id('eve')] });
      expect(await agrees(tx, temp)).toBe(walked);

      // Deferred: `evaluated_at` is null and the count is still the truth
      // rather than whatever the last walk left behind.
      await tx
        .update(schema.segments)
        .set({ evaluatedAt: null })
        .where(eq(schema.segments.id, temp));
      expect((await segmentStatus(tx, temp)).evaluatedAt).toBeUndefined();
      expect(await agrees(tx, temp)).toBe(walked);

      const refreshed = await refreshSegment(tx, temp);
      expect(refreshed.memberCount).toBe(walked);
      expect(await agrees(tx, temp)).toBe(walked);

      await tx
        .update(schema.segments)
        .set({ deletedAt: new Date() })
        .where(eq(schema.segments.id, temp));
    });
  });

  it('counts a segment’s departures through an index rather than its whole history', async () => {
    /*
     * `listSegments` and `segmentMembershipCounts` both count `left_at >= since`
     * once per segment on the page. Without an index on `left_at`, this would
     * read every row the segment ever had. `enable_seqscan = off` because the
     * fixture is six people and the planner is right to scan it: the assertion
     * checks that an index can serve the predicate and which one is chosen.
     */
    const temp = await t.db.tenant(ws, async (tx) => {
      const created = await createSegment(tx, { name: 'Departures', definition: { filter: ACME } });
      return created.id;
    });

    await t.db.tenant(ws, async (tx) => {
      if (benchmark) {
        await tx.execute(sql`set local enable_seqscan = off`);
        const plan = (
          await tx.execute<{ 'QUERY PLAN': unknown }>(sql`
            explain (format json)
            select count(*)::int from ${schema.segmentMemberships} sm
            where sm.segment_id = ${temp}::uuid
              and sm.left_at >= ${new Date(NOW - 7 * DAY)}::timestamptz
          `)
        ).rows;
        expect(JSON.stringify(plan)).toContain('segment_memberships_left_idx');
      }

      await tx
        .update(schema.segments)
        .set({ deletedAt: new Date() })
        .where(eq(schema.segments.id, temp));
    });
  });

  it('a definition that only changed key order is not a change', async () => {
    /*
     * The builder rebuilds the definition from a form on every save, so the
     * keys of a condition arrive in whatever order the form wrote them. A
     * comparison by `JSON.stringify` would treat a key reorder as a new
     * definition and re-materialise a segment nobody had edited.
     */
    const id = await t.db.tenant(ws, async (tx) => {
      const created = await createSegment(tx, {
        name: 'Key order',
        definition: {
          filter: {
            all: [
              { field: 'contact.company', op: 'contains', value: 'Acme' },
              { field: 'contact.is_team', op: 'is', value: false },
            ],
          },
        },
      });
      return created.id;
    });

    const version = async (tx: Parameters<typeof refreshSegment>[0]) => {
      const [row] = await tx
        .select({ version: schema.segments.definitionVersion, at: schema.segments.evaluatedAt })
        .from(schema.segments)
        .where(eq(schema.segments.id, id));
      return row;
    };

    await t.db.tenant(ws, async (tx) => {
      const before = await version(tx);
      expect(before?.version).toBe(1);
      await updateSegment(tx, {
        segment: id,
        description: 'the same filter, written by a form',
        definition: {
          filter: {
            all: [
              { op: 'contains', value: 'Acme', field: 'contact.company' },
              { value: false, field: 'contact.is_team', op: 'is' },
            ],
          },
        },
      });
      const after = await version(tx);
      expect(after?.version).toBe(1);
      // Still walked, rather than nulled and left for the sweep.
      expect(after?.at).toBeInstanceOf(Date);
      expect(after?.at).toEqual(before?.at);

      // A definition that actually moved still counts as one.
      await updateSegment(tx, {
        segment: id,
        definition: { filter: { field: 'contact.company', op: 'contains', value: 'Beta' } },
      });
      expect((await version(tx))?.version).toBe(2);

      // Out of the way of the tests that count this workspace's live segments:
      // a segment created here is one they would otherwise have to know about.
      await tx
        .update(schema.segments)
        .set({ deletedAt: new Date() })
        .where(eq(schema.segments.id, id));
    });
  });

  it('a definition change enters and leaves exactly the difference, and a second run moves nobody', async () => {
    const before = await t.db.tenant(ws, (tx) => mark(tx));
    const entered = await t.db.tenant(ws, async (tx) => {
      await updateSegment(tx, {
        segment: acmeId,
        definition: { filter: { field: 'contact.company', op: 'contains', value: 'Beta' } },
      });
      // The version a membership row's reason will name from here on, so "why
      // is this person in here?" survives the filter being rewritten.
      const [bumped] = await tx
        .select({ version: schema.segments.definitionVersion, at: schema.segments.evaluatedAt })
        .from(schema.segments)
        .where(eq(schema.segments.id, acmeId));
      expect(bumped?.version).toBe(2);
      // Walked by the update itself, so the four who no longer match are out
      // and the one who now does is in — the difference, and nobody else.
      expect(bumped?.at).toBeInstanceOf(Date);
      expect(await openMembers(tx, acmeId)).toEqual(['bob']);
      const rows = await rowsOf(tx, acmeId);
      expect(
        rows
          .filter((r) => r.leftAt !== null)
          .map((r) => r.who)
          .sort(),
      ).toEqual(['ada', 'cleo', 'dev', 'gil']);
      expect(rows.find((r) => r.who === 'bob')?.leftReason).toBeNull();

      const result = await refreshSegment(tx, acmeId);
      expect(result.entered).toEqual([]);
      expect(result.left).toEqual([]);
      expect(result.memberCount).toBe(1);
      return rows.find((r) => r.who === 'bob')?.enteredAt;
    });

    await t.db.tenant(ws, async (tx) => {
      const again = await refreshSegment(tx, acmeId);
      // Idempotence, and the half of it that is easy to lose: not just "nobody
      // moved" but "nothing was rewritten". An `entered_at` that creeps forward
      // on every sweep is a table that cannot answer "since when".
      expect(again.entered).toEqual([]);
      expect(again.left).toEqual([]);
      expect((await rowsOf(tx, acmeId)).find((r) => r.who === 'bob')?.enteredAt).toEqual(entered);
    });

    const events = await t.db.tenant(ws, (tx) => eventsSince(tx, before));
    expect(
      events.filter((e) => e.topic === 'segment.member_left' && e.segment === 'acme'),
    ).toHaveLength(4);
    expect(
      events.filter((e) => e.topic === 'segment.member_entered' && e.segment === 'acme'),
    ).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // Explicit membership

  it('an explicit add is a person’s decision and outlives the filter', async () => {
    await t.db.tenant(ws, async (tx) => {
      await addToSegment(tx, { segment: acmeId, memberIds: [id('ada')], actor: userActor });
      expect(await openMembers(tx, acmeId)).toEqual(['ada', 'bob']);
      const ada = (await rowsOf(tx, acmeId)).filter((r) => r.who === 'ada');
      const open = ada.find((r) => r.leftAt === null);
      expect(open?.kind).toBe('explicit');

      // Ada does not match the Beta filter at all, and the refresh must leave
      // her where a person put her: `write does not overrule a person`.
      const result = await refreshSegment(tx, acmeId);
      expect(result.left).toEqual([]);
      expect(await openMembers(tx, acmeId)).toEqual(['ada', 'bob']);
    });

    await t.db.tenant(ws, async (tx) => {
      await removeFromSegment(tx, { segment: acmeId, memberIds: [id('ada')] });
      expect(await openMembers(tx, acmeId)).toEqual(['bob']);
      const ada = (await rowsOf(tx, acmeId)).find((r) => r.who === 'ada' && r.kind === 'explicit');
      expect(ada?.leftReason).toMatchObject({ by: 'segment.removed' });
    });
  });

  it('retains one row and its status when adding and removing a manual reason', async () => {
    await t.db.tenant(ws, async (tx) => {
      const snoozedUntil = new Date(Date.now() + 7 * 86400_000).toISOString();
      await setSegmentMemberStatus(tx, {
        segment: acmeId,
        memberId: id('bob'),
        snooze_until: snoozedUntil,
      });
      expect(
        await getSegmentMemberStatus(tx, { segment: acmeId, memberId: id('bob') }),
      ).toMatchObject({
        status: null,
        snoozedUntil,
      });
      const moved = async () => {
        const status = await segmentStatus(tx, acmeId);
        const listed = (await listSegments(tx, { limit: 100 })).segments.find(
          (s) => s.id === acmeId,
        );
        return {
          status: [status.enteredLast7d, status.leftLast7d],
          listed: [listed?.enteredLast7d, listed?.leftLast7d],
        };
      };
      const before = await moved();
      const membershipBefore = await getSegmentMemberStatus(tx, {
        segment: acmeId,
        memberId: id('bob'),
      });
      await addToSegment(tx, { segment: acmeId, memberIds: [id('bob')], actor: userActor });
      // Bob was in the segment and still is: the promotion is not a departure
      // and an arrival in the week's numbers, on either surface.
      expect(await moved()).toEqual(before);
      expect(
        await getSegmentMemberStatus(tx, { segment: acmeId, memberId: id('bob') }),
      ).toMatchObject({
        status: null,
        snoozedUntil,
      });
      const bob = (await rowsOf(tx, acmeId)).filter((r) => r.who === 'bob');
      expect(bob.filter((r) => r.leftAt === null)).toHaveLength(1);
      expect(bob.find((r) => r.leftAt === null)?.kind).toBe('both');
      expect(bob.filter((r) => r.leftAt !== null)).toHaveLength(0);
      expect(
        await getSegmentMemberStatus(tx, { segment: acmeId, memberId: id('bob') }),
      ).toMatchObject({ ...membershipBefore, kind: 'both' });
      await removeFromSegment(tx, { segment: acmeId, memberIds: [id('bob')], actor: userActor });
      expect(await moved()).toEqual(before);
      expect(await getSegmentMemberStatus(tx, { segment: acmeId, memberId: id('bob') })).toEqual(
        membershipBefore,
      );
      await addToSegment(tx, { segment: acmeId, memberIds: [id('bob')], actor: userActor });
    });
  });

  // -------------------------------------------------------------------------
  // Reading it back

  it('exposes the segments a member is in, with when they entered', async () => {
    const view = await t.db.tenant(ws, (tx) => getMember(tx, id('bob')));
    expect(view.segments.map((s) => s.name).sort()).toEqual(['Acme', 'Champions']);
    const acme = view.segments.find((s) => s.name === 'Acme');
    expect(acme?.kind).toBe('both');
    expect(Date.parse(acme?.enteredAt ?? '')).not.toBeNaN();
    // The names-only shape supports readers that need no membership details.
    expect(view.segmentNames.sort()).toEqual(['Acme', 'Champions']);
  });

  it('reports the materialised count, when it was taken, and the week’s movement', async () => {
    const status = await t.db.tenant(ws, (tx) => segmentStatus(tx, acmeId));
    expect(status.memberCount).toBe(1);
    expect(status.evaluatedAt).toBeTruthy();
    // Everything above happened in the last few seconds, so every transition is
    // inside the window — which is what makes the two numbers assertable at all.
    expect(status.enteredLast7d).toBeGreaterThan(0);
    expect(status.leftLast7d).toBeGreaterThan(0);
  });

  it('reads a segment’s arrivals and departures newest first', async () => {
    const history = await t.db.tenant(ws, (tx) => segmentHistory(tx, acmeId, { limit: 3 }));
    expect(history.transitions).toHaveLength(3);
    const times = history.transitions.map((tr) => Date.parse(tr.at));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    expect(history.nextCursor).toBeTruthy();
    const next = await t.db.tenant(ws, (tx) =>
      segmentHistory(tx, acmeId, { limit: 3, cursor: history.nextCursor as string }),
    );
    /*
     * The cursor is the whole sort key of the last transition returned, and it
     * is opaque — a test that decodes one is a caller that decodes one. What it
     * promises is what a reader scrolling wants: the next page carries on where
     * this one stopped and repeats nothing.
     */
    const key = (tr: { memberId: string; direction: string; at: string }): string =>
      `${tr.at}|${tr.memberId}|${tr.direction}`;
    const shown = new Set(history.transitions.map(key));
    for (const tr of next.transitions) expect(shown.has(key(tr))).toBe(false);
    const nextTimes = next.transitions.map((tr) => Date.parse(tr.at));
    expect([...nextTimes].sort((a, b) => b - a)).toEqual(nextTimes);
    expect(nextTimes[0]).toBeLessThanOrEqual(times[times.length - 1] as number);
    await expect(
      t.db.tenant(ws, (tx) => segmentHistory(tx, acmeId, { cursor: 'not-a-cursor' })),
    ).rejects.toThrow(/not a cursor/);
  });

  it.each([
    ['member UUID', { member: 'not-a-uuid' }],
    ['member UUID punctuation', { member: '-'.repeat(36) }],
    ['transition UUID', { id: '-'.repeat(36) }],
    ['impossible date', { at: '2026-02-30T00:00:00Z' }],
    ['non-leap date', { at: '2025-02-29T00:00:00Z' }],
    ['timestamp shorthand', { at: '2026' }],
  ])('rejects a history cursor with an invalid %s before SQL', async (_label, patch) => {
    const cursor = Buffer.from(
      JSON.stringify({
        at: '2026-10-02T00:00:00.123456Z',
        member: id('ada'),
        direction: 'entered',
        ...patch,
      }),
    ).toString('base64url');
    await t.db.tenant(ws, async (tx) => {
      const segment = await createSegment(tx, {
        name: `Invalid cursor ${_label}`,
        actor: userActor,
      });
      const execute = vi.spyOn(tx, 'execute');
      await expect(segmentHistory(tx, segment.id, { cursor })).rejects.toBeInstanceOf(
        InvalidCursorError,
      );
      expect(execute).not.toHaveBeenCalled();
      execute.mockRestore();
    });
  });

  it.each(['9999-02-28T00:00:00.123456Z', '9999-02-28 01:00:00.123456+01'])(
    'accepts ISO and PostgreSQL history cursor timestamps without losing precision: %s',
    async (at) => {
      await t.db.tenant(ws, async (tx) => {
        const segment = await createSegment(tx, { name: `Valid cursor ${at}`, actor: userActor });
        await addToSegment(tx, { segment: segment.id, memberIds: [id('ada')], actor: userActor });
        const expected = await segmentHistory(tx, segment.id, { limit: 3 });
        expect(expected.transitions).toHaveLength(1);
        for (const extra of [{}, { id: 'ffffffff-ffff-ffff-ffff-ffffffffffff' }]) {
          const cursor = Buffer.from(
            JSON.stringify({ at, member: id('ada'), direction: 'entered', ...extra }),
          ).toString('base64url');
          const actual = await segmentHistory(tx, segment.id, { limit: 3, cursor });
          expect(actual.transitions).toEqual(expected.transitions);
          expect(actual.nextCursor).toEqual(expected.nextCursor);
        }
      });
    },
  );

  // -------------------------------------------------------------------------
  // Cost, and the bound on it

  it('costs one statement per live segment, not one per member', async () => {
    const count = async (ids: string[]): Promise<number> => {
      let statements = 0;
      return t.db.tenant(ws, async (tx) => {
        const spy = new Proxy(tx, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (prop === 'execute' && typeof value === 'function') {
              return (...args: unknown[]) => {
                statements += 1;
                return (value as (...a: unknown[]) => unknown).apply(target, args);
              };
            }
            return value;
          },
        }) as TenantTx;
        await evaluateSegmentsFor(spy, ids);
        return statements;
      });
    };
    const one = await count([id('eve')]);
    const many = await count([id('ada'), id('bob'), id('cleo'), id('dev'), id('eve')]);
    /*
     * The same number, because the diff is a set difference over a scope and not
     * a question asked about each person. This is the property that lets
     * `recomputeProfiles` call the hook for a page of two hundred members
     * without turning into two hundred round trips — and the one a later
     * refactor to `for (const member of members)` would silently lose.
     */
    expect(many).toBe(one);
    expect(one).toBeGreaterThan(0);
  });

  it('defers to segment.refresh rather than re-checking the whole community inline', async () => {
    const asked: string[] = [];
    const many = Array.from(
      { length: INLINE_MEMBER_LIMIT + 1 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    const result = await t.db.tenant(ws, (tx) =>
      evaluateSegmentsFor(tx, many, {
        enqueueRefresh: async (segmentId) => {
          asked.push(segmentId);
        },
      }),
    );
    expect(result.entered).toEqual([]);
    expect(result.deferred.sort()).toEqual([acmeId, championsId].sort());
    expect(asked.sort()).toEqual([acmeId, championsId].sort());
    // The durable half: `evaluated_at` is stale whether or not the queue ever
    // heard, so a process that died between the two still left the request
    // written down for the hourly sweep to find.
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.segments.id, evaluatedAt: schema.segments.evaluatedAt })
        .from(schema.segments)
        .where(isNull(schema.segments.deletedAt)),
    );
    for (const row of rows.filter((r) => r.id === acmeId || r.id === championsId)) {
      expect(row.evaluatedAt).toEqual(DEFERRED_FILTER_AT);
    }
  });

  it('leaves an explicit-only segment alone', async () => {
    await t.db.tenant(ws, async (tx) => {
      const created = await createSegment(tx, { name: 'By hand', actor: userActor });
      manualId = created.id;
      expect(await openMembers(tx, manualId)).toEqual([]);
      await addToSegment(tx, { segment: manualId, memberIds: [id('eve')], actor: userActor });
      // `segmentPredicate` returns null for `{}`, and a segment with no filter
      // is one this file has no opinion about — a refresh stamps it and touches
      // nobody, rather than deciding that "matches nothing" means "empty it".
      const result = await refreshSegment(tx, manualId);
      expect(result.entered).toEqual([]);
      expect(result.left).toEqual([]);
      expect(result.memberCount).toBe(1);
      expect(await openMembers(tx, manualId)).toEqual(['eve']);
    });
  });

  // -------------------------------------------------------------------------
  // The two ways a materialised membership outlives the thing that made it

  it('closes the filter’s rows when the filter itself is taken away', async () => {
    await t.db.tenant(ws, async (tx) => {
      const created = await createSegment(tx, {
        name: 'Clearable',
        definition: { filter: ACME },
        actor: userActor,
      });
      expect(await openMembers(tx, created.id)).toEqual(['ada', 'cleo', 'dev', 'gil']);
      await addToSegment(tx, { segment: created.id, memberIds: [id('eve')], actor: userActor });

      /*
       * `--clear-filter`, and `PATCH {definition: {}}`, which is the shape a
       * filter builder sends when somebody empties it. A
       * definition with no filter selects nobody *by filter*, so every `filter`
       * row closes. The explicit add is a person's decision and stays, which is
       * the same rule that keeps one when the filter merely stops matching.
       */
      await updateSegment(tx, { segment: created.id, definition: {} });
      expect(await openMembers(tx, created.id)).toEqual(['eve']);
      const status = await segmentStatus(tx, created.id);
      expect(status.memberCount).toBe(1);
      expect(status.filterCount).toBe(0);
      const gil = (await rowsOf(tx, created.id)).find((r) => r.who === 'gil');
      expect(gil?.leftReason).toMatchObject({ by: 'segment.updated' });
    });
  });

  it('includes status history when a segment UUID uses uppercase letters', async () => {
    await t.db.tenant(ws, async (tx) => {
      const segment = await createSegment(tx, { name: 'History case', actor: userActor });
      await addToSegment(tx, { segment: segment.id, memberIds: [id('ada')], actor: userActor });
      await setSegmentMemberStatus(tx, {
        segment: segment.id,
        memberId: id('ada'),
        status: 'called',
      });
      const lower = await segmentHistory(tx, segment.id);
      expect(lower.transitions.some((row) => row.direction === 'status')).toBe(true);
      expect((await segmentHistory(tx, segment.id.toUpperCase())).transitions).toEqual(
        lower.transitions,
      );
    });
  });

  it('preserves microseconds and an ISO cursor in a non-UTC session', async () => {
    await t.db.tenant(ws, async (tx) => {
      const segment = await createSegment(tx, { name: 'Precise history', actor: userActor });
      for (const fraction of ['000900', '000900', '000100']) {
        await tx.insert(schema.auditEvents).values({
          action: 'segment.member_status_changed',
          actorType: 'user',
          subjects: { segmentId: segment.id, memberId: id('ada') },
          after: { status: fraction },
          createdAt: sql`${`2030-01-01T00:00:00.${fraction}Z`}::timestamptz`,
        });
      }
      await tx.execute(sql`set local timezone = 'Pacific/Auckland'`);
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const history = await segmentHistory(tx, segment.id, {
          limit: 1,
          ...(cursor === undefined ? {} : { cursor }),
        });
        for (const row of history.transitions) {
          const fraction = String(row.reason?.status);
          expect(row.at).toBe(`2030-01-01T00:00:00.${fraction.slice(0, 4)}Z`);
          seen.push(fraction);
        }
        if (!history.nextCursor) break;
        cursor = history.nextCursor;
        expect(JSON.parse(Buffer.from(cursor, 'base64url').toString()).at).toMatch(
          /^2030-01-01T00:00:00\.\d{6}Z$/,
        );
      }
      expect(seen).toEqual(['000900', '000900', '000100']);
    });
  });

  it('pages a history whose rows all carry one timestamp', async () => {
    await t.db.tenant(ws, async (tx) => {
      /*
       * A refresh stamps every row it opens with one `now`, so a segment that
       * enters a community enters all of it at the same instant. A cursor of
       * `at < last` then skips every row that shares the timestamp of the last
       * one on the page — which on a real segment is the whole community minus
       * one page.
       */
      const created = await createSegment(tx, {
        name: 'Everybody',
        definition: { filter: { field: 'contact.identity_count', op: 'gte', value: 1 } },
        actor: userActor,
      });
      const all = await openMembers(tx, created.id);
      expect(all.length).toBeGreaterThan(2);

      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const history: Awaited<ReturnType<typeof segmentHistory>> = await segmentHistory(
          tx,
          created.id,
          { limit: 2, ...(cursor === undefined ? {} : { cursor }) },
        );
        for (const row of history.transitions) seen.push(`${who(row.memberId)}:${row.direction}`);
        if (history.nextCursor === undefined) break;
        cursor = history.nextCursor;
      }
      expect(seen.sort()).toEqual(all.map((w) => `${w}:entered`).sort());
    });
  });

  it('a clearing too large to announce inline closes the rows and hands the saying-so to the job', async () => {
    /*
     * Clearing a filter closes every row it opened in one statement. Announcing
     * each departure adds a `segment.member_left` and a `member.updated` per
     * person, plus a profile read per five hundred. On a fifty-thousand-member
     * segment that would put ~100k rows inside somebody's request, so only the
     * announcement is deferred; membership must close inline.
     *
     * `announceInline: 1` is the bound this test can reach. Everything else is
     * the real path: the same branch of `refreshSegment`, the same mark, the
     * same job entry point.
     */
    const created = await t.db.tenant(ws, async (tx) => {
      const segment = await createSegment(tx, {
        name: 'Big clear',
        definition: { filter: ACME },
        actor: userActor,
      });
      return segment.id;
    });
    const before = await t.db.tenant(ws, (tx) => mark(tx));

    const inSegment = await t.db.tenant(ws, async (tx) => {
      const open = await openMembers(tx, created);
      expect(open.length).toBeGreaterThan(1);
      // The definition emptied without going through `updateSegment`, so the
      // bound below is the only thing this test changes about the path.
      await tx
        .update(schema.segments)
        .set({ definition: {} })
        .where(eq(schema.segments.id, created));

      const result = await refreshSegment(tx, created, {
        by: 'segment.updated',
        announceInline: 1,
      });
      expect(result.left).toEqual([]);
      expect(result.deferred).toEqual([created]);
      expect(result.announced).toBe(0);
      // Closed, though: the rows are the truth and they do not wait for a job.
      expect(await openMembers(tx, created)).toEqual([]);
      expect((await eventsSince(tx, before)).filter((e) => e.segment === created)).toEqual([]);

      const [row] = await tx
        .select({ at: schema.segments.announceLeftAt, evaluated: schema.segments.evaluatedAt })
        .from(schema.segments)
        .where(eq(schema.segments.id, created));
      expect(row?.at).toBeInstanceOf(Date);
      expect(row?.evaluated).toBeInstanceOf(Date);

      // The durable half: the sweep finds it even though it has no filter left
      // to walk and nobody held a queue handle.
      expect(await staleSegments(tx)).toContain(created);
      await settleFilterlessSegments(tx, { olderThan: new Date(Date.now() + 60_000) });
      const [after] = await tx
        .select({ at: schema.segments.announceLeftAt })
        .from(schema.segments)
        .where(eq(schema.segments.id, created));
      expect(after?.at).toBeInstanceOf(Date);
      return open;
    });

    await t.db.tenant(ws, async (tx) => {
      const result = await refreshSegment(tx, created, { by: 'segment.refresh' });
      expect(result.announced).toBe(inSegment.length);
      const events = (await eventsSince(tx, before)).filter((e) => e.segment === created);
      expect(events.map((e) => e.member).sort()).toEqual([...inSegment].sort());
      expect(new Set(events.map((e) => e.topic))).toEqual(new Set(['segment.member_left']));
      // One `member.updated` per person moved, as every other transition emits.
      const updated = (await eventsSince(tx, before)).filter(
        (e) => e.topic === 'member.updated' && inSegment.includes(e.member as never),
      );
      expect(updated.length).toBeGreaterThanOrEqual(inSegment.length);

      // Said once: the mark is cleared, and the next run has nothing owed.
      const again = await refreshSegment(tx, created, { by: 'segment.refresh' });
      expect(again.announced).toBe(0);
      expect(await staleSegments(tx)).not.toContain(created);

      await tx
        .update(schema.segments)
        .set({ deletedAt: new Date() })
        .where(eq(schema.segments.id, created));
    });
  });

  it('defers re-filtered incremental work until the durable clearing is announced', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const size = INLINE_MEMBER_LIMIT + 1;
    const { target, other, memberId } = await t.db.tenant(workspaceId, async (tx) => {
      await tx.execute(sql`
        insert into ${schema.members} (id)
        select gen_random_uuid() from generate_series(1, ${size})
      `);
      await tx.execute(sql`
        insert into ${schema.memberProfiles} (member_id, attrs)
        select id, '{"company":"Acme"}'::jsonb from ${schema.members}
      `);
      const target = await createSegment(tx, {
        name: 'Clear then re-filter',
        definition: { filter: ACME },
      });
      const other = await createSegment(tx, { name: 'Unblocked', definition: { filter: ACME } });
      expect((await refreshSegment(tx, target.id)).entered).toHaveLength(size);
      const [member] = await tx.select({ id: schema.members.id }).from(schema.members).limit(1);
      if (!member) throw new Error('missing seeded member');
      return { target: target.id, other: other.id, memberId: member.id };
    });
    const before = await t.db.tenant(workspaceId, (tx) => mark(tx));
    await t.db.tenant(workspaceId, (tx) => updateSegment(tx, { segment: target, definition: {} }));
    const clearing = await t.db.tenant(workspaceId, async (tx) => {
      const [row] = await tx.select().from(schema.segments).where(eq(schema.segments.id, target));
      expect(row?.announceLeftAt).toBeInstanceOf(Date);
      // The real save path defers its walk on this >2,000-member community.
      await updateSegment(tx, { segment: target, definition: { filter: ACME } });
      return row?.announceLeftAt;
    });
    const enqueued: string[] = [];
    await t.db.tenant(workspaceId, async (tx) => {
      const moved = await evaluateSegmentsFor(tx, [memberId], {
        enqueueRefresh: async (id) => {
          enqueued.push(id);
        },
      });
      expect(moved.deferred).toEqual([target]);
      expect(moved.entered).toEqual([{ segmentId: other, memberId }]);
      expect(moved.left).toEqual([]);
      expect(moved.segments).toBe(2);
      expect(await openMembers(tx, target)).toEqual([]);
      expect((await eventsSince(tx, before)).filter((e) => e.segment === target)).toEqual([]);
      const [row] = await tx.select().from(schema.segments).where(eq(schema.segments.id, target));
      expect(row?.announceLeftAt).toEqual(clearing);
      expect(row?.evaluatedAt).toBeNull();
    });
    expect(enqueued).toEqual([target]);
    // With no queue handle, another hook still leaves a discoverable durable request.
    await t.db.tenant(workspaceId, async (tx) => {
      const again = await evaluateSegmentsFor(tx, [memberId]);
      expect(again.deferred).toEqual([target]);
      expect(again.entered).toEqual([]);
      expect(await staleSegments(tx)).toContain(target);
    });
    await expect(
      t.db.tenant(workspaceId, async (tx) => {
        await refreshSegment(tx, target);
        throw new Error('rollback refresh');
      }),
    ).rejects.toThrow('rollback refresh');
    await t.db.tenant(workspaceId, async (tx) => {
      expect(await openMembers(tx, target)).toEqual([]);
      expect((await eventsSince(tx, before)).filter((e) => e.segment === target)).toEqual([]);
      const [row] = await tx.select().from(schema.segments).where(eq(schema.segments.id, target));
      expect(row?.announceLeftAt).toEqual(clearing);
    });
    // Observe recording order, not created_at ties or randomly generated event ids.
    const recorded = vi.spyOn(eventLog, 'recordEvents');
    const cleared = vi.spyOn(clearingLog, 'recordClearingDepartures');
    try {
      await t.db.tenant(workspaceId, async (tx) => {
        const refreshed = await refreshSegment(tx, target);
        expect(refreshed.announced).toBe(size);
        expect(refreshed.entered).toHaveLength(size);
        expect(await openMembers(tx, target)).toHaveLength(size);
        // Clearings use the interval-idempotent writer. Observe both real
        // recording paths in call order; neither is mocked out of the transaction.
        const transitions = [
          ...recorded.mock.calls.map(([, inputs], i) => ({
            order: recorded.mock.invocationCallOrder[i] as number,
            inputs,
          })),
          ...cleared.mock.calls.map(([, segment, departed, at], i) => ({
            order: cleared.mock.invocationCallOrder[i] as number,
            inputs: departed.map((row) => ({
              topic: 'segment.member_left',
              occurredAt: at,
              data: { segment_id: segment.id, member_id: row.memberId },
            })),
          })),
        ]
          .sort((a, b) => a.order - b.order)
          .flatMap((call) => call.inputs)
          .filter((event) => event.data.segment_id === target);
        expect(transitions.map((event) => event.topic)).toEqual([
          ...Array<string>(size).fill('segment.member_left'),
          ...Array<string>(size).fill('segment.member_entered'),
        ]);
        expect(
          transitions
            .slice(0, size)
            .every(
              (event) =>
                event.occurredAt instanceof Date &&
                event.occurredAt.getTime() === clearing?.getTime(),
            ),
        ).toBe(true);
        const events = (await eventsSince(tx, before)).filter((e) => e.segment === target);
        expect(events).toHaveLength(size * 2);
        expect(new Set(events.map((e) => `${e.topic}:${e.member}`)).size).toBe(size * 2);
        const again = await refreshSegment(tx, target);
        expect(again.announced).toBe(0);
        expect(again.entered).toEqual([]);
        expect((await evaluateSegmentsFor(tx, [memberId])).deferred).toEqual([]);
        const [row] = await tx.select().from(schema.segments).where(eq(schema.segments.id, target));
        expect(row?.announceLeftAt).toBeNull();
        expect(row?.evaluatedAt).toBeInstanceOf(Date);
      });
    } finally {
      recorded.mockRestore();
      cleared.mockRestore();
    }
  });

  it('two refreshes racing over one pending clearing announce it once', async () => {
    /*
     * `singletonKey` keeps one `segment.refresh` in the *queue*, not one in
     * flight, and `localConcurrency` is 2 — so two runs for one segment overlap.
     * Other announcements use the `RETURNING` of the statement that moved the
     * row, leaving the loser of a race nothing to say. A clearing's rows are
     * already closed, so the mark needs a lock to prevent duplicate departures.
     */
    const created = await t.db.tenant(ws, async (tx) => {
      const segment = await createSegment(tx, {
        name: 'Raced clear',
        definition: { filter: ACME },
        actor: userActor,
      });
      return segment.id;
    });
    const before = await t.db.tenant(ws, (tx) => mark(tx));
    const inSegment = await t.db.tenant(ws, async (tx) => {
      const open = await openMembers(tx, created);
      await tx
        .update(schema.segments)
        .set({ definition: {} })
        .where(eq(schema.segments.id, created));
      await refreshSegment(tx, created, { by: 'segment.updated', announceInline: 1 });
      return open;
    });
    expect(inSegment.length).toBeGreaterThan(1);

    // Both transactions are open at once, which is what the row lock is for.
    const [first, second] = await Promise.all([
      t.db.tenant(ws, (tx) => refreshSegment(tx, created, { by: 'segment.refresh' })),
      t.db.tenant(ws, (tx) => refreshSegment(tx, created, { by: 'segment.refresh' })),
    ]);
    expect([first.announced, second.announced].sort()).toEqual([0, inSegment.length]);

    await t.db.tenant(ws, async (tx) => {
      const left = (await eventsSince(tx, before)).filter(
        (e) => e.segment === created && e.topic === 'segment.member_left',
      );
      // One per person, not two: the set, said once.
      expect(left.map((e) => e.member).sort()).toEqual([...inSegment].sort());
      await tx
        .update(schema.segments)
        .set({ deletedAt: new Date() })
        .where(eq(schema.segments.id, created));
    });
  });

  it('finds the last clearing version without reading the backlog', async () => {
    const own = await seedWorkspace(t.system);
    const at = new Date('2026-09-13T12:00:00Z');
    const id = await t.db.tenant(own, async (tx) => {
      const { id } = await createSegment(tx, { name: 'Cleared' });
      await tx.execute(sql`with made as (
        insert into members select from generate_series(1,20000) returning id
      ) insert into segment_memberships(segment_id,member_id,kind,entered_at,left_at,left_reason)
        select ${id},id,'filter',${at}::timestamptz-interval '1 day',${at},
          jsonb_build_object('definition_version',case when row_number() over()=1 then 3 else 2 end)
        from made`);
      return id;
    });
    await t.superuser.query('analyze segment_memberships');
    await t.db.tenant(own, async (tx) => {
      const query = clearingLog.clearingVersion(id, at);
      expect((await tx.execute(query)).rows).toEqual([{ version: 3 }]);
      if (benchmark) {
        const result = await tx.execute(sql`explain (analyze, format json) ${query}`);
        expect(JSON.stringify(result.rows)).toContain('segment_memberships_clear_version_idx');
        const target = await tx.execute(sql`select member_id from segment_memberships
          where segment_id = ${id} and ${clearingLog.clearedSql(3)} limit 1`);
        const page = await tx.execute(sql`explain (analyze, format json)
          select id,member_id from segment_memberships where segment_id=${id} and left_at=${at}
          and kind='filter' and ${clearingLog.clearedSql(3)}
          and member_id=${target.rows[0]?.member_id}
          and id>'00000000-0000-0000-0000-000000000000' order by id limit 500`);
        expect(page.rows[0]?.['QUERY PLAN']).toMatchObject([{ Plan: { 'Actual Rows': 1 } }]);
        expect(JSON.stringify(page.rows)).toContain('segment_memberships_member_idx');
        expect(JSON.stringify(page.rows)).not.toContain('Aggregate');
      }
    });
  });

  it('announces somebody once who left at the same instant that the filter was cleared', async () => {
    const own = await seedWorkspace(t.system);
    await t.db.tenant(own, async (tx) => {
      const connection = await seedConnection(tx);
      await createTag(tx, { name: 'same-instant' });
      const people = [];
      for (let i = 0; i < 3; i++) {
        const { memberId } = await seedIdentity(tx, connection);
        await tagMember(tx, { memberId, tag: 'same-instant' });
        people.push(memberId);
      }
      const { id } = await createSegment(tx, {
        name: 'Same instant',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['same-instant'] } },
      });
      const now = new Date(Date.now() + 1_000);
      await tx.delete(schema.memberTags).where(eq(schema.memberTags.memberId, people[0] as string));
      expect((await evaluateSegmentsFor(tx, people, { now })).left).toHaveLength(1);
      await tx
        .update(schema.segments)
        .set({ definition: {}, definitionVersion: sql`definition_version + 1` })
        .where(eq(schema.segments.id, id));
      await refreshSegment(tx, id, { by: 'segment.updated', announceInline: 1, now });
      expect((await refreshSegment(tx, id)).announced).toBe(2);
    });
  });

  it('a merge that adopts an explicit membership promotes the survivor’s row', async () => {
    /*
     * A merge closes the loser's open rows and adopts its explicit memberships
     * for the survivor. If the survivor is already in a segment *by filter*,
     * its materialised row must be promoted to `explicit`. Otherwise a later
     * filter change could undo somebody's explicit add.
     */
    await t.db.tenant(ws, async (tx) => {
      const created = await createSegment(tx, {
        name: 'Adopted',
        definition: { filter: ACME },
        actor: userActor,
      });
      // Cleo matches the filter; Eve does not and is added by hand.
      expect(await openMembers(tx, created.id)).toContain('cleo');
      await addToSegment(tx, { segment: created.id, memberIds: [id('eve')], actor: userActor });

      await adoptMemberLabels(tx, [{ from: id('eve'), to: id('cleo') }], new Date());

      const rows = await rowsOf(tx, created.id);
      const open = rows.filter((r) => r.leftAt === null);
      expect(open.find((r) => r.who === 'cleo')?.kind).toBe('both');
      expect(open.find((r) => r.who === 'eve')).toBeUndefined();
      expect(rows.filter((r) => r.who === 'cleo')).toHaveLength(1);

      // And the filter cannot take away what the merge adopted.
      await updateSegment(tx, {
        segment: created.id,
        definition: { filter: { field: 'contact.company', op: 'contains', value: 'Nobody' } },
      });
      expect(await openMembers(tx, created.id)).toEqual(['cleo']);
    });
  });
});
