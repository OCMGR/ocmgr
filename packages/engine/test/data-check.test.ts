/**
 * The daily check finds each fault it is there for, on a settled community in
 * which one thing has been broken by hand, and says nothing about one in which
 * nothing has.
 */
import { randomBytes } from 'node:crypto';
import { BLOCKING_KEY_VERSION } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { Interleaver, seededRandom } from '../../db/test/interleave.js';
import { STOPPED_DELIVERY } from '../src/constants.js';
import { checkData, DATA_CHECK_LIMIT, DATA_CHECK_RULES } from '../src/data-check.js';
import {
  DATA_CHECK_AGAIN_SECONDS,
  dataCheckJobs,
  lastDataCheck,
  saveDataCheck,
} from '../src/data-check-jobs.js';
import { addToSegment, createSegment } from '../src/labels.js';
import { recomputeProfiles } from '../src/profiles.js';
import { World } from './concurrency-world.js';

/** A live member with an account, and a live member with two. */
const ONE = `(select m.id from members m join identities i on i.member_id = m.id
  where m.workspace_id = $1 and m.status = 'active' group by m.id having count(*) = 1 order by m.id limit 1)`;
const TWO = `(select m.id from members m join identities i on i.member_id = m.id
  where m.workspace_id = $1 and m.status = 'active' group by m.id having count(*) > 1 order by m.id limit 1)`;

/** One way to break each rule. Every statement has to change something. */
const BREAKS: Record<string, string> = {
  accounts_on_live_members: `update members set status = 'tombstone', merged_into = ${TWO} where id = ${ONE}`,
  merged_members_lead_somewhere: `update members set merged_into = gen_random_uuid() where workspace_id = $1 and status = 'tombstone'`,
  members_have_accounts: `delete from identities where member_id = ${ONE}`,
  links_stay_inside_a_member: `update identities set member_id = ${ONE} where id =
    (select a_identity_id from links where workspace_id = $1 and removed_at is null limit 1)`,
  members_are_held_together_by_links: `update links set removed_at = now(), removed_by_type = 'user'
    where workspace_id = $1 and removed_at is null`,
  not_the_same_is_kept: `insert into negative_assertions (workspace_id, a_identity_id, b_identity_id, author_type, group_id)
    select workspace_id, a_identity_id, b_identity_id, 'user', gen_random_uuid() from links
    where workspace_id = $1 and removed_at is null limit 1`,
  last_seen_is_the_latest: `update members set last_seen = '2001-01-01' where id = ${ONE}`,
  records_match_accounts: `update member_profiles set attrs = attrs || '{"name": "Somebody else"}' where member_id = ${ONE}`,
  organisations_have_the_right_people: `delete from organisation_members where (organisation_id, member_id) =
    (select organisation_id, member_id from organisation_members where workspace_id = $1 limit 1)`,
  organisation_counts_add_up: `update organisations set member_count = member_count + 1 where workspace_id = $1`,
  segments_match_their_filters: `update segment_memberships set left_at = now() where workspace_id = $1
    and left_at is null`,
  segments_hold_live_members: `update segment_memberships set left_at = null, member_id =
    (select id from members where workspace_id = $1 and status = 'tombstone' limit 1)
    where (segment_id, member_id, entered_at) = (select segment_id, member_id, entered_at
      from segment_memberships where workspace_id = $1 and left_at is null limit 1)`,
  key_counts_add_up: `update identity_key_counts set n = n + 1 where workspace_id = $1`,
  changes_reach_lists: `update members set derived_dirty_at = now() - interval '2 days' where id = ${ONE}`,
  deliveries_are_finished: `insert into inbound_events (workspace_id, connection_id, provider_event_id, verified, received_at)
    select workspace_id, id, 'stuck', true, now() - interval '2 days'
    from connections where workspace_id = $1 and status = 'active' limit 1`,
  erased_people_stay_erased: `insert into audit_events (workspace_id, action, actor_type, subjects)
    select $1, 'member.redacted', 'system', jsonb_build_object('memberId', ${ONE})`,
};

