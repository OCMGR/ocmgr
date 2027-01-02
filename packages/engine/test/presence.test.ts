import { link, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { mergeMembers } from '../src/merge-members.js';
import { configurePresence, listPresence, pushPresence, recordPresence } from '../src/presence.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { segmentPredicate } from '../src/segment-filter.js';
import { unmergeLink } from '../src/unmerge.js';

const day = '2026-09-01',
  firstAt = `${day}T10:00:00.000Z`,
  lastAt = `${day}T11:00:00.000Z`;
describe.skipIf(databaseUrl() === null)('community presence', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function setup() {
    const ws = await seedWorkspace(t.system);
    const data = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const identity = await seedIdentity(tx, connectionId, { externalId: 'known' });
      await recomputeProfiles(tx, [identity.memberId]);
      await configurePresence(tx, { connectionId, enabled: true });
      return { connectionId, identity };
    });
    return { ws, ...data };
  }
  it('validates the full interval and retains microseconds on write and read', async () => {
    const { ws, connectionId } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const visit = (start: string, end: string) =>
        pushPresence(tx, {
          connectionId,
          records: [
            {
              externalId: 'known',
              day,
              basis: 'event',
              firstAt: `${day}T10:00:00.${start}Z`,
              lastAt: `${day}T10:00:00.${end}Z`,
            },
          ],
        });
      await expect(visit('123002', '123001')).rejects.toThrow('firstAt must precede lastAt');
      await visit('06405700000', '09001000000');
      expect((await listPresence(tx, { from: day, to: day })).days).toMatchObject([
        { firstAt: `${day}T10:00:00.064057Z`, lastAt: `${day}T10:00:00.090010Z` },
      ]);
      expect((await visit('0640569', '0900119')).changed).toBe(1);
      expect((await visit('064056', '090011')).changed).toBe(0);
      const start = `${day}T10:00:00.064056Z`;
      const end = `${day}T10:00:00.090011Z`;
      const stored = await tx.execute(sql`select
        first_at = ${start}::timestamptz as earliest,
        last_at = ${end}::timestamptz as latest from presence_days`);
      expect(stored.rows).toEqual([{ earliest: true, latest: true }]);
    });
  });
  it('keeps both precise bounds when folding timed and date-only snapshots in either order', async () => {
    const { ws, connectionId } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const snapshot = { externalId: 'known', day, basis: 'last_seen' } as const;
      const early = `${day}T10:00:00.123001Z`;
      const late = `${day}T10:00:00.123002Z`;
      const observations = [
        snapshot,
        { ...snapshot, firstAt: late, lastAt: late },
        { ...snapshot, firstAt: early, lastAt: early },
      ];
      const record = (rows: typeof observations) =>
        recordPresence(tx, connectionId, rows, { dateOnlySnapshots: true });
      expect((await record(observations)).changed).toBe(1);
      expect((await listPresence(tx, { from: day, to: day })).days).toMatchObject([
        { firstAt: early, lastAt: late },
      ]);
      expect((await record([...observations].reverse())).changed).toBe(0);
    });
  });
  it('reads precise visit times independently of the push path', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const start = `${day}T10:30:00.543099Z`;
      const end = `${day}T10:30:00.543106Z`;
      await tx.insert(schema.presenceDays).values({
        connectionId,
        identityId: identity.id,
        day,
        basis: 'last_seen',
        firstAt: sql`${start}::timestamptz`,
        lastAt: sql`${end}::timestamptz`,
      });
      expect((await listPresence(tx, { from: day, to: day })).days).toMatchObject([
        { firstAt: start, lastAt: end },
      ]);
    });
  });
  it.each([499, 500])(
    'counts a changed presence row once with the later visit at index %i',
    async (index) => {
      const { ws, connectionId } = await setup();
      await t.db.tenant(ws, async (tx) => {
        const visit = (at: string) => ({
          externalId: 'known',
          day,
          basis: 'event' as const,
          firstAt: at,
          lastAt: at,
        });
        const end = `${day}T23:59:59.9999999Z`;
        const records = Array.from({ length: 501 }, (_, i) => visit(i === index ? end : firstAt));
        const send = () => pushPresence(tx, { connectionId, records });
        expect(await send()).toMatchObject({ received: 501, changed: 1 });
        expect((await send()).changed).toBe(0);
        expect((await listPresence(tx, { from: day, to: day })).days).toMatchObject([
          { firstAt, lastAt: `${day}T23:59:59.999999Z` },
        ]);
      });
    },
  );
  it('folds repeated views without creating identities, contributions or outbound events', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const result = await ingest(tx, {
        connectionId,
        ingestRunId: await seedIngestRun(tx, connectionId),
        fragments: [],
        activities: [],
        presence: [
          { externalId: 'known', day, basis: 'event', firstAt, lastAt },
          { externalId: 'known', day, basis: 'event', firstAt, lastAt },
          { externalId: 'anonymous', day, basis: 'event', firstAt, lastAt },
        ],
      });
      expect(result).toMatchObject({
        identitiesCreated: 0,
        activityEvents: 0,
        activityEventIds: [],
        createdIdentityIds: [],
        touchedIdentityIds: [],
        observations: 0,
        presence: { received: 3, changed: 1, unknown: 1 },
      });
      expect(await tx.select().from(schema.activityEvents)).toHaveLength(0);
      expect(await tx.select().from(schema.outboundEvents)).toHaveLength(0);
      expect(await tx.select().from(schema.observations)).toHaveLength(0);
      const retry = await pushPresence(tx, {
        connectionId,
        records: [{ externalId: 'known', day, basis: 'event', firstAt, lastAt }],
      });
      expect(retry.changed).toBe(0);
      expect(await listPresence(tx, { from: day, to: day, quiet: true })).toMatchObject({
        days: [{ memberId: identity.memberId, day, daysVisited: 1, contributions: 0 }],
      });
    });
  });
  it('accepts a generic source ID as it was pushed and names the IDs it could not match', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      // The standard push format's `"id": "app-101"` is held as `id:app-101`.
      const ada = await seedIdentity(tx, connectionId, { externalId: 'id:app-101' });
      await seedIdentity(tx, connectionId, { externalId: 'id:both' });
      await seedIdentity(tx, connectionId, { externalId: 'both' });
      await recomputeProfiles(tx, [ada.memberId]);
      await configurePresence(tx, { connectionId, enabled: true });
      const partial = await pushPresence(tx, {
        connectionId,
        records: [
          { externalId: 'app-101', day, basis: 'event', firstAt, lastAt },
          { externalId: 'id:app-101', day: '2026-09-02', basis: 'daily_active' },
          // An exact account wins over the prefixed one.
          { externalId: 'both', day, basis: 'daily_active' },
          { externalId: 'app-999', day, basis: 'daily_active' },
        ],
      });
      expect(partial).toMatchObject({
        received: 4,
        changed: 3,
        unknown: 1,
        unknownIds: ['app-999'],
        hint: expect.stringContaining('the id you pushed for the person'),
      });
      const stored = await tx
        .select({ identityId: schema.presenceDays.identityId })
        .from(schema.presenceDays);
      expect(stored.filter((row) => row.identityId === ada.id)).toHaveLength(2);
      // Some unknown IDs in a stored push are the caller's answer, not a failure.
      const [afterPartial] = await tx
        .select()
        .from(schema.presenceSources)
        .where(eq(schema.presenceSources.connectionId, connectionId));
      expect(afterPartial?.lastError).toBeNull();
      // A push in which nothing matched still marks the source.
      expect(
        await pushPresence(tx, {
          connectionId,
          records: [{ externalId: 'nobody', day, basis: 'daily_active' }],
        }),
      ).toMatchObject({ changed: 0, unknown: 1, unknownIds: ['nobody'] });
      const [afterNone] = await tx
        .select()
        .from(schema.presenceSources)
        .where(eq(schema.presenceSources.connectionId, connectionId));
      expect(afterNone?.lastError).toContain('No pushed account matched this source');
      expect(afterNone?.lastSuccessAt).toEqual(afterPartial?.lastSuccessAt);
      // A clean push clears it.
      expect(
        await pushPresence(tx, {
          connectionId,
          records: [{ externalId: 'app-101', day: '2026-09-03', basis: 'daily_active' }],
        }),
      ).toEqual({ received: 1, changed: 1, unknown: 0, erased: 0 });
      const [afterClean] = await tx
        .select()
        .from(schema.presenceSources)
        .where(eq(schema.presenceSources.connectionId, connectionId));
      expect(afterClean?.lastError).toBeNull();
    });
  });
  it('does not prefix IDs for sources that hold the provider ID as it is', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      await seedIdentity(tx, connectionId, { externalId: 'id:42' });
      await configurePresence(tx, { connectionId, enabled: true });
      expect(
        await pushPresence(tx, {
          connectionId,
          records: [{ externalId: '42', day, basis: 'daily_active' }],
        }),
      ).toMatchObject({ changed: 0, unknown: 1, unknownIds: ['42'] });
    });
  });
  it('deduplicates bases and paginates daily summaries with bounded date ranges', async () => {
    const { ws, connectionId } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await pushPresence(tx, {
        connectionId,
        records: [
          { externalId: 'known', day, basis: 'event', firstAt, lastAt },
          { externalId: 'known', day, basis: 'last_seen', firstAt: lastAt, lastAt },
          { externalId: 'known', day: '2026-09-02', basis: 'daily_active' },
        ],
      });
      const a = await listPresence(tx, { from: day, to: '2026-09-03', limit: 1 });
      expect(a.days[0]).toMatchObject({ day: '2026-09-02', daysVisited: 2 });
      const b = await listPresence(tx, {
        from: day,
        to: '2026-09-03',
        limit: 1,
        cursor: a.nextCursor ?? '',
      });
      expect(b.days[0]).toMatchObject({
        day,
        daysVisited: 2,
        bases: expect.arrayContaining(['event', 'last_seen']),
      });
      expect(b.nextCursor).toBeUndefined();
      /*
       * The window's shape comes with the first page only: it is the same answer
       * every time, so returning it on every page would repeat the same scan
       * throughout the walk.
       */
      expect(a.perDay).toEqual([
        { day, members: 1 },
        { day: '2026-09-02', members: 1 },
      ]);
      expect(b.perDay).toBeUndefined();
    });
    await expect(
      t.db.tenant(ws, (tx) => listPresence(tx, { from: '2020-01-01', to: day })),
    ).rejects.toThrow('366');
  });
  it('rejects invalid timestamps and foreign tenant connections and preserves erasure', async () => {
    const { ws, connectionId, identity } = await setup(),
      other = await seedWorkspace(t.system);
    const records = [{ externalId: 'known', day, basis: 'event' as const, firstAt, lastAt }];
    await expect(
      t.db.tenant(other, (tx) => configurePresence(tx, { connectionId, enabled: true })),
    ).rejects.toThrow('not found');
    await expect(
      t.db.tenant(other, (tx) => pushPresence(tx, { connectionId, records })),
    ).rejects.toThrow('Enable');
    await expect(
      t.db.tenant(ws, (tx) =>
        pushPresence(tx, {
          connectionId,
          records: [{ externalId: 'known', basis: 'event', firstAt, lastAt, day: '2099-01-01' }],
        }),
      ),
    ).rejects.toThrow();
    await t.db.tenant(ws, (tx) => pushPresence(tx, { connectionId, records }));
    await redactMember(t.db, ws, {
      memberId: identity.memberId,
      reason: 'Erasure test',
      now: new Date('2026-09-01T12:00:00Z'),
    });
    expect(await t.db.tenant(ws, (tx) => listPresence(tx, { from: day, to: day }))).toMatchObject({
      days: [],
    });
    const delayed = await t.db.tenant(ws, (tx) =>
      pushPresence(tx, {
        connectionId,
        records: [
          ...records,
          { externalId: 'known', day: '2026-08-31', basis: 'daily_active' },
          { externalId: 'known', day: '2026-09-02', basis: 'daily_active' },
        ],
      }),
    );
    expect(delayed).toMatchObject({ changed: 0, erased: 3 });
    expect(
      await t.db.tenant(ws, (tx) => listPresence(tx, { from: '2026-08-31', to: day })),
    ).toMatchObject({
      days: [],
    });
    await expect(
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.presenceDays)
          .set({ firstAt: new Date(firstAt) })
          .where(eq(schema.presenceDays.identityId, identity.id)),
      ),
    ).rejects.toThrow();
  });
  it.each([1, 2])('counts %i erased twin records once in a mixed batch', async (copies) => {
    const ws = await seedWorkspace(t.system);
    const fixture = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx, 'github');
      const second = await seedConnection(tx, 'github');
      const erased = await seedIdentity(tx, first, { externalId: 'X' });
      const twin = await seedIdentity(tx, second, { externalId: 'X' });
      const live = await seedIdentity(tx, second, { externalId: 'LIVE' });
      const merged = await mergeMembers(tx, {
        memberId: twin.memberId,
        otherMemberId: live.memberId,
        reason: 'An erased account beside a surviving account',
        actor: userActor,
      });
      await configurePresence(tx, { connectionId: second, enabled: true });
      await pushPresence(tx, {
        connectionId: second,
        records: [{ externalId: 'X', day, basis: 'daily_active' }],
      });
      return { connectionId: second, erased, memberId: merged.memberId };
    });
    await redactMember(t.db, ws, { memberId: fixture.erased.memberId, reason: 'Erasure test' });
    const erasedRecords = Array.from({ length: copies }, () => ({
      externalId: 'X',
      day,
      basis: 'daily_active' as const,
    }));
    // A batch with only erased accounts exits before the secondary row check.
    expect(
      await t.db.tenant(ws, (tx) =>
        pushPresence(tx, { connectionId: fixture.connectionId, records: erasedRecords }),
      ),
    ).toEqual({ received: copies, changed: 0, unknown: 0, erased: copies });
    const result = await t.db.tenant(ws, (tx) =>
      pushPresence(tx, {
        connectionId: fixture.connectionId,
        records: [
          ...erasedRecords,
          { externalId: 'LIVE', day, basis: 'daily_active' },
          { externalId: 'UNKNOWN', day, basis: 'daily_active' },
        ],
      }),
    );
    expect(result).toEqual({
      received: copies + 2,
      changed: 1,
      unknown: 1,
      erased: copies,
      unknownIds: ['UNKNOWN'],
      hint: expect.stringContaining('as this source holds it'),
    });
    const visible = await t.db.tenant(ws, (tx) => listPresence(tx, { from: day, to: day }));
    expect(visible.days).toMatchObject([{ memberId: fixture.memberId, day, daysVisited: 1 }]);
    expect(visible.days).toHaveLength(1);
    const stored = await t.db.tenant(ws, (tx) => tx.select().from(schema.presenceDays));
    expect(stored.filter((row) => row.redactedAt !== null)).toHaveLength(1);
    expect(stored.filter((row) => row.redactedAt === null)).toHaveLength(1);
  });
  it('evaluates presence segments without counting joins as contributions', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const today = new Date().toISOString().slice(0, 10);
      await pushPresence(tx, {
        connectionId,
        records: [{ externalId: 'known', day: today, basis: 'daily_active' }],
      });
      await tx.insert(schema.activityEvents).values({
        connectionId,
        identityId: identity.id,
        externalId: 'join-1',
        type: 'join',
        occurredAt: new Date(),
        payload: {},
      });
      expect((await listPresence(tx, { from: today, to: today, quiet: true })).days).toHaveLength(
        1,
      );
      const predicate = await segmentPredicate(tx, {
        filter: { field: 'contact.visited_days_30d', op: 'gte', value: 1 },
      });
      expect(
        (
          await tx.execute(
            sql`select m.id from members m left join member_profiles p on p.member_id=m.id where ${predicate}`,
          )
        ).rows,
      ).toHaveLength(1);
    });
  });
  it('follows corrected identity membership without rewriting source presence', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await pushPresence(tx, {
        connectionId,
        records: [{ externalId: 'known', day, basis: 'event', firstAt, lastAt }],
      });
      const replacement = await seedIdentity(tx, connectionId, { externalId: 'second' });
      const { linkId } = await link(tx, identity.id, replacement.id, linkMeta());
      expect((await listPresence(tx, { from: day, to: day })).days[0]?.memberId).toBe(
        await memberOf(tx, identity.id),
      );
      await unmergeLink(tx, linkId, { by: userActor, reason: 'Wrong grouping' });
      await pushPresence(tx, {
        connectionId,
        records: [{ externalId: 'known', day, basis: 'event', firstAt, lastAt }],
      });
      expect((await listPresence(tx, { from: day, to: day })).days[0]?.memberId).toBe(
        await memberOf(tx, identity.id),
      );
      expect(await memberOf(tx, identity.id)).not.toBe(await memberOf(tx, replacement.id));
      expect(await tx.select().from(schema.negativeAssertions)).toHaveLength(1);
      expect((await tx.execute(sql`select count(*)::int n from presence_days`)).rows[0]?.n).toBe(1);
    });
  });
});
