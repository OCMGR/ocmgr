import type { SegmentFilter } from '@ocmgr/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  BROKEN_FILTER_AT,
  refreshSegment,
  refreshSegmentPage,
  staleSegments,
} from '../src/segment-membership.js';
import { previewSegment } from '../src/segment-surface.js';
import { createSegment, segmentStatus, updateSegment } from '../src/segments.js';
import { schedulerClock } from './scheduler-clock.js';

describe.skipIf(databaseUrl() === null)('resumable segment refresh consistency', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  const community: SegmentFilter = { field: 'contact.is_team', op: 'is', value: false };
  async function seed() {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) =>
      tx.execute(
        sql`insert into members(id) select gen_random_uuid() from generate_series(1,2100)`,
      ),
    );
    return ws;
  }

  async function finish(ws: string, segmentId: string) {
    for (let page = 0; page < 3; page++) {
      if ((await t.db.tenant(ws, (tx) => refreshSegmentPage(tx, segmentId))).complete) return;
    }
    throw new Error('refresh did not complete');
  }

  it.each([false, true])(
    'restarts a dependent walk after a filter edit (transitive: %s)',
    async (transitive) => {
      const ws = await seed();
      const source = await t.db.tenant(ws, (tx) =>
        createSegment(tx, { name: 'Source', definition: { filter: community } }),
      );
      const dependency = transitive
        ? await t.db.tenant(ws, (tx) =>
            createSegment(tx, {
              name: 'Middle',
              definition: {
                filter: { field: 'contact.segments', op: 'any_of', value: [source.id] },
              },
            }),
          )
        : source;
      const filter: SegmentFilter = {
        field: 'contact.segments',
        op: 'any_of',
        value: [dependency.id],
      };
      const target = await t.db.tenant(ws, (tx) =>
        createSegment(tx, { name: 'Dependent', definition: { filter } }),
      );
      expect(await t.db.tenant(ws, (tx) => refreshSegmentPage(tx, target.id))).toMatchObject({
        complete: false,
        pagesDone: 1,
      });
      await t.db.tenant(ws, (tx) =>
        updateSegment(tx, {
          segment: source.id,
          definition: { filter: { field: 'contact.is_team', op: 'is', value: true } },
        }),
      );
      await finish(ws, target.id);
      const status = await t.db.tenant(ws, (tx) => segmentStatus(tx, target.id));
      const preview = await t.db.tenant(ws, (tx) => previewSegment(tx, { filter }));
      expect(preview.count).toBe(0);
      expect(status.memberCount).toBe(preview.count);
      expect(status.refresh).toMatchObject({ inProgress: false, pagesDone: 2 });
      expect(status.evaluatedAt).toBeDefined();
    },
  );

  it('invalidates automatic status referrers without resetting unrelated or unchanged walks', async () => {
    const ws = await seed();
    const source = await t.db.tenant(ws, (tx) =>
      createSegment(tx, {
        name: 'Source',
        definition: { filter: community },
      }),
    );
    const dependent = await t.db.tenant(ws, (tx) =>
      createSegment(tx, {
        name: 'Status reader',
        definition: { filter: community },
        statuses: [
          {
            key: 'included',
            label: 'Included',
            tone: 'healthy',
            filter: {
              field: 'contact.segments',
              op: 'any_of',
              value: [source.id],
            },
          },
        ],
      }),
    );
    const unrelated = await t.db.tenant(ws, (tx) =>
      createSegment(tx, {
        name: 'Unrelated',
        definition: { filter: community },
      }),
    );
    for (const segment of [dependent, unrelated]) {
      expect(await t.db.tenant(ws, (tx) => refreshSegmentPage(tx, segment.id))).toMatchObject({
        complete: false,
        pagesDone: 1,
      });
    }
    await t.db.tenant(ws, (tx) =>
      updateSegment(tx, {
        segment: source.id,
        definition: { filter: community },
        description: 'Same filter',
      }),
    );
    expect((await t.db.tenant(ws, (tx) => segmentStatus(tx, dependent.id))).refresh.pagesDone).toBe(
      1,
    );
    await t.db.tenant(ws, (tx) =>
      updateSegment(tx, {
        segment: source.id,
        definition: { filter: { field: 'contact.is_team', op: 'is', value: true } },
      }),
    );
    expect((await t.db.tenant(ws, (tx) => segmentStatus(tx, dependent.id))).refresh).toMatchObject({
      inProgress: true,
      pagesDone: 0,
    });
    expect(await t.db.tenant(ws, (tx) => refreshSegmentPage(tx, dependent.id))).toMatchObject({
      complete: false,
      pagesDone: 1,
    });
    expect(await t.db.tenant(ws, (tx) => refreshSegmentPage(tx, unrelated.id))).toMatchObject({
      complete: true,
      pagesDone: 2,
    });
  });

  it('preserves the broken marker of a referrer that still cannot compile', async () => {
    const ws = await seed();
    const source = await t.db.tenant(ws, (tx) =>
      createSegment(tx, {
        name: 'Source',
        definition: { filter: community },
      }),
    );
    const dependent = await t.db.tenant(ws, (tx) => createSegment(tx, { name: 'Broken reader' }));
    // A legacy definition already marked broken by an incremental hook.
    const definition = {
      filter: {
        all: [
          { field: 'contact.segments', op: 'any_of', value: [source.id] },
          { field: 'contact.unknown', op: 'is', value: true },
        ],
      },
    };
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`
      update segments set definition = ${JSON.stringify(definition)}::jsonb,
        evaluated_at = ${BROKEN_FILTER_AT}::timestamptz
      where id = ${dependent.id}::uuid
    `),
    );
    await t.db.tenant(ws, (tx) =>
      updateSegment(tx, {
        segment: source.id,
        definition: { filter: { field: 'contact.is_team', op: 'is', value: true } },
      }),
    );
    expect(await t.db.tenant(ws, (tx) => segmentStatus(tx, dependent.id))).toMatchObject({
      broken: true,
      refresh: { inProgress: false },
    });
    expect(await t.db.tenant(ws, (tx) => staleSegments(tx))).not.toContain(dependent.id);
  });

  it('pays an owed clearing without starting a second walk on a current filter', async () => {
    const ws = await seed();
    await t.db.tenant(ws, async (tx) => {
      const { id } = await createSegment(tx, {
        name: 'Current',
        definition: { filter: community },
      });
      await tx.execute(sql`update segments set evaluated_at=clock_timestamp()+interval '1 second',
        refresh_queued_at=null, announce_left_at=now() where id=${id}`);
      expect(await refreshSegmentPage(tx, id)).toMatchObject({ complete: true });
      expect(
        (
          await tx.execute(
            sql`select announce_left_at,refresh_queued_at from segments where id=${id}`,
          )
        ).rows,
      ).toEqual([{ announce_left_at: null, refresh_queued_at: null }]);
    });
  });

  it('status progress and evaluation timestamp must come from the same snapshot', async () => {
    const ws = await seed();
    const segment = await t.db.tenant(ws, (tx) =>
      createSegment(tx, { name: 'Race', definition: { filter: community } }),
    );
    await t.db.tenant(ws, (tx) => refreshSegment(tx, segment.id));
    await t.db.tenant(ws, (tx) =>
      tx.execute(
        sql`update segments set evaluated_at = '2020-01-01'::timestamptz where id = ${segment.id}::uuid`,
      ),
    );
    let interleaved = false;
    const status = await t.db.tenant(ws, async (tx) => {
      const wrapped = new Proxy(tx, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key === 'execute')
            return async (...args: unknown[]) => {
              const result = await value.apply(target, args);
              if (!interleaved && result.rows?.[0]?.explicit_count !== undefined) {
                interleaved = true;
                await t.db.tenant(ws, (next) => refreshSegmentPage(next, segment.id));
              }
              return result;
            };
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      return segmentStatus(wrapped, segment.id);
    });
    const committed = await t.db.tenant(ws, (tx) => segmentStatus(tx, segment.id));
    expect(interleaved).toBe(true);
    expect(committed.refresh).toMatchObject({ inProgress: true, pagesDone: 1 });
    expect(status.refresh).toEqual(committed.refresh);
    expect(status.evaluatedAt).toBeUndefined();
  });

  it.each([
    ['outage', '2026-10-19T12:10:00Z', '2026-10-19T12:00:00Z', '2026-10-21T12:10:00Z'],
    ['hourly boundary', '2026-10-19T12:06:00Z', '2026-10-18T12:06:30Z', '2026-10-19T12:07:00Z'],
  ])('restarts expired pages after an %s', async (_reason, started, lastSeen, resumed) => {
    const ws = await seed();
    let tick = new Date(started);
    const db = await schedulerClock(t, () => tick);
    await db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await tx.execute(
        sql`insert into identities(connection_id,source_kind,external_id,member_id,last_seen) select ${connection}::uuid, 'github', id::text,id,${lastSeen}::timestamptz from members`,
      );
    });
    const filter: SegmentFilter = {
      field: 'contact.last_seen',
      op: 'within_last',
      value: { days: 1 },
    };
    const segment = await db.tenant(ws, (tx) =>
      createSegment(tx, { name: 'Recent', definition: { filter } }),
    );
    expect(await db.tenant(ws, (tx) => refreshSegmentPage(tx, segment.id))).toMatchObject({
      complete: false,
      pagesDone: 1,
    });
    tick = new Date(resumed);
    for (let page = 0; page < 3; page++) {
      if ((await db.tenant(ws, (tx) => refreshSegmentPage(tx, segment.id))).complete) break;
    }
    const status = await db.tenant(ws, (tx) => segmentStatus(tx, segment.id));
    const preview = await db.tenant(ws, (tx) => previewSegment(tx, { filter }));
    const stale = await db.tenant(ws, (tx) => staleSegments(tx));
    expect(stale).not.toContain(segment.id);
    expect(preview.count).toBe(0);
    expect(status.memberCount).toBe(preview.count);
    expect(status.refresh).toMatchObject({ inProgress: false, pagesDone: 2 });
    expect(status.evaluatedAt).toBeDefined();
  });
});