describe.skipIf(databaseUrl() === null)('the daily check of stored data', () => {
  let t: TestDatabase;
  let i: Interleaver;
  let n = 0;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `check:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
    i = new Interleaver(t.url, t.superuser);
  });
  afterAll(async () => {
    await i?.close();
    await t?.close();
    vi.unstubAllEnvs();
  });

  /** A settled community with merges, organisations, labels and segments. */
  async function community(): Promise<string> {
    const random = seededRandom(5);
    const world = await World.create(t, i, random, `check${n++}`, { labels: true });
    for (let burst = 0; burst < 2; burst++) {
      const ops = await world.ops(4, 0);
      // One that is refused, such as an undo with nothing to undo, changes nothing.
      for (const op of ops) await op.run().catch(() => {});
    }
    await world.settle();
    return world.ws;
  }
  /** As nothing in Datum can: past the triggers, the roles and the foreign keys. */
  async function breakIt(ws: string, statement: string): Promise<void> {
    const client = await t.superuser.connect();
    try {
      await client.query('begin');
      await client.query('set local session_replication_role = replica');
      const { rowCount } = await client.query(statement, [ws]);
      expect(rowCount, statement).toBeGreaterThan(0);
      await client.query('commit');
    } finally {
      await client.query('rollback');
      client.release();
    }
  }
  const broken = (findings: Awaited<ReturnType<typeof checkData>>) =>
    findings.filter((f) => f.broken !== 0).map((f) => f.rule);

  it('has a fault here for every rule', () => {
    expect(Object.keys(BREAKS).sort()).toEqual([...DATA_CHECK_RULES].sort());
  });

  it('finds nothing in a community nobody broke', async () => {
    const ws = await community();
    const findings = await checkData(t.db, ws);
    expect(broken(findings)).toEqual([]);
    expect(findings.map((f) => f.rule)).toEqual(DATA_CHECK_RULES);
  });

  it.each(Object.entries(BREAKS))('finds %s', async (rule, statement) => {
    const ws = await community();
    await breakIt(ws, statement);
    const found = (await checkData(t.db, ws)).find((f) => f.rule === rule);
    expect(found?.broken).toBeGreaterThan(0);
    expect(found?.ids.length).toBe(found?.broken);
  });

  it('also finds somebody merged away who is still listed in an organisation', async () => {
    const ws = await community();
    await breakIt(
      ws,
      `insert into organisation_members (workspace_id, organisation_id, member_id)
        select o.workspace_id, o.organisation_id, m.id
        from organisation_members o join members m on m.workspace_id = o.workspace_id
        where o.workspace_id = $1 and m.status = 'tombstone' limit 1`,
    );
    expect(broken(await checkData(t.db, ws))).toContain('organisations_have_the_right_people');
  });

  /** What is right although it looks wrong: none of it may be reported. */
  const FINE: Record<string, string> = {
    'a picture hashed after the record was built': `insert into observations
      (workspace_id, identity_id, field, value, value_norm, verified, observed_at, ingest_run_id)
      select o.workspace_id, o.identity_id, v.field::observation_field, v.value, v.value, false, now(), o.ingest_run_id
      from (select * from observations where workspace_id = $1 and redacted_at is null limit 1) o,
        (values ('avatar_hash', '0123456789abcdef'), ('avatar_kind', 'photo')) v(field, value)`,
    'a delivery its source asked to wait for': `insert into inbound_events
      (workspace_id, connection_id, provider_event_id, verified, received_at, next_attempt_at)
      select workspace_id, id, 'later', true, now() - interval '2 days', now() + interval '6 hours'
      from connections where workspace_id = $1 and status = 'active' limit 1`,
    'a delivery kept while its source was paused, now resumed': `insert into inbound_events
      (workspace_id, connection_id, provider_event_id, verified, received_at, error)
      select workspace_id, id, 'kept', true, now() - interval '2 days', '${STOPPED_DELIVERY}'
      from connections where workspace_id = $1 and status = 'active' limit 1`,
    'members who wait for a rebuild after CRM clears are turned off': `with waiting as (
        insert into crm_clear_rebuilds (workspace_id, identity_id, connection_id)
        select workspace_id, id, connection_id from identities where workspace_id = $1)
      update member_profiles set attrs = attrs || '{"name": "Somebody else"}' where workspace_id = $1`,
  };
  it.each(Object.entries(FINE))('says nothing about %s', async (_what, statement) => {
    const ws = await community();
    await breakIt(ws, statement);
    expect(broken(await checkData(t.db, ws))).toEqual([]);
  });

  it('gives no answer about key counts in the middle of a rebuild', async () => {
    const ws = await community();
    await breakIt(ws, BREAKS.key_counts_add_up as string);
    await breakIt(ws, 'update identity_keys set key_version = null where workspace_id = $1');
    expect((await checkData(t.db, ws)).filter((f) => f.broken !== 0)).toMatchObject([
      { rule: 'key_counts_add_up', broken: null, ids: [] },
    ]);
  });

  it('finds members whose rebuild after a CRM change never came', async () => {
    const ws = await community();
    await breakIt(
      ws,
      `insert into crm_clear_rebuilds (workspace_id, identity_id, connection_id, requested_at)
        select workspace_id, id, connection_id, now() - interval '2 days'
        from identities where workspace_id = $1 limit 1`,
    );
    expect(broken(await checkData(t.db, ws))).toEqual(['changes_reach_lists']);
  });

  it('checks manual membership in both directions without a saved filter', async () => {
    const ws = await seedWorkspace(t.system);
    const { segment, missing, extra } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const missing = (await seedIdentity(tx, connection)).memberId;
      const extra = (await seedIdentity(tx, connection)).memberId;
      const segment = (await createSegment(tx, { name: 'Invited' })).id;
      await addToSegment(tx, { segment, memberIds: [missing] });
      return { segment, missing, extra };
    });
    expect(broken(await checkData(t.db, ws))).toEqual([]);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`update segment_memberships set left_at=clock_timestamp() where segment_id=${segment} and left_at is null`,
      );
      await tx
        .insert(schema.segmentMemberships)
        .values({ segmentId: segment, memberId: extra, kind: 'explicit' });
    });
    const { run, sent } = worker();
    await run({ workspaceId: ws } as never);
    expect(sent[0]?.payload).toMatchObject({
      first: {
        found: {
          segments_match_their_filters: [
            expect.stringContaining(`${segment}:extra:${extra}:`),
            expect.stringContaining(`${segment}:missing:${missing}:`),
          ],
        },
      },
    });
    await run(sent[0]?.payload as never);
    expect((await t.db.tenant(ws, lastDataCheck))?.broken).toEqual({
      segments_match_their_filters: 2,
    });
  });

  it('ignores links through another member even when both members are loaded', async () => {
    const ws = await seedWorkspace(t.system);
    const target = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const a = await seedIdentity(tx, connectionId);
      const b = await seedIdentity(tx, connectionId);
      const [a2, b2] = await tx
        .insert(schema.identities)
        .values(
          [a, b].map(({ memberId }) => ({
            connectionId,
            memberId,
            sourceKind: 'generic' as const,
            externalId: memberId,
          })),
        )
        .returning();
      if (!a2 || !b2) throw new Error('Missing fixture accounts');
      for (const [x, y] of [
        [a.id, b.id],
        [a2.id, b.id],
        [b.id, b2.id],
      ] as const) {
        await tx.insert(schema.links).values({
          aIdentityId: x < y ? x : y,
          bIdentityId: x < y ? y : x,
          confidence: 1,
          method: 'manual',
          createdByType: 'system',
        });
      }
      return a.memberId;
    });
    const rule = 'members_are_held_together_by_links';
    const first = await checkData(t.db, ws);
    expect(first.find((f) => f.rule === 'links_stay_inside_a_member')?.broken).toBe(2);
    expect(first.find((f) => f.rule === rule)?.ids).toEqual([target]);
    const second = await checkData(t.db, ws, { [rule]: [target] });
    expect(second.find((f) => f.rule === rule)?.ids).toEqual([target]);
  });

  it('detects a lost explanation with unchanged values until the profile is rebuilt', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const p = await seedIdentity(tx, c);
      const ingestRunId = await seedIngestRun(tx, c);
      await tx.insert(schema.observations).values({
        identityId: p.id,
        ingestRunId,
        field: 'name',
        value: 'Ada',
        valueNorm: 'ada',
        observedAt: new Date(),
      });
      await recomputeProfiles(tx, [p.memberId]);
      await tx
        .update(schema.memberProfiles)
        .set({ why: {} })
        .where(eq(schema.memberProfiles.memberId, p.memberId));
      return p.memberId;
    });
    const rule = 'records_match_accounts';
    expect((await checkData(t.db, ws)).find((f) => f.rule === rule)?.ids).toEqual([id]);
    await t.db.tenant(ws, (tx) => recomputeProfiles(tx, [id]));
    expect(broken(await checkData(t.db, ws, { [rule]: [id] }))).toEqual([]);
  });

  it('counts individual key discrepancies and only confirms the same rows without retaining values', async () => {
    const ws = await seedWorkspace(t.system);
    const rule = 'key_counts_add_up';
    await t.db.tenant(ws, async (tx) => {
      const p = await seedIdentity(tx, await seedConnection(tx));
      await tx.insert(schema.identityKeys).values({
        identityId: p.id,
        kind: 'email',
        value: 'missing@example.test',
        keyVersion: BLOCKING_KEY_VERSION,
      });
      await tx.insert(schema.identityKeyCounts).values([
        { kind: 'email', value: 'first@example.test', n: 1 },
        { kind: 'email', value: 'second@example.test', n: 1 },
      ]);
    });
    const { run, sent, logged } = worker();
    await run({ workspaceId: ws } as never);
    const first = sent[0]?.payload as { first: { found: Record<string, string[]> } };
    const ids = first.first.found[rule] ?? [];
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^email:(count|key):[0-9]+:\([0-9]+,[0-9]+\)$/);
    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.identityKeyCounts)
        .set({ n: 0 })
        .where(eq(schema.identityKeyCounts.value, 'first@example.test'));
      await tx
        .insert(schema.identityKeyCounts)
        .values({ kind: 'email', value: 'new@example.test', n: 1 });
    });
    await run(first as never);
    expect((await t.db.tenant(ws, lastDataCheck))?.broken).toEqual({ [rule]: 2 });
    expect(JSON.stringify({ sent, logged })).not.toContain('example.test');
    // A retry queued before row-specific rechecks cannot establish persistence.
    expect(
      (await checkData(t.db, ws, { [rule]: ['email'] })).find((f) => f.rule === rule)?.broken,
    ).toBeNull();
  });

  it('reports rules absent from an earlier version as unfinished and ignores retired ones', async () => {
    const ws = await seedWorkspace(t.system);
    const findings = await checkData(t.db, ws);
    const missing = 'organisation_counts_add_up';
    await t.db.tenant(ws, (tx) =>
      saveDataCheck(
        tx,
        [
          ...findings.filter((f) => f.rule !== missing),
          { rule: 'retired', says: '', ids: [], broken: 1 },
        ],
        NOW,
      ),
    );
    expect(await t.db.tenant(ws, lastDataCheck)).toMatchObject({
      broken: {},
      unfinished: [missing],
    });
  });

  it('does not credit a queued recheck with a rule added since the first pass', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) => tx.insert(schema.members).values({}));
    const { run, sent } = worker();
    await run({ workspaceId: ws } as never);
    const job = sent[0]?.payload as { first: { rules: string[] } };
    expect(job.first.rules).toEqual(DATA_CHECK_RULES);
    const added = 'records_match_accounts';
    job.first.rules = job.first.rules.filter((rule) => rule !== added);
    await run(job as never);
    expect(await t.db.tenant(ws, lastDataCheck)).toMatchObject({
      broken: { members_have_accounts: 1 },
      unfinished: [added],
    });
  });

  it('tells missing from a segment and extra in it apart', async () => {
    const ws = await community();
    await breakIt(ws, BREAKS.segments_match_their_filters as string);
    const rule = 'segments_match_their_filters';
    const ids = (await checkData(t.db, ws)).find((f) => f.rule === rule)?.ids ?? [];
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(id).toContain(':missing:');
    const again = async (earlier: string[]) =>
      (await checkData(t.db, ws, { [rule]: earlier })).find((f) => f.rule === rule)?.broken;
    expect(await again(ids)).toBe(ids.length);
    expect(await again(ids.map((id) => id.replace('missing', 'extra')))).toBe(0);
    // A refresh put them in and they left again since: work in between, not one fault.
    await breakIt(
      ws,
      `insert into segment_memberships (workspace_id, segment_id, member_id, entered_at, left_at)
        select distinct on (segment_id, member_id) workspace_id, segment_id, member_id,
          now() + interval '1 minute', now() + interval '2 minutes'
        from segment_memberships where workspace_id = $1`,
    );
    expect(await again(ids)).toBe(0);
  });

  it('looks for what it was asked about, however much else is broken', async () => {
    const ws = await community();
    await breakIt(
      ws,
      `insert into inbound_events (workspace_id, connection_id, provider_event_id, verified, received_at)
        select c.workspace_id, c.id, 'stuck-' || n, true, now() - interval '2 days'
        from (select * from connections where workspace_id = $1 and status = 'active' limit 1) c,
          generate_series(0, ${DATA_CHECK_LIMIT}) n`,
    );
    const last = await t.superuser.query(
      'select id from inbound_events where workspace_id = $1 order by id::text desc limit 1',
      [ws],
    );
    const rule = 'deliveries_are_finished';
    const all = (await checkData(t.db, ws)).find((f) => f.rule === rule);
    expect(all?.broken).toBe(DATA_CHECK_LIMIT);
    const id = last.rows[0].id as string;
    expect(all?.ids).not.toContain(id);
    expect((await checkData(t.db, ws, { [rule]: [id] })).find((f) => f.rule === rule)?.ids).toEqual(
      [id],
    );
  });

  const NOW = new Date('2027-01-02T04:37:00Z');
  /** A worker that runs one job and keeps what it would send. */
  function worker(hosted = false) {
    const sent: { payload: unknown; options: unknown }[] = [];
    const logged: unknown[] = [];
    const ctx = {
      db: t.db,
      now: () => NOW,
      log: (message: string, fields: unknown) => logged.push({ message, fields }),
      enqueue: async (_job: unknown, payload: unknown, options: unknown) => {
        sent.push({ payload, options });
      },
    } as unknown as JobContext;
    const { run } = dataCheckJobs(t.db, hosted);
    return { sent, logged, run: (payload: never) => run.run(payload, ctx) };
  }

  it('looks again later, and keeps only what is still broken', async () => {
    const ws = await community();
    await breakIt(ws, BREAKS.last_seen_is_the_latest as string);
    await breakIt(ws, BREAKS.organisation_counts_add_up as string);
    const { sent, logged, run } = worker();

    await run({ workspaceId: ws } as never);
    expect(await t.db.tenant(ws, lastDataCheck)).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.options).toEqual({ startAfter: DATA_CHECK_AGAIN_SECONDS });
    expect(logged).toEqual([]);

    // One was work in progress. Meanwhile something else began.
    await breakIt(
      ws,
      'update organisations set member_count = member_count - 1 where workspace_id = $1',
    );
    await breakIt(ws, BREAKS.key_counts_add_up as string);
    await run(sent[0]?.payload as never);
    const expected = { last_seen_is_the_latest: 1 };
    expect(await t.db.tenant(ws, lastDataCheck)).toEqual({
      checkedAt: '2027-01-02T04:37:00.000Z',
      broken: expected,
      unfinished: [],
    });
    expect(sent).toHaveLength(1);
    expect(logged).toEqual([
      {
        message: 'data check: stored data breaks a rule',
        fields: { workspace_id: ws, broken: expected },
      },
    ]);
  });

  it('does not call a rule that ran out of time fine', async () => {
    const ws = await community();
    await breakIt(ws, BREAKS.organisation_counts_add_up as string);
    await breakIt(ws, BREAKS.last_seen_is_the_latest as string);
    const { logged, run } = worker();
    const at = NOW.toISOString();
    // Neither finished the first time. One finds something now, and nothing confirms it.
    const found = { organisation_counts_add_up: null, key_counts_add_up: null };
    await run({ workspaceId: ws, first: { at, found } } as never);
    expect(await t.db.tenant(ws, lastDataCheck)).toEqual({
      checkedAt: at,
      broken: {},
      unfinished: ['organisation_counts_add_up'],
    });
    expect(logged).toEqual([]);
  });

  it('keeps and logs its first answer when a second look runs twice', async () => {
    const ws = await community();
    await breakIt(ws, BREAKS.last_seen_is_the_latest as string);
    const { sent, logged, run } = worker();
    await run({ workspaceId: ws } as never);
    await run(sent[0]?.payload as never);
    await run(sent[0]?.payload as never);
    expect(logged).toHaveLength(1);
  });

  it('keeps the later check when an older one finishes after it', async () => {
    const ws = await community();
    await breakIt(ws, BREAKS.last_seen_is_the_latest as string);
    const { sent, logged, run } = worker();
    await run({ workspaceId: ws } as never);
    const later = new Date('2027-01-03T04:37:00Z');
    await t.db.tenant(ws, (tx) => saveDataCheck(tx, [], later));
    await run(sent[0]?.payload as never);
    expect(await t.db.tenant(ws, lastDataCheck)).toMatchObject({
      checkedAt: later.toISOString(),
      broken: {},
    });
    expect(logged).toEqual([]);
  });

  it('asks for a second look of each day’s check, whether or not the last one still waits', async () => {
    const { run } = dataCheckJobs(t.db);
    const key = (day: string) =>
      run.sendOptions?.({
        workspaceId: '00000000-0000-4000-8000-000000000000',
        first: { at: `2027-01-0${day}T04:37:00.000Z`, found: {} },
      }).singletonKey;
    expect(key('2')).not.toBe(key('3'));
  });

  it('saves a clean result over an older one, for its own workspace only', async () => {
    const [ws, other] = [await community(), await community()];
    await t.db.tenant(ws, (tx) =>
      saveDataCheck(
        tx,
        [{ rule: 'key_counts_add_up', says: '', broken: 3, ids: [] }],
        new Date('2027-01-01T04:37:00Z'),
      ),
    );
    const { sent, logged, run } = worker();
    await run({ workspaceId: ws } as never);
    expect([sent, logged]).toEqual([[], []]);
    expect(await t.db.tenant(ws, lastDataCheck)).toEqual({
      checkedAt: '2027-01-02T04:37:00.000Z',
      broken: {},
      unfinished: [],
    });
    expect(await t.db.tenant(other, lastDataCheck)).toBeNull();
    expect(await t.db.tenant(other, (tx) => tx.select().from(schema.dataChecks))).toEqual([]);
  });

  it('waits while a subscription is paused, when deliveries stand still', async () => {
    const ws = await community();
    await t.superuser.query(`insert into ops.hosting_state (status, read_only_at, paused_at, sent_at)
      values ('canceled', '2027-01-01', '2027-01-01', '2027-01-01')`);
    try {
      await worker(true).run({ workspaceId: ws } as never);
      expect(await t.db.tenant(ws, lastDataCheck)).toBeNull();
    } finally {
      await t.superuser.query('delete from ops.hosting_state');
    }
  });
});
