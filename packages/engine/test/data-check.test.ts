/**
 * The daily check finds each fault it is there for, on a settled community in
 * which one thing has been broken by hand, and says nothing about one in which
 * nothing has.
 */
import { randomBytes } from 'node:crypto';
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { Interleaver, seededRandom } from '../../db/test/interleave.js';
import { checkData, DATA_CHECK_RULES } from '../src/data-check.js';
import {
  DATA_CHECK_AGAIN_SECONDS,
  dataCheckJobs,
  lastDataCheck,
  saveDataCheck,
} from '../src/data-check-jobs.js';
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
  accounts_can_be_matched: `update identity_keys set key_version = null where workspace_id = $1`,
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

  /** A worker that runs one job and keeps what it would send. */
  function worker(hosted = false) {
    const sent: { payload: unknown; options: unknown }[] = [];
    const logged: unknown[] = [];
    const ctx = {
      db: t.db,
      now: () => new Date('2027-01-02T04:37:00Z'),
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
