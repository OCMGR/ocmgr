/**
 * The largest changes one call can make, and the reads a page makes straight
 * after them. Until the worker refreshes the statistics, Postgres expects one
 * row where there are thousands. A join that compares every pair is then its
 * cheapest plan: twenty seconds to open a segment of ten thousand people.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, databasePool, refreshStatistics, withStatementTimeout } from '@ocmgr/db';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { SearchMembersOutput } from '../src/schemas/members.js';
import { SegmentHistoryOutput } from '../src/schemas/segments.js';
import { importCommunity, staleStatistics } from './arriving-community.js';
import { sweepTools } from './tool-sweep-fixture.js';

/** What one call may name. */
const MOST = 10_000;

describe.skipIf(databaseUrl() === null)('the largest changes to a community', () => {
  let t: TestDatabase;
  let pool: pg.Pool;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    t = await freshDatabase();
    pool = databasePool({ connectionString: t.url, max: 2 });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool?.end();
    await t?.close();
  });

  /** How long this machine takes to compare fifteen million pairs of rows. */
  async function pairwise(): Promise<number> {
    const client = await t.superuser.connect();
    try {
      await client.query(
        'begin; set local jit = off; set local enable_hashjoin = off; set local enable_mergejoin = off; set local max_parallel_workers_per_gather = 0',
      );
      const from = performance.now();
      await client.query(
        'select count(*) from generate_series(1, 5000) a join generate_series(1, 3000) b on a = b',
      );
      return performance.now() - from;
    } finally {
      await client.query('rollback');
      client.release();
    }
  }

  it('compares no list with another, before its statistics are refreshed', async () => {
    const { call, fixture } = sweepTools(
      { ...t, db: createDb(pool) },
      mkdtempSync(join(tmpdir(), 'ocmgr-changes-')),
    );
    const { ws, ids } = await fixture('standard');
    await staleStatistics(t);
    await importCommunity(t, ws, ids.connection);
    await refreshStatistics(pool);
    const people = (
      await t.superuser.query<{ id: string }>(
        `select id from members where workspace_id = $1 and status = 'active' order by id`,
        [ws],
      )
    ).rows.map((row) => row.id);
    expect(people.length).toBeGreaterThan(2 * MOST);

    // Ids that merges retired, each kept with the account that moved.
    const retired = (
      await t.superuser.query<{ id: string }>(
        `with gone as (select gen_random_uuid() as id, a.member_id, a.id as account
           from (select distinct on (member_id) member_id, id from identities
             where member_id = any($2::uuid[]) order by member_id, id) a),
         made as (insert into members (id, workspace_id, status, merged_into, anchor_identity_id)
           select id, $1, 'tombstone', member_id, account from gone returning id),
         told as (insert into audit_events (workspace_id, actor_type, action, subjects)
           select $1, 'system', 'member.merged', jsonb_build_object('loser', id, 'survivor', member_id,
             'linkId', gen_random_uuid(), 'moved', jsonb_build_array(account)) from gone)
         select id from made`,
        [ws, people.slice(0, MOST)],
      )
    ).rows.map((row) => row.id);
    expect(retired).toHaveLength(MOST);

    const limit = Math.round(Math.min(5_000, Math.max(1_000, await pairwise())));
    const slow: string[] = [];
    const run = async (name: string, args: object, check?: (answer: unknown) => void) => {
      try {
        const answer = await withStatementTimeout(limit, () => call(ws, name, args, false));
        check?.(answer);
      } catch (error) {
        const cause = error instanceof Error ? error.cause : undefined;
        if (!(cause instanceof Error && /statement timeout/.test(cause.message))) throw error;
        slow.push(`${name} ran one statement for more than ${limit} ms`);
        // The next steps need the change; a read has nothing more to say.
        if (!check) await call(ws, name, args, false).catch(() => undefined);
      }
    };
    // The fixture already put one person in Sweep. They might also be in either slice.
    const sweep = new Set([ids.member, ...people.slice(0, 2 * MOST)]);
    const tagged = new Set(people.slice(0, MOST));
    const search = (expected: Set<string>) => (answer: unknown) => {
      const page = SearchMembersOutput.parse(answer);
      expect(page.total).toBe(MOST);
      expect(page.totalCapped).toBe(expected.size > MOST);
      expect(page.members).toHaveLength(50);
      expect(new Set(page.members.map((m) => m.memberId)).size).toBe(50);
      for (const row of page.members) expect(expected.has(row.memberId)).toBe(true);
    };
    const history = (expected: Set<string>, left: number) => (answer: unknown) => {
      const page = SegmentHistoryOutput.parse(answer);
      expect(page.totals).toEqual({ entered: expected.size, left });
      expect(page.transitions).toHaveLength(50);
      expect(new Set(page.transitions.map((row) => row.memberId)).size).toBe(50);
      for (const row of page.transitions) {
        expect(expected.has(row.memberId)).toBe(true);
        expect(row.direction).toBe(left ? 'left' : 'entered');
      }
    };
    const { segment } = ids;
    for (const from of [0, MOST])
      await run('add_to_segment', { segment, member_ids: people.slice(from, from + MOST) });
    await run('segment_status', { segment }, (answer) =>
      expect(answer).toMatchObject({
        memberCount: sweep.size,
        explicitCount: sweep.size,
        filterCount: 0,
      }),
    );
    await run('search_members', { segment, limit: 50 }, search(sweep));
    await run('segment_history', { segment }, history(sweep, 0));
    await run('refresh_segment', { segment });
    await run('remove_from_segment', { segment, member_ids: people.slice(0, 500) });
    await run('tag_members', { tag: 'everyone', member_ids: retired });
    await run('search_members', { filters: { tags: ['everyone'] }, limit: 50 }, search(tagged));
    const filter = { field: 'contact.tags', op: 'any_of', value: ['everyone'] };
    await run('create_segment', { name: 'Everyone', filter });
    await run('refresh_segment', { segment: 'Everyone' });
    await run('segment_status', { segment: 'Everyone' }, (answer) =>
      expect(answer).toMatchObject({
        memberCount: tagged.size,
        explicitCount: 0,
        filterCount: tagged.size,
      }),
    );
    await run('search_members', { segment: 'Everyone', limit: 50 }, search(tagged));
    await run('untag_member', { tag: 'everyone', member_id: people[0] });
    await run('update_segment', { segment: 'Everyone', definition: {} });
    await run('segment_history', { segment: 'Everyone' }, history(tagged, tagged.size));
    await run('delete_tag', { tag: 'everyone' });
    expect(slow).toEqual([]);
  }, 600_000);
});
