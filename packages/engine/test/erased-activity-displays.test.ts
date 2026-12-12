import { randomBytes } from 'node:crypto';
import { link, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import * as estimates from '../src/member-plan-estimate.js';
import { configurePresence, listPresence, pushPresence } from '../src/presence.js';
import { redactMember } from '../src/redact.js';
import { loadReviewQueue } from '../src/review-export.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
}
function work(plan: Plan): number {
  return (
    (plan['Actual Rows'] +
      (plan['Rows Removed by Filter'] ?? 0) +
      (plan['Rows Removed by Join Filter'] ?? 0)) *
      plan['Actual Loops'] +
    (plan.Plans ?? []).reduce((total, child) => total + work(child), 0)
  );
}

describe.skipIf(databaseUrl() === null)('erased activity in presence and review displays', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `display:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const day = new Date().toISOString().slice(0, 10);
    const data = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx, 'github');
      const second = await seedConnection(tx, 'github');
      const erased = await seedIdentity(tx, first, { externalId: 'erased', activity: 1 });
      const twin = await seedIdentity(tx, second, { externalId: 'erased', activity: 1 });
      const own = await seedIdentity(tx, second, { externalId: 'holder' });
      const other = await seedIdentity(tx, second, { externalId: 'other', activity: 1 });
      await link(tx, own.id, twin.id, linkMeta());
      const holder = await memberOf(tx, own.id);
      await configurePresence(tx, { connectionId: second, enabled: true });
      await pushPresence(tx, {
        connectionId: second,
        records: [
          { externalId: 'holder', day, basis: 'daily_active' },
          { externalId: 'erased', day, basis: 'daily_active' },
        ],
      });
      for (const identityId of [own.id, twin.id, erased.id]) {
        const [a, b] = [identityId, other.id].sort();
        await tx.insert(schema.reviewItems).values({
          aIdentityId: a as string,
          bIdentityId: b as string,
          score: 0.8,
          logit: 1,
          evidence: [],
          breakdown: {},
        });
      }
      return { erased, twin, own, other, holder, second };
    });
    await redactMember(t.db, ws, {
      memberId: data.erased.memberId,
      reason: 'Erase one source account',
    });
    return { ws, day, ...data };
  }

  it.each([false, true])(
    'does not call the live holder a contributor after twin erasure (recovery=%s)',
    async (recovery) => {
      const f = await fixture();
      const estimate = recovery
        ? vi.spyOn(estimates, 'needsBoundedMemberLookup').mockResolvedValue(true)
        : undefined;
      try {
        await t.db.tenant(f.ws, async (tx) => {
          const input = { from: f.day, to: f.day, memberId: f.holder };
          const capture = vi.spyOn(tx, 'execute');
          const result = await listPresence(tx, input);
          const statements = capture.mock.calls.map(([query]) =>
            typeof query === 'string' ? query : new PgDialect().sqlToQuery(query.getSQL()).sql,
          );
          capture.mockRestore();
          const page = statements.find((query) => query.includes('select s.*,'));
          expect(page).toBeDefined();
          expect(page?.includes('contribution_events as materialized')).toBe(recovery);
          expect(result).toMatchObject({
            days: [{ memberId: f.holder, connectionId: f.second, contributions: 0 }],
          });
          expect(await listPresence(tx, { ...input, quiet: true })).toMatchObject({
            days: [{ memberId: f.holder, contributions: 0 }],
            perDay: [{ day: f.day, members: 1 }],
          });
        });
      } finally {
        estimate?.mockRestore();
      }
    },
  );

  it('bounds the recovery plan with erased twins and 1,200 contributing members', async () => {
    const f = await fixture();
    const size = 1200;
    await t.db.tenant(f.ws, async (tx) => {
      await tx.execute(sql`with added as (
        insert into members(id) select gen_random_uuid() from generate_series(1,${size}) returning id
      ) insert into identities(connection_id,source_kind,external_id,member_id)
        select ${f.second}::uuid,'github','bulk-'||id::text,id from added`);
      await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
        select connection_id,id::text,id,'comment',${f.day}::date::timestamp at time zone 'UTC'
        from identities where external_id like 'bulk-%'`);
    });
    await t.superuser.query(
      `insert into presence_days(workspace_id,connection_id,identity_id,day,basis)
        select workspace_id,connection_id,id,$2::date,'daily_active' from identities
        where workspace_id=$1 and external_id like 'bulk-%'`,
      [f.ws, f.day],
    );
    const estimate = vi.spyOn(estimates, 'needsBoundedMemberLookup').mockResolvedValue(true);
    try {
      await t.db.tenant(f.ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const result = await listPresence(tx, { from: f.day, to: f.day, quiet: true });
        const queries = capture.mock.calls.map(([query]) => query);
        capture.mockRestore();
        expect(result.days).toMatchObject([{ memberId: f.holder, contributions: 0 }]);
        expect(result.perDay).toEqual([{ day: f.day, members: 1 }]);
        const page = queries.find(
          (query) =>
            typeof query !== 'string' &&
            new PgDialect().sqlToQuery(query.getSQL()).sql.includes('select s.*,'),
        );
        if (!page || typeof page === 'string') throw Error('Missing presence page');
        if (benchmark) {
          await tx.execute(
            sql`select set_config('enable_nestloop','off',true),set_config('jit','off',true)`,
          );
          const explained = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
            sql`explain(analyze,buffers,format json) ${page}`,
          );
          const plan = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
          if (!plan) throw Error('Missing actual presence plan');
          expect(work(plan)).toBeLessThan(size * 100);
        }
      });
    } finally {
      estimate.mockRestore();
    }
  });

  it('shows no recent activity for erased review cards while preserving structural merge previews', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      const stale = await loadReviewQueue(tx, { status: 'stale' });
      const cards = stale.items.flatMap((item) => [item.a, item.b]);
      for (const id of [f.erased.id, f.twin.id]) {
        const card = cards.find((card) => card.identityId === id);
        expect(card?.activity90d).toBe(0);
      }
      expect(cards.find((card) => card.identityId === f.other.id)?.activity90d).toBe(1);
      const open = await loadReviewQueue(tx);
      const own = open.items
        .flatMap((item) => [item.a, item.b])
        .find((card) => card.identityId === f.own.id);
      // Identity rows and all-time survivor weights are retained graph structure;
      // the preview must match loadMembers/link, unlike the recent activity display.
      expect(own).toMatchObject({ memberSize: 2, memberActivity: 1, activity90d: 0 });
      expect(
        (await tx.select().from(schema.members).where(eq(schema.members.id, f.holder)))[0]?.status,
      ).toBe('active');
    });
  });
});
