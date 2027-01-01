/**
 * One saved filter that stops compiling must not take every hook in the
 * workspace down with it, and a save must not be the thing that breaks a
 * filter somebody else wrote.
 *
 * `liveSegments` compiles every segment in the workspace on every tag, custom
 * field, ingest page and profile recompute. A filter can become uncompilable
 * without anybody saving *it*: `contact.segments` resolves names when it
 * compiles, and the expansion bound counts every segment a filter reaches —
 * so editing a leaf to pull in more segments can take a filter further up past
 * the bound. That filter must not throw from every hook in the workspace.
 */
import type { IdentityFragment, SegmentFilter } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  classifyError,
  createSegment,
  createTag,
  deleteTag,
  evaluateSegmentsFor,
  ingest,
  listSegments,
  materialiseSegment,
  previewSegment,
  rebuildKeys,
  recomputeProfiles,
  refreshSegment,
  segmentStatus,
  setCustomField,
  staleSegments,
  tagMember,
  updateSegment,
} from '../src/index.js';
import { BROKEN_FILTER_AT, refreshSegmentPage } from '../src/segment-membership.js';

const HANDLES = ['ada', 'bob', 'cleo'] as const;
const CHAMPIONS: SegmentFilter = { field: 'contact.tags', op: 'any_of', value: ['champion'] };
const named = (names: string[]): SegmentFilter => ({
  field: 'contact.segments',
  op: 'any_of',
  value: names,
});

