import type { Connector } from '@ocmgr/core';
import { rebuildMemberCache } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { tightknitConnector } from '../../connectors/registry/src/community-outcomes.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { automationQuery } from '../src/automation-read.js';
import {
  getAction,
  listActions,
  listAutomations,
  memberTimeline,
  mergeMembers,
  operationsAccess,
  redactMember,
  runBackfill,
  validateBackfill,
} from '../src/index.js';
import { followJourneyAccounts, writeJourneyProgress } from '../src/journey-progress.js';
import { writeProviderOutcomes } from '../src/provider-outcomes.js';
import { splitMemberIdentity } from '../src/unmerge.js';

const { fetched } = vi.hoisted(() => ({ fetched: vi.fn<typeof fetch>() }));
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  fetchForKind: () => fetched,
}));

const owner = operationsAccess({ type: 'user', id: 'owner' }, true, true);
const teammate = operationsAccess({ type: 'user', id: 'teammate' }, false, true);
const agent = operationsAccess({ type: 'api', id: 'agent' }, false, false);
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString();
const journeyId = 'jour_SAMPLE000001';
const mile = (n: number) => `mile_SAMPLE00000${n}`;
const ada = 'prof_SAMPLE000001';
const grace = 'prof_SAMPLE000002';
const heidi = 'prof_SAMPLE000003';
const definition = (name = 'Onboarding', count = 3) => ({
  id: journeyId,
  name,
  milestones: Array.from({ length: count }, (_, i) => ({ id: mile(i + 1), name: `Step ${i + 1}` })),
});
const done = (externalId: string, milestone: number | undefined, at: string) => ({
  journeyId,
  externalId,
  ...(milestone ? { milestoneId: mile(milestone) } : {}),
  at,
});

