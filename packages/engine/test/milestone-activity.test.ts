import { MILESTONE_ACTIVITY, MILESTONE_ACTIVITY_TYPES } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  actionQuery,
  getAction,
  listActions,
  listActivity,
  memberTimeline,
  mergeMembers,
  operationsAccess,
  redactMember,
  reportAction,
  tagMember,
  timelineInput,
} from '../src/index.js';

const owner = operationsAccess({ type: 'user', id: 'owner' }, true, true);
const agent = operationsAccess({ type: 'api', id: 'agent' }, true, false);

describe.skipIf(databaseUrl() === null)('milestones imported as activity', () => {
  let t: TestDatabase;
  let ws: string;
  let ada: string;
  let grace: string;
  let ids: Map<string, string>;
  let names: Map<string, string>;

  beforeAll(async () => {
    vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    t = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });

  beforeEach(async () => {
    ws = await seedWorkspace(t.system);
    ids = new Map();
    names = new Map();
    await t.db.tenant(ws, async (tx) => {
      const [luma, circle, gradual, calendly, tightknit] = [
        await seedConnection(tx, 'luma'),
        await seedConnection(tx, 'circle'),
        await seedConnection(tx, 'gradual'),
        await seedConnection(tx, 'generic'),
        await seedConnection(tx, 'generic'),
      ];
      await tx.execute(
        sql`update connections set config = '{"connector":"piece:calendly"}' where id = ${calendly}::uuid`,
      );
      ada = (await seedIdentity(tx, luma)).memberId;
      grace = (await seedIdentity(tx, gradual)).memberId;
      const account = async (
        connectionId: string,
        sourceKind: 'luma' | 'gradual' | 'circle',
        memberId: string,
      ) => {
        const [row] = await tx
          .insert(schema.identities)
          .values({ connectionId, sourceKind, memberId, externalId: `${sourceKind} account` })
          .returning();
        return { id: row?.id as string };
      };
      const a = await account(luma, 'luma', ada);
      const g = await account(gradual, 'gradual', grace);
      const c = await account(circle, 'circle', ada);
      const did = async (
        name: string,
        connectionId: string,
        identityId: string,
        type: string,
        day: number,
        payload: Record<string, unknown> = {},
      ) => {
        const [row] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId,
            identityId,
            externalId: name,
            type,
            threadRef: type === 'event_rsvp' ? 'circle:event:9' : null,
            occurredAt: new Date(Date.UTC(2026, 10, day, 12)),
            payload,
          })
          .returning();
        ids.set(name, row?.id as string);
        names.set(row?.id as string, name);
      };
      await did('registered', luma, a.id, 'event_registered', 1, { title: 'Community call' });
      await did('course', gradual, g.id, 'gradual.course_completed', 3, { courseName: 'Basics' });
      await did('certificate', gradual, g.id, 'gradual.certificate_issued', 5);
      await did('yes', circle, c.id, 'event_rsvp', 6, { rsvpStatus: 'yes' });
      // None of these is a milestone or a community event somebody goes to.
      await did('no', circle, c.id, 'event_rsvp', 7, { rsvpStatus: 'no' });
      await did('booking', calendly, a.id, 'event_registered', 8);
      await did('post', circle, c.id, 'post_created', 9);
      const [award] = await tx
        .insert(schema.communityActions)
        .values({
          principal: 'workspace',
          clientId: tightknit,
          operationKey: 'award',
          kind: 'award_given',
          state: 'succeeded',
          evidence: 'confirmed',
          occurredAt: new Date(Date.UTC(2026, 10, 4, 12)),
        })
        .returning();
      await tx.insert(schema.communityActionSubjects).values({
        actionId: award?.id as string,
        memberId: ada,
        role: 'subject',
        occurredAt: new Date(Date.UTC(2026, 10, 4, 12)),
      });
      ids.set('award', award?.id as string);
      names.set(award?.id as string, 'award');
    });
  });

  const read = (input: Record<string, unknown>, access = owner) =>
    t.db.tenant(ws, (tx) =>
      listActions(tx, access, actionQuery.parse({ record_type: 'member_event', ...input })),
    );
  const list = async (input: Record<string, unknown> = {}) =>
    (await read(input)).actions.map((a) => names.get(a.id));
  const open = (name: string, access = owner) =>
    t.db.tenant(ws, (tx) => getAction(tx, access, ids.get(name) as string));

  async function add(
    name: string,
    sourceKind: 'generic' | 'csv' | 'luma' | 'bevy' | 'gradual' | 'gainsight-cc',
    day: number,
    type: string,
    connector: string = sourceKind,
    payload = {},
  ) {
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, sourceKind);
      const config = { connector, ...(name === 'manual' ? { manual: true } : {}) };
      await tx.execute(
        sql`update connections set config = ${JSON.stringify(config)}::jsonb where id = ${connectionId}::uuid`,
      );
      const [identity] = await tx
        .insert(schema.identities)
        .values({ connectionId, sourceKind, memberId: ada, externalId: name })
        .returning();
      const [row] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId,
          identityId: identity?.id as string,
          externalId: name,
          payload,
          type,
          occurredAt: new Date(Date.UTC(2026, 10, day, 12)),
        })
        .returning();
      ids.set(name, row?.id as string);
      names.set(row?.id as string, name);
    });
  }

  it('lists them with what Tightknit reports, newest first', async () => {
    expect(await list()).toEqual(['yes', 'certificate', 'award', 'course', 'registered']);
  });

  it('leaves them out of every other list', async () => {
    const all = await t.db.tenant(ws, (tx) => listActions(tx, owner, actionQuery.parse({})));
    expect(all.actions.map((a) => names.get(a.id))).toEqual(['award']);
    expect(await list({ record_type: 'intervention' })).toEqual([]);
    expect(await list({ provider: 'tightknit' })).toEqual(['award']);
  });

  it('keeps one activity row, which the feed still shows', async () => {
    const feed = await t.db.tenant(ws, (tx) => listActivity(tx, { type: 'event_registered' }));
    expect(feed.events.map((e) => names.get(e.id))).toEqual(['booking', 'registered']);
  });

  it.each([1, 2, 3])(
    'pages through both without a gap or a repeat, %i at a time',
    async (limit) => {
      const seen: unknown[] = [];
      let cursor: string | null = null;
      do {
        const page = await read({ limit, ...(cursor ? { cursor } : {}) });
        expect(page.actions.length).toBeLessThanOrEqual(limit);
        seen.push(...page.actions.map((a) => names.get(a.id)));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(['yes', 'certificate', 'award', 'course', 'registered']);
    },
  );

  it('pages through rows that share an instant', async () => {
    await t.db.tenant(ws, async (tx) => {
      const [row] = (
        await tx.execute<{ connection_id: string; identity_id: string }>(
          sql`select connection_id, identity_id from activity_events where id = ${ids.get('registered')}::uuid`,
        )
      ).rows;
      await tx.insert(schema.activityEvents).values(
        Array.from({ length: 7 }, (_, n) => ({
          connectionId: row?.connection_id as string,
          identityId: row?.identity_id as string,
          externalId: `same ${n}`,
          type: 'event_attended',
          occurredAt: new Date(Date.UTC(2026, 10, 4, 12)),
        })),
      );
    });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await read({ limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...page.actions.map((a) => a.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
  });

  it('applies the filters', async () => {
    expect(await list({ source: 'gradual' })).toEqual(['certificate', 'course']);
    expect(await list({ source: 'generic' })).toEqual(['award']);
    expect(await list({ kind: 'event_registered' })).toEqual(['yes', 'registered']);
    expect(await list({ kind: 'award_given' })).toEqual(['award']);
    expect(await list({ state: 'failed' })).toEqual([]);
    expect(await list({ evidence: 'reported' })).toEqual([]);
    expect(await list({ member_id: grace })).toEqual(['certificate', 'course']);
    expect(await list({ since: '2026-11-03T12:00:00Z', until: '2026-11-05T12:00:00Z' })).toEqual([
      'award',
      'course',
    ]);
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: grace, tag: 'team' }));
    expect(await list({ team: false })).toEqual(['yes', 'award', 'registered']);
    expect(await list({ team: true })).toEqual(['certificate', 'course']);
    expect(await list({ actor_tags: ['team'] })).toEqual(['certificate', 'course']);
  });

  it('filters by the evidence of the connection before taking a page', async () => {
    await add('manual', 'generic', 11, 'event_attended');
    await add('push', 'generic', 10, 'event_registered');
    await add('zoom', 'generic', 9, 'event_attended', 'piece:zoom');
    await add('csv', 'csv', 2, 'badge_granted');
    await add('unknown', 'generic', 1, 'badge_granted', 'piece:unknown');
    const reported = ['manual', 'push', 'csv', 'unknown'];
    const confirmed = ['zoom', 'yes', 'certificate', 'award', 'course', 'registered'];
    const all = (await read({})).actions;
    for (const [evidence, expected] of Object.entries({ reported, confirmed })) {
      expect(all.filter((a) => a.evidence === evidence).map((a) => names.get(a.id))).toEqual(
        expected,
      );
      const seen: unknown[] = [];
      let cursor: string | null = null;
      do {
        const page = await read({ evidence, limit: 1, ...(cursor ? { cursor } : {}) });
        seen.push(...page.actions.map((a) => names.get(a.id)));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(expected);
    }
    expect((await open('manual')).evidence).toBe('reported');
    expect((await open('zoom')).evidence).toBe('confirmed');
  });

  it('dates only Luma cancellations by receipt', async () => {
    await add('luma', 'luma', 12, 'event_registration_cancelled');
    await add('bevy', 'bevy', 11, 'event_registration_cancelled');
    await add('gradual', 'gradual', 10, 'gradual.event_registration_cancelled');
    const rows = (await read({ kind: 'event_unregistered' })).actions;
    expect(rows.map((r) => [r.source, r.dated_by])).toEqual([
      ['luma', 'received'],
      ['bevy', undefined],
      ['gradual', undefined],
    ]);
    expect((await open('luma')).dated_by).toBe('received');
    const { items } = await t.db.tenant(ws, (tx) =>
      memberTimeline(tx, owner, timelineInput.parse({ id: ada, record_type: 'member_event' })),
    );
    const datedBy = new Map(items.map((i) => [names.get(i.id), i.dated_by]));
    expect([datedBy.get('luma'), datedBy.get('bevy')]).toEqual(['received', undefined]);
    expect(await open('bevy')).not.toHaveProperty('dated_by');
    expect(await open('gradual')).not.toHaveProperty('dated_by');
  });

  it('returns an empty page for an empty or reversed range, down to the microsecond', async () => {
    const since = '2026-11-03T13:00:00+01:00';
    for (const until of ['2026-11-03T12:00:00Z', '2026-11-03T11:59:59.999999Z'])
      expect(await read({ since, until })).toEqual({ actions: [], nextCursor: null });
    expect(await list({ since, until: '2026-11-03T12:00:00.000001Z' })).toEqual(['course']);
  });

  it('names the event or course to a person, and not to an agent', async () => {
    const shown = async (access: typeof owner) =>
      (await read({ until: '2026-11-04T00:00:00Z' }, access)).actions.map((a) => [
        a.kind,
        a.source,
        a.title,
        a.state,
        a.evidence,
      ]);
    expect(await shown(owner)).toEqual([
      ['course_completed', 'gradual', 'Basics', 'succeeded', 'confirmed'],
      ['event_registered', 'luma', 'Community call', 'succeeded', 'confirmed'],
    ]);
    expect((await shown(agent)).map((row) => row[2])).toEqual([undefined, undefined]);
  });

  it.each([
    ['csv', 'badge_granted'],
    ['generic', 'badge_granted'],
    ['gainsight-cc', 'event_registered'],
  ] as const)('ignores datedBy on %s %s', async (source, type) => {
    await add('other', source, 20, type, source, { datedBy: 'received' });
    expect(await open('other')).not.toHaveProperty('dated_by');
  });

  it('says when a badge is dated by its receipt, because its source gave no date', async () => {
    const badge = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'gainsight-cc');
      const [account] = await tx
        .insert(schema.identities)
        .values({ connectionId, sourceKind: 'gainsight-cc', memberId: grace, externalId: '2000' })
        .returning();
      const [row] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId,
          identityId: account?.id as string,
          externalId: 'badge:2000:40',
          type: 'badge_granted',
          occurredAt: new Date('2026-11-20T12:00:00Z'),
          payload: { badgeId: '40', title: 'Superstar', datedBy: 'received' },
        })
        .returning();
      return row?.id as string;
    });
    const shown = { kind: 'award_given', title: 'Superstar', dated_by: 'received' };
    const { actions } = await read({ source: 'gainsight-cc' }, owner);
    expect(actions).toMatchObject([{ ...shown, source: 'gainsight-cc' }]);
    expect(await t.db.tenant(ws, (tx) => getAction(tx, owner, badge))).toMatchObject(shown);
    const { items } = await t.db.tenant(ws, (tx) =>
      memberTimeline(tx, owner, timelineInput.parse({ id: grace })),
    );
    expect(items.map((i) => [i.kind, i.dated_by])).toEqual([
      ['badge_granted', 'received'],
      ['gradual.certificate_issued', undefined],
      ['gradual.course_completed', undefined],
    ]);
  });

  it('opens one, and refuses to open or act on what is not one', async () => {
    expect(await open('course')).toMatchObject({
      kind: 'course_completed',
      member_id: grace,
      history: [{ source: 'gradual', state: 'succeeded' }],
    });
    for (const name of ['no', 'booking', 'post'])
      await expect(open(name)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      t.db.tenant(ws, (tx) =>
        reportAction(tx, owner, {
          member_id: grace,
          kind: 'thanks',
          state: 'succeeded',
          operation_key: 'thanks',
          update_id: 'sent',
          parent_id: ids.get('course') as string,
        }),
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it("shows them under a member's milestones, once in the full history", async () => {
    const timeline = async (record_type?: string) =>
      (
        await t.db.tenant(ws, (tx) =>
          memberTimeline(
            tx,
            owner,
            timelineInput.parse({ id: ada, ...(record_type ? { record_type } : {}) }),
          ),
        )
      ).items.map((i) => names.get(i.id));
    expect(await timeline('member_event')).toEqual(['yes', 'award', 'registered']);
    expect(await timeline()).toEqual(['post', 'booking', 'no', 'yes', 'award', 'registered']);
    expect(await timeline('contribution')).toEqual(['post', 'booking', 'no', 'yes', 'registered']);
    expect(await timeline('intervention')).toEqual([]);
  });

  it('filters joins and badges before paging contributions', async () => {
    await add('join', 'generic', 10, 'join');
    await add('badge', 'generic', 8, 'badge_granted');
    const page = (cursor?: string) =>
      t.db.tenant(ws, (tx) =>
        memberTimeline(
          tx,
          owner,
          timelineInput.parse({ id: ada, record_type: 'contribution', limit: 2, cursor }),
        ),
      );
    const first = await page();
    expect(first.items.map((i) => names.get(i.id))).toEqual(['post', 'booking']);
    if (!first.nextCursor) throw new Error('Missing cursor');
    expect((await page(first.nextCursor)).items.map((i) => names.get(i.id))).toEqual(['no', 'yes']);
  });

  it('follows a merge and drops an erased member', async () => {
    await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: ada,
        otherMemberId: grace,
        actor: { type: 'user', id: 'owner' },
        reason: 'same',
      }),
    );
    const merged = (await read({})).actions;
    expect(new Set(merged.map((a) => a.member_id)).size).toBe(1);
    expect(merged).toHaveLength(5);
    await redactMember(t.db, ws, {
      memberId: merged[0]?.member_id as string,
      reason: 'request',
      actor: { type: 'user', id: 'owner' },
    });
    expect(await list()).toEqual([]);
  });

  describe('with attendance and quiz results from Circle', () => {
    beforeEach(async () => {
      await t.db.tenant(ws, async (tx) => {
        const { rows } = await tx.execute<{ id: string; connection_id: string }>(
          sql`select id, connection_id from identities where source_kind = 'circle'`,
        );
        const [circle] = rows;
        const account = {
          connectionId: circle?.connection_id as string,
          identityId: circle?.id as string,
        };
        const [run] = await tx
          .insert(schema.ingestRuns)
          .values({ connectionId: account.connectionId, kind: 'webhook' })
          .returning();
        await tx.insert(schema.communityEvents).values({
          connectionId: account.connectionId,
          externalId: '9',
          threadRef: 'circle:event:9',
          title: 'Town hall',
          startsAt: new Date(Date.UTC(2026, 10, 1)),
          venue: 'online',
          status: 'scheduled',
        });
        const [attended] = await tx
          .insert(schema.attendanceObservations)
          .values({
            ...account,
            ingestRunId: run?.id as string,
            eventId: '9',
            spaceId: '3',
            observedAt: new Date(Date.UTC(2026, 10, 2, 12)),
            basis: 'circle_attended_live_event_workflow',
          })
          .returning();
        const quizzes = await tx
          .insert(schema.identityQuizResults)
          .values(
            (['passed', 'failed', null] as const).map((result, n) => ({
              ...account,
              courseId: '1',
              quizId: String(n),
              attemptId: String(n),
              attemptCreatedAt: new Date(Date.UTC(2026, 10, 4, 14 + n)),
              observedAt: new Date(Date.UTC(2026, 10, 20)),
              result,
            })),
          )
          .returning();
        for (const [name, row] of [
          ['attended', attended],
          ['passed', quizzes[0]],
          ['failed', quizzes[1]],
          ['no result', quizzes[2]],
        ] as const) {
          ids.set(name, row?.id as string);
          names.set(row?.id as string, name);
        }
      });
    });

    it('lists them by date, and pages through all three stores', async () => {
      const all = [
        'yes',
        'certificate',
        'no result',
        'failed',
        'passed',
        'award',
        'course',
        'attended',
        'registered',
      ];
      expect(await list()).toEqual(all);
      expect(await list({ evidence: 'confirmed' })).toEqual(all);
      expect(await list({ evidence: 'reported' })).toEqual([]);
      const seen: unknown[] = [];
      let cursor: string | null = null;
      do {
        const page = await read({ limit: 2, ...(cursor ? { cursor } : {}) });
        seen.push(...page.actions.map((a) => names.get(a.id)));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(all);
    });

    it('names the Circle RSVP only for a person on the list and detail', async () => {
      const rsvp = async (access: typeof owner) =>
        (await read({ source: 'circle', kind: 'event_registered' }, access)).actions[0];
      expect(await rsvp(owner)).toMatchObject({ title: 'Town hall' });
      expect(await open('yes')).toMatchObject({ title: 'Town hall' });
      expect(await rsvp(agent)).not.toHaveProperty('title');
      expect(await open('yes', agent)).not.toHaveProperty('title');
    });

    it('says what a quiz came to, and that attendance is dated by its confirmation', async () => {
      expect(await open('attended')).toMatchObject({
        kind: 'event_attended',
        title: 'Town hall',
        dated_by: 'received',
        occurred_at: '2026-11-02T12:00:00.000Z',
      });
      const passed = await open('passed');
      expect(passed).toMatchObject({ kind: 'quiz_taken', state: 'succeeded', member_id: ada });
      expect(passed).not.toHaveProperty('dated_by');
      expect((await open('no result')).state).toBe('unknown');
      expect(await list({ state: 'failed' })).toEqual(['failed']);
      expect(await list({ kind: 'quiz_taken' })).toEqual(['no result', 'failed', 'passed']);
      expect(await list({ kind: 'event_attended' })).toEqual(['attended']);
      expect(await list({ source: 'gradual' })).toEqual(['certificate', 'course']);
      expect(await list({ member_id: grace })).toEqual(['certificate', 'course']);
    });

    it("shows them in the member's history, never as contributions", async () => {
      const timeline = async (record_type?: string) =>
        (
          await t.db.tenant(ws, (tx) =>
            memberTimeline(
              tx,
              owner,
              timelineInput.parse({ id: ada, ...(record_type ? { record_type } : {}) }),
            ),
          )
        ).items;
      const events = await timeline('member_event');
      expect(events.find((i) => names.get(i.id) === 'yes')).toMatchObject({ title: null });
      expect(events.map((i) => names.get(i.id))).toEqual([
        'yes',
        'no result',
        'failed',
        'passed',
        'award',
        'attended',
        'registered',
      ]);
      expect(events.find((i) => names.get(i.id) === 'attended')).toMatchObject({
        type: 'action',
        record_type: 'member_event',
        dated_by: 'received',
      });
      expect(await timeline()).toHaveLength(10);
      expect((await timeline('contribution')).map((i) => names.get(i.id))).not.toContain(
        'attended',
      );
    });

    it('drops them when the member is erased', async () => {
      await redactMember(t.db, ws, { memberId: ada, reason: 'request' });
      expect(await list()).toEqual(['certificate', 'course']);
    });
  });

  it('has an index on exactly these types', async () => {
    const { rows } = await t.db.tenant(ws, (tx) =>
      tx.execute<{ def: string }>(
        sql`select indexdef as def from pg_indexes where indexname = 'activity_events_milestone_idx'`,
      ),
    );
    const types = [...(rows[0]?.def.matchAll(/'([^']+)'::text/g) ?? [])].map((m) => m[1]).sort();
    expect(types).toEqual(MILESTONE_ACTIVITY_TYPES);
    expect(Object.keys(MILESTONE_ACTIVITY).sort()).toEqual(MILESTONE_ACTIVITY_TYPES);
  });
});
