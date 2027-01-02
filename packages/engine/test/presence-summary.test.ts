import { readFile, stat, unlink } from 'node:fs/promises';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { classifyError } from '../src/errors.js';
import { tagMember } from '../src/index.js';
import { configurePresence, listPresence, pushPresence } from '../src/presence.js';
import { exportPresence } from '../src/presence-export.js';
import { getPresenceSummary } from '../src/presence-summary.js';
import { redactMember } from '../src/redact.js';
import { previewSegment } from '../src/segment-surface.js';

const ago = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const storedName = '=Alice, "Visitor" alice@example.org👩‍💻';
const shownName = '=Alice, "Visitor" a***@example.org👩‍💻';
describe.skipIf(databaseUrl() === null)('presence summaries and person pages', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('refuses year zero before binding dates, including the default lookback and day cursor', async () => {
    const ws = await seedWorkspace(t.system);
    const day = '0000-12-31';
    const cursor = Buffer.from(JSON.stringify({ day, memberId: ws, connectionId: ws })).toString(
      'base64url',
    );
    for (const options of [{ from: day, to: '0001-01-01' }, { cursor }]) {
      expect(
        await t.db.tenant(ws, (tx) => listPresence(tx, options)).catch(classifyError),
      ).toMatchObject({ code: 'USAGE' });
    }
    const to = '0001-01-01';
    await expect(t.db.tenant(ws, (tx) => getPresenceSummary(tx, { to }))).resolves.toMatchObject({
      from: to,
      to,
      people: 0,
      stickinessPrevious: null,
    });
  });
  async function setup() {
    const ws = await seedWorkspace(t.system);
    const data = await t.db.tenant(ws, async (tx) => {
      const a = await seedConnection(tx, 'generic'),
        b = await seedConnection(tx, 'generic');
      await configurePresence(tx, { connectionId: a, enabled: true });
      await configurePresence(tx, { connectionId: b, enabled: true });
      const alice = await seedIdentity(tx, a, { externalId: 'alice' });
      const twin = await seedIdentity(tx, b, { externalId: 'alice-other' });
      await tx
        .update(schema.identities)
        .set({ memberId: alice.memberId })
        .where(eq(schema.identities.id, twin.id));
      const bob = await seedIdentity(tx, a, { externalId: 'bob' });
      const staff = await seedIdentity(tx, a, { externalId: 'staff' });
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      await tx.insert(schema.memberProfiles).values({
        memberId: alice.memberId,
        attrs: { name: storedName, email: 'never@example.org' },
      });
      const records = [
        ...Array.from({ length: 10 }, (_, n) => ({
          externalId: 'alice',
          day: ago(n * 2),
          basis: 'daily_active' as const,
        })),
        { externalId: 'bob', day: ago(1), basis: 'daily_active' as const },
        { externalId: 'staff', day: ago(1), basis: 'daily_active' as const },
      ];
      await pushPresence(tx, { connectionId: a, records });
      await pushPresence(tx, {
        connectionId: b,
        records: [{ externalId: 'alice-other', day: ago(0), basis: 'daily_active' }],
      });
      await tx.insert(schema.activityEvents).values({
        connectionId: a,
        identityId: bob.id,
        externalId: 'post',
        type: 'post',
        occurredAt: new Date(`${ago(1)}T12:00:00Z`),
        payload: {},
      });
      return { a, b, alice, bob, staff };
    });
    return { ws, ...data };
  }
  it('counts distinct people, excludes missing days from the average and compares equal windows', async () => {
    const { ws, a } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const s = await getPresenceSummary(tx, { from: ago(2), to: ago(0) });
      expect(s).toMatchObject({
        people: 2,
        averageDay: 1,
        stickiness: 0.5,
        stickinessPrevious: 1,
        visitedWithoutContributing: 1,
        teamExcluded: 1,
      });
      const everyone = await getPresenceSummary(tx, {
        from: ago(2),
        to: ago(0),
        includeTeam: true,
      });
      expect(everyone).toMatchObject({ people: 3, teamExcluded: 0 });
      // Daily counts are 1, 2 and 1 for three distinct visitors.
      expect(everyone.averageDay).toBe(1);
      expect(everyone.stickiness).toBeCloseTo(4 / 9, 12);
      const sparse = await getPresenceSummary(tx, { from: ago(6), to: ago(3), connectionId: a });
      expect(sparse).toMatchObject({ people: 1, averageDay: 1, stickiness: 1 });
      const empty = await getPresenceSummary(tx, { from: '2000-01-01', to: '2000-01-02' });
      expect(empty).toMatchObject({
        people: 0,
        averageDay: null,
        stickiness: null,
        stickinessPrevious: null,
      });
      expect(JSON.stringify(s)).not.toContain('never@example.org');
    });
    const other = await seedWorkspace(t.system);
    expect(
      await t.db.tenant(other, (tx) => getPresenceSummary(tx, { connectionId: a })),
    ).toMatchObject({ people: 0, sources: [] });
  });
  it('rounds only the displayed average and uses each window’s exact mean for stickiness', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await configurePresence(tx, { connectionId, enabled: true });
      const visitors = ['alice', 'bob', 'carol', 'dan'];
      for (const externalId of visitors) await seedIdentity(tx, connectionId, { externalId });
      await pushPresence(tx, {
        connectionId,
        records: [3, 2, 4, 3].flatMap((count, index) =>
          visitors.slice(0, count).map((externalId) => ({
            externalId,
            day: `2026-08-0${index + 1}`,
            basis: 'daily_active' as const,
          })),
        ),
      });
      const summary = await getPresenceSummary(tx, { from: '2026-08-03', to: '2026-08-04' });
      expect(summary).toMatchObject({ people: 4, averageDay: 4, stickiness: 0.875 });
      expect(summary.stickinessPrevious).toBeCloseTo(2.5 / 3, 12);
    });
  });
  it('uses identical fixed cohort filters for summaries and saved segment previews', async () => {
    const { ws, a, b, alice } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const old = await seedIdentity(tx, a, { externalId: 'old' });
      await seedIdentity(tx, a, { externalId: 'older' });
      await pushPresence(tx, {
        connectionId: a,
        records: [
          { externalId: 'old', day: ago(43), basis: 'daily_active' },
          { externalId: 'older', day: ago(45), basis: 'daily_active' },
        ],
      });
      const summary = await getPresenceSummary(tx, { connectionId: b, from: ago(0), to: ago(0) });
      expect(summary.cohorts.regulars).toMatchObject({
        count: 1,
        sample: [{ memberId: alice.memberId, name: shownName, visitedDays30d: 10 }],
      });
      expect(summary.cohorts.lurkers.count).toBe(1);
      expect(summary.cohorts.notObservedLately).toMatchObject({
        count: 1,
        sample: [{ memberId: old.memberId }],
      });
      for (const cohort of Object.values(summary.cohorts)) {
        expect((await previewSegment(tx, { filter: cohort.filter })).count).toBe(cohort.count);
      }
      await tx.insert(schema.activityEvents).values({
        connectionId: a,
        identityId: alice.id,
        externalId: 'join',
        type: 'join',
        occurredAt: new Date(),
        payload: {},
      });
      const joined = await getPresenceSummary(tx, { connectionId: b });
      expect(joined.visitedWithoutContributing).toBe(1);
      expect(joined.cohorts.lurkers.count).toBe(0);
      await tx.insert(schema.activityEvents).values({
        connectionId: a,
        identityId: alice.id,
        externalId: 'alice-post',
        type: 'post',
        occurredAt: new Date(),
        payload: {},
      });
      // Alice contributed on A but was quiet on B. Across both sources
      // she still counts once as a visitor with a quiet source.
      expect((await getPresenceSummary(tx, { connectionId: a })).visitedWithoutContributing).toBe(
        0,
      );
      expect((await getPresenceSummary(tx, {})).visitedWithoutContributing).toBe(1);
      const previousOnly = await getPresenceSummary(tx, {
        connectionId: b,
        from: ago(-1),
        to: ago(-1),
      });
      expect(previousOnly).toMatchObject({ people: 0, stickiness: null, stickinessPrevious: 1 });
    });
  });
  it('names the five who visited most when there are more', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await configurePresence(tx, { connectionId, enabled: true });
      const days = [14, 11, 16, 12, 15, 13];
      for (const n of days) await seedIdentity(tx, connectionId, { externalId: `visitor-${n}` });
      await pushPresence(tx, {
        connectionId,
        records: days.flatMap((n) =>
          Array.from({ length: n }, (_, back) => ({
            externalId: `visitor-${n}`,
            day: ago(back),
            basis: 'daily_active' as const,
          })),
        ),
      });
      const { regulars } = (await getPresenceSummary(tx, {})).cohorts;
      expect(regulars.count).toBe(6);
      expect(regulars.sample.map((person) => person.visitedDays30d)).toEqual([16, 15, 14, 13, 12]);
    });
  });
  it('pages whole strips with all sorts, stable ties, and query-bound cursors', async () => {
    const { ws, a, alice, bob } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const daily = await listPresence(tx, { memberId: alice.memberId, limit: 1 });
      expect(daily.days[0]?.name).toBe(shownName);
      for (const sort of ['last_seen', 'days', 'contributions'] as const) {
        const rows = [];
        let cursor: string | undefined;
        do {
          const page = await listPresence(tx, {
            by: 'person',
            sort,
            limit: 1,
            ...(cursor ? { cursor } : {}),
          });
          expect(page.days).toEqual([]);
          expect(page.people).toHaveLength(1);
          if (cursor) expect(page.perDay).toBeUndefined();
          rows.push(...(page.people ?? []));
          cursor = page.nextCursor;
        } while (cursor);
        expect(rows).toHaveLength(3);
        expect(new Set(rows.map((r) => `${r.memberId}:${r.connectionId}`)).size).toBe(3);
        expect(
          rows.find((r) => r.memberId === alice.memberId && r.connectionId === a),
        ).toMatchObject({
          name: shownName,
          days: Array.from({ length: 10 }, (_, n) => ago(18 - n * 2)),
        });
        expect(rows[0]?.memberId).toBe(sort === 'contributions' ? bob.memberId : alice.memberId);
      }
      const page = await listPresence(tx, { by: 'person', limit: 1, sort: 'days' });
      await expect(
        listPresence(tx, { by: 'person', sort: 'contributions', cursor: page.nextCursor ?? '' }),
      ).rejects.toThrow('Invalid presence cursor');
      const quiet = await listPresence(tx, { by: 'person', quiet: true, minDays: 3 });
      expect(quiet.people).toHaveLength(1);
      expect(quiet.people?.[0]?.daysVisited).toBe(10);
    });
  });
  it('exports only names and observed member/community rows, then hides erased presence', async () => {
    const { ws, a, alice } = await setup();
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ name: 'Community ops@example.org...thanks' })
        .where(eq(schema.connections.id, a)),
    );
    const result = await exportPresence((fn) => t.db.tenant(ws, fn), {}, ws);
    try {
      expect(result.rows).toBe(3);
      expect((await stat(result.path)).mode & 0o777).toBe(0o600);
      const csv = await readFile(result.path, 'utf8');
      expect(csv.split('\n')[0]).toBe(
        'member_id,name,community,days_visited,contributions,first_day,last_day',
      );
      expect(csv).toContain(
        `"'=Alice, ""Visitor"" a***@example.org👩‍💻",Community o***@example.org...thanks`,
      );
      expect(csv).not.toContain('alice@example.org');
      expect(csv).not.toContain('ops@example.org');
      expect(csv).not.toContain('never@example.org');
      const [profile] = await t.db.tenant(ws, (tx) =>
        tx
          .select({ attrs: schema.memberProfiles.attrs })
          .from(schema.memberProfiles)
          .where(eq(schema.memberProfiles.memberId, alice.memberId)),
      );
      expect(profile?.attrs.name).toBe(storedName);
    } finally {
      await unlink(result.path);
    }
    await redactMember(t.db, ws, { memberId: alice.memberId, reason: 'test' });
    const summary = await t.db.tenant(ws, (tx) => getPresenceSummary(tx, {}));
    expect(summary.people).toBe(1);
    expect(summary.cohorts.regulars.count).toBe(0);
  });
  it('exports beyond one page without repeating or truncating visitors', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await configurePresence(tx, { connectionId, enabled: true });
      const records = [];
      for (let n = 0; n < 103; n++) {
        const externalId = `visitor-${n}`;
        await seedIdentity(tx, connectionId, { externalId });
        records.push({ externalId, day: ago(0), basis: 'daily_active' as const });
      }
      await pushPresence(tx, { connectionId, records });
    });
    const result = await exportPresence((fn) => t.db.tenant(ws, fn), {}, ws);
    try {
      expect(result.rows).toBe(103);
      const lines = (await readFile(result.path, 'utf8')).trim().split('\n');
      expect(lines).toHaveLength(104);
      expect(new Set(lines.slice(1).map((row) => row.split(',')[0])).size).toBe(103);
    } finally {
      await unlink(result.path);
    }
  });

  it('counts a teammate once however often they came, and lists the most present first', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await configurePresence(tx, { connectionId, enabled: true });
      const person = async (externalId: string, days: number[]) => {
        const { memberId } = await seedIdentity(tx, connectionId, { externalId });
        await pushPresence(tx, {
          connectionId,
          records: days.map((n) => ({ externalId, day: ago(n), basis: 'daily_active' as const })),
        });
        return memberId;
      };
      const run = (from: number, length: number) => Array.from({ length }, (_, n) => from + n);
      const staff = await person('staff', [0, 1, 2]);
      await tagMember(tx, { memberId: staff, tag: 'team' });
      // Made in an order that no list should be in.
      const often = [
        await person('often-11', run(1, 11)),
        await person('often-13', run(1, 13)),
        await person('often-12', run(1, 12)),
      ];
      const gone = [
        await person('gone-30', [30]),
        await person('gone-20', [20]),
        await person('gone-40', [40]),
      ];
      const summary = await getPresenceSummary(tx, { from: ago(2), to: ago(0) });
      expect(summary.teamExcluded).toBe(1);
      const ids = (cohort: 'regulars' | 'notObservedLately') =>
        summary.cohorts[cohort].sample.map((m) => m.memberId);
      expect(ids('regulars')).toEqual([often[1], often[2], often[0]]);
      expect(ids('notObservedLately')).toEqual([gone[1], gone[0], gone[2]]);
    });
  });
});