describe.skipIf(databaseUrl() === null)('Tightknit journeys in Automations', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    t = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });

  async function community(config: Record<string, unknown> = {}) {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      await tx.execute(
        sql`update connections set config=${JSON.stringify({ connector: 'tightknit', ...config })}::jsonb where id=${connection}`,
      );
      return {
        connection,
        ada: await seedIdentity(tx, connection, { externalId: ada }),
        grace: await seedIdentity(tx, connection, { externalId: grace }),
      };
    });
    /** One page. It ends its walk unless `through` is null. */
    const write = (
      journeyProgress: unknown[],
      journeys: unknown[] = [definition()],
      through: string | null = day(0),
    ) =>
      t.db.tenant(ws, (tx) =>
        writeJourneyProgress(tx, seeded.connection, 'tightknit', {
          journeys,
          journeyProgress,
          ...(through ? { journeysThrough: through } : {}),
        }),
      );
    const runs = (query: Partial<Parameters<typeof listAutomations>[2]> = {}, by = owner) =>
      t.db.tenant(ws, async (tx) => (await listAutomations(tx, by, { limit: 20, ...query })).runs);
    return { ws, ...seeded, write, runs };
  }

  it('shows one run per member, from the first milestone to the finished journey', async () => {
    const c = await community();
    // Newest first, as Tightknit pages them: the start arrives last.
    await c.write([done(ada, 2, day(1)), done(grace, 1, day(2))], undefined, null);
    await c.write([done(ada, 1, day(3))]);
    await c.write([done(ada, 2, day(1))]);
    const runs = await c.runs();
    expect(runs).toMatchObject([
      { state: 'running', step: 'Step 1', progress: { done: 1, total: 3 } },
      {
        type: 'provider_execution',
        origin: 'tightknit',
        name: 'Onboarding',
        executor: 'Tightknit',
        evidence: 'provider',
        state: 'running',
        step: 'Step 2',
        progress: { done: 2, total: 3 },
      },
    ]);
    const [, run] = runs;
    expect(Math.round((Date.now() - Date.parse(run?.at ?? '')) / 86_400_000)).toBe(3);

    await c.write([done(ada, undefined, day(0)), done(ada, 3, day(0))]);
    expect(await c.runs({ state: 'completed' })).toMatchObject([
      { id: run?.id, state: 'completed', progress: { done: 3, total: 3 } },
    ]);
    expect(await c.runs({ state: 'running' })).toHaveLength(1);
    expect(await c.runs({ workflow_id: run?.workflow_id ?? '' })).toHaveLength(2);
    expect(await c.runs({ origin: 'slack' })).toEqual([]);
    expect(await c.runs({ origin: 'datum' })).toEqual([]);
    expect(await c.runs({ state: 'failed' })).toEqual([]);
    expect(await c.runs({ origin: 'tightknit', limit: 1 })).toHaveLength(1);
  });

  it('calls a run stalled after the days its source allows, until something moves', async () => {
    const c = await community();
    await c.write([done(ada, 1, day(20)), done(grace, 1, day(10))]);
    expect((await c.runs({ state: 'stalled' })).map((r) => r.state)).toEqual(['stalled']);
    await t.db.tenant(c.ws, (tx) =>
      tx.execute(
        sql`update connections set config=config||'{"stalledAfterDays":"7"}' where id=${c.connection}`,
      ),
    );
    expect(await c.runs({ state: 'stalled' })).toHaveLength(2);
    await c.write([done(ada, 2, day(0))]);
    expect(await c.runs({ state: 'running' })).toMatchObject([{ step: 'Step 2' }]);
    // A finished journey never stalls, however long ago that was.
    await c.write([done(grace, undefined, day(9))]);
    expect(await c.runs({ state: 'stalled' })).toEqual([]);
  });

  it('finds a journey by its displayed name and keeps the first milestone instant in the detail', async () => {
    const c = await community();
    const name = 'a'.repeat(127);
    const at = '2026-09-15T11:52:34.959396Z';
    await c.write([done(ada, 1, at)], [definition(`${name}\u00a0welcome`, 2)]);
    const [run] = await c.runs();
    expect(run).toMatchObject({ name, at });
    expect(await c.runs({ workflow: name })).toEqual([run]);
    const detail = await t.db.tenant(c.ws, (tx) => getAction(tx, teammate, run?.id ?? ''));
    expect(detail.occurred_at).toBe(at);
    expect(detail.journey?.milestones[0]?.completed_at).toBe(at);
  });

  it('takes every displayed name as a filter, for a long name with emoji and a Slack workflow', async () => {
    const c = await community();
    await c.write([done(ada, 1, day(1))], [definition('🎓'.repeat(128), 2)]);
    const [journey] = await c.runs();
    await t.db.tenant(c.ws, async (tx) => {
      const slack = await seedConnection(tx, 'generic');
      await tx.execute(sql`update connections set config='{"connector":"slack-workflows"}',
        name=${`${'a'.repeat(127)} welcome`} where id=${slack}`);
      await writeProviderOutcomes(tx, slack, 'slack-workflows', [
        {
          provider: 'slack-workflows',
          key: 'Tr12345',
          kind: 'workflow_execution_started',
          state: 'attempted',
          at: day(2),
          micros: Date.parse(day(2)) * 1000,
        },
      ]);
    });
    const [slack] = await c.runs({ origin: 'slack' });
    for (const run of [journey, slack]) {
      const query = automationQuery.parse({ limit: 10, workflow: run?.name });
      expect(await c.runs(query)).toEqual([run]);
    }
  });

  it('lists every milestone in the detail, and follows an edited journey', async () => {
    const c = await community();
    await c.write([done(ada, 2, day(1))]);
    const [run] = await c.runs();
    const detail = () => t.db.tenant(c.ws, (tx) => getAction(tx, teammate, run?.id ?? ''));
    expect(await detail()).toMatchObject({
      record_type: 'provider_execution',
      provider: 'tightknit',
      member_id: c.ada.memberId,
      journey: {
        name: 'Onboarding',
        state: 'running',
        milestones: [
          { name: 'Step 1', completed_at: null },
          { name: 'Step 2', completed_at: expect.any(String) },
          { name: 'Step 3', completed_at: null },
        ],
      },
    });
    await c.write([done(ada, undefined, day(0))], [definition('Welcome', 4)]);
    // The journey was finished before the fourth milestone existed.
    expect((await detail()).journey).toMatchObject({
      name: 'Welcome',
      state: 'completed',
      milestones: [
        { completed_at: null },
        { name: 'Step 2', completed_at: expect.any(String) },
        { completed_at: null },
        { completed_at: null },
      ],
    });
    expect(await c.runs()).toMatchObject([{ progress: { done: 1, total: 4 } }]);
  });

  it('shows a run once its walk is complete, so that its place in the list is final', async () => {
    const c = await community();
    const listed = async () =>
      t.db.tenant(c.ws, async (tx) => [
        (await listAutomations(tx, owner, { limit: 10 })).runs.length,
        (await listActions(tx, owner, { limit: 10 })).actions.length,
      ]);
    await c.write([done(ada, 2, day(1)), done(grace, 2, day(2))], undefined, null);
    expect(await listed()).toEqual([0, 0]);
    // Nothing new on the last page still ends the walk.
    await c.write([done(ada, 1, day(6))], undefined, null);
    await c.write([], []);
    expect(await listed()).toEqual([2, 2]);
    const [first] = await c.runs();
    expect(first?.at.slice(0, 10)).toBe(day(2).slice(0, 10));

    const page = await t.db.tenant(c.ws, (tx) => listAutomations(tx, owner, { limit: 1 }));
    const actions = await t.db.tenant(c.ws, (tx) => listActions(tx, owner, { limit: 1 }));
    // An earlier milestone that turns up later cannot move a run between two pages.
    await c.write([done(grace, 1, day(9))]);
    const rest = await t.db.tenant(c.ws, (tx) =>
      listAutomations(tx, owner, { limit: 5, cursor: page.nextCursor ?? '' }),
    );
    expect(page.runs[0]?.id).toBe(first?.id);
    expect(rest.runs).toHaveLength(1);
    expect(rest.runs[0]?.id).not.toBe(first?.id);
    const others = await t.db.tenant(c.ws, (tx) =>
      listActions(tx, owner, { limit: 5, cursor: actions.nextCursor ?? '' }),
    );
    expect(others.actions).toHaveLength(1);
  });

  it('answers a state that journeys never have with an empty page', async () => {
    const c = await community();
    await c.write([done(ada, 1, day(1))]);
    for (const state of ['waiting', 'failed', 'skipped', 'unknown', 'no_update'] as const)
      expect(await c.runs({ origin: 'tightknit', state })).toEqual([]);
  });

  it('does not call a run stalled while its source is not being read', async () => {
    const c = await community();
    await c.write([done(ada, 1, day(30))], undefined, day(25));
    expect(await c.runs()).toMatchObject([{ state: 'running' }]);
    // A journey deleted in Tightknit is no longer followed.
    await c.write([], []);
    expect(await c.runs()).toMatchObject([{ state: 'running' }]);
    await c.write([]);
    expect(await c.runs()).toMatchObject([{ state: 'stalled' }]);
  });

  it('names the member to teammates only, and keeps runs out of contributions and history', async () => {
    const c = await community();
    await t.db.tenant(c.ws, (tx) =>
      tx.execute(
        sql`insert into member_profiles(member_id,attrs) values (${c.ada.memberId},'{"name":"Ada"}') on conflict (workspace_id,member_id) do update set attrs=excluded.attrs`,
      ),
    );
    await c.write([done(ada, 1, day(1))]);
    expect(await c.runs({}, owner)).toMatchObject([{ subject: 'Ada' }]);
    expect(await c.runs({}, teammate)).toMatchObject([{ subject: 'Ada' }]);
    expect(await c.runs({}, agent)).toMatchObject([{ subject: null, name: 'Onboarding' }]);
    await t.db.tenant(c.ws, async (tx) => {
      expect((await tx.execute(sql`select 1 from activity_events`)).rows).toEqual([]);
      expect((await memberTimeline(tx, owner, { id: c.ada.memberId, limit: 10 })).items).toEqual(
        [],
      );
      for (const record_type of ['intervention', 'member_event'] as const)
        expect((await listActions(tx, owner, { record_type, limit: 10 })).actions).toEqual([]);
    });
  });

  it('stays with the account through a merge and a split', async () => {
    const c = await community();
    await c.write([done(ada, 1, day(5)), done(grace, 1, day(4))]);
    const { memberId: survivor } = await t.db.tenant(c.ws, (tx) =>
      mergeMembers(tx, { memberId: c.ada.memberId, otherMemberId: c.grace.memberId }),
    );
    // Progress after the merge still reaches both accounts' runs.
    await c.write([done(ada, 2, day(3)), done(grace, 2, day(2))]);
    const holders = async () =>
      t.db.tenant(c.ws, async (tx) => {
        const seen: Record<string, string | null> = {};
        for (const run of (await listAutomations(tx, owner, { limit: 10 })).runs) {
          expect(run.progress?.done).toBeGreaterThan(1);
          const action = await getAction(tx, owner, run.id);
          seen[action.journey?.milestones[0]?.completed_at?.slice(0, 10) ?? ''] = action.member_id;
        }
        return seen;
      });
    expect(new Set(Object.values(await holders()))).toEqual(new Set([survivor]));
    await t.db.tenant(c.ws, (tx) =>
      splitMemberIdentity(tx, c.grace.id, {
        by: { type: 'user', id: 'reviewer' },
        allowPinned: true,
        reason: 'Different people',
      }),
    );
    const { rows } = await t.db.tenant(c.ws, (tx) =>
      tx.execute<{ external_id: string; member_id: string }>(
        sql`select external_id,member_id from identities`,
      ),
    );
    const member = new Map(rows.map((r) => [r.external_id, r.member_id]));
    expect(member.get(ada)).not.toBe(member.get(grace));
    expect(await holders()).toEqual({
      [day(5).slice(0, 10)]: member.get(ada),
      [day(4).slice(0, 10)]: member.get(grace),
    });
    // Erasing one of the two leaves the other's run alone.
    await redactMember(t.db, c.ws, {
      memberId: member.get(ada) ?? '',
      reason: 'Asked to be erased',
    });
    expect(Object.values(await holders())).toEqual([member.get(grace)]);
  });

  it('gives a run that began while two people were merged to the right one after a split', async () => {
    const c = await community();
    await t.db.tenant(c.ws, (tx) =>
      mergeMembers(tx, { memberId: c.ada.memberId, otherMemberId: c.grace.memberId }),
    );
    // Finished during the merge: no later progress will come to correct it.
    await c.write([done(ada, 1, day(5)), done(grace, 1, day(4)), done(grace, undefined, day(4))]);
    await t.db.tenant(c.ws, (tx) =>
      splitMemberIdentity(tx, c.grace.id, {
        by: { type: 'user', id: 'reviewer' },
        allowPinned: true,
        reason: 'Different people',
      }),
    );
    await t.db.tenant(c.ws, async (tx) => {
      const { rows } = await tx.execute<{ external_id: string; member_id: string }>(
        sql`select external_id,member_id from identities`,
      );
      for (const { external_id, member_id } of rows) {
        const { actions } = await listActions(tx, owner, { member_id, limit: 10 });
        expect(actions.map((a) => a.state)).toEqual([
          external_id === grace ? 'succeeded' : 'attempted',
        ]);
      }
    });
    // Both runs were recorded while the two were one person. Erase the one who left.
    const left = await t.db.tenant(c.ws, async (tx) => {
      const { rows } = await tx.execute<{ external_id: string; member_id: string }>(
        sql`select external_id,member_id from identities`,
      );
      return rows.find((r) => ![c.ada.memberId, c.grace.memberId].includes(r.member_id)) ?? rows[0];
    });
    await redactMember(t.db, c.ws, {
      memberId: left?.member_id ?? '',
      reason: 'Asked to be erased',
    });
    expect((await c.runs()).map((r) => r.state)).toEqual([
      left?.external_id === grace ? 'running' : 'completed',
    ]);
  });

  it('follows accounts that a rebuild of the member cache separates', async () => {
    const c = await community();
    const { linkId } = await t.db.tenant(c.ws, (tx) =>
      mergeMembers(tx, { memberId: c.ada.memberId, otherMemberId: c.grace.memberId }),
    );
    await c.write([done(ada, 1, day(5)), done(grace, 1, day(4))]);
    await t.db.tenant(c.ws, async (tx) => {
      // As a restore leaves it: the link is gone and the cache is behind.
      await tx.execute(
        sql`update links set removed_at=now(),removed_by_type='user' where id=${linkId}`,
      );
      const { repointed } = await rebuildMemberCache(tx, c.ws, { apply: true });
      expect(repointed).toHaveLength(1);
      await followJourneyAccounts(tx, repointed);
      const { rows } = await tx.execute<{ member_id: string }>(
        sql`select member_id from identities`,
      );
      for (const { member_id } of rows)
        expect((await listActions(tx, owner, { member_id, limit: 10 })).actions).toHaveLength(1);
    });
  });

  it('lets an import run when only journeys were refused', async () => {
    const c = await community({ communityName: 'Ours' });
    const validate = (details: object) =>
      t.db.tenant(c.ws, async (tx) => {
        await tx.execute(sql`update connections set last_verify_ok=false,
          last_verify_detail=${JSON.stringify({ ok: false, message: 'Refused.', details })}::jsonb where id=${c.connection}`);
        await validateBackfill(
          (fn) => fn(tx),
          { id: c.connection } as Parameters<typeof validateBackfill>[1],
          () => tightknitConnector as unknown as Connector,
        );
      });
    await expect(validate({})).rejects.toThrow('Refused.');
    await expect(validate({ optionalScope: true })).resolves.toBeUndefined();
  });

  it('starts nothing for an account erased through another connection to the community', async () => {
    const c = await community({ communityName: 'Ours' });
    const other = await t.db.tenant(c.ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      await tx.execute(
        sql`update connections set config='{"connector":"tightknit","communityName":"Ours"}' where id=${connection}`,
      );
      // Ada's copy here is held by another member, who stays.
      const twin = await seedIdentity(tx, connection, { externalId: ada });
      await mergeMembers(tx, { memberId: c.grace.memberId, otherMemberId: twin.memberId });
      return connection;
    });
    await redactMember(t.db, c.ws, { memberId: c.ada.memberId, reason: 'Asked to be erased' });
    await t.db.tenant(c.ws, async (tx) => {
      await writeJourneyProgress(tx, other, 'tightknit', {
        journeys: [definition()],
        journeyProgress: [done(ada, 1, day(1))],
        journeysThrough: day(0),
      });
      await writeProviderOutcomes(tx, other, 'tightknit', [
        {
          provider: 'tightknit',
          key: 'alog_SAMPLE000001',
          externalId: ada,
          kind: 'award_given',
          at: day(1),
        },
      ]);
      expect((await tx.execute(sql`select 1 from community_actions`)).rows).toEqual([]);
    });
  });

  it('hides an erased member’s run and never brings it back', async () => {
    const c = await community();
    await c.write([done(ada, 1, day(1)), done(grace, 1, day(1))]);
    await redactMember(t.db, c.ws, { memberId: c.ada.memberId, reason: 'Asked to be erased' });
    await c.write([done(ada, 1, day(1)), done(ada, 2, day(0)), done(grace, 2, day(0))]);
    expect(await c.runs()).toHaveLength(1);
    const { rows } = await t.db.tenant(c.ws, (tx) =>
      tx.execute(sql`select 1 from community_action_evidence where member_id=${c.ada.memberId}`),
    );
    expect(rows).toEqual([]);
  });

  it('refuses another source, and reads nothing while reporting is off', async () => {
    const c = await community();
    const page = { journeys: [definition()], journeyProgress: [done(ada, 1, day(1))] };
    await expect(
      t.db.tenant(c.ws, (tx) => writeJourneyProgress(tx, c.connection, 'slack-workflows', page)),
    ).rejects.toThrow('mismatch');
    vi.stubEnv('OCMGR_WORKFLOWS', 'off');
    try {
      await expect(c.write(page.journeyProgress)).rejects.toThrow('disabled');
    } finally {
      vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    }
  });

  it('follows a journey from Tightknit’s pages to a finished run, reading only what is new', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'generic');
      await tx.execute(
        sql`update connections set config='{"connector":"tightknit","communityName":"Ours"}' where id=${id}`,
      );
      return id;
    });
    const member = { id: ada, display_name: 'Ada' };
    const row = (at: string, rest: object) => ({ created_at: at, member_id: ada, member, ...rest });
    const lists: Record<string, object[]> = {
      activity_logs: [
        {
          id: 'alog_SAMPLE000001',
          type: 'milestone.completed',
          created_at: day(1),
          occurred_at: day(1),
          initiator_id: heidi,
          initiator: { id: heidi },
        },
      ],
      journeys: [
        {
          id: journeyId,
          label: 'Onboarding',
          milestones: [1, 2].map((n) => ({ id: mile(n), label: `Step ${n}`, sort_order: n })),
        },
      ],
      // Two pages the first time.
      milestone_achievements: [
        ...Array.from({ length: 50 }, () => row(day(40), { milestone_id: mile(1) })),
        // No name yet, and its progress still counts.
        row(day(60), { milestone_id: mile(1), member_id: grace, member: { id: grace } }),
      ],
      journey_achievements: [],
    };
    fetched.mockImplementation(async (input) => {
      const url = new URL(String(input));
      const path = url.pathname.replace('/v1/', '');
      if (path === 'api_key') return Response.json({ community_name: 'Ours' });
      const from = Date.parse(url.searchParams.get('created_at[gte]') ?? '1970-01-01');
      const rows = (lists[path] ?? []).filter(
        (r) => !('created_at' in r) || Date.parse(String(r.created_at)) >= from,
      );
      const start = Number(url.searchParams.get('starting_after') ?? 0);
      const size = Number(url.searchParams.get('limit'));
      return Response.json({
        data: rows.slice(start, start + size),
        ...(rows.length > start + size ? { next_cursor: String(start + size) } : {}),
      });
    });
    const keyed: typeof tightknitConnector = {
      ...tightknitConnector,
      backfill: (ctx, cursor) =>
        tightknitConnector.backfill({ ...ctx, credentials: { apiKey: 'tk_secret' } }, cursor),
    };
    const sync = () => runBackfill(t.db, ws, connection, keyed, {});
    const runs = () =>
      t.db.tenant(ws, async (tx) => (await listAutomations(tx, owner, { limit: 10 })).runs);
    expect(await sync()).toMatchObject({ pages: 4, nextCursor: null });
    // Somebody without a name finished something too.
    expect(
      await t.db.tenant(ws, async (tx) => {
        const kind = 'milestone_completed';
        return (await listActions(tx, owner, { kind, limit: 10 })).actions.length;
      }),
    ).toBe(1);
    expect(await runs()).toMatchObject([
      { state: 'stalled', progress: { done: 1, total: 2 } },
      { state: 'stalled', progress: { done: 1, total: 2 } },
    ]);
    lists.milestone_achievements?.unshift(row(new Date().toISOString(), { milestone_id: mile(2) }));
    lists.journey_achievements?.unshift(row(day(0), { journey_id: journeyId }));
    fetched.mockClear();
    expect(await sync()).toMatchObject({ pages: 3, nextCursor: null });
    const from = fetched.mock.calls
      .map(([input]) => new URL(String(input)))
      .find((u) => u.pathname.endsWith('/milestone_achievements'))
      ?.searchParams.get('created_at[gte]');
    expect(Date.now() - Date.parse(from ?? '')).toBeLessThan(600_000);
    expect(await runs()).toMatchObject([
      { state: 'completed', progress: { done: 2, total: 2 } },
      { state: 'stalled' },
    ]);
  });
});