describe.skipIf(databaseUrl() === null)('a segment filter that no longer compiles', () => {
  let t: TestDatabase;
  let ws: string;
  const memberOf = new Map<string, string>();

  async function openMembers(tx: TenantTx, segmentId: string): Promise<string[]> {
    const handleOf = new Map([...memberOf].map(([h, id]) => [id, h]));
    const rows = await tx
      .select({ memberId: schema.segmentMemberships.memberId })
      .from(schema.segmentMemberships)
      .where(
        and(
          eq(schema.segmentMemberships.segmentId, segmentId),
          isNull(schema.segmentMemberships.leftAt),
        ),
      );
    return rows.map((r) => handleOf.get(r.memberId) ?? r.memberId).sort();
  }

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const fragments: IdentityFragment[] = HANDLES.map((handle) => ({
        source: 'github',
        connectionId,
        externalId: handle,
        field: 'handle',
        value: handle,
        verified: false,
        observedAt: new Date().toISOString(),
        ingestRunId,
      }));
      const result = await ingest(tx, { connectionId, ingestRunId, fragments, activities: [] });
      await rebuildKeys(tx, result.touchedIdentityIds);
      const rows = await tx
        .select({ memberId: schema.identities.memberId, externalId: schema.identities.externalId })
        .from(schema.identities);
      for (const row of rows) memberOf.set(row.externalId, row.memberId);
      await recomputeProfiles(tx, [...memberOf.values()]);
      await createTag(tx, { name: 'champion', actor: userActor });
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  it('refuses an edit to a leaf that takes a segment naming it past the bound', async () => {
    await t.db.tenant(ws, async (tx) => {
      for (let n = 0; n < 11; n += 1) {
        await createSegment(tx, { name: `Plain ${n}`, definition: {}, actor: userActor });
      }
      await createSegment(tx, {
        name: 'Leaf',
        definition: { filter: named(['Plain 0', 'Plain 1', 'Plain 2', 'Plain 3', 'Plain 4']) },
        actor: userActor,
      });
      // Leaf (1) + its five + four more: ten, which is the bound exactly.
      await createSegment(tx, {
        name: 'Top',
        definition: { filter: named(['Leaf', 'Plain 5', 'Plain 6', 'Plain 7', 'Plain 8']) },
        actor: userActor,
      });
    });
    // Leaf on its own reaches six, which is fine for Leaf and eleven for Top.
    const refused = await t.db
      .tenant(ws, (tx) =>
        updateSegment(tx, {
          segment: 'Leaf',
          definition: {
            filter: named(['Plain 0', 'Plain 1', 'Plain 2', 'Plain 3', 'Plain 4', 'Plain 9']),
          },
        }),
      )
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toMatch(/segment "Top" names this one/);
    expect(classifyError(refused).code).toBe('USAGE');
    // A legacy filter could name a segment before it existed. New saves
    // refuse that name. The legacy row is already broken, so it must not
    // block another save when it remains broken for the expansion bound.
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.segments).values({
        name: 'Waiting',
        definition: { filter: named(['Later', 'Plain 0', 'Plain 1', 'Plain 2', 'Plain 3']) },
      }),
    );
    await t.db.tenant(ws, (tx) => evaluateSegmentsFor(tx, [...memberOf.values()]));
    await t.db.tenant(ws, (tx) =>
      createSegment(tx, {
        name: 'Later',
        definition: {
          filter: named(['Plain 4', 'Plain 5', 'Plain 6', 'Plain 7', 'Plain 8', 'Plain 9']),
        },
        actor: userActor,
      }),
    );
    const waiting = await t.db.tenant(ws, (tx) => segmentStatus(tx, 'Waiting'));
    expect(waiting.broken).toBe(true);
    // An edit that breaks nobody is still an edit.
    const leaf = await t.db.tenant(ws, (tx) =>
      updateSegment(tx, { segment: 'Leaf', definition: { filter: named(['Plain 0']) } }),
    );
    expect(Object.values(leaf.referenceLabels)).toEqual(['Plain 0']);
  });

  it('keeps one broken filter from failing every hook, and from closing its own rows', async () => {
    const { champions, broken } = await t.db.tenant(ws, async (tx) => {
      const champions = await createSegment(tx, {
        name: 'Champions',
        definition: { filter: CHAMPIONS },
        actor: userActor,
      });
      const broken = await createSegment(tx, {
        name: 'Was Fine',
        definition: { filter: { field: 'contact.handle', op: 'is', value: 'ada' } },
        actor: userActor,
      });
      return { champions, broken };
    });
    expect(await t.db.tenant(ws, (tx) => openMembers(tx, broken.id))).toEqual(['ada']);
    // A filter that no longer compiles, however it came to be stored.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.segments)
        .set({
          definition: { filter: { field: 'contact.custom.gone', op: 'is', value: 'x' } },
        })
        .where(eq(schema.segments.id, broken.id)),
    );

    // The hook still runs, and the segments that compile still move.
    await t.db.tenant(ws, (tx) =>
      tagMember(tx, { memberId: memberOf.get('bob') as string, tag: 'champion' }),
    );
    await t.db.tenant(ws, async (tx) => {
      expect(await openMembers(tx, champions.id)).toEqual(['bob']);
      // The broken one keeps what it had, and says it is no longer being kept.
      expect(await openMembers(tx, broken.id)).toEqual(['ada']);
      const [row] = await tx
        .select({ evaluatedAt: schema.segments.evaluatedAt })
        .from(schema.segments)
        .where(eq(schema.segments.id, broken.id));
      expect(row?.evaluatedAt).toEqual(BROKEN_FILTER_AT);
      /*
       * A broken filter is left out of the hourly sweep, or it would repeatedly
       * fail `segment.refresh`. Every read of the segment says it is broken.
       */
      expect(await staleSegments(tx)).not.toContain(broken.id);
      const listed = (await listSegments(tx, {})).segments.find((x) => x.id === broken.id);
      expect(listed).toMatchObject({ broken: true });
      expect(listed).not.toHaveProperty('evaluatedAt');
      const status = await segmentStatus(tx, broken.id);
      expect(status).toMatchObject({ broken: true });
      expect(status).not.toHaveProperty('evaluatedAt');
    });

    // Refreshing the broken segment itself is still a refusal, not "no filter".
    const refused = await t.db
      .tenant(ws, (tx) => refreshSegment(tx, broken.id))
      .catch((error: unknown) => error);
    expect(classifyError(refused).code).toBe('USAGE');
    expect(await t.db.tenant(ws, (tx) => openMembers(tx, broken.id))).toEqual(['ada']);

    // The field it names comes back: the next hook hands it to the sweep again.
    await t.db.tenant(ws, (tx) =>
      setCustomField(tx, {
        memberId: memberOf.get('cleo') as string,
        field: 'gone',
        name: 'gone',
        value: 'x',
      }),
    );
    await t.db.tenant(ws, async (tx) => {
      expect(await staleSegments(tx)).toContain(broken.id);
      expect((await segmentStatus(tx, broken.id)).broken).toBeUndefined();
    });
  });
  /**
   * A segment's broken mark must clear when its dependencies are repaired,
   * including when its own filter is unchanged. Saves and hooks must check
   * this even when there are no members to re-evaluate.
   */
  it('clears the mark wherever the filter is found to compile again', async () => {
    const { target, referrer } = await t.db.tenant(ws, async (tx) => ({
      target: await createSegment(tx, {
        name: 'Target',
        definition: { filter: { field: 'contact.handle', op: 'is', value: 'bob' } },
        actor: userActor,
      }),
      referrer: await createSegment(tx, {
        name: 'Referrer',
        definition: { filter: named(['Target']) },
        actor: userActor,
      }),
    }));
    const markedBroken = (id: string) =>
      t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .select({ evaluatedAt: schema.segments.evaluatedAt })
          .from(schema.segments)
          .where(eq(schema.segments.id, id));
        return row?.evaluatedAt?.getTime() === BROKEN_FILTER_AT.getTime();
      });
    const breakTarget = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.segments)
          .set({
            definition: { filter: { field: 'contact.custom.missing', op: 'is', value: 'x' } },
          })
          .where(eq(schema.segments.id, target.id)),
      );
    const markBoth = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.segments)
          .set({ evaluatedAt: BROKEN_FILTER_AT })
          .where(eq(schema.segments.id, target.id))
          .then(() =>
            tx
              .update(schema.segments)
              .set({ evaluatedAt: BROKEN_FILTER_AT })
              .where(eq(schema.segments.id, referrer.id)),
          ),
      );
    const healTargetQuietly = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.segments)
          .set({
            definition: { filter: { field: 'contact.handle', op: 'is', value: 'bob' } },
            evaluatedAt: null,
          })
          .where(eq(schema.segments.id, target.id)),
      );

    // Target stops compiling; a hook marks it and the segment that names it.
    await breakTarget();
    await t.db.tenant(ws, (tx) =>
      tagMember(tx, { memberId: memberOf.get('ada') as string, tag: 'champion' }),
    );
    expect(await markedBroken(target.id)).toBe(true);
    expect(await markedBroken(referrer.id)).toBe(true);

    // Fixing the segment it names brings the referrer back too.
    await t.db.tenant(ws, (tx) =>
      updateSegment(tx, {
        segment: 'Target',
        definition: { filter: { field: 'contact.handle', op: 'is', value: 'cleo' } },
      }),
    );
    expect(await markedBroken(target.id)).toBe(false);
    expect(await markedBroken(referrer.id)).toBe(false);

    // Re-saving the same filter, once what it names is fixed, brings it back
    // and walks it.
    await breakTarget();
    await markBoth();
    await healTargetQuietly();
    const resaved = await t.db.tenant(ws, (tx) =>
      updateSegment(tx, { segment: 'Referrer', definition: { filter: named(['Target']) } }),
    );
    expect(await markedBroken(referrer.id)).toBe(false);
    expect(resaved.id).toBe(referrer.id);
    expect(await t.db.tenant(ws, (tx) => openMembers(tx, referrer.id))).toEqual(['bob']);

    await markBoth();
    await healTargetQuietly();
    await t.db.tenant(ws, (tx) => createTag(tx, { name: 'newcomer', actor: userActor }));
    expect(await markedBroken(referrer.id)).toBe(false);

    // A hook with nobody to re-check.
    await markBoth();
    await healTargetQuietly();
    await t.db.tenant(ws, (tx) => evaluateSegmentsFor(tx, []));
    expect(await markedBroken(referrer.id)).toBe(false);

    await markBoth();
    await healTargetQuietly();
    const walked = await t.db.tenant(ws, (tx) => materialiseSegment(tx, referrer.id));
    expect(walked).not.toBeNull();
    expect(await markedBroken(referrer.id)).toBe(false);
  });
  /*
   * Restoring an archived tag also walks the segment that names it.
   * Archiving deletes the tag's assignments (they are state, ADR 0023), so
   * restoring brings back the tag and the filter but nobody carrying it.
   * The segment must discard the membership it held while paused.
   */
  it('walks a segment as soon as the tag its filter names is restored', async () => {
    const speakers = await t.db.tenant(ws, async (tx) => {
      await createTag(tx, { name: 'restored-speaker', actor: userActor });
      for (const handle of ['ada', 'bob'])
        await tagMember(tx, { memberId: memberOf.get(handle) as string, tag: 'restored-speaker' });
      return createSegment(tx, {
        name: 'Restored speakers',
        definition: {
          filter: { field: 'contact.tags', op: 'any_of', value: ['restored-speaker'] },
        },
        actor: userActor,
      });
    });
    expect(await t.db.tenant(ws, (tx) => openMembers(tx, speakers.id))).toEqual(['ada', 'bob']);

    await t.db.tenant(ws, (tx) => deleteTag(tx, { tag: 'restored-speaker' }));
    await t.db.tenant(ws, async (tx) => {
      expect(await segmentStatus(tx, speakers.id)).toMatchObject({ broken: true });
      // Paused: what it held stays until the filter compiles again.
      expect(await openMembers(tx, speakers.id)).toEqual(['ada', 'bob']);
    });

    const restored = await t.db.tenant(ws, (tx) =>
      createTag(tx, { name: 'restored-speaker', actor: userActor }),
    );
    expect(restored.memberCount).toBe(0);
    await t.db.tenant(ws, async (tx) => {
      const status = await segmentStatus(tx, speakers.id);
      expect(status.broken).toBeUndefined();
      // Walked now, not left for the sweep: the header stops saying Refreshing.
      expect(status.evaluatedAt).toEqual(expect.any(String));
      expect(await openMembers(tx, speakers.id)).toEqual([]);
      const left = await tx
        .select({ reason: schema.segmentMemberships.leftReason })
        .from(schema.segmentMemberships)
        .where(eq(schema.segmentMemberships.segmentId, speakers.id));
      expect(left.map((r) => (r.reason as { by?: string } | null)?.by)).toEqual([
        'segment.recovered',
        'segment.recovered',
      ]);
    });
  });

  it('pauses a dependent segment on archive even if nobody carries the tag', async () => {
    await t.db.tenant(ws, async (tx) => {
      const tag = await createTag(tx, { name: 'unused exclusion' });
      const segment = await createSegment(tx, {
        name: 'Without exclusion',
        definition: { filter: { field: 'contact.tags', op: 'none_of', value: [tag.id] } },
      });
      const before = await openMembers(tx, segment.id);
      expect(before.length).toBeGreaterThan(0);
      await deleteTag(tx, { tag: tag.id, dryRun: true });
      expect((await segmentStatus(tx, segment.id)).broken).toBeUndefined();
      await deleteTag(tx, { tag: tag.id });
      expect((await segmentStatus(tx, segment.id)).broken).toBe(true);
      expect(await openMembers(tx, segment.id)).toEqual(before);
      await createTag(tx, { name: tag.name });
      expect((await segmentStatus(tx, segment.id)).broken).toBeUndefined();
    });
  });

  it.each([false, true])(
    'pauses a segment that reads a broken one on archive (tag carried: %s)',
    async (carried) => {
      await t.db.tenant(ws, async (tx) => {
        const tag = await createTag(tx, { name: `chained ${carried}` });
        if (carried) await tagMember(tx, { memberId: memberOf.get('ada') as string, tag: tag.id });
        const direct = await createSegment(tx, {
          name: `Direct ${carried}`,
          definition: { filter: { field: 'contact.tags', op: 'none_of', value: [tag.id] } },
        });
        const outer = await createSegment(tx, {
          name: `Outer ${carried}`,
          definition: { filter: named([direct.id]) },
        });
        const before = await openMembers(tx, outer.id);
        await deleteTag(tx, { tag: tag.id });
        expect((await segmentStatus(tx, direct.id)).broken).toBe(true);
        expect((await segmentStatus(tx, outer.id)).broken).toBe(true);
        expect(await openMembers(tx, outer.id)).toEqual(before);
        await createTag(tx, { name: tag.name });
        expect((await segmentStatus(tx, direct.id)).broken).toBeUndefined();
        expect((await segmentStatus(tx, outer.id)).broken).toBeUndefined();
      });
    },
  );

  it('stops a queued walk whose filter broke while it waited', async () => {
    const waiting = await t.db.tenant(ws, async (tx) => {
      await createTag(tx, { name: 'queued-walk', actor: userActor });
      await tagMember(tx, { memberId: memberOf.get('ada') as string, tag: 'queued-walk' });
      const segment = await createSegment(tx, {
        name: 'Queued walk',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['queued-walk'] } },
        actor: userActor,
      });
      return segment.id;
    });
    expect(await t.db.tenant(ws, (tx) => openMembers(tx, waiting))).toEqual(['ada']);
    await t.db.tenant(ws, async (tx) => {
      await deleteTag(tx, { tag: 'queued-walk' });
      expect(await openMembers(tx, waiting)).toEqual(['ada']);
      await tx
        .update(schema.segments)
        .set({ evaluatedAt: null, refreshQueuedAt: new Date() })
        .where(eq(schema.segments.id, waiting));
    });
    expect(await t.db.tenant(ws, (tx) => staleSegments(tx))).toContain(waiting);
    expect(await t.db.tenant(ws, (tx) => refreshSegmentPage(tx, waiting))).toMatchObject({
      complete: true,
    });
    await t.db.tenant(ws, async (tx) => {
      expect(await staleSegments(tx)).not.toContain(waiting);
      expect(await segmentStatus(tx, waiting)).toMatchObject({ broken: true });
      expect(await openMembers(tx, waiting)).toEqual(['ada']);
    });
  });

  // A reference error names the condition's own value, so a condition row
  // can display it; `tags[0]` would belong to no row.
  it('names an unknown tag at the condition it is in', async () => {
    const refused = await t.db
      .tenant(ws, (tx) =>
        previewSegment(tx, {
          filter: {
            all: [
              { field: 'contact.handle', op: 'is', value: 'ada' },
              { any: [{ field: 'contact.tags', op: 'any_of', value: ['no-such-tag'] }] },
            ],
          },
        }),
      )
      .catch((error: unknown) => error);
    expect((refused as Error).message).toBe('all[1].any[0].value[0]: unknown tag "no-such-tag"');
  });
});
